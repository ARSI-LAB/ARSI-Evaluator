#!/usr/bin/env bash
set -euo pipefail
prefix="$HOME/.arsi-evaluator"
if [[ $# == 2 && $1 == --prefix ]]; then prefix=$2
elif [[ $# != 0 ]]; then echo "Usage: bash uninstall.sh [--prefix DIR]" >&2; exit 2; fi
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
"$prefix/installation/node/bin/node" "$root/scripts/installer/install.mjs" --uninstall --prefix "$prefix"
