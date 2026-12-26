# Build context: a lingxi-data/ archive of the Core revision in deploy/core-revision.txt (prepare-product-data-build.sh).
# Cloud Run runs Core alone: it listens on $PORT behind managed TLS, verifies every Firebase token itself and uses the workload identity for Firestore.
FROM rust:1.98.1-bookworm@sha256:93ce27a88655056a51dbdd8f5f2d7ddc071c7b0070fb288a37b5a285fc83971e AS dependencies
WORKDIR /src
COPY lingxi-data/Cargo.toml lingxi-data/Cargo.lock ./
# Mirror Core's lib + bin targets, then remove both stubs and their fingerprints.
# Archived source mtimes may predate the cache. Never reuse a placeholder binary.
RUN mkdir src && touch src/lib.rs && printf 'fn main() {}\n' > src/main.rs \
    && cargo build --locked --release --bin lingxi-data \
    && cargo clean --release --package lingxi-data && rm -r src

FROM dependencies AS core
COPY lingxi-data/src/ ./src/
RUN cargo build --frozen --release --bin lingxi-data && strip target/release/lingxi-data

FROM debian:bookworm-slim@sha256:734a72b3d6142a71993b4bc580ca01d8ca687f77a2c422d96a961d3376b179bc
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=core /src/target/release/lingxi-data /usr/local/bin/lingxi-data
USER 65532:65532
# LINGXI_DATA_PROJECT, LINGXI_FIREBASE_WEB_KEY and PORT are read by the subcommand.
ENTRYPOINT ["/usr/local/bin/lingxi-data", "dataset-service"]
