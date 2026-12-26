# Diagnostics and operational recovery

Trace faults to the owning layer, recover sessions and runtime resources, and collect useful evidence without leaking credentials.

<a id="triage"></a>

## Locate the failing owner

| Symptom | Inspect first | Recovery boundary |
| --- | --- | --- |
| Client cannot connect | Bridge process, discovery/handshake and SDK versions | Do not infer model failure before transport is connected |
| Model request rejected | Actual connection/profile, capability, authentication and typed error | Host refresh/retry policy; preserve attempt metadata |
| Tool remains waiting | Permission/interactive request owner, cancellation and task ID | Resume/cancel the owned request; do not duplicate execution |
| Native guest execution unavailable | Platform/backend, resource integrity and explicit runtime policy | Repair declared resources; simulator does not become device backend |
| Docs freshness check fails | Referenced source changes and product pins | Review content, then regenerate; do not hand-edit generated output |

<a id="sessions"></a>

## Session and shutdown recovery

Stop admitting new work before shutdown; cancel or await owned turns, and preserve the runtime owner while durable writes finish. ShutdownReport.complete determines whether cleanup has finished. Resume from persisted identity and structured history rather than matching rendered message text.

- [Lifecycle and shutdown](harness-lifecycle.md)
- [Sessions and recovery](harness-sessions.md)

<a id="resources"></a>

## Execution resources and bindings

Check rootfs/native assets against their declared manifest/checksum and target ABI before repair. Rebuild native bindings when DTO/signature versions differ. Preserve unrelated user sessions and credentials; a source rebuild is not a reason to erase them.

- [Resource policy and authorization](mobile-authorization.md)

<a id="evidence"></a>

## Useful diagnostic evidence

- Record repository/SDK pins, platform, feature set, session/request identity and the terminal outcome.
- Keep typed error category and sanitized attempt metadata. Never paste provider keys, credential files, signed account tokens or local secrets into reports.
- Describe what was actually run and where the evidence stops. A UI timeout, sandbox restriction or simulator limitation needs a precise reproduction boundary.

<a id="verify"></a>

## After recovery

1. Confirm the intended source and runtime identity are active.
2. Run the smallest relevant transport, lifecycle, model or resource check.
3. Verify persistence and clean terminal completion for the affected session.
4. Record remaining live-provider or device acceptance separately.

## Sources and documentation baseline

[Source repository](https://github.com/lingxi-coder/lingxi-app)

- [lingxi-app/apps/bridge-server/src/server.rs](https://github.com/lingxi-coder/lingxi-app/blob/0b0a42797dca6f4669b8fc0568575be158e1cd29/apps/bridge-server/src/server.rs) — Committed source (0b0a42797dca6f4669b8fc0568575be158e1cd29)
- [lingxi-app/packages/bridge-client/src/client.ts](https://github.com/lingxi-coder/lingxi-app/blob/0b0a42797dca6f4669b8fc0568575be158e1cd29/packages/bridge-client/src/client.ts) — Committed source (0b0a42797dca6f4669b8fc0568575be158e1cd29)
- [harness-runtime/crates/session/src/jsonl/recovery.rs](https://github.com/lingxi-coder/harness-runtime/blob/eadd0f8641f14b9087b0f521a766d0dc97f01795/crates/session/src/jsonl/recovery.rs) — Committed source (eadd0f8641f14b9087b0f521a766d0dc97f01795)
- [harness-runtime/crates/runtime/src/api.rs](https://github.com/lingxi-coder/harness-runtime/blob/eadd0f8641f14b9087b0f521a766d0dc97f01795/crates/runtime/src/api.rs) — Committed source (eadd0f8641f14b9087b0f521a766d0dc97f01795)
- [llm-client/src/client/executor.rs](https://github.com/lingxi-coder/llm-client/blob/1f61bec550ffaca5960c353bc29243384d1433f9/src/client/executor.rs) — Committed source (1f61bec550ffaca5960c353bc29243384d1433f9)
- [mobile-linux-runtime/crates/mobile-linux-api/src/mobile_linux.rs](https://github.com/lingxi-coder/mobile-linux-runtime/blob/455b198a945b67bbfff0f9dbdceb1b629fdeb3e5/crates/mobile-linux-api/src/mobile_linux.rs) — Committed source (455b198a945b67bbfff0f9dbdceb1b629fdeb3e5)

- lingxi-app: HEAD 0b0a42797dca6f4669b8fc0568575be158e1cd29; Referenced input fingerprint sha256:9022dfa702e7e346387aab6c622f0480d7a81f88ba0cbe679c2a21a9bf40d5b1
- harness-runtime: HEAD eadd0f8641f14b9087b0f521a766d0dc97f01795; Referenced input fingerprint sha256:bfecfbb42d2d2d239e6534931af1a9e0079f14f682d98794f778f9ca7fe6c932; Product pin eadd0f8641f14b9087b0f521a766d0dc97f01795
- llm-client: HEAD 1f61bec550ffaca5960c353bc29243384d1433f9; Referenced input fingerprint sha256:d793df6a7bfc09f0447d0d3dcb714428c2ae05bc593225a79bae76d8d259e98b; Product pin 1f61bec550ffaca5960c353bc29243384d1433f9
- mobile-linux-runtime: HEAD 455b198a945b67bbfff0f9dbdceb1b629fdeb3e5; Referenced input fingerprint sha256:a61556f07637e5ac65fc8fcd57dd3bc8aa43a2e77bcc2ed169840baf75bf4a35; Product pin 455b198a945b67bbfff0f9dbdceb1b629fdeb3e5

<!-- Generated from apps/web/src/data/docs. Do not edit this file directly. -->
