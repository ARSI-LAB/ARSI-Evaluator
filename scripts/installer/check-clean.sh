#!/usr/bin/env bash
set -euo pipefail
work=$(mktemp -d)
mkdir -p "$work/home" "$work/check/tests/fixtures/distribution" "$work/check/tests/fixtures/cli" "$work/check/scripts"
cp scripts/verify-distribution.mjs "$work/check/scripts/"
cp tests/fixtures/distribution/{check.mjs,telemetry.py} "$work/check/tests/fixtures/distribution/"
cp tests/fixtures/cli/plugin.mjs "$work/check/tests/fixtures/cli/"
if [[ -z "${EVALUATOR_CLEAN_BASE:-}" ]]; then
  docker build -t arsi-install-check:local - < scripts/installer/clean.Dockerfile
fi
common=(--rm -i --user "$(id -u):$(id -g)" -e HOME=/home/check -v "$work/home:/home/check")
docker run "${common[@]}" -v "$PWD:/checkout:ro" -w /checkout arsi-install-check:local bash -eu <<'EOF'
for tool in node npm pnpm tsc; do
  if command -v "$tool"; then exit 1; fi
done
git config --global --add safe.directory /checkout
bash install.sh --prefix "$HOME/evaluator" --no-modify-path
EOF
docker run "${common[@]}" --network none -v "$work/check:/checks:ro" arsi-install-check:local bash -eu <<'EOF'
export PATH="$HOME/evaluator/bin:$PATH" PYTHON_BIN=python3
mkdir "$HOME/离线 工作区"
cd "$HOME/离线 工作区"
arsi-evaluator --help
arsi-evaluator benchmark list
arsi-evaluator doctor --installation --json
app="$HOME/evaluator/installation/app"
node="$HOME/evaluator/installation/node/bin/node"
"$node" /checks/scripts/verify-distribution.mjs "$app"
"$node" -e 'const r=require(process.argv[1]); if(r.skipped.length) throw Error(JSON.stringify(r.skipped))' "$app/.validation/verification.json"
EOF
