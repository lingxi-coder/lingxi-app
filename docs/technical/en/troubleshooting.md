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

- [lingxi-app/apps/bridge-server/src/server.rs](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/bridge-server/src/server.rs) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/packages/bridge-client/src/client.ts](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/packages/bridge-client/src/client.ts) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [harness-runtime/crates/session/src/jsonl/recovery.rs](https://github.com/lingxi-coder/harness-runtime/blob/004a70245f7dc0ecbd60bf5fee252d837f02aaa3/crates/session/src/jsonl/recovery.rs) — Committed source (004a70245f7dc0ecbd60bf5fee252d837f02aaa3)
- [harness-runtime/crates/runtime/src/api.rs](https://github.com/lingxi-coder/harness-runtime/blob/004a70245f7dc0ecbd60bf5fee252d837f02aaa3/crates/runtime/src/api.rs) — Committed source (004a70245f7dc0ecbd60bf5fee252d837f02aaa3)
- [llm-client/src/client/executor.rs](https://github.com/lingxi-coder/llm-client/blob/9e6bf2f9cb5293623746f5bc2dd022cbec5776b5/src/client/executor.rs) — Committed source (9e6bf2f9cb5293623746f5bc2dd022cbec5776b5)
- [mobile-linux-runtime/crates/mobile-linux-api/src/mobile_linux.rs](https://github.com/lingxi-coder/mobile-linux-runtime/blob/e3aa9fae09eabcb49ceec11fb077280cfb3e88b1/crates/mobile-linux-api/src/mobile_linux.rs) — Committed source (e3aa9fae09eabcb49ceec11fb077280cfb3e88b1)

- lingxi-app: HEAD ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d; Referenced input fingerprint sha256:ba8fc2376a02120c5ddbdb705eeab6d7b527b5bbccaf76e76150dc7d58aed9d8
- harness-runtime: HEAD 004a70245f7dc0ecbd60bf5fee252d837f02aaa3; Referenced input fingerprint sha256:abf37c4a68c7b2e21eb3172ec5c7522369b8153235a2b6ee36314a9a7eabad5b; Product pin 004a70245f7dc0ecbd60bf5fee252d837f02aaa3
- llm-client: HEAD 9e6bf2f9cb5293623746f5bc2dd022cbec5776b5; Referenced input fingerprint sha256:943abca75dcdd980331889eb85a5c37bb2dfaa53e3d735e297dddc98fd93a523; Product pin 9e6bf2f9cb5293623746f5bc2dd022cbec5776b5
- mobile-linux-runtime: HEAD e3aa9fae09eabcb49ceec11fb077280cfb3e88b1; Referenced input fingerprint sha256:9189201a5576752d7ae338640bb04c2cff45f29fbdce87318940ae7ac4d7c245; Product pin e3aa9fae09eabcb49ceec11fb077280cfb3e88b1

<!-- Generated from apps/web/src/data/docs. Do not edit this file directly. -->
