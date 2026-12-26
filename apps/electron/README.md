# LingXi Code Desktop — Internal Beta

The macOS desktop client runs the real LingXi Rust engine through a bundled,
loopback-only bridge. The renderer shows only host-authoritative workspaces,
sessions, models, tasks, permission requests, and diagnostics. It has no
production mock-data fallback.

## Beta scope

- Apple Silicon macOS (`arm64`)
- Native workspace selection and explicit workspace trust
- Curated multi-provider connection setup (Anthropic, OpenAI, DeepSeek, Gemini,
  OpenRouter, Z.AI, GLM Coding Plan, and GitHub Copilot token) with per-provider
  encrypted storage
- New, listed, and resumed local JSONL sessions
- Streaming text, thinking, tool activity, cancellation, and permission prompts
- Engine-reported model selection and background tasks
- Sanitized in-memory diagnostics and controlled engine restart
- Manual, checksum-verified updates

Cloud accounts, billing, chat/cowork modes, automatic updates, Windows, and
Linux are outside this Beta. Voice input is an optional local-browser control
and depends on the macOS speech-recognition permission.

Internal testers should follow [INTERNAL_BETA.md](./INTERNAL_BETA.md).

## Diagnostic logs

macOS logs are stored in `~/Library/Application Support/lingxi-code-desktop/logs/`.
`desktop.jsonl` contains the latest 200 entries. `desktop.jsonl.errors` retains
sanitized warnings and errors independently, rotating at 2 MB to
`desktop.jsonl.errors.1`. Collect both error files when reporting a failure.
Bridge error events and engine output include the session ID, project path and
runtime generation. Fusion failures log the original error and run ID before
terminal persistence, so a later storage error does not hide the original cause.

## Security model

Electron main is the local authority. The sandboxed renderer receives a narrow,
runtime-validated API and never receives the stored credential, bridge bearer
token, process environment, or filesystem access.

Workspace project settings are fingerprinted. Trust requires an explicit native
confirmation and is revoked when `.mcp.json`, `.claude/settings*.json`, or
`.lingxi/settings*.json` changes. Until trust is granted, the bridge ignores
project executable configuration and the host rejects prompts and session/model/
task commands.

Provider credentials are stored as per-provider generic-password items in the
macOS Data Protection Keychain (`SecItem` with
`kSecUseDataProtectionKeychain`) by the signed, launchd-managed
`LingXiCredentialBroker.app`. Desktop, CLI, and TUI reach that broker through a
separately signed one-shot client; the broker verifies the XPC peer requirement
and the client verifies its signed parent. `bridge-server` has no broker
authority and receives only the selected session credential over stdin. Development
and production use separate bundle/service identifiers. The selected
provider's key is written once to bridge stdin as a bounded envelope and
remains absent from arguments, child environment variables, renderer state,
and configuration files. Missing or invalid signing fails closed and is shown
in Provider settings; there is no plaintext, memory, or legacy login-keychain
fallback. The bridge receives an
allowlisted environment, publishes discovery data inside a private per-launch
directory, requires protocol hello before commands, and accepts one
authenticated client. OAuth/device sign-in remains a CLI/TUI-only flow in this
Beta and is shown as such in the provider picker.

## Development

Prerequisites: Node.js/npm, the Rust toolchain, and an Apple Silicon Mac for the
release artifact.

```bash
cd ~/lingxi/lingxi-app
npm --prefix packages/bridge-client install
npm --prefix packages/bridge-client run build

cd apps/electron
npm install
npm run typecheck
npm test
npm run build
```

For development launch, build the sidecar first:

```bash
cd ../..
cargo build -p bridge-server --bin bridge-server

cd apps/electron
npm run dev
```

`LINGXI_BRIDGE_SERVER_BIN` is accepted only in development. Packaged builds
resolve the sidecar exclusively from their signed resources.

## Desktop editions

