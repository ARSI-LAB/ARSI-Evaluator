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
curl -fsSL --retry 3 --connect-timeout 20 --max-time 600 "${base%/}/v$version/$file" -o "$tmp/node.tar.gz"
if command -v sha256sum >/dev/null; then actual=$(sha256sum "$tmp/node.tar.gz")
else actual=$(shasum -a 256 "$tmp/node.tar.gz"); fi
[[ "${actual%% *}" == "$digest" ]] || { echo 'Node SHA-256 mismatch' >&2; exit 1; }
tar -xzf "$tmp/node.tar.gz" -C "$tmp"
"$tmp/${file%.tar.gz}/bin/node" "$root/scripts/installer/install.mjs" "$@"
