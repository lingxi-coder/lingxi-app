#!/bin/sh
# Prepare a Docker build context holding only the Core revision named in core-revision.txt.
set -eu
if [ "$#" -ne 2 ]; then
  echo "Usage: sh $0 LINGXI_DATA_CHECKOUT NEW_CONTEXT_DIRECTORY" >&2
  exit 2
fi
deploy="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
core="$1"
context="$2"
pin="$(tr -d '[:space:]' < "$deploy/core-revision.txt")"
[ "${#pin}" -eq 40 ]
git -C "$core" cat-file -e "$pin^{commit}"
mkdir "$context"
context="$(CDPATH='' cd -- "$context" && pwd)"
mkdir "$context/lingxi-data"
git -C "$core" archive --output="$context/core.tar" "$pin" Cargo.toml Cargo.lock src
tar -xf "$context/core.tar" -C "$context/lingxi-data"
rm "$context/core.tar"
cp "$deploy/product-data.Dockerfile" "$context/Dockerfile"
cp "$deploy/build-product-data.sh" "$context/build-product-data.sh"
