#!/usr/bin/env bash
set -eu

scripts="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$scripts/../hermes-agent" && pwd)"
if [ -f "$scripts/lib/libatomic.so.1" ]; then
  export LD_LIBRARY_PATH="$scripts/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
fi
. "$repo/scripts/_activation.sh"
export PYTHONDONTWRITEBYTECODE=1

# Hermes takes an install lock and a generation lease even for read-only commands.
# Plugin activation also updates the tool store, so only that path copies tools.
mode=run
if [ "$1" = hermes ] && [ "${2:-}" = plugins ] && [ "${3:-}" = enable ]; then
  mode=plugin
fi
provisioned_home="$(dirname "$repo")/.hermes"
python="$(hermes_bootstrap_python "$repo")"
"$python" "$scripts/prepare-runtime-state.py" "$provisioned_home" "$HERMES_HOME" "$mode"
if [ -d "$HERMES_HOME/tools" ]; then
  export HERMES_RUNTIME_DIR="$HERMES_HOME/tools"
  export UV_CACHE_DIR="${XDG_CACHE_HOME:-$HERMES_HOME/cache}/uv"
  export UV_PYTHON_INSTALL_DIR="${EVALUATOR_HERMES_PM_DIR:-$HERMES_HOME}/python"
fi

# Read PM's committed dependency environment without running hermes_ensure_env.
activation="$(hermes_compose_env "$repo" sh)"
hermes_apply_env "$activation"

command="$1"
shift
case "$command" in
  hermes) exec "$python" -c 'from hermes_cli.main import main; raise SystemExit(main())' "$@" ;;
  python) exec "$python" "$@" ;;
  *) echo "Unknown provisioned Hermes command: $command" >&2; exit 1 ;;
esac
