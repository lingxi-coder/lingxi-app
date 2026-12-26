# Inline visualization integration

Publish immutable visualization revisions and mount them through one shared authorized service on Electron, Android and iOS.

<a id="host-opt-in"></a>

## Capability and host opt-in

Desktop/mobile compositions opt in with inline_visualization only when the host WebView can render the widgets. The flag registers the Visualization tool and the visualize skill. Publish stores an immutable revision in the current conversation; list returns those revisions and does not create a public URL. CLI and headless leave the flag off, so none of this is advertised. A browser-like rendering surface is an explicit prerequisite.

The runtime shares one store per config-home in the process so the publishing tool and host service serialize writers consistently. Hosts forward scheme requests and shell messages; the shared service owns routing, authorization, document assembly, CSP and state comparison-and-swap.

<a id="revision-storage"></a>

## Immutable revisions and confirmed state

Storage is rooted at <config-home>/visualizations/<root-session-uuid>, with index.json, immutable revisions/<id>/<rev>.html and versioned state/<id>/<rev>.json. Writes use rooted atomic write/sync/rename and are acknowledged only after success. Advisory locking serializes writers across processes.

Confirmed widget state keeps modelContent and privateContent separate. The combined state limit is 16 KiB; session fragment storage is limited to 64 MiB and each visualization ID to 50 revisions. Validation/quota/storage failures return explicit errors before the UI may claim a saved state.

<a id="mount-lifecycle"></a>

## Authorized mount lifecycle

1. Ask VisualizationService to mount a root-session revision with theme, locale and expansion state. It returns a capability token, generation and document URL.
2. Forward the WebView scheme request to the shared service and preserve its status/CSP headers. Do not bypass the service by reading arbitrary fragment files from the UI.
3. Relay state writes with the live mount identity and expected version. A stale mount or conflicting version is rejected; use returned winning state on conflict.
4. Unmount on replacement or session transition. Session deletion and orphan sweep clean storage through the owning runtime rather than arbitrary UI filesystem deletion.

<a id="followup-context"></a>

## Follow-up context is snapshotted at send

A SendPrompt may carry visualization_context {id, revision}. The runtime reads that revision’s confirmed modelContent when the prompt is sent/enqueued and fences it ahead of the typed text. Unknown session/id/revision leaves the original text unchanged. Widget privateContent is not promoted into model context.

### ClientCommand · follow up on revision 2

```json
{
  "type": "send_prompt",
  "text": "Explain the selected option",
  "images": [],
  "visualization_context": {
    "id": "viz-example",
    "revision": 2
  }
}
```

Verification method: API excerpt

Replace the example ID with an ID actually returned by publication. The field does not authorize reading a different conversation’s visualization, and an invented ID simply contributes no follow-up context.

<a id="private-pages"></a>

## Private pages stay on this computer

A private page is a different flag, private_pages. Electron turns it on and registers the Page tool. CLI, headless, and mobile leave it off. The page is stored at <config-home>/pages and opened inside LingXi. There is no public URL.

Publish stores an HTML fragment. The document shell, including the offline content security policy, is applied when the page is served. list returns id, revision, and title for pages on this computer. A reference line places the page in the transcript. The session bridge serves that revision. Nothing is uploaded.

<a id="conversation-cards"></a>

## Bind a Visualize card to cloud records

A personal Visualization preview takes no shared binding. Use synthetic samples in the package. For a shared card, obtain authorized bindings for its audience. Keep credentials and private rows out of the HTML.

When offered, TeamDataset lists up to 20 authorized table summaries per page in this conversation. Pass the returned cursor as after until absent. Use describe with the dataset ID for fields, then query records. The create, insert and patch actions produce proposals. Wait for the decision and confirmed publication before using a new binding. The host selects the approver and handles row revisions for Bot proposals.

Use lingxi.data.read(alias) or subscribe with lingxi.data.watch(alias, onSnapshot). Replace the projected page on refresh, keep drafts separate and unsubscribe on suspension. Remove inaccessible data when permission ends.

Check page.access === "edit" for changes and page.canInsert === true as well for new rows. Only the built-in records card with host-approved fields opens a trusted form with lingxi.data.form("records", { partition: "default" }). For an edit pass record and expectedRevision from the selected reference.

