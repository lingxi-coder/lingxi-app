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

- lingxi-app/Cargo.toml — Uncommitted source (9b5ef03769fe8dd518111f9d618b11da7c9589a6)
- [harness-runtime/crates/runtime/Cargo.toml](https://github.com/lingxi-coder/harness-runtime/blob/8787397b13aa2b4006cdc619da1f496053c144e6/crates/runtime/Cargo.toml) — Committed source (8787397b13aa2b4006cdc619da1f496053c144e6)
- [harness-runtime/crates/runtime/src/api.rs](https://github.com/lingxi-coder/harness-runtime/blob/8787397b13aa2b4006cdc619da1f496053c144e6/crates/runtime/src/api.rs) — Committed source (8787397b13aa2b4006cdc619da1f496053c144e6)
- [llm-client/src/lib.rs](https://github.com/lingxi-coder/llm-client/blob/ad1d8375640129acb7f4e03207170e5159732af0/src/lib.rs) — Committed source (ad1d8375640129acb7f4e03207170e5159732af0)
- [mobile-linux-runtime/Cargo.toml](https://github.com/lingxi-coder/mobile-linux-runtime/blob/34fca96e737f0a0ff2d0cc4c91e8150591de9ab6/Cargo.toml) — Committed source (34fca96e737f0a0ff2d0cc4c91e8150591de9ab6)

- lingxi-app: HEAD 9b5ef03769fe8dd518111f9d618b11da7c9589a6; Referenced input fingerprint sha256:d207d61584418c6099e3656372f209acee79cfb832ad563753946aed80131f2a
- harness-runtime: HEAD 8787397b13aa2b4006cdc619da1f496053c144e6; Referenced input fingerprint sha256:5692a0227164a2afb0a9171a174ceb6532861720e2c66101f2dac5cb6c48ea1e; Product pin 8787397b13aa2b4006cdc619da1f496053c144e6
- llm-client: HEAD ad1d8375640129acb7f4e03207170e5159732af0; Referenced input fingerprint sha256:2a8eee19a86d23cf2f502ac223aacfe2b81d93624dcdda1eb692f6f025e9cf4d; Product pin ad1d8375640129acb7f4e03207170e5159732af0
- mobile-linux-runtime: HEAD 224cc6b272e1e8ee4385a03efd34bd79b18fd8ce; Referenced input fingerprint sha256:5dd456cd771483f341bb99d25aff43140c96f893f6de5541c381c2083f162064; Product pin 224cc6b272e1e8ee4385a03efd34bd79b18fd8ce

<!-- Generated from apps/web/src/data/docs. Do not edit this file directly. -->
