# System architecture & ownership

Follow the product hosts, shared Agent runtime, model SDK and local execution layer, with explicit ownership and implementation boundaries.

<a id="layers"></a>

## Four independent repositories

The sibling directory is a development convenience. Each repository has its own Git history, dependency lock, build gates and release identity. Product Cargo dependencies choose immutable SDK revisions; the sibling working trees do not automatically override those dependencies.

| Layer | Owns | Consumer contract |
| --- | --- | --- |
| lingxi-app | UI, CLI/TUI, Bridge, native wrappers, callbacks, signing and product resources | SDK facade, shared client DTOs, resource contracts |
| harness-runtime | Agent execution, sessions, tools, permission, sandbox, extension and lifecycle composition | Host-injected services and platform traits |
| llm-client | Provider codecs, connections, transport, normalized streams and service APIs | Requests, prepared calls and provider capabilities |
| mobile-linux-runtime | Linux execution, PTY, resource verification and platform bindings | Runtime API and explicit resource/policy inputs |

![Product hosts call Harness. Harness calls LLM Client and local execution services. Mobile Linux remains independent of Agent and model SDKs.](../assets/system-layers.svg)

Arrows show consumption, not deployment or automatic local dependency substitution.

<a id="hosts"></a>

## Hosts and composition roots

Electron runs the local Rust Bridge and consumes the private TypeScript client. CLI/TUI uses desktop composition directly. Android and iOS use platform-local Rust FFI and native callbacks. The current apps/web application is the public website and SDK documentation with retained prototype screens; it does not establish a deployed browser Agent service.

- [Product & platform integration](platform-integration.md)
- [Harness lifecycle](harness-lifecycle.md)

<a id="sources"></a>

## Working tree, HEAD and product pin

This handbook describes referenced working-tree files. HEAD identifies the committed base, while the product pin identifies its declared dependency. These can differ. A new file or file whose bytes differ from HEAD has no committed line link; a fingerprint identifies the input bytes but does not make uncommitted code remotely retrievable.

Dependency identity and integration status must be checked separately. Documenting a newer SDK interface does not prove the product is built against it.

<a id="platforms"></a>

## Capabilities and unavailable services

Platform implementations supply filesystem/process/credential/sandbox/device services; the shared Agent owns the workflow. Unsupported capabilities must remain explicit results. Desktop platform code, mobile native execution and hosted model tools have different permission and cancellation owners.

- [Mobile Linux availability and resources](mobile-linux.md)
- [Permissions and sandbox](harness-tools.md)

<a id="related"></a>

## Related independent systems

Computer Use and Local App Market have their own architecture and implementation evidence. Their presence in the parent directory is not a dependency edge or proof that every feature is integrated into this product. Use their current documentation and status reports when assessing those projects.

- [Computer Use repository](https://github.com/lingxi-coder/computer-use)
- [Local App Market repository](https://github.com/lingxi-coder/local-app-market)

## Sources and documentation baseline

[Source repository](https://github.com/lingxi-coder/lingxi-app)

- [lingxi-app/Cargo.toml](https://github.com/lingxi-coder/lingxi-app/blob/cbdc6314301a1bbfeb6a3198c8043b5849144216/Cargo.toml) — Committed source (cbdc6314301a1bbfeb6a3198c8043b5849144216)
- [harness-runtime/crates/runtime/Cargo.toml](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/runtime/Cargo.toml) — Committed source (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/runtime/src/api.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/runtime/src/api.rs) — Committed source (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [llm-client/src/lib.rs](https://github.com/lingxi-coder/llm-client/blob/1f61bec550ffaca5960c353bc29243384d1433f9/src/lib.rs) — Committed source (1f61bec550ffaca5960c353bc29243384d1433f9)
- [mobile-linux-runtime/Cargo.toml](https://github.com/lingxi-coder/mobile-linux-runtime/blob/455b198a945b67bbfff0f9dbdceb1b629fdeb3e5/Cargo.toml) — Committed source (455b198a945b67bbfff0f9dbdceb1b629fdeb3e5)

- lingxi-app: HEAD cbdc6314301a1bbfeb6a3198c8043b5849144216; Referenced input fingerprint sha256:bd3c78f949462a5adbd025ee1dbd941db4f28bfee5404eedd925a6d53897a607
- harness-runtime: HEAD 9ca485d48fd28ce33f31a64bfe6ebf273e814b18; Referenced input fingerprint sha256:e58f0ab535d98df1c86012cc359341b241f0b86fdca92dbbb4e43a847f0de6be; Product pin 9ca485d48fd28ce33f31a64bfe6ebf273e814b18
- llm-client: HEAD 1f61bec550ffaca5960c353bc29243384d1433f9; Referenced input fingerprint sha256:d793df6a7bfc09f0447d0d3dcb714428c2ae05bc593225a79bae76d8d259e98b; Product pin 1f61bec550ffaca5960c353bc29243384d1433f9
- mobile-linux-runtime: HEAD 455b198a945b67bbfff0f9dbdceb1b629fdeb3e5; Referenced input fingerprint sha256:a61556f07637e5ac65fc8fcd57dd3bc8aa43a2e77bcc2ed169840baf75bf4a35; Product pin 455b198a945b67bbfff0f9dbdceb1b629fdeb3e5

<!-- Generated from apps/web/src/data/docs. Do not edit this file directly. -->
