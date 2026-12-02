#!/bin/sh
# Firebase packages this static Linux CLI alongside its Node handler.
set -eu
cd "$(dirname "$0")/../../.."
target=x86_64-unknown-linux-musl
target_dir=${CARGO_TARGET_DIR:-"$PWD/target"}
binary=apps/firebase/bin/provider-usage
stamp=target/firebase-provider-usage.sha256
fingerprint=$(cat Cargo.toml Cargo.lock rust-toolchain.toml packages/provider-usage/Cargo.toml packages/provider-usage/src/*.rs apps/firebase/scripts/build-provider-usage.sh | shasum -a 256)
if [ -x "$binary" ] && [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$fingerprint" ]; then exit 0; fi
if command -v rustup >/dev/null; then rustup target add "$target"; fi
set -- --locked --release --target "$target" -p provider-usage
if [ "$(uname -sm)" = "Linux x86_64" ] && command -v musl-gcc >/dev/null; then
  cargo build "$@"
elif command -v cargo-zigbuild >/dev/null; then
  cargo zigbuild "$@"
else
  uvx --from cargo-zigbuild==0.24.1 --with ziglang==0.17.1 cargo-zigbuild zigbuild "$@"
fi
mkdir -p apps/firebase/bin target
install -m 755 "$target_dir/$target/release/provider-usage" "$binary"
printf '%s\n' "$fingerprint" > "$stamp"
