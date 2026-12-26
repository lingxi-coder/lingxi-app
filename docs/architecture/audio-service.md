# Audio within the media service

Audio is part of the app-scoped media service. `AppMediaHost` composes native
audio/camera adapters, a bounded resource store, the shared route selector and an
injected product connector. Agent tools, native UI and Remote Control use that
same service and native device coordinator. See [Media service](media-service.md)
for connection and lifecycle ownership.

Recognition, speech synthesis and native realtime conversation have independent
provider/model bindings in audio configuration v4. `follow_session` keeps the
session's provider profile and any concrete account scope. An unbound profile
can use an eligible account from its pool. The selected authentication must
support the requested operation before a pool can resolve it. Codex Auth can
open its standalone voice connection. It cannot borrow an OpenAI API key to
synthesize speech, transcribe a file, or answer a recording via Chat Audio.

On Desktop, `automatic` can choose an eligible session provider before a
system service or an installed compatible offline model. A dormant explicit
profile does not affect that choice. A local voice pin stays local. Explicit
choices never retry through another backend after failure. Local capture,
playback and settings previews do not create an Agent engine.

In Agent mode the recognized text joins the active session as a tracked
prompt. The ordinary transcript and tools stay with that session. Read-aloud
only consumes its reply. See the [session voice proposal](session-voice.zh-CN.md)
for the proposed changes to endpoint detection and turn admission.

The shared SDK owns provider capabilities, protocol, transport and audio model
defaults. The product's `audio-provider` crate resolves host credentials and
provides bounded transcription, PCM synthesis and native realtime sessions to
Electron main and mobile FFI. Native device adapters own permissions, audio
resource leases, PCM conversion and actual playback completion. Harness tools
use the same native device service as their product UI. Product hosts map the
saved v4 configuration into the common route selector. For a configured local
route, the native host resolves System/Offline and installed models from one
snapshot. A local-only execution constraint prevents a concurrent settings
change from dispatching that operation to a provider. The common runtime
resolves cloud operations against the exact SDK/profile/account binding and
checks a saved provider voice against the resolved profile and effective model.
Automatic System/Offline voice pins remain local.

Only audio configuration v4 is accepted. Missing or older stored configurations
use fresh v4 defaults; old keys, voice strings and configuration migrations are
not read or executed.

Agent-backed native realtime uses the current Harness `ConversationOrchestrator`,
imports its history and invokes tools through its normal approval and execution
path. Output transcripts enter history only after native playback is acknowledged.
Cancellation and interruption discard output that has not been acknowledged.
A provider needs a verified Agent realtime contract for this route. A standalone
call, including Codex voice, uses the current session identity and audio profile.
For requests known to be independent at admission, the host skips Agent history
conversion entirely. This keeps a past image or a pending tool result from
blocking a call which has no access to either. A failed Agent preparation cannot
start an independent call. Media attachments still require an Agent context.
The device and provider must support the selected interaction mode independently
of their synthesis capabilities.

On Desktop, the composer and a clean settings page share the current audio
snapshot. Completing the runtime handshake refreshes availability. A settings
draft uses its own cancellable preview. A readiness refresh cannot start a
microphone or retry a rejected call. A user gesture is required.

To verify a call, inspect the `realtime_audio` stage events. `session_ready`
indicates a connected session, `capture_started` indicates local input,
`reply_audio` marks the first non-silent output, and `reply_played` requires a
native playback acknowledgement. `closed` confirms teardown. These events
carry no transcript, audio, account identifier or raw transport error. A
successful capability check or system voice preview alone cannot verify a
remote reply.

Capability support and readiness are separate. Unsupported use controls are
hidden; configuration, permission and temporary availability failures remain
recoverable through settings or an actionable operation error. Settings remain
accessible. Availability is per operation, rather than a single audio-enabled flag.

## Dependency ownership

The SDK owns provider audio protocols; Harness owns Agent execution, and the
shared `media-api` crate owns media operation and native port contracts. Product dependencies
use immutable published Git revisions for release builds. Cross-repository
development uses an explicit local Harness patch, validated by
`scripts/lib/runtime_source.py`, until the new Harness revision is published and
the product pins are updated. A local patch does not establish release
provenance.

Unit, contract and native compilation checks do not establish microphone,
speaker, echo cancellation or live provider behavior on a physical device.
