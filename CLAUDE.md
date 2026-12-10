# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

@AGENTS.md

## What this is

LingXi's product repository, checked out as `~/lingxi/lingxi-app`: CLI/TUI,
desktop and mobile hosts, native clients and product resources. The shared agent runtime is a pinned Git dependency from
`lingxi-coder/harness-runtime`, not a local collection of engine crates.

## Repo navigation

- `Cargo.toml` — the Rust workspace: product entrypoints, shared packages and tools.
- `apps/` — Electron and Web; iOS/Android `native/` applications with sibling `ffi/` Rust wrappers; CLI `host/`, `tui/` and `tui-core/`; Bridge server.
- `packages/` — private TypeScript Bridge client and Rust configuration requirements.
- `tools/ios-use/` — product iOS control tool.
- `resources/` — shared translations, voice models and audio configuration.
- `build-support/` — shared Rust build metadata.
- `docs/` — current architecture and guides; historical notes are identified in `docs/README.md`.
- `packaging/` — npm and Python distribution packaging.
- `assets/brand/` — design source assets; absence of a runtime import does not make them disposable.
- `scripts/`, `.github/` — repository tooling and CI.

Local reference checkouts and historical/generated material are organized under
`~/lingxi/.references/` and `~/lingxi/.local-state/lingxi-app/`; see the multi-repo
guide and migration audit for the layout. Active `.claude/` and `.claire/` trees,
runtime state, `.codegraph/` indexes, package caches and signed client artifacts
remain local to the product checkout. Scope sweeps to tracked product files; preserve local state
and reference repository history.

## Build and test

### Rust hosts (from the repository root)

```bash
cargo build --locked -p cli -p bridge-server --release
cargo test --locked --workspace --all-features --no-fail-fast   # what CI runs
cargo test --locked -p bridge-server                   # retained product crate
./scripts/check-all.sh                                  # every checked-in gate
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
```

`check-all.sh` **discovers** gates by walking `scripts/checks/` for `check-*.sh` / `*-gate.sh` — a new gate is picked up without editing a list. Run it from the repository root.

Resolve upstream sources with `python3 scripts/lib/runtime_source.py --root`. Runtime crates and their own unit-test suites are maintained upstream; local workspace tests cover the retained product packages.

### Clients

```bash
./apps/setup.sh          # idempotent bootstrap for a fresh clone
```

`packages/bridge-client` (`@lingxi/bridge-client`) **must be built before electron** — electron resolves it via `file:../../packages/bridge-client` and consumes the compiled `dist/`.

```bash
cd ~/lingxi/lingxi-app
npm --prefix packages/bridge-client install
npm --prefix packages/bridge-client run build
npm --prefix apps/electron install
npm --prefix apps/electron run typecheck
npm --prefix apps/electron test
# One Electron test, from the Electron package directory:
cd apps/electron
node --import ../../packages/bridge-client/node_modules/tsx/dist/loader.mjs --test test/<one>.test.ts
```

Mobile builds are optional in `setup.sh` and skip cleanly without their toolchains: Android needs `cargo-ndk` + NDK (`apps/android/native/scripts/build-jni.sh`); iOS needs `xcodebuild` + `xcodegen` (`apps/ios/native/scripts/build-xcframework.sh`, then `xcodegen generate`).

## Architecture

### Product and runtime ownership

`apps/cli/host`, `apps/bridge-server`, `apps/ios/ffi` and `apps/android/ffi`
consume the fixed upstream `harness-runtime` desktop/mobile profiles. Shared
orchestration, tools, permissions, sessions and protocol types live upstream.
The local `scripts/checks/check-runtime-dependency.sh` verifies the common Git identity;
`check-client-protocol.sh` verifies host boundaries and mirrored fixtures.

See `docs/architecture/harness-runtime-extraction.md` for the source and resource
contract. Do not edit Cargo's upstream checkout or add local path overrides.

### Engine ↔ client seam

The clients never see engine types. The path is:

```
orchestrator → client-adapter (lowering) → client-protocol DTOs → bridge-server / UniFFI → client
```

- The upstream `client` crate (`harness-runtime/crates/client`), `protocol` module — the wire DTOs. `CLIENT_PROTOCOL_VERSION` is governed by a **structural** guard (`crates/client/tests/version_guard_test.rs`): a removed, renamed, or retyped variant/field is a MAJOR bump; a new variant or new optional field is additive and needs none.
- The same crate's `adapter` module — lowers engine values to DTOs. Note the **live vs replay asymmetry**: a live `ToolUseResult` carries the tool's full structured `data`, while a replayed `ContentBlock::ToolResult` holds only model-facing text. Anything structural a client reads off `result_json` must be recovered explicitly on the resume path.
- Desktop reaches the engine over a loopback `bridge-server`; mobile links it in-process via UniFFI.

### Upstream engine invariants

These hold in the engine crates, which live in `harness-runtime`; product hosts here (such as `bridge-server`) spawn their own tasks.

- No `tokio::spawn` outside the runtime trait — background work goes through `RuntimeSpawner`.
- No `tokio::fs` / `std::fs` in engine crates — all I/O through the `FileSystem` trait.
- `Secret<T>`'s Debug is always `<redacted>`.
- `ProcessRunner::run` accepts only a `SandboxedCommand` — the sandbox is type-enforced.

Key flows (turn loop, tool dispatch, compaction, subagent spawn) are sketched in `docs/ARCHITECTURE.md#key-flows`.

## macOS Electron packaging

The packaging rules are in `AGENTS.md`, imported at the top of this file.

**`npm run dev` cannot test credential persistence or open a session** — the Credential Broker deliberately rejects unpackaged Electron processes and fails closed (no plaintext or login-keychain fallback). Anything touching real credentials or sessions needs a signed package.

## Things that will cost you time

- **`cargo check` is blind to test modules.** Use `cargo build --tests --keep-going` to surface every error at once, and `--all-features` — a feature-gated subsystem (mobile UniFFI) is invisible without it.
- **Generated artifacts are not sources.** `apps/ios/native/Generated/` and the Android JNI bindings are gitignored build output — change a wire DTO without regenerating and the clients cannot compile. `apps/ios/native/Resources/Localizable.xcstrings` and Android `strings.xml` are generated from `resources/translations/*.json` by `generate.py`; edit the JSON.
- **`client --features uniffi` has a metadata budget.** The upstream runtime suite runs `cargo test -p client --features uniffi --test uniffi_metadata_budget_test`; blowing it breaks both mobile builds while ordinary gates stay green.
- **A green test run is not a green commit.** Uncommitted changes can make the working tree compile while the committed tree does not; and a falling test *count* at zero failures means a binary aborted early, not that everything passed.
