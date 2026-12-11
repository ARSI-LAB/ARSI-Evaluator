#!/usr/bin/env bash
set -eu

scripts="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$scripts/../hermes-agent" && pwd)"
. "$repo/scripts/_activation.sh"
export PYTHONDONTWRITEBYTECODE=1

# Plugin activation can publish a new dependency selection. The SDK initially
# links the attempt's installs to the image copy, which is shared and read-only.
if [ "$1" = hermes ] && [ "${2:-}" = plugins ] && [ "${3:-}" = enable ]; then
  python="$(hermes_bootstrap_python "$repo")"
  "$python" "$scripts/prepare-plugin-state.py" "$(dirname "$repo")/.hermes" "$HERMES_HOME"
fi
if [ -d "$HERMES_HOME/tools" ] && [ ! -L "$HERMES_HOME/installs" ]; then
  export HERMES_RUNTIME_DIR="$HERMES_HOME/tools"
  if [ "$HERMES_HOME" != "$(dirname "$repo")/.hermes" ]; then
    export UV_CACHE_DIR="$HERMES_HOME/cache/uv"
    export UV_PYTHON_INSTALL_DIR="$HERMES_HOME/python"
  fi
fi

# Read PM's committed dependency environment without running hermes_ensure_env.
python="$(hermes_bootstrap_python "$repo")"
activation="$(hermes_compose_env "$repo" sh)"
hermes_apply_env "$activation"

command="$1"
shift
case "$command" in
  hermes) exec "$python" -c 'from hermes_cli.main import main; raise SystemExit(main())' "$@" ;;
  python) exec "$python" "$@" ;;
  *) echo "Unknown provisioned Hermes command: $command" >&2; exit 1 ;;
esac
