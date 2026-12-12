#!/usr/bin/env bash
set -euo pipefail

# Linux Docker host only: Compose bind paths must exist on this same host.
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
repo_dir="$(cd -- "$script_dir/../.." && pwd -P)"
workspace_dir="$(dirname -- "$repo_dir")"

if [[ "$(uname -s)" != "Linux" ]]; then
  printf '%s\n' "Run this script on the Linux Docker host." >&2
  exit 1
fi
if [[ ! -S /var/run/docker.sock ]]; then
  printf '%s\n' "Access to /var/run/docker.sock is required; restricted containers need platform-provided Docker access." >&2
  exit 1
fi
docker --host unix:///var/run/docker.sock info >/dev/null
cd "$repo_dir"
network_file="${EVALUATOR_NETWORK_CONFIG:-$HOME/.arsi-evaluator/network.yaml}"
if [[ ! -e "$network_file" && -z "${EVALUATOR_NETWORK_CONFIG:-}" ]]; then
  network_file="$repo_dir/playbook/network/official.yaml"
fi
network_file="$(realpath "$network_file")"
variables="$(mktemp)"
host_pid=""
cleanup() {
  rm -f -- "$variables"
  if [[ -n "$host_pid" ]]; then
    kill "$host_pid" 2>/dev/null || true
    wait "$host_pid" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

host_env=()
# The host control process is idle until an authenticated AgentX run requests
# explicit cards. Neither toolbox nor task containers need hardware devices.
if [[ ! -f /.dockerenv && ! -f /run/.containerenv ]] && command -v python3 >/dev/null && command -v npu-smi >/dev/null; then
  mkdir -p "$repo_dir/.scratch"
  host_dir="$(mktemp -d "$repo_dir/.scratch/toolbox-telemetry.XXXXXX")"
  python3 -B -u "$repo_dir/src/runtimes/agentx/assets/host_telemetry.py" \
    --serve "$host_dir/ready.json" > "$host_dir/control.log" 2>&1 &
  host_pid=$!
  for (( attempt=0; attempt<100; attempt++ )); do
    if [[ -f "$host_dir/ready.json" ]]; then break; fi
    if ! kill -0 "$host_pid" 2>/dev/null; then
      printf 'The host sampling control process did not start; see %s\n' "$host_dir/control.log" >&2
      exit 1
    fi
    sleep 0.1
  done
  if [[ ! -f "$host_dir/ready.json" ]]; then
    printf 'The host sampling control process timed out during startup; see %s\n' "$host_dir/control.log" >&2
    exit 1
  fi
  host_address="$(python3 -B -c 'import json,sys; print(json.load(open(sys.argv[1]))["address"])' "$host_dir/ready.json")"
  host_token="$(python3 -B -c 'import json,sys; print(json.load(open(sys.argv[1]))["token"])' "$host_dir/ready.json")"
  host_env+=(--env "EVALUATOR_HOST_TELEMETRY_ADDRESS=$host_address" --env "EVALUATOR_HOST_TELEMETRY_TOKEN=$host_token")
fi

proxy_env=()

proxy_env+=(--mount "type=bind,source=$network_file,target=/etc/arsi-evaluator/network.yaml,readonly" --env "EVALUATOR_NETWORK_CONFIG=/etc/arsi-evaluator/network.yaml")
# Pass only referenced variables and known proxies through BuildKit secrets.
while IFS= read -r variable; do
  [[ -n "$variable" && -v "$variable" ]] || continue
  proxy_env+=(--env "$variable")
  value="${!variable}"
  [[ "$value" != *$'\n'* && "$value" != *$'\r'* && "$value" != *"'"* ]] || { echo "Invalid network variable: $variable" >&2; exit 1; }
  printf "%s='%s'\n" "$variable" "$value" >> "$variables"
done < <({ grep -oE '\$\{[A-Za-z_][A-Za-z_0-9]*\}' "$network_file" | tr -d '${}' || true
  printf '%s\n' HTTP_PROXY HTTPS_PROXY NO_PROXY http_proxy https_proxy no_proxy HF_ENDPOINT \
    EVALUATOR_DOCKER_BUILD_NETWORK EVALUATOR_DEBIAN_MIRROR EVALUATOR_NODE_MIRROR EVALUATOR_GITHUB_MIRROR \
    NPM_CONFIG_REGISTRY npm_config_registry PIP_INDEX_URL PIP_EXTRA_INDEX_URL
} | sort -u)
# Resolve build settings with the pinned Node image, without host Node or access to the Docker socket.
node_image="$(awk '/^FROM node:/ {print $2; exit}' scripts/toolbox/Dockerfile)"
settings="$(docker --host unix:///var/run/docker.sock run --rm --network none \
  --mount "type=bind,source=$repo_dir/scripts/network,target=/bootstrap,readonly" \
  --mount "type=bind,source=$variables,target=/variables,readonly" \
  --mount "type=bind,source=$network_file,target=/network.yaml,readonly" \
  -e EVALUATOR_NETWORK_CONFIG=/network.yaml --entrypoint node "$node_image" \
  --env-file=/variables /bootstrap/bootstrap.mjs --toolbox-network)"
read -r build_network network_digest <<< "$settings"
[[ "$build_network" == default || "$build_network" == host ]] && [[ -n "$network_digest" ]] || exit 1
docker --host unix:///var/run/docker.sock build --network "$build_network" --add-host host.docker.internal:host-gateway \
  --build-arg "TOOLBOX_NETWORK=$network_digest" --build-arg "TOOLBOX_BASE=${EVALUATOR_TOOLBOX_BASE:-base}" --file scripts/toolbox/Dockerfile \
  --secret "id=network,src=$network_file" --secret "id=variables,src=$variables" \
  --tag arsi-evaluator-toolbox:local .
terminal=(-i)
if [[ -t 0 && -t 1 ]]; then terminal=(-it); fi
docker --host unix:///var/run/docker.sock run --rm "${terminal[@]}" --init \
  --name arsi-evaluator-toolbox \
  --network host \
  --mount "type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock" \
  --mount "type=bind,source=$workspace_dir,target=$workspace_dir" \
  --mount "type=volume,source=arsi-evaluator-toolbox-home,target=/toolbox-home" \
  "${host_env[@]}" "${proxy_env[@]}" \
  --env "EVALUATOR_RAY_STATE_DIR=$repo_dir/.scratch/ray-smoke" \
  --env "EVALUATOR_TOOLBOX_RESULTS_DIR=$repo_dir/results" \
  --workdir "$repo_dir" \
  arsi-evaluator-toolbox:local "$@"
