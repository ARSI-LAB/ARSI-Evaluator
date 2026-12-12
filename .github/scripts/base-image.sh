#!/usr/bin/env bash
# Only the trusted master workflow publishes images. PRs can run without GHCR.
set -euo pipefail
kind=$1
mode=$2
case "$kind" in
  clean) inputs=(scripts/installer/clean.Dockerfile); image=arsi-install-check:local ;;
  toolbox) inputs=(scripts/toolbox/{Dockerfile,Dockerfile.dockerignore,entrypoint.sh,docker-host.sh} scripts/network/bootstrap.mjs); image=arsi-toolbox-base:local ;;
  ray) inputs=(scripts/ray-smoke/Dockerfile src/infrastructure/ray/python/requirements.txt); image=arsi-ray-base:local ;;
  *) exit 2 ;;
esac
hash=$(git hash-object "${inputs[@]}" "$0" scripts/toolchain.json | git hash-object --stdin)
case "$kind" in
  clean) version=$(jq -er '.ubuntuImage | split(":")[1]' scripts/toolchain.json) ;;
  toolbox) version="node-$(jq -er .node scripts/toolchain.json)" ;;
  ray) version="ray-$(jq -er .ray scripts/toolchain.json)-node-$(jq -er .node scripts/toolchain.json)" ;;
esac
remote="ghcr.io/${GITHUB_REPOSITORY,,}/ci-$kind:$version"
matches() {
  [[ "$(docker image inspect -f '{{ index .Config.Labels "org.arsi.evaluator.base-inputs" }}' "$1")" == "$hash" ]]
}
archive="$RUNNER_TEMP/ci-$kind.tar"
build() {
  case "$kind" in
    clean) docker build --label "org.arsi.evaluator.base-inputs=$hash" -t "$image" - < "${inputs[0]}" ;;
    toolbox) docker build --label "org.arsi.evaluator.base-inputs=$hash" -t "$image" --target base -f "${inputs[0]}" . ;;
    ray)
      local context="$RUNNER_TEMP/ray-base"
      mkdir -p "$context/dist/infrastructure/ray/python"
      cp "${inputs[1]}" "$context/dist/infrastructure/ray/python/"
      docker build --label "org.arsi.evaluator.base-inputs=$hash" -t "$image" --target ray-base -f "${inputs[0]}" "$context"
      ;;
  esac
}
case "$mode" in
  key) echo "key=base-linux-amd64-$kind-$hash" >> "$GITHUB_OUTPUT" ;;
  publish)
    [[ "$GITHUB_REF" == refs/heads/master ]]
    if ! docker pull "$remote" || ! matches "$remote"; then
      build
      docker tag "$image" "$remote"
      docker push "$remote"
    fi
    ;;
  load)
    if [[ -f "$archive" ]] && docker load -i "$archive" && matches "$image"; then
      echo "Restored $image"
    else
      if docker pull "$remote" && matches "$remote"; then
        docker tag "$remote" "$image"
      else
        echo "Building missing $kind base locally"
        build
      fi
      docker save -o "$archive" "$image"
    fi
    echo "EVALUATOR_${kind^^}_BASE=$image" >> "$GITHUB_ENV"
    ;;
  *) exit 2 ;;
esac
