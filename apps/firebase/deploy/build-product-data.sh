#!/usr/bin/env bash
# Invoked by Cloud Build from the pinned, minimal context.
set -euo pipefail
if [[ ! "${IMAGE:?}" =~ ^[a-z0-9-]+-docker\.pkg\.dev/"${BUILD_PROJECT:?}"/[a-z0-9._-]+/[a-z0-9._/-]+:[a-zA-Z0-9._-]+$ ]]; then
  echo 'Expected a tagged Artifact Registry image in this build project' >&2
  exit 1
fi
# Restrict cache writers to the same trusted build identity as the release
# image. The Dockerfile pins the compiler by digest. No app source is exported.
key="$(sha256sum Dockerfile lingxi-data/Cargo.toml lingxi-data/Cargo.lock | sha256sum | cut -d' ' -f1)"
cache="${IMAGE%:*}-deps:linux-amd64-$key"
if docker pull "$cache"; then
  # Pin the exact content pulled, even if another worker retags the cache.
  digest="$(docker image inspect --format '{{index .RepoDigests 0}}' "$cache")"
  [[ "$digest" =~ ^"${cache%:*}"@sha256:[a-f0-9]{64}$ ]]
  docker build --progress=plain --cache-from "$digest" --tag "$IMAGE" .
else
  docker build --progress=plain --target dependencies --build-arg BUILDKIT_INLINE_CACHE=1 --tag "$cache" .
  docker build --progress=plain --tag "$IMAGE" .
  docker push "$cache"
fi