`npm run build`, direct packages and the Flare production channel use the release
edition. The signed development channel, `npm run dev` and explicit
`npm run build -- --mode internal` builds retain Local Apps, the Dataset
workspace and provider hosting. Pair an internal shell with a debug Bridge or
a Bridge built with `--features bridge-server/internal-desktop`. Both packagers
check the staged binary's `--desktop-edition` before archiving.

Release builds preserve existing application and provider files, omit the
application preload and local provider binary, and ignore legacy application
links and saved workspace selections. Cloud Dataset access and inline
visualizations remain available. Personal Bot mutations require confirmation
in the active Desktop window. The shared Bot model catalog runs independently
of application discovery.

## Daily macOS development

After installing the dependencies above, run these commands from `apps/electron`.
Use `npm run dev:fast` to build the local runtime and launch Electron for UI work.
Use a signed package for credential persistence, XPC or final integration testing.

```bash
npm run build:runtime:fast
out="$(mktemp -d /private/tmp/lingxi-desktop.XXXXXXXX)"
npm run package:mac:fast -- --output-root "$out"
```

The signed command runs the Flare wrapper with `--fast`. It requires the development
channel and a dedicated output directory. It still builds the pinned Data host,
checks the SDK and native binaries, signs all components, and runs both package checks.
It rejects prebuilt bridge overrides, Team validation mode and explicit reuse.
Use the normal Flare command below for release performance and distribution builds.

The four Rust executables use `desktop-fast` (level 1, no LTO) and stay in this
checkout's `target/desktop-fast`. Cargo shares intermediates only among trusted linked
worktrees of the same repository. It locks the build directory and separates
workspace crate fingerprints by the absolute compiler wrapper path. Third-party
dependencies can be reused across trees while Cargo still checks the pinned graph
on every build. The default cache lives under `~/Library/Caches/LingXi/desktop-fast`.
Set `LINGXI_DESKTOP_FAST_CACHE` to a private local directory without spaces to
choose another base. Use separate bases for untrusted worktrees. Keep the cache
outside your checkout. A changed toolchain, SDK or compilation flags can require
recompilation. Never use a fast executable as a release sidecar.

## Build the internal Beta artifact

Use the repository's Flare packaging wrapper, governed by
[AGENTS.md](../../AGENTS.md). It prepares the Rust sidecar with release path
remapping, obtains missing development profiles through Xcode, signs nested code
from the inside out, and runs static and runtime package verification.

```bash
cd ~/lingxi/lingxi-app/apps/electron
npm run package:mac:flare -- --check
npm run package:mac:flare -- --launch
# Cold acceptance: stop this channel before the first real app launch; do not prewarm XPC.
LINGXI_CREDENTIAL_BROKER_COLD_START=1 npm run package:mac:flare -- --launch
```

`npm run verify:package` now runs both the static bundle audit and a packaged
runtime smoke test. The smoke runner copies the final `.app` to a temporary
path outside the repository, launches it under an isolated temporary `HOME`
with renderer URL / sidecar override / API-key environment variables removed,
uses a random remote-debugging port to confirm `window.lingxi`, truthful
onboarding copy, renderer security invariants, and a keyless bundled-sidecar
session/listing flow, then verifies the app and sidecar cleaned up their exact
temporary runtime directories and processes.

### Private executables: Team runtime and LingXi Data host

In the development channel, `package:mac:flare` builds the Bridge, Team executables and
IM CLI in one locked Cargo invocation. Production keeps the CLI separate to preserve
its original dependency features and rejects reuse of a combined Team build.
Explicit Team reuse without a Bridge override requires the matching Bridge hash.
Rebuild once if the provenance file predates this check.
The Data host has a separate lockfile. The standalone
commands below remain available for testing these components.

