# Choose an Agent integration

Map familiar Agent SDK concepts to LingXi’s actual Rust runtime, model client and product protocol, then choose the smallest useful integration.

<a id="pick-the-layer"></a>

## Start with the operation you need

A direct model request does not execute tool calls on your filesystem. Harness adds the agent loop through its host composition. Its public facade gives access to an existing session; it is not a process launcher or a hosted service.

| Your application needs | Use | What you provide |
| --- | --- | --- |
| Call a model or consume model deltas | LLM Client | Provider configuration, request, credential and response handling. |
| Run a tool-using agent in a Rust host | Harness Runtime | An assembled runtime, output destination, permission gate and lifecycle owner. |
| Build a UI for an existing LingXi host | ClientCommand / ClientEvent and product Bridge | Authenticated transport, command dispatch, event rendering and interactive replies. |
| Run commands or a PTY on Android/iOS | Mobile Linux Runtime | Verified resources, platform paths and process ownership. |

<a id="concept-map"></a>

## Translate concepts before translating code

| Familiar concept | LingXi integration point | Migration decision |
| --- | --- | --- |
| Run an agent query | SessionHandle::run(RunInput, CancellationToken) | Supply an assembled session; keep the terminal Result separate from streamed output. |
| Iterate assistant/tool messages | OutputStream or AdapterOutputStream → ClientEventSink | Install output during composition, before the first run. |
| Resume/fork a conversation | ResumeSession; ForkSession on MobileHost | Resume confirms a mounted session. MobileHost fork confirms branch creation; mount the returned branch before sending work to it. Desktop Bridge does not currently route ForkSession. |
| Approve a tool call | PermissionGate; AdapterPermissionGate for protocol hosts | Route the real user decision to its request owner using request_id. |
| Tools, skills, hooks and MCP | Host-owned registries and their lifecycle | Verify activation and dependencies in the composition you ship. |

This is a workflow map for LingXi’s Rust API. Option objects, imports, and authentication from another language binding do not replace these Rust types.

<a id="host-contract"></a>

## Write down the host contract first

1. Choose desktop, mobile or injected SessionService/LifecycleService implementations; confirm required features and native resources.
2. Define where text, tools, questions, permissions and terminal outcomes go. Related adapters should share the same connection/session owner.
3. Set working directory, tool scope, provider/model and credential ownership before admitting work.
4. Cancel a turn and await cleanup separately from draining the host when the application exits.

- [Harness consumer manifest](harness.md#installation)
- [First turn recipe](agent-first-turn.md)
- [Model-only quickstart](llm-client.md#first-request)

<a id="migrate-one-slice"></a>

## Migrate one complete interaction

- Start with a text-only turn including normal completion and failure. Then add streaming presentation and one approval-gated tool.
- Port option intent, not names. Model choice, tool allowlists and session continuation must reach their owning host services rather than invented RunInput fields.
- Verify images, tool results, cancelled approvals, follow-up context and shutdown on the target host before expanding the migration.

<a id="use-the-reference"></a>

## Read recipes and signatures together

Recipes describe a complete interaction; Harness chapters describe API signatures; the declaration index locates implementation. Compiler-generated Rustdoc resolves methods, feature gates and trait bounds for the built profile. A raw declaration search does not resolve those conditions.

- [Harness API chapters](harness.md)
- [API declarations and Rustdoc](api-reference.md)

## Sources and documentation baseline

[Source repository](https://github.com/lingxi-coder/harness-runtime)

- [harness-runtime/crates/runtime/src/api.rs](https://github.com/lingxi-coder/harness-runtime/blob/eadd0f8641f14b9087b0f521a766d0dc97f01795/crates/runtime/src/api.rs) — Committed source (eadd0f8641f14b9087b0f521a766d0dc97f01795)
- [harness-runtime/crates/runtime/src/lib.rs](https://github.com/lingxi-coder/harness-runtime/blob/eadd0f8641f14b9087b0f521a766d0dc97f01795/crates/runtime/src/lib.rs) — Committed source (eadd0f8641f14b9087b0f521a766d0dc97f01795)
- [harness-runtime/crates/runtime/src/desktop/sdk.rs](https://github.com/lingxi-coder/harness-runtime/blob/eadd0f8641f14b9087b0f521a766d0dc97f01795/crates/runtime/src/desktop/sdk.rs) — Committed source (eadd0f8641f14b9087b0f521a766d0dc97f01795)
- [harness-runtime/crates/runtime/src/mobile/host.rs](https://github.com/lingxi-coder/harness-runtime/blob/eadd0f8641f14b9087b0f521a766d0dc97f01795/crates/runtime/src/mobile/host.rs) — Committed source (eadd0f8641f14b9087b0f521a766d0dc97f01795)
- [harness-runtime/crates/client/src/lib.rs](https://github.com/lingxi-coder/harness-runtime/blob/eadd0f8641f14b9087b0f521a766d0dc97f01795/crates/client/src/lib.rs) — Committed source (eadd0f8641f14b9087b0f521a766d0dc97f01795)
- [harness-runtime/crates/client/src/protocol/commands.rs](https://github.com/lingxi-coder/harness-runtime/blob/eadd0f8641f14b9087b0f521a766d0dc97f01795/crates/client/src/protocol/commands.rs) — Committed source (eadd0f8641f14b9087b0f521a766d0dc97f01795)
- [llm-client/src/lib.rs](https://github.com/lingxi-coder/llm-client/blob/1f61bec550ffaca5960c353bc29243384d1433f9/src/lib.rs) — Committed source (1f61bec550ffaca5960c353bc29243384d1433f9)
- [lingxi-app/packages/bridge-client/src/client.ts](https://github.com/lingxi-coder/lingxi-app/blob/0b0a42797dca6f4669b8fc0568575be158e1cd29/packages/bridge-client/src/client.ts) — Committed source (0b0a42797dca6f4669b8fc0568575be158e1cd29)
- [lingxi-app/apps/bridge-server/src/server.rs](https://github.com/lingxi-coder/lingxi-app/blob/0b0a42797dca6f4669b8fc0568575be158e1cd29/apps/bridge-server/src/server.rs) — Committed source (0b0a42797dca6f4669b8fc0568575be158e1cd29)
- [lingxi-app/apps/bridge-server/src/router.rs](https://github.com/lingxi-coder/lingxi-app/blob/0b0a42797dca6f4669b8fc0568575be158e1cd29/apps/bridge-server/src/router.rs) — Committed source (0b0a42797dca6f4669b8fc0568575be158e1cd29)

- lingxi-app: HEAD 0b0a42797dca6f4669b8fc0568575be158e1cd29; Referenced input fingerprint sha256:9022dfa702e7e346387aab6c622f0480d7a81f88ba0cbe679c2a21a9bf40d5b1
- harness-runtime: HEAD eadd0f8641f14b9087b0f521a766d0dc97f01795; Referenced input fingerprint sha256:bfecfbb42d2d2d239e6534931af1a9e0079f14f682d98794f778f9ca7fe6c932; Product pin eadd0f8641f14b9087b0f521a766d0dc97f01795
- llm-client: HEAD 1f61bec550ffaca5960c353bc29243384d1433f9; Referenced input fingerprint sha256:d793df6a7bfc09f0447d0d3dcb714428c2ae05bc593225a79bae76d8d259e98b; Product pin 1f61bec550ffaca5960c353bc29243384d1433f9

<!-- Generated from apps/web/src/data/docs. Do not edit this file directly. -->
