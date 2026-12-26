#!/usr/bin/env bash
# Verify the release archive on every use, including exact cache hits.
set -euo pipefail
version=14.1.1
case "${1:?expected matrix architecture}" in
  arm64) target=aarch64; digest=24ad76777745fbff131c8fbc466742b011f925bfa4fffa2ded6def23b5b937be ;;
  x64) target=x86_64; digest=fc87e78f7cb3fea12d69072e7ef3b21509754717b746368fd40d88963630e2b3 ;;
  *) echo "Unsupported macOS ripgrep architecture" >&2; exit 1 ;;
esac
release="ripgrep-$version-$target-apple-darwin"
tools="${RUNNER_TEMP:?}/test-search"
archive="$tools/ripgrep.tar.gz"
mkdir -p "$tools/bin"
[[ ! -L "$archive" ]]
if [[ ! -f "$archive" ]]; then
  curl --fail --location --retry 3 --proto '=https' \
    "https://github.com/BurntSushi/ripgrep/releases/download/$version/$release.tar.gz" \
    --output "$archive"
fi
printf '%s  %s\n' "$digest" "$archive" | shasum -a 256 --check
tar -xzOf "$archive" "$release/rg" > "$tools/bin/rg"
chmod 755 "$tools/bin/rg"
"$tools/bin/rg" --version | awk -v v="$version" 'NR == 1 { print; ok = ($1 == "ripgrep" && $2 == v) } END { exit !ok }'
printf 'search fixture\n' | "$tools/bin/rg" -Fx 'search fixture'
echo "$tools/bin" >> "${GITHUB_PATH:?}"
