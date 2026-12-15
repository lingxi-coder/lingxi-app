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

Electron runs the local Rust Bridge and consumes the private TypeScript client. CLI/TUI uses desktop composition directly. Android and iOS use platform-local Rust FFI and native callbacks. The web workspace connects to collaboration services and can control sessions on a paired desktop. That computer executes project commands. The public documentation and console preview run separately.

- [Web routes and hosting](web-product.md)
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

- [lingxi-app/Cargo.toml](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/Cargo.toml) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/app/App.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/app/App.tsx) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/pages/RemotePage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/pages/RemotePage.tsx) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/scripts/generate-api-index.py](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/scripts/generate-api-index.py) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [harness-runtime/crates/runtime/Cargo.toml](https://github.com/lingxi-coder/harness-runtime/blob/004a70245f7dc0ecbd60bf5fee252d837f02aaa3/crates/runtime/Cargo.toml) — Committed source (004a70245f7dc0ecbd60bf5fee252d837f02aaa3)
- [harness-runtime/crates/runtime/src/api.rs](https://github.com/lingxi-coder/harness-runtime/blob/004a70245f7dc0ecbd60bf5fee252d837f02aaa3/crates/runtime/src/api.rs) — Committed source (004a70245f7dc0ecbd60bf5fee252d837f02aaa3)
- [llm-client/src/lib.rs](https://github.com/lingxi-coder/llm-client/blob/9e6bf2f9cb5293623746f5bc2dd022cbec5776b5/src/lib.rs) — Committed source (9e6bf2f9cb5293623746f5bc2dd022cbec5776b5)
- [mobile-linux-runtime/Cargo.toml](https://github.com/lingxi-coder/mobile-linux-runtime/blob/e3aa9fae09eabcb49ceec11fb077280cfb3e88b1/Cargo.toml) — Committed source (e3aa9fae09eabcb49ceec11fb077280cfb3e88b1)

- lingxi-app: HEAD ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d; Referenced input fingerprint sha256:ba8fc2376a02120c5ddbdb705eeab6d7b527b5bbccaf76e76150dc7d58aed9d8
- harness-runtime: HEAD 004a70245f7dc0ecbd60bf5fee252d837f02aaa3; Referenced input fingerprint sha256:abf37c4a68c7b2e21eb3172ec5c7522369b8153235a2b6ee36314a9a7eabad5b; Product pin 004a70245f7dc0ecbd60bf5fee252d837f02aaa3
- llm-client: HEAD 9e6bf2f9cb5293623746f5bc2dd022cbec5776b5; Referenced input fingerprint sha256:943abca75dcdd980331889eb85a5c37bb2dfaa53e3d735e297dddc98fd93a523; Product pin 9e6bf2f9cb5293623746f5bc2dd022cbec5776b5
- mobile-linux-runtime: HEAD e3aa9fae09eabcb49ceec11fb077280cfb3e88b1; Referenced input fingerprint sha256:9189201a5576752d7ae338640bb04c2cff45f29fbdce87318940ae7ac4d7c245; Product pin e3aa9fae09eabcb49ceec11fb077280cfb3e88b1

<!-- Generated from apps/web/src/data/docs. Do not edit this file directly. -->