- The Team runtime (`harness-team-host`, `harness-team-worker`): `npm run build:team-runtime`, pinned by the `harness-runtime` revision in `Cargo.toml`.
- The LingXi Data host (`lingxi-data`, which runs the signed-in account's data providers): `npm run build:data-host` (`scripts/data-host.mjs`).
  It is built in release mode from exactly the Core commit in `apps/firebase/deploy/core-revision.txt`, the commit the cloud Data service ships.
  The Core checkout is `LINGXI_DATA_CHECKOUT` (default `../lingxi-data`) and must hold that commit. Only `Cargo.toml`, `Cargo.lock` and `src` of
  that commit are `git archive`d into `<target>/data-host-source` and built with `cargo build --locked --release`, so a dirty checkout never
  reaches the package. The target directory is `CARGO_TARGET_DIR` or `<repo>/target`. The build remaps host paths out of the binary, and
  `<target>/data-host-provenance.json` records the revision, a digest of the archived inputs and the binary's SHA-256. Packaging re-verifies
  all three (`resolvePackagedDataHost()`); `LINGXI_DATA_HOST_REUSE=1` makes the script only verify an existing build and never invoke Cargo.

In the development channel both are copied to `Contents/Resources/bin/`, checked for arm64 and for host paths and secrets, signed with the hardened runtime and no entitlements under the identifier
`<desktop bundle id>.<name>`, and verified by `verify:package`. A packaged development app runs
`Resources/bin/lingxi-data`. For unpackaged development set `LINGXI_DATA_BIN` to an absolute path.

The gitignored `dist/` directory receives:

- `LingXi-Code-<version>-mac-arm64/LingXi Code.app`
- `LingXi-Code-<version>-mac-arm64.zip`
- `LingXi-Code-<version>-mac-arm64.zip.sha256`

The in-repo packager uses Electron's official application skeleton, builds the
credential broker app and signed client shim, bundles the
release Rust sidecar at `Contents/Resources/bin/bridge-server`, removes
development metadata, checks both binaries are arm64, scans for credentials and
developer paths, signs nested code from the inside out, validates identifiers
and final entitlements, and emits a SHA-256 checksum.

The wrapper uses the Flare team `AZ4AX7J833`, the valid Apple Development
identity, and the isolated `development` credential channel. It requires Mac App
Development profiles for the desktop and credential broker development bundle
identifiers. Explicit local profile paths may be supplied with
`LINGXI_MAC_PROVISIONING_PROFILE` and `LINGXI_MAC_BROKER_PROVISIONING_PROFILE`;
missing profiles use the checked-in Xcode provisioning bootstrap. See
[AGENTS.md](../../AGENTS.md) for the complete signing requirements. Do not bypass
the wrapper with `npm run package:mac`.

Ad-hoc signing exists only behind the explicit CI packaging-fixture switch and
cannot access persistent credentials. Distributable builds require the
profile-gated signing path; public releases additionally require notarization,
stapling, and release approval.

## Install, update, and roll back

1. Verify the ZIP using the accompanying SHA-256 file.
2. Quit LingXi Code completely.
3. Replace the existing `/Applications/LingXi Code.app` with the verified app.
4. Launch it and complete the workspace/provider onboarding if required.

Updates never delete `~/.lingxi` sessions or Electron user data. To roll back,
quit the app and replace it with the previously retained verified Beta artifact.
macOS may require explicit local approval after an internal artifact is
transferred to a different machine.

## Verification gates

```bash
npm run typecheck
npm test
npm run build
npm audit
npm run verify:package
```

The packaged smoke coverage is intentionally limited to what can be asserted
non-interactively on one machine. Manual follow-up is still required for
Gatekeeper approval on transferred builds, Developer ID signing/notarization,
and native trust-dialog copy on a tester's host.

Rust release gates are run from the repository root:

```bash
cargo fmt --check
cargo test --locked -p bridge-server
REPO_ROOT="$(git rev-parse --show-toplevel)"
RUSTFLAGS="--remap-path-prefix=${REPO_ROOT}=. \
--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo-home \
--remap-path-prefix=$HOME/.rustup=/rustup" \
  cargo build --locked --release -p bridge-server --bin bridge-server
```
