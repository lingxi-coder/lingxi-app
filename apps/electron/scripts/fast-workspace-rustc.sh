#!/bin/sh
set -eu
# Cargo includes this wrapper's absolute path in workspace fingerprints.
# Two branches can have different sources with mtimes older than the cache.
root=$(cd "$(dirname "$0")/../../.." && pwd -P)
exec "$@" "--remap-path-prefix=$root=."
