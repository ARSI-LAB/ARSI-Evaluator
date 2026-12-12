#!/usr/bin/env bash
set -euo pipefail
work=$(mktemp -d)
mkdir -p "$work/home" "$work/check/tests/fixtures/distribution" "$work/check/tests/fixtures/cli" "$work/check/scripts"
cp scripts/verify-distribution.mjs "$work/check/scripts/"
cp tests/fixtures/distribution/{check.mjs,telemetry.py} "$work/check/tests/fixtures/distribution/"
cp tests/fixtures/cli/{plugin.mjs,plugin.patch.yaml,default-output.yaml} "$work/check/tests/fixtures/cli/"
if [[ -z "${EVALUATOR_CLEAN_BASE:-}" ]]; then
  docker build -t arsi-install-check:local - < scripts/installer/clean.Dockerfile
fi
common=(--rm -i --user "$(id -u):$(id -g)" -e HOME=/home/check -v "$work/home:/home/check")
docker run "${common[@]}" -v "$PWD:/checkout:ro" -w /checkout arsi-install-check:local bash -eu <<'EOF'
for tool in node npm pnpm tsc; do
  if command -v "$tool"; then exit 1; fi
done
git config --global --add safe.directory /checkout
bash scripts/installer/install.sh --prefix "$HOME/evaluator" --no-modify-path
EOF
docker run "${common[@]}" --network none -v "$work/check:/checks:ro" arsi-install-check:local bash -eu <<'EOF'
export PATH="$HOME/evaluator/bin:$PATH" PYTHON_BIN=python3
mkdir "$HOME/离线 工作区"
cd "$HOME/离线 工作区"
arsi-evaluator --help
arsi-evaluator benchmark list
app="$HOME/evaluator/installation/app"
test -f "$app/deployment/ray-smoke/jobs-agentbundle.yaml"
test -f "$app/node_modules/agent-bundle-core/package.json"
test ! -e "$app/tests"
test ! -e "$app/deployment/bundles"
test ! -e "$app/deployment/ray-smoke/jobs-controlled.yaml"
test -z "$(find "$app/playbook" "$app/deployment" -name bundle.yaml -print -quit)"
node="$HOME/evaluator/installation/node/bin/node"
"$node" "$app/dist/application/check-installation.js"
"$node" /checks/scripts/verify-distribution.mjs "$app"
"$node" -e 'const r=require(process.argv[1]); if(r.skipped.length) throw Error(JSON.stringify(r.skipped))' "$app/.validation/verification.json"
# Run without output.directory. Check the actual files again after uninstall.
prefix="$HOME/evaluator"
MODEL_NAME=fixture MODEL_ENDPOINT=https://fixture.invalid MODEL_API_KEY=offline \
  arsi-evaluator inspect "$app/playbook/gsm8k/gsm8k-quick-start.yaml" > quick-start.json
grep -Fq "$prefix/results/gsm8k/gsm8k-quick-start" quick-start.json
fixture=/checks/tests/fixtures/cli
FIXTURE_MODEL_KEY=offline arsi-evaluator run "$fixture/default-output.yaml" --patch "$fixture/plugin.patch.yaml"
runs=("$prefix"/results/cli-fixture/default-output/*)
test "${#runs[@]}" -eq 1
run="${runs[0]}"
artifacts=("$run/report.md" "$run/manifest.json" "$run"/tasks/*/attempts/*/{result.json,agent/trajectory.jsonl})
for file in "${artifacts[@]}"; do test -s "$file"; done
test ! -e "$app/results"
mkdir -p "$prefix/ray-local" "$HOME/solver-cache"
retained=("$prefix/network.yaml" "$prefix/ray-local/state" "$HOME/solver-cache/keep" "$prefix/bin/other")
for file in "${retained[@]}"; do
  echo keep > "$file"
done
arsi-evaluator uninstall --help | grep -q -- --yes
if arsi-evaluator uninstall </dev/null; then exit 1; fi
test -x "$node"
if arsi-evaluator uninstall --yes --prefix "$HOME"; then exit 1; fi
arsi-evaluator uninstall --yes
test ! -e "$prefix/installation"
for file in "${artifacts[@]}"; do test -s "$file"; done
test ! -e "$prefix/bin/arsi-evaluator"
test -z "$(find "$prefix" -maxdepth 1 \( -name '.install-*' -o -name '.cli-*' \) -print -quit)"
for file in "${retained[@]}"; do
  grep -qx keep "$file"
done
EOF