Custom cards must ask users to choose a partition when several are allowed, even if one is default. Stage typed changes with lingxi.data.insert(alias, { changes, partition }) or lingxi.data.patch(alias, { record, expectedRevision, changes }). Only stage after a user gesture. The host owns the single Save action. On conflict, preserve the draft and compare the current row before resubmitting.

- [Table ownership and approvals](datasets.md#team-approval)

<a id="server-pages"></a>

## Public releases and Local App pages

Public builds disable Local App publication and remote launch. A shared Visualize card can still use its authorized cloud binding. A card tied to a Local App action stays read-only while that action is unavailable.

- [Local App availability](local-apps.md)

<a id="visualization-acceptance"></a>

## Cross-platform acceptance

- Tests exercise revision storage, token/generation authorization, stale state rejection, quotas and shared host behavior. Verify theme/locale, collapsed and expanded mounts and follow-up context against copied prompts.
- Electron custom scheme and iOS/Android WebView message routing, touch behavior, accessibility and CSP enforcement still need actual host UI acceptance. A shared Rust test does not prove all three native viewers.

### Shared store and host contracts

```bash
cargo test --locked -p visualization --lib
cargo test --locked -p harness-runtime --features desktop --test inline_visualization
cargo test --locked -p harness-runtime --features desktop,mobile --test visualization_host
```

Verification method: Environment validation

## Sources and documentation baseline

[Source repository](https://github.com/lingxi-coder/harness-runtime)

- [harness-runtime/crates/runtime/src/inline_visualization.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/runtime/src/inline_visualization.rs) — Committed source (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/runtime/src/desktop_visualization.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/runtime/src/desktop_visualization.rs) — Committed source (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/runtime/src/mobile/visualization_host.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/runtime/src/mobile/visualization_host.rs) — Committed source (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/tools/ui/src/inline_visualization.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/tools/ui/src/inline_visualization.rs) — Committed source (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/visualization/src/store.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/visualization/src/store.rs) — Committed source (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/visualization/src/service.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/visualization/src/service.rs) — Committed source (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/visualization/src/document.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/visualization/src/document.rs) — Committed source (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/visualization/src/context.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/visualization/src/context.rs) — Committed source (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/visualization/src/checks.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/visualization/src/checks.rs) — Committed source (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/runtime/tests/inline_visualization.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/runtime/tests/inline_visualization.rs) — Committed source (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/runtime/tests/mobile/visualization_host.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/runtime/tests/mobile/visualization_host.rs) — Committed source (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [lingxi-app/resources/team-visualization/guest.js](https://github.com/lingxi-coder/lingxi-app/blob/cbdc6314301a1bbfeb6a3198c8043b5849144216/resources/team-visualization/guest.js) — Committed source (cbdc6314301a1bbfeb6a3198c8043b5849144216)
- [lingxi-app/packages/teams/VisualizationMessage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/cbdc6314301a1bbfeb6a3198c8043b5849144216/packages/teams/VisualizationMessage.tsx) — Committed source (cbdc6314301a1bbfeb6a3198c8043b5849144216)
- [lingxi-app/apps/firebase/src/conversation-data.mjs](https://github.com/lingxi-coder/lingxi-app/blob/cbdc6314301a1bbfeb6a3198c8043b5849144216/apps/firebase/src/conversation-data.mjs) — Committed source (cbdc6314301a1bbfeb6a3198c8043b5849144216)
- [harness-runtime/crates/visualization/assets/skill/SKILL.md](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/visualization/assets/skill/SKILL.md) — Committed source (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)

- lingxi-app: HEAD cbdc6314301a1bbfeb6a3198c8043b5849144216; Referenced input fingerprint sha256:bd3c78f949462a5adbd025ee1dbd941db4f28bfee5404eedd925a6d53897a607
- harness-runtime: HEAD 9ca485d48fd28ce33f31a64bfe6ebf273e814b18; Referenced input fingerprint sha256:e58f0ab535d98df1c86012cc359341b241f0b86fdca92dbbb4e43a847f0de6be; Product pin 9ca485d48fd28ce33f31a64bfe6ebf273e814b18

<!-- Generated from apps/web/src/data/docs. Do not edit this file directly. -->
