#!/usr/bin/env bash
set -euo pipefail
app=$1
node=$2
cli=$3
state=$4
repo="$(cd "$(dirname "$0")/../../.." && pwd -P)"
export FIXTURE_DIR="$repo/tests/fixtures/cli"
deployment="$app/deployment/ray-smoke"
unset EVALUATOR_JOBS_TOKEN
"$node" "$deployment/ensure.mjs"
test -r "$state/security/cert.pem"
test -r "$state/security/jobs-token"
test "$(stat -c %a "$state/security/jobs-token")" = 600
# Only the test deployment has this preinstalled patch. The CLI still runs
# managedLocal ensure and must read its default credentials to submit the job.
EVALUATOR_RAY_STATE_DIR="$state" docker compose -f "$deployment/compose.yaml" -f "$deployment/jobs.yaml" \
  -f "$state/network-compose.json" -f "$repo/tests/fixtures/ray/installed-patch.yaml" \
  up -d --no-build --wait --wait-timeout 180 --no-deps head worker-a worker-b gateway
work="$(mktemp -d)"
cd "$work"
cp "$FIXTURE_DIR/default-output.yaml" ray.yaml
printf '\nscheduler:\n  name: ray\noutput:\n  directory: ./collected\n' >> ray.yaml
FIXTURE_MODEL_KEY=offline "$cli" run ray.yaml --patch "$FIXTURE_DIR/plugin.patch.yaml"
test -s collected/*/report.md
"$node" -e 'const m=require(process.argv[1]); if(m.metrics["success-rate"].rate !== 1) throw Error("unexpected score")' "$work"/collected/*/metrics.json
