#!/usr/bin/env bash
set -euo pipefail
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
tools="$root/scripts/toolchain.json"
case "$(uname -s)" in Linux) os=linux;; Darwin) os=darwin;; *) echo "Unsupported OS" >&2; exit 1;; esac
case "$(uname -m)" in x86_64) arch=x64;; arm64|aarch64) arch=arm64;; *) echo "Unsupported CPU" >&2; exit 1;; esac
version=$(awk -F'"' '$2=="node" {print $4}' "$tools")
file="node-v$version-$os-$arch.tar.gz"
digest=$(awk -F'"' -v name="$file" '$2==name {print $4}' "$tools")
[[ "$digest" =~ ^[0-9a-f]{64}$ ]] || { echo "No trusted checksum for $file" >&2; exit 1; }
tmp=$(mktemp -d "${TMPDIR:-/tmp}/arsi-bootstrap.XXXXXXXX")
trap 'rm -rf -- "$tmp"' EXIT
[[ $(df -Pk "$tmp" | awk 'END {print $4}') -ge 300000 ]] || { echo 'Insufficient bootstrap space' >&2; exit 1; }
base=${EVALUATOR_NODE_MIRROR:-https://nodejs.org/dist}
checksum() {
  if command -v sha256sum >/dev/null; then sha256sum "$1" | awk '{print $1}'
  else shasum -a 256 "$1" | awk '{print $1}'; fi
}
archive="$tmp/node.tar.gz"
cache=${EVALUATOR_INSTALL_CACHE_DIR:-}
if [[ -n "$cache" ]]; then
  mkdir -p "$cache/node"
  cached="$cache/node/$file"
  if [[ -f "$cached" ]]; then cp "$cached" "$archive"; fi
fi
if [[ -f "$archive" && $(checksum "$archive") == "$digest" ]]; then
  echo "Verified cached $file"
else
  curl -fsSL --retry 3 --connect-timeout 20 --max-time 600 "${base%/}/v$version/$file" -o "$archive"
  [[ $(checksum "$archive") == "$digest" ]] || { echo 'Node SHA-256 mismatch' >&2; exit 1; }
  if [[ -n "$cache" ]]; then
    next=$(mktemp "$cache/node/.node.XXXXXXXX")
    cp "$archive" "$next" && mv -f "$next" "$cached"
  fi
fi
tar -xzf "$tmp/node.tar.gz" -C "$tmp"
"$tmp/${file%.tar.gz}/bin/node" "$root/scripts/installer/install.mjs" "$@"
