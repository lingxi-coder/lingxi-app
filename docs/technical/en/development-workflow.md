# Development environment & dependency identity

Set up the four repositories, build incrementally, and make SDK changes without silently mixing local and pinned Rust types.

<a id="layout"></a>

## Local layout and prerequisites

Keep lingxi-app, harness-runtime, llm-client and mobile-linux-runtime as sibling checkouts. Rust is fixed by rust-toolchain.toml; JavaScript packages use npm and their package-lock.json; the current Vite/Electron Vite toolchain requires Node ^20.19.0 or >=22.12.0. Native builds additionally need their Gradle/NDK or Xcode toolchain. SDK and product tests stay in their own repositories.

### Product bootstrap

```sh
cd lingxi-app
./apps/setup.sh
# Website/documentation dependencies
npm --prefix apps/web ci
```

Verification method: Environment validation

<a id="identity"></a>

## Resolve the actual product SDK

The source resolver uses locked Cargo metadata, canonical URLs, full revisions and package containment. It rejects duplicate or unintended identities. Use the resolver rather than guessing paths in Cargo caches. The nine-member product workspace includes apps/audio-provider; default members select desktop product packages.

### Inspect fixed sources

```sh
cd lingxi-app
python3 scripts/lib/runtime_source.py --root
python3 scripts/lib/mobile_linux_source.py --root
cargo metadata --locked --format-version=1 --all-features
```

Verification method: Environment validation

<a id="overlay"></a>

## Working-tree SDK consumers

Current-worktree examples require local checkouts and an explicit complete dependency overlay. A path dependency on Harness alone does not replace its Git-pinned LLM and Mobile Linux edges. The example validator creates an isolated snapshot, patches matching source URLs and checks every SDK package path; it leaves production manifests and locks untouched. Offline validation seeds the isolated consumer lock from the SDK lockfile to retain cached third-party versions.

- [Harness consumer manifest](harness.md#installation)
- [Example validation and source checks](validation-evidence.md)

<a id="incremental"></a>

## Incremental platform changes

- Build bridge-client before Electron because its exports resolve to dist. Rust Bridge changes require rebuilding the binary; renderer-only changes can reuse it.
- FFI signature changes require regenerating native bindings before compiling Kotlin or Swift. Pure native UI changes can reuse compatible bindings.
- Translations and voice settings have canonical sources under resources; run their generators and checks instead of editing generated native output.

<a id="upgrade"></a>

## Dependency upgrades

1. Validate the changed SDK in isolation and review its public contract.
2. After the SDK has a reviewed immutable revision, update all consumer dependencies for that repository to one canonical URL and revision.
3. Review lockfile and source resolver results, then regenerate affected bindings, API catalog and handbook baselines.
4. Run focused integration checks before packaging or platform acceptance.

## Sources and documentation baseline

[Source repository](https://github.com/lingxi-coder/lingxi-app)

- [lingxi-app/Cargo.toml](https://github.com/lingxi-coder/lingxi-app/blob/e816e737ef56dc1d16880655493a28ae7fa4b9dd/Cargo.toml) — Committed source (e816e737ef56dc1d16880655493a28ae7fa4b9dd)
- [lingxi-app/rust-toolchain.toml](https://github.com/lingxi-coder/lingxi-app/blob/e816e737ef56dc1d16880655493a28ae7fa4b9dd/rust-toolchain.toml) — Committed source (e816e737ef56dc1d16880655493a28ae7fa4b9dd)
- [lingxi-app/apps/setup.sh](https://github.com/lingxi-coder/lingxi-app/blob/e816e737ef56dc1d16880655493a28ae7fa4b9dd/apps/setup.sh) — Committed source (e816e737ef56dc1d16880655493a28ae7fa4b9dd)
- [lingxi-app/scripts/lib/runtime_source.py](https://github.com/lingxi-coder/lingxi-app/blob/e816e737ef56dc1d16880655493a28ae7fa4b9dd/scripts/lib/runtime_source.py) — Committed source (e816e737ef56dc1d16880655493a28ae7fa4b9dd)
- [harness-runtime/Cargo.toml](https://github.com/lingxi-coder/harness-runtime/blob/116cc3d78963dff80363dc4d9cc5a106e80bf544/Cargo.toml) — Committed source (116cc3d78963dff80363dc4d9cc5a106e80bf544)
- [llm-client/Cargo.toml](https://github.com/lingxi-coder/llm-client/blob/63c8f7663b7cba7466538213f86c6df4a30442a9/Cargo.toml) — Committed source (63c8f7663b7cba7466538213f86c6df4a30442a9)

- lingxi-app: HEAD e816e737ef56dc1d16880655493a28ae7fa4b9dd; Referenced input fingerprint sha256:64abf640b327427d27e0c43515d4b8aa48284c1b88b8d243e6abdf648f25b052
- harness-runtime: HEAD 116cc3d78963dff80363dc4d9cc5a106e80bf544; Referenced input fingerprint sha256:5677dbc1557d52e25857777471dfe8eeb23e535859945879f140f6258d0a6fcd; Product pin 116cc3d78963dff80363dc4d9cc5a106e80bf544
- llm-client: HEAD 63c8f7663b7cba7466538213f86c6df4a30442a9; Referenced input fingerprint sha256:2d8d308d351d3f94a029886f11db1bf931d3b28dd76d93e0f64e50665160e636; Product pin ad1d8375640129acb7f4e03207170e5159732af0

<!-- Generated from apps/web/src/data/docs. Do not edit this file directly. -->
