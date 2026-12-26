/**
 * LingXi bridge wire-protocol types. The command/event envelopes and selected
 * DTOs are generated from Rust; nested DTOs below are hand-maintained mirrors.
 *
 * Mirrored from:
 *  - `crates/client/src/protocol/commands.rs`   → {@link ClientCommand} + payload DTOs
 *  - `crates/client/src/protocol/events.rs`     → {@link ClientEvent} + cost/outcome DTOs
 *  - `crates/client/src/protocol/message.rs`    → {@link MessageDto} / {@link MessageBlockDto}
 *  - `crates/client/src/protocol/permission.rs` → {@link PermissionRequest} + response DTOs
 *  - `crates/client/src/protocol/listings.rs`   → the screen-listing row/payload DTOs
 *  - `crates/client/src/protocol/error.rs`      → {@link ClientError}
 *  - `crates/client/src/protocol/version.rs`    → {@link CLIENT_PROTOCOL_VERSION}
 *  - `bridge/src/wire.rs`                → {@link Frame}, {@link ClientHello},
 *                                          {@link ServerHello}, {@link Capabilities},
 *                                          {@link BRIDGE_PROTOCOL_VERSION}
 *
 * Serde conventions encoded here (governing decision §0.1):
 *  - enums are INTERNALLY tagged on a `type` field, `snake_case` variant names;
 *  - the {@link Frame} envelope is ADJACENTLY tagged (`type` + `payload`);
 *  - optional fields are `skip_serializing_if = "Option::is_none"` on the Rust
 *    side, so they may be absent on the wire — modeled as `field?: T`.
 *
 * Tool payloads cross the wire as JSON **Strings** (`input_json`/`result_json`/
 * `tool_input_json`), never as parsed objects (decision §0.4); they are kept as
 * `string` here.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Version constants (bridge/src/wire.rs, crates/client/src/protocol/version.rs)
// ─────────────────────────────────────────────────────────────────────────────

import type { MediaSessionModeDto } from './mediaProtocol.js';
import type { ClientEvent } from './protocol.generated.js';

export type { ClientCommand, ClientEvent, TaskRowDto } from './protocol.generated.js';
export * from './sessionUsage.js';

export {
  MAX_MEDIA_AUDIO_SETTINGS_JSON_BYTES,
  MAX_MEDIA_DEVICE_FRAME_BYTES,
  MAX_MEDIA_DEVICE_WIRE_BYTES,
  MAX_REMOTE_MEDIA_SDP_BYTES,
  validateMediaConnectionRequest,
  validateMediaConnectionResponse,
  validateMediaControlRequest,
  validateMediaControlResponse,
  validateMediaDeviceResponse,
  validateMediaServiceRequest,
} from './mediaProtocol.js';

export type {
  MediaAssetDto, MediaCapabilitiesDto, MediaCaptureOptionsDto,
  MediaConnectionRequestDto, MediaConnectionResponseDto, MediaContentDto,
  MediaControlActionDto, MediaControlRequestDto, MediaControlResponseDto,
  MediaDeviceAudioControlRequestDto, MediaDeviceAudioWriteRequestDto,
  MediaDeviceOpenRequestDto, MediaDeviceRequestDto, MediaDeviceRequestEnvelopeDto,
  MediaDeviceResponseDto, MediaDeviceResultDto, MediaDeviceUpdateRequestDto,
  MediaDeviceVideoWriteRequestDto, MediaErrorDto, MediaErrorKindDto,
  MediaEventBatchDto, MediaEventDto, MediaEventKindDto, MediaFrameDto,
  MediaFramePayloadDto, MediaInitiatorDto, MediaKindDto, MediaMetadataDto,
  MediaOperationDto, MediaOperationIdDto, MediaOperationKindDto,
  MediaOperationReadinessDto, MediaOwnerDto, MediaPcmFrameDto,
  MediaReadinessStateDto, MediaRecordOptionsDto, MediaRenderReceiptDto,
  MediaResourceRefDto, MediaResourceStateDto, MediaResourceStatusDto,
  MediaResultDto, MediaServiceActionDto, MediaServiceRequestDto,
  MediaServiceResponseDto, MediaServiceResultDto, MediaSessionDescriptionDto,
  MediaSessionDescriptionTypeDto, MediaSessionIntentDto, MediaSessionModeDto,
  MediaSessionRefDto, MediaSessionRequestDto, MediaSessionStateDto,
  MediaSessionStatusDto, MediaSessionUpdateDto, MediaSourceDto,
  MediaSourceKindDto, MediaSourceRefDto, MediaSourceUsageDto,
  MediaTranscriptionInputDto, MediaVideoFrameDto,
} from './mediaProtocol.js';

/** Bridge wire-envelope (framing/handshake) version this SDK speaks. */
export const BRIDGE_PROTOCOL_VERSION = '0.2.0';

/** `client-protocol` DTO contract version this SDK speaks. */
export const CLIENT_PROTOCOL_VERSION = '34.0.0';

/**
 * The largest single WebSocket frame the engine will read
 * (`MAX_INBOUND_FRAME_BYTES` in `bridge/src/mcp_endpoint.rs`).
 *
 * This is a HARD ceiling, not a validation bound: a `ClientCommand` is sent as
 * one unfragmented text frame ({@link BridgeClient} does `ws.send(JSON.stringify(frame))`,
 * and `ws` does not fragment), and a frame over this limit is not a rejected
 * command — tungstenite yields `Err(Capacity(MessageTooLong))`, `run_frame_pump`
 * breaks, and `BridgeConnection::close_connection` aborts the turn and drains
 * every broker. The user loses the whole session rather than the one operation.
 *
 * So every payload bound a client applies has to be derived from THIS number
 * rather than chosen next to it — `apps/electron/src/shared/audioResponse.ts`
 * derives its base64 bound here, and `audio-engine-bounds.test.ts` pins this
 * constant against the engine's own source so the two cannot drift apart
 * silently. A bound that merely looks generous is how a 24 MiB audio limit came
 * to sit above a 16 MiB transport.
 */
export const MAX_BRIDGE_FRAME_BYTES = 16 * 1024 * 1024;

// ─────────────────────────────────────────────────────────────────────────────
// commands.rs
// ─────────────────────────────────────────────────────────────────────────────

/** Prompt-input mode for {@link SendPrompt} (commands.rs `PromptModeDto`). */
export type PromptModeDto =
  | { type: 'normal' }
  | { type: 'bash' }
  | { type: 'memory' }
  | { type: 'plan' };

/** Inline image attachment for {@link SendPrompt} or RunSlashCommand (commands.rs ImageRefDto). */
export interface ImageRefDto {
  media_type: string;
  base64: string;
}

/** One declared answer choice for an interactive questionnaire. */
export interface AskOptionDto {
  label: string;
  description: string;
  preview?: string;
}

/** One question in an interactive `AskUserQuestion` request. */
export interface AskQuestionDto {
  question: string;
  header: string;
  options: AskOptionDto[];
  multi_select: boolean;
}

/** A connection-scoped interactive questionnaire emitted by the engine. */
export interface AskUserQuestionRequestDto {
  request_id: number;
  questions: AskQuestionDto[];
  timeout_secs?: number;
  /** Output-only engine hint for Goal confirmations that outlive a foreground turn. */
  sessionOwned?: boolean;
}

/** Reply for {@link RunSlashCommand} (commands.rs `CommandResultDto`). */
export interface CommandResultDto {
  display: string;
  injected?: string;
}

/** Which screen listing to (re)pull (commands.rs `ListingKindDto`). */
export type ListingKindDto =
  | { type: 'sessions' }
  | { type: 'models' }
  | { type: 'mcp' }
  | { type: 'skills' }
  | { type: 'hooks' }
  | { type: 'agents' }
  | { type: 'slash_commands' }
  | { type: 'memory' }
  | { type: 'status' }
  | { type: 'settings' }
  | { type: 'doctor' }
  | { type: 'tasks' };

/**
 * A settings tier the user can WRITE to, as named on the wire (commands.rs
 * `WritableScopeDto`). Deliberately narrower than the engine's full `Scope`
 * (which also has `defaults`/`cli`/`managed`/`env`, and for MCP
 * `dynamic`/`enterprise`): those tiers cannot be user-written, so they are
 * omitted rather than accepted and rejected at runtime.
 *
 * This was two identical types — one for settings destinations, one for MCP
 * scopes — merged in protocol 16.0.0. A bare wire string.
 */
export type WritableScopeDto = 'user' | 'project' | 'local';

/**
 * The behavior bucket a permission rule belongs to
 * (`permissions.{allow,deny,ask}`), as named on the wire (commands.rs
 * `PermissionBehaviorDto`). A bare wire string.
 */
export type PermissionBehaviorDto = 'allow' | 'deny' | 'ask';

/**
 * Device AudioService operation identity. IDs are unique UUIDs, while the two
 * monotonic counters prevent stale callbacks from changing a newer lease.
 */
export interface AudioOperationIdDto {
  id: string;
  generation: number;
  service_epoch: number;
}

/** Trusted host context; model arguments never supply this identity. */
export type AudioOwnerDto =
  | { type: 'session'; session_id: string }
  | { type: 'ui'; instance_id: string }
  | { type: 'system'; instance_id: string }
  | { type: 'attached'; attachment_host_id: string; attachment_generation: number; logical_kind: 'session' | 'ui' | 'system'; logical_owner_id: string };

export interface AudioInitiatorDto {
  agent_id?: string;
  tool_use_id?: string;
  request_id?: string;
}

/** Host-owned local route constraint passed to the native adapter. */
export type AudioOperationRoutePolicyDto = 'host_configured_local_only';

/** A single immutable audio intent and its host-owned operation context. */
export interface AudioOperationRequestDto {
  identity: AudioOperationIdDto;
  owner: AudioOwnerDto;
  initiator?: AudioInitiatorDto;
  timeout_budget_ms?: number;
  route_policy?: AudioOperationRoutePolicyDto;
  max_payload_bytes: number;
  operation: AudioOperationDto;
}

/** Operation variants shared by engine requests and device-local services. */
export type AudioOperationDto =
  | { type: 'capture'; sample_rate_hz: number; format: string }
  | { type: 'play'; pcm_base64: string; sample_rate_hz: number }
  | { type: 'start_recording'; sample_rate_hz: number; format: string }
  | { type: 'stop_recording'; handle: string }
  | { type: 'listen'; language?: string }
  | { type: 'synthesize'; text: string; language?: string; rate?: number; voice?: string }
  | { type: 'speak'; text: string; language?: string; rate?: number; voice?: string }
  | { type: 'status'; handle?: string }
  | { type: 'end_owner' };

export type AudioErrorKindDto =
  | 'permission_denied' | 'busy' | 'cancelled' | 'timeout' | 'no_speech' | 'not_recording'
  | 'unavailable' | 'unsupported' | 'model_missing' | 'voice_missing' | 'invalid_request'
  | 'synthesis_failed' | 'native_failure' | 'media_too_large';

export interface AudioErrorDto {
  kind: AudioErrorKindDto;
  message: string;
}

export interface AudioStatusDto {
  recording: boolean;
  playing: boolean;
}

/** A failed_without_resource result proves only this request owns no native resource or in-flight callback. */
export type AudioOperationResultDto =
  | { type: 'recording_started'; handle: string }
  | { type: 'recording'; audio_base64: string; mime_type: string }
  | { type: 'transcript'; text: string; language?: string; confidence?: number }
  | { type: 'synthesized'; pcm_base64: string; sample_rate_hz: number }
  | { type: 'playback_completed'; duration_ms: number }
  | { type: 'status'; status: AudioStatusDto }
  | { type: 'owner_ended' }
  | { type: 'failed'; error: AudioErrorDto }
  | { type: 'failed_without_resource'; error: AudioErrorDto };

export type AudioOperationKindDto = 'record' | 'listen' | 'synthesize' | 'speak';

export type AudioReadinessStateDto = 'ready' | 'needs_permission' | 'busy' | 'missing_model' | 'unavailable';

export interface AudioOperationReadinessDto {
  operation: AudioOperationKindDto;
  state: AudioReadinessStateDto;
}

export interface AudioCapabilitySnapshotDto {
  service_epoch: number;
  support_revision: number;
  supported_operations: AudioOperationKindDto[];
  readiness: AudioOperationReadinessDto[];
  max_payload_bytes: number;
}

/**
 * Scheduled run DTOs carried by the generated command and event envelopes.
 */
export interface CronRunDto {
  ownerPid?: number;
  claimGeneration?: number;
  manualOccurrenceAt?: number;
  id: string;
  taskId: string;
  scheduledAt: number;
  startedAt?: number;
  finishedAt?: number;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
  model: string;
  reasoning: ReasoningSelectionDto;
  sessionId?: string;
  sessionTranscriptPath?: string;
  sessionMode?: string;
  sessionScopeKey?: string;
  summary?: string;
  error?: string;
}
export interface CronAutomationDto {
  name?: string;
  version: number;
  status: 'active' | 'paused' | 'completed';
  statusReason?: string;
  model: string;
  reasoning: ReasoningSelectionDto;
  runMode: 'new_session' | 'selected_session' | 'task_session';
  sessionMode?: string;
  sessionScopeKey?: string;
  targetSessionId?: string;
  targetSessionTranscriptPath?: string;
  targetSessionMode?: string;
  targetSessionScopeKey?: string;
  ownedSessionId?: string;
  ownedSessionTranscriptPath?: string;
  ownedSessionMode?: string;
  ownedSessionScopeKey?: string;
  notificationPolicy: 'all' | 'failed' | 'none';
  runs?: CronRunDto[];
}

export interface CronRequestDto {
  action: 'list' | 'create' | 'update' | 'delete' | 'pause' | 'resume' | 'complete' | 'history' | 'prune_history';
  automation?: CronAutomationDto;
  id?: string;
  cron?: string;
  prompt?: string;
  recurring?: boolean;
  durable?: boolean;
  no_expiry?: boolean;
  expires_at?: number;
}

export interface CronJobDto {
  next_run_at?: number;
  automation?: CronAutomationDto;
  expires_at?: number;
  session_id?: string;
  id: string;
  cron: string;
  prompt: string;
  recurring: boolean;
  durable: boolean;
  permanent: boolean;
  created_at: number;
  last_fired_at?: number;
}

/** JSON value carried by the isolated Mod UI protocol boundary. */
export type UiJsonValue = null | boolean | number | string | UiJsonValue[] | { [key: string]: UiJsonValue };

export type NativeUiComponent =
  | 'AskUserQuestion'
  | 'UserMessage'
  | 'AssistantMessage'
  | 'ToolUse'
  | 'ToolResult'
  | 'ToolGroup'
  | 'ToolProgress'
  | 'CommandOutput'
  | 'Spinner'
  | 'TurnDuration'
  | 'InfoNotice'
  | 'SessionMode'
  | 'PromptHint'
  | 'AbovePrompt'
  | 'Pane';

export interface NativeUiViewportDto {
  columns: number;
  rows: number;
  isFullscreen?: boolean;
}

export interface NativeUiOnScreenDto {
  first: number;
  last: number;
  of: number;
}

export interface NativeUiKeyedRegionDto {
  plugin: string;
  key: string;
  top: number;
  bottom: number;
}

export interface NativeUiBenchRequestDto {
  seq: number;
  t0: number;
}

export interface NativeUiClientAddressDto {
  plugin: string;
  component: NativeUiComponent;
  instance_id: string;
  client: string;
  module: string;
}

export type NativeUiClientPressEventDto =
  | { type: 'press' }
  | { type: 'input'; kind: 'change' | 'submit'; value: string }
  | { type: 'select'; value: string };

export type NativeUiSurfaceDto = 'desktop' | 'mobile' | 'vscode';

/** Native parent-surface controls. These are distinct from Client `ui_client_press`. */
export type NativeUiParentControlRequest =
  | {
      subtype: 'ui_press';
      plugin: string;
      handle: number;
      key?: string;
      surface?: NativeUiSurfaceDto;
      href?: string;
      client_id?: string;
    }
  | {
      subtype: 'ui_input';
      plugin: string;
      handle: number;
      kind: 'change' | 'submit';
      value: string;
      key?: string;
      component?: NativeUiComponent;
      instance_id?: string;
      surface?: NativeUiSurfaceDto;
      client_id?: string;
    }
  | {
      subtype: 'ui_select';
      plugin: string;
      handle: number;
      value: string;
      key?: string;
      component?: NativeUiComponent;
      instance_id?: string;
      surface?: NativeUiSurfaceDto;
      client_id?: string;
    };

/** Native `ui_*` payloads. The transport wraps these JSON bodies in strings. */
export type NativeUiControlRequest =
  | {
      subtype: 'ui_render';
      surface: 'desktop' | 'mobile' | 'vscode';
      component: NativeUiComponent;
      instance_id: string;
      props: Record<string, UiJsonValue>;
      client_id?: string;
      viewport?: NativeUiViewportDto;
      on_screen?: NativeUiOnScreenDto | null;
      content_rows?: number;
      keyed?: NativeUiKeyedRegionDto[];
      bench?: NativeUiBenchRequestDto;
    }
  | { subtype: 'ui_client_module'; plugin: string }
  | (NativeUiClientAddressDto & {
      subtype: 'ui_client_press';
      element: string;
      event: NativeUiClientPressEventDto;
    })
  | (NativeUiClientAddressDto & { subtype: 'ui_message'; data: UiJsonValue })
  | (NativeUiClientAddressDto & {
      subtype: 'ui_client_fault';
      phase: 'load' | 'render' | 'run';
      reason: string;
    })
  | NativeUiParentControlRequest;

export interface NativeUiRenderResponseDto {
  tree: UiJsonValue;
  props: Record<string, UiJsonValue>;
  rewritten: boolean;
  hooked: boolean;
  client_modules?: Record<string, string>;
  bench?: Record<string, UiJsonValue>;
}

export interface NativeUiClientModuleResponseDto {
  plugin: string;
  hash: string;
  modules: Array<{ module: string; entry: string; component: string }>;
  runtime: string;
  limits: { nodes: number; depth: number; chars: number; values: number; dataDepth: number };
  files: Array<{ key: string; source: string }>;
}

export interface NativeUiClientPressResponseDto {
  handled: boolean;
  reached?: NativeUiClientPressReachedDto;
}

export interface NativeUiParentPressResponseDto {
  handled: boolean;
  element?: string;
}

export interface NativeUiParentInputResponseDto {
  handled: boolean;
  element?: string;
  value?: string;
}

export interface NativeUiParentSelectResponseDto {
  handled: boolean;
  element?: string;
  value?: string;
}

export interface NativeUiClientPressReachedDto {
  element: string;
  value?: string;
}

export interface NativeUiMessageResponseDto {
  handled: boolean;
  props?: UiJsonValue;
}

export interface NativeUiClientFaultResponseDto {
  handled: boolean;
}

export type NativeUiControlResponse =
  | NativeUiRenderResponseDto
  | NativeUiClientModuleResponseDto
  | NativeUiClientPressResponseDto
  | NativeUiParentPressResponseDto
  | NativeUiParentInputResponseDto
  | NativeUiParentSelectResponseDto
  | NativeUiMessageResponseDto
  | NativeUiClientFaultResponseDto
  | null;

export type NativeUiControlResponseFor<T extends NativeUiControlRequest> = T extends { subtype: 'ui_render' }
  ? NativeUiRenderResponseDto
  : T extends { subtype: 'ui_client_module' }
    ? NativeUiClientModuleResponseDto | null
    : T extends { subtype: 'ui_client_press' }
      ? NativeUiClientPressResponseDto
      : T extends { subtype: 'ui_press' }
        ? NativeUiParentPressResponseDto
        : T extends { subtype: 'ui_input' }
          ? NativeUiParentInputResponseDto
          : T extends { subtype: 'ui_select' }
            ? NativeUiParentSelectResponseDto
      : T extends { subtype: 'ui_message' }
        ? NativeUiMessageResponseDto
        : NativeUiClientFaultResponseDto;

/** Local Harness VM operation request; source code is never part of this DTO. */
export type UiClientOperation =
  | {
      type: 'mount'; surface: 'desktop'; component: NativeUiComponent; instance_id: string;
      plugin: string; client: string; module: string; render_revision: number; columns: number; rows: number;
    }
  | { type: 'render'; runtimeId: string; render_revision: number }
  | { type: 'unmount'; runtimeId: string; render_revision: number }
  | { type: 'setProps'; runtimeId: string; render_revision: number; props: Record<string, UiJsonValue> }
  | { type: 'resize'; runtimeId: string; render_revision: number; columns: number; rows: number }
  | { type: 'pointer'; runtimeId: string; render_revision: number; event: UiJsonValue }
  | { type: 'key'; runtimeId: string; render_revision: number; event: UiJsonValue }
  | { type: 'runHeld'; runtimeId: string; render_revision: number; event?: UiJsonValue; handle: number }
  | {
      type: 'draw_commit'; surface: 'desktop'; component: NativeUiComponent; instance_id: string;
      render_revision: number; clients: Array<{ plugin: string; key: string; module: string }>;
    }
  | { type: 'draw_unmount'; surface: 'desktop'; component: NativeUiComponent; instance_id: string; render_revision: number };

export interface UiClientFrameDto {
  runtimeId: string;
  renderRevision: number;
  /** Host-local per-runtime ordering for RPC and asynchronous frames. */
  frameSequence: number;
  tree: UiJsonValue;
  hasPointerListener: boolean;
  hasKeyListener: boolean;
}

/** Worker-side failure published asynchronously without a successful tree frame. */
export interface UiClientWorkerFaultSnapshotDto {
  renderRevision: number;
  fault: UiClientWorkerFaultResponseDto['fault'];
}

/** Successful asynchronous worker frame; identity is supplied by the Host. */
export interface UiClientFrameEventSnapshotDto {
  renderRevision: number;
  /** Host-local per-runtime ordering for RPC and asynchronous frames. */
  frameSequence: number;
  tree: UiJsonValue;
  hasPointerListener: boolean;
  hasKeyListener: boolean;
  parent: {
    surface: 'desktop';
    component: NativeUiComponent;
    instance_id: string;
  };
  client: {
    plugin: string;
    key: string;
    module: string;
  };
}

export type UiClientFrameEventPayloadDto = UiClientFrameEventSnapshotDto | UiClientWorkerFaultSnapshotDto;

export interface UiClientHandledOperationResponseDto {
  handled: boolean;
  renderRevision: number;
}

/** A frame operation was safely ignored because its runtime/revision is stale. */
export interface UiClientOperationNoopResponseDto {
  handled: false;
  renderRevision: number;
}

/** A worker fault is a leaf result for this operation, not a second fault command. */
export interface UiClientWorkerFaultResponseDto {
  handled: false;
  renderRevision: number;
  runtimeId?: string;
  fault: {
    phase: 'load' | 'render' | 'run';
    reason: string;
    source: 'worker';
  };
}

export type UiClientFrameOperationResponseDto =
  | UiClientFrameDto
  | UiClientOperationNoopResponseDto
  | UiClientWorkerFaultResponseDto;

export type UiClientOperationResponse = UiClientFrameOperationResponseDto | UiClientHandledOperationResponseDto;

export type UiClientOperationResponseFor<T extends UiClientOperation> = T extends
  | { type: 'mount' | 'render' | 'setProps' | 'resize' | 'pointer' | 'key' | 'runHeld' }
  ? UiClientFrameOperationResponseDto
  : UiClientHandledOperationResponseDto;

/** Host-local runtime facts are separate from Native UI JSON. */
export interface UiControlMetadataDto {
  renderRevision?: number;
  clientRuntimeEpochs?: Record<string, number>;
  /** Opaque Native Client failure-state version for this parent render site. */
  clientStateToken?: string;
}

export interface UiControlCallResultDto<TResponse = NativeUiControlResponse> {
  response: TResponse;
  metadata?: UiControlMetadataDto;
}

export interface UiClientFrameEventDto {
  sessionId: string;
  runtimeId: string;
  frame: UiClientFrameEventPayloadDto;
}

export interface UiInvalidateEventDto {
  sessionId: string;
  instances?: Array<{ surface: 'desktop' | 'mobile' | 'vscode'; component: NativeUiComponent; instance_id: string }>;
  uuid: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// tool_display.rs — the pre-derived render model for one tool call
// ─────────────────────────────────────────────────────────────────────────────
//
// Derived ONCE in Rust and shipped to every client, so the terminal, iOS,
// Android, and this desktop app cannot drift apart on how a tool call reads.
//
// Two shape decisions matter when consuming these:
//
//  1. Diff rows ship PRE-SPLIT segments, never string offsets. Rust indexes
//     strings by UTF-8 byte and JS by UTF-16 code unit, so a `(start, end)`
//     pair would silently mis-slice any non-ASCII line — and this repo's own
//     sources are full of CJK. Concatenating a row's `segments[].text`
//     reproduces the line exactly.
//  2. `CodeSegmentDto.class` is a semantic token class; `rgb` is the terminal's
//     resolved color, baked against ONE dark theme. Use `class` with the
//     active palette — `rgb` on a light background is unreadable, and it
//     cannot follow a runtime theme toggle.

/** Stable, non-localized verb identity for a tool-call header. */
export type ToolVerbDto =
  | 'update' | 'create' | 'read' | 'search' | 'shell' | 'output'
  | 'kill' | 'fetch' | 'task' | 'todo' | 'skill' | 'generic';

/** Stable semantic icon identity for one tool-call header. */
export type ToolIconDto =
  | 'read' | 'search' | 'list' | 'edit' | 'terminal' | 'globe'
  | 'workflow' | 'list_checks' | 'sparkles' | 'plug' | 'output'
  | 'stop' | 'wrench';

/** A second header line with its own glyph, e.g. `$ cargo test`. */
export interface ToolSubLineDto {
  prefix: string;
  text: string;
}

/** The parameterized tool-call header — `Update(src/host.rs)`. */
export interface ToolHeaderDto {
  verb: ToolVerbDto;
  icon?: ToolIconDto;
  /** English label. Localizing clients key off `verb` instead. */
  label: string;
  primary?: string;
  qualifier?: string;
  count?: number;
  sub_line?: ToolSubLineDto;
  /** Pre-composed `label(primary)qualifier`. */
  title: string;
}

/** Theme-independent semantic class of one code run. */
export type SyntaxClassDto =
  | 'plain' | 'keyword' | 'type_name' | 'function' | 'string_lit' | 'number'
  | 'comment' | 'punctuation' | 'operator' | 'variable' | 'constant' | 'attribute';

/** Add / remove / context classification of a diff row. */
export type DiffLineKindDto = 'add' | 'remove' | 'context';

/** One pre-split run of a diff row's text. */
export interface CodeSegmentDto {
  text: string;
  class: SyntaxClassDto;
  /** Terminal-resolved foreground packed `0x00RRGGBB`. Prefer `class`. */
  rgb?: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  /** A changed word of a word-diffed pair — stronger emphasis background. */
  emph?: boolean;
}

/** One diff row: gutter metadata plus its content runs. */
export interface DiffRowDto {
  kind: DiffLineKindDto;
  /** New-file line number for add/context; old-file for remove. */
  line_no: number;
  /** 0-based hunk index; a change between rows is where `⋯` belongs. */
  hunk: number;
  word_diffed?: boolean;
  segments: CodeSegmentDto[];
}

/** A complete structured diff. */
export interface StructuredDiffDto {
  file_path?: string;
  language?: string;
  /** Gutter width across ALL hunks, so it does not jitter between them. */
  gutter_width: number;
  additions: number;
  removals: number;
  /** Rows dropped by the wire cap; `0` when complete. */
  truncated_rows: number;
  rows: DiffRowDto[];
}

/** What a result headline says, for clients that localize. */
export type HeadlineKindDto =
  | 'added' | 'removed' | 'added_removed' | 'lines_read' | 'lines_read_partial'
  | 'files_found' | 'files_found_truncated' | 'lines_found' | 'matches_found'
  | 'interrupted' | 'no_content' | 'failed' | 'plain';

/** Everything needed to render one completed call's `⎿` block. */
export interface ToolResultDisplayDto {
  /** English headline. Absent when there is nothing to say (TodoWrite). */
  headline?: string;
  headline_kind?: HeadlineKindDto;
  /** Numeric slots for `headline_kind`, in the order it documents. */
  headline_args?: number[];
  diff?: StructuredDiffDto;
  /** Plain-text body for the expanded view, clamped to the wire caps. */
  body?: string;
  /** Line count BEFORE clamping — drives "show N more lines". */
  body_lines: number;
  /** `body` was clamped; the full text remains in `result_json`. */
  body_truncated?: boolean;
  /** The body exceeds the inline budget — render it collapsed. */
  collapsed?: boolean;
}

/** Lifecycle state of one plan task. */
export type PlanTaskStateDto = 'pending' | 'in_progress' | 'completed';

/** One item of the model-managed working plan. */
export interface PlanTaskDto {
  /** Stable V2 task id. TodoWrite V1 items have none. */
  id?: string;
  subject: string;
  /** Present-continuous label, for the status line — not the list row. */
  active_form?: string;
  state: PlanTaskStateDto;
}

// ─────────────────────────────────────────────────────────────────────────────
// message.rs
// ─────────────────────────────────────────────────────────────────────────────

/** One block within a {@link MessageDto} (message.rs `MessageBlockDto`). */
export type MessageBlockDto =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string; signature?: string }
  | { type: 'redacted_thinking'; data: string }
  | {
      type: 'compact_boundary';
      messages_before: number;
      messages_after: number;
      summary: string;
    }
  | {
      type: 'tool_use';
      id: string;
      tool: string;
      input_json: string;
      header: ToolHeaderDto;
    }
  | {
      type: 'tool_result';
      id: string;
      tool: string;
      result_json: string;
      is_error: boolean;
      display: ToolResultDisplayDto;
    }
  /** An inline visualization placed by a reference line; no `reference` renders "unavailable". */
  | { type: 'visualization'; reference?: VisualizationRefDto }
  /** A private page placed by a reference line; no `reference` renders "unavailable". */
  | { type: 'page'; reference?: PageRefDto };

/** One published revision of an inline visualization (message.rs `VisualizationRefDto`). */
export interface VisualizationRefDto {
  id: string;
  revision: number;
}

/** The widget a user message continued from (message.rs `VisualizationContextDto`). */
export interface VisualizationContextDto {
  id: string;
  revision: number;
  title: string;
}

/** Progress of a live visualization slot (message.rs `VisualizationBlockStatusDto`). */
export type VisualizationBlockStatusDto = 'pending' | 'ready' | 'unavailable' | 'discarded';

/** One published revision of a private page (message.rs `PageRefDto`). */
export interface PageRefDto {
  id: string;
  revision: number;
}

/** Progress of a live private-page slot (message.rs `PageBlockStatusDto`). */
export type PageBlockStatusDto = 'pending' | 'ready' | 'unavailable' | 'discarded';

/** A complete conversation message (message.rs `MessageDto`). */
export interface LoopWakeupDto {
  message: string;
  companion?: string | null;
  streak: number;
  since_ms: number;
}

export interface MessageDto {
  /** Host-authored Skill companion identity; independent of document wording. */
  skill_name?: string | null;
  transcript_uuid?: string | null;
  /** Original persisted message time in Unix milliseconds. */
  sent_at_ms?: number | null;
  loop_wakeup?: LoopWakeupDto | null;
  role: string;
  blocks: MessageBlockDto[];
  /** User-attached images projected as stable renderable URLs. */
  images?: MessageImageDto[];
  /** The widget this user message followed up on, shown as an attachment chip. */
  visualization_context?: VisualizationContextDto | null;
}

export interface MessageImageDto {
  media_type: string;
  url: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// permission.rs
// ─────────────────────────────────────────────────────────────────────────────

/** What the user is being asked to approve (permission.rs `PermissionKindDto`). */
export type PermissionKindDto =
  | { type: 'tool_use_confirm'; tool_name: string; tool_input_json: string; default_allow: boolean }
  | { type: 'exit_plan_mode'; plan: string }
  | { type: 'bypass_permissions_mode' };

/** Worker identity carried on a {@link PermissionRequest} (permission.rs `WorkerInfoDto`). */
export interface WorkerInfoDto {
  name: string;
  color: string;
  team?: string;
}

/** Outbound permission request (permission.rs `PermissionRequest`). */
export interface PermissionRequest {
  request_id: number;
  kind: PermissionKindDto;
  worker?: WorkerInfoDto;
  owner?: PermissionOwnerDto;
  /** True when the client must not offer or persist an always-allow rule. */
  suppress_always_allow_rule?: boolean;
  /** Engine-computed Auto action; clients must not infer eligibility. */
  auto_mode_prompt?: AutoModePromptDto;
}

export type AutoModePromptDto = 'workflow_bash' | 'exit_plan_mode';

/** Immutable owner scope for a parked permission request. */
export interface PermissionOwnerDto {
  session_id?: string;
  turn_id?: number;
  worker_name?: string;
}

/** The user's decision for a permission request (permission.rs `PermissionResponseDto`). */
export type PermissionResponseDto =
  | { type: 'allow_once' }
  | { type: 'allow_always' }
  | { type: 'allow_auto' }
  | { type: 'deny' };

/** Live session permission modes accepted by the engine. */
export type PermissionModeId =
  | 'default'
  | 'acceptEdits'
  | 'plan'
  | 'auto'
  | 'dontAsk'
  | 'bypassPermissions';

/** Global activation policy for the fixed, built-in TypeScript 7 LSP. */
export type TypescriptLspModeId = 'auto' | 'off' | 'on';

/** Inbound resolution of a {@link PermissionRequest} (permission.rs `PermissionResolved`). */
export interface PermissionResolved {
  request_id: number;
  response: PermissionResponseDto;
}

/** Authoritative engine-side terminal state for a permission request. */
export type PermissionResolutionDto = 'approved' | 'denied' | 'cancelled' | 'expired';

/** One disabled/unavailable reason emitted by the engine. */
export interface ControlDisabledReasonDto {
  code: string;
  message?: string;
}

/** One provider-neutral reasoning selection. */
export type ReasoningSelectionDto =
  | { type: 'automatic' }
  | { type: 'disabled' }
  | { type: 'enabled' }
  | { type: 'level'; id: string }
  | { type: 'token_budget'; tokens: number };

/** One selectable reasoning option surfaced by the engine. */
export interface ReasoningOptionDto {
  selection: ReasoningSelectionDto;
  persistable: boolean;
}

/** Official budget bounds for token-budget reasoning models. */
export interface ReasoningBudgetRangeDto {
  min_tokens: number;
  max_tokens: number;
}

/** Capability description for the active model's reasoning controls. */
export interface ReasoningControlSpecDto {
  options: ReasoningOptionDto[];
  budget_range?: ReasoningBudgetRangeDto;
  provider_default: ReasoningSelectionDto;
  forced_reasoning: boolean;
  editable: boolean;
  disabled_reason?: ControlDisabledReasonDto;
}

export type ModelBillingModeDto = 'per_token' | 'subscription' | 'free' | 'unknown';

export interface ModelPricingTierDto {
  max_input_tokens?: number;
  service_tier?: string;
  source?: string;
  verified_at?: string;
  context_threshold_tokens: number;
  input_per_million?: number;
  output_per_million?: number;
  cache_read_per_million?: number;
  cache_write_per_million?: number;
  reasoning_per_million?: number;
}

export interface ModelPricingDto {
  billing_mode: ModelBillingModeDto;
  input_per_million?: number;
  output_per_million?: number;
  cache_read_per_million?: number;
  cache_write_per_million?: number;
  reasoning_per_million?: number;
  tiers: ModelPricingTierDto[];
  source?: string;
}

export interface ModelCapabilitiesDto {
  streaming: boolean;
  tools: boolean;
  vision: boolean;
  documents: boolean;
  reasoning: boolean;
  structured_output: boolean;
}

export interface ModelContextBudgetDto {
  policy: 'auto' | 'long' | 'custom';
  effective_input_budget?: number | null;
  hard_input_limit?: number | null;
  standard_price_input_tokens?: number | null;
  recommendation_input_tokens?: number | null;
  recommendation_source?: string | null;
}

export interface ModelDetailsDto {
  context_budget?: ModelContextBudgetDto;
  reference: string;
  provider_id: string;
  provider_label: string;
  display_name: string;
  model_id: string;
  description?: string;
  family?: string;
  status?: string;
  release_date?: string;
  last_updated?: string;
  knowledge_cutoff?: string;
  input_modalities: string[];
  output_modalities: string[];
  context_window_tokens?: number;
  max_input_tokens?: number;
  max_output_tokens?: number;
  open_weights?: boolean;
  attachments?: boolean;
  temperature_control?: boolean;
  pricing?: ModelPricingDto;
  capabilities: ModelCapabilitiesDto;
  reasoning: ReasoningControlSpecDto;
  supports_fast_mode?: boolean;
  /**
   * 该路由能否担任 Fusion 的 analyst：模型自称支持结构化输出，**并且**它所属
   * profile 的 wire codec 真的能编码 `response_format`。严格强于
   * `capabilities.structured_output`（那只是模型自身的属性）——Gemini 路由会
   * 声明该能力然后在编码时硬失败，而那时每个 Fusion panel 已经花完钱了。
   * 让用户指定 analyst 的设置界面必须按这个字段过滤，不能按能力位。
   */
  fusion_analyst_capable?: boolean;
}

export interface ProviderModelCatalogEntryDto {
  definition?: { base_url: string; protocol: string; auth: string; credential_env: string | null; default_model_id: string; description: string };
  provider_id: string;
  provider_label: string;
  models: ModelDetailsDto[];
  /**
   * Vendor this entry is one connection of; absent when it stands alone.
   * Settings UIs collapse entries sharing a group under one provider heading.
   * Model pickers must NOT: two connections can differ in billing, so the
   * choice has to stay visible.
   */
  group?: string;
  /** This connection's id within `group` (`cn`, `intl`, `coding`, …). */
  connection_id?: string;
}

/** Authoritative state for the active conversation's reasoning controls. */
export interface ReasoningControlStateDto {
  requested: ReasoningSelectionDto;
  effective: ReasoningSelectionDto;
  spec: ReasoningControlSpecDto;
}

/** Availability metadata for one permission mode. */
export interface PermissionModeOptionDto {
  mode: PermissionModeId;
  available: boolean;
  disabled_reason?: ControlDisabledReasonDto;
}

/** Authoritative state for the active conversation's permission controls. */
export interface PermissionControlStateDto {
  requested: PermissionModeId;
  effective: PermissionModeId;
  options: PermissionModeOptionDto[];
}

/** Session-local Native proactivity opt-in and level state. */
export type NativeProactivityLevelDto = 'ask' | 'default' | 'proactive';

export interface NativeProactivityControlStateDto {
  opted_in: boolean;
  selector_gate: boolean;
  selector_gate_ever_on: boolean;
  attachments_enabled: boolean;
  opt_in_available: boolean;
  level: NativeProactivityLevelDto;
}

/** Full conversation-controls snapshot authored by the engine. */
export interface ConversationControlsDto {
  plan_active?: boolean;
  qualified_model: string;
  permission: PermissionControlStateDto;
  reasoning: ReasoningControlStateDto;
  /** Present when the host exposes Native's session proactivity control. */
  proactivity?: NativeProactivityControlStateDto;
}

// ─────────────────────────────────────────────────────────────────────────────
// computer-access bridge — the `computer` tool's `request_access` prompt DTOs.
//
// Mirrors `tui-core/src/computer_access_bridge.rs` (`AccessTier`, `TccState`,
// `RequestedApp`, `ComputerAccessRequest`, `ComputerAccessResponse`) at the
// wire boundary the client-protocol crate adds alongside `permission.rs`.
// Chosen over reusing {@link PermissionKindDto} for the same reason as the
// Rust side: a title+message+options-list prompt can't express per-app
// checkboxes, a tier, three independent capability flags, or a TCC
// missing-permissions panel.
// ─────────────────────────────────────────────────────────────────────────────

/** One requested application, pre-checked in the app-allowlist panel (`RequestedAppDto`). */
export interface RequestedAppDto {
  label: string;
}

/**
 * The per-app capability level `request_access` can grant — mirrors
 * `computer_access_bridge::AccessTier::as_str()` exactly (`"read"` / `"click"` /
 * `"full"`).
 */
export type AccessTierDto = 'read' | 'click' | 'full';

/** Which macOS TCC permissions are missing (`TccStateDto`, mirrors `TccState`). */
export interface TccStateDto {
  accessibility: boolean;
  screen_recording: boolean;
}

/**
 * Outbound `computer` tool `request_access` prompt (`ComputerAccessRequestDto`).
 * When {@link tcc_state} is present, the client shows the TCC panel instead of
 * the app-allowlist panel (a required macOS permission is missing).
 */
export interface ComputerInteractionDetailsDto {
  reason?: string;
  explanation?: string;
  next_preview?: string;
  /** Descriptive anchor JSON, string-lowered for the shared UniFFI boundary. */
  anchor_json?: string;
}

export type ComputerInteractionDto = ComputerInteractionDetailsDto & {
  kind: 'takeover' | 'teach_access' | 'teach_step';
};

export interface ComputerAccessRequestDto {
  request_id: number;
  reason: string;
  apps: RequestedAppDto[];
  tier: AccessTierDto;
  clipboard_read: boolean;
  clipboard_write: boolean;
  system_key_combos: boolean;
  tcc_state?: TccStateDto;
  interaction?: ComputerInteractionDto;
}

/**
 * The user's resolution (`ComputerAccessResponseDto`). An empty `granted_apps`
 * with every flag `false` means "denied" — there is no separate boolean,
 * matching the Rust `Default` (also what Esc/deny sends).
 */
export interface ComputerAccessResponseDto {
  granted_apps: string[];
  clipboard_read: boolean;
  clipboard_write: boolean;
  system_key_combos: boolean;
  interaction_action?: 'allow' | 'continue' | 'exit';
  /** A user preference, separate from full-screen takeover consent. */
  preferred_mode?: 'background' | 'full_control';
}

// ─────────────────────────────────────────────────────────────────────────────
// listings.rs
// ─────────────────────────────────────────────────────────────────────────────

/** The conversation profile selected for a session (listings.rs `SessionModeDto`). */
export type SessionModeDto = 'chat' | 'code';

/** One resumable-session row (listings.rs `SessionRowDto`). */
export interface SessionRowDto {
  /** Exact persisted label confirmed by a user rename. */
  user_title?: string | null;
  /** Optional source-owned semantic activity descriptor, encoded as JSON. */
  activity_json?: string | null;
  uuid: string;
  title: string;
  modified_rfc3339: string;
  message_count: number;
  mode: SessionModeDto;
  path: string;
  /** Lossless workspace hint from the transcript loader. */
  workspace_path?: string | null;
}

/** Logical session directory state shared with the mobile runtime. */
export interface WorkspaceStateDto {
  session_id: string;
  cwd: string;
  project_root: string;
  additional_directories: string[];
  transcript_path: string;
}

/** One live agent instance attached to the active session. */
export interface SessionAgentSummaryDto {
  /** Report admission is independent of task completion. */
  report_delivery?: 'delivered' | 'flagged' | 'withheld' | 'pending';
  agent_id: string;
  name: string;
  agent_type: string;
  model?: string;
  model_profile?: string;
  status: string;
  latest_activity?: string;
  updated_at_ms?: number;
}

/** One indexed child transcript row, including its persisted UUID and error sidecar. */
export interface SessionAgentMessageRowDto {
  message_index: number;
  message_uuid: string;
  message: MessageDto;
  /** Complete serialized API-error row when the child response was a host error. */
  api_error_json?: string;
}

/** Connection status for an MCP server (listings.rs `McpStatusDto`). */
export type McpStatusDto =
  | { type: 'connected' }
  | { type: 'disconnected' }
  | { type: 'error'; reason: string };

/** One MCP server entry (listings.rs `McpServerDto`). */
export interface McpServerDto {
  name: string;
  status: McpStatusDto;
  transport: string;
}

export type ConfigurationOperationStatusDto = 'started' | 'progress' | 'succeeded' | 'failed';

export type ConfigurationEffectDto = 'applied' | 'restart_required' | 'not_applicable';

export type ConfigurationDomainDto = 'skill' | 'mcp' | 'plugin' | 'hook' | 'fusion';

export interface ConfigurationOperationDto {
  operation_id: number;
  domain: ConfigurationDomainDto;
  status: ConfigurationOperationStatusDto;
  effect: ConfigurationEffectDto;
  message?: string;
  details_json?: string;
}

export interface ConfigurationAdminCommandDto {
  action: string;
  operation_id?: number;
  target?: string;
  scope?: string;
  revision?: string;
  payload_json?: string;
}

export type SkillAdminCommandDto = ConfigurationAdminCommandDto;
export type McpAdminCommandDto = ConfigurationAdminCommandDto;
export type PluginAdminCommandDto = ConfigurationAdminCommandDto;
export type HookAdminCommandDto = ConfigurationAdminCommandDto;
export type FusionAdminCommandDto = ConfigurationAdminCommandDto;

export interface FusionStrategyRefDto {
  scope: WritableScopeDto;
  id: string;
}

/** Runtime configuration uses the engine's camelCase setting names. */
export interface FusionStrategyDto {
  id: string;
  name: string;
  config: Record<string, unknown>;
}

export interface FusionGlobalsDto {
  enabled?: boolean;
  proactive?: boolean;
  slash_cross_provider_default?: boolean;
  allow_cross_provider_for_agent?: boolean;
  allowed_profiles?: string[];
}

export interface FusionScopeCatalogDto {
  scope: WritableScopeDto;
  /** Whether this scope is admitted by the current runtime settings sources. */
  admitted: boolean;
  path: string;
  revision: string;
  strategies: FusionStrategyDto[];
  default_strategy_id: string | null;
  globals: FusionGlobalsDto;
  diagnostic: string | null;
}

export interface FusionCatalogDto {
  scopes: FusionScopeCatalogDto[];
  effective_globals: FusionGlobalsDto;
  default_strategy: FusionStrategyRefDto | null;
  diagnostics: string[];
}

export interface FusionStrategySelectionDto {
  reference: FusionStrategyRefDto;
  name: string;
  config: Record<string, unknown>;
  revision: string;
}

/** One discovered skill entry (listings.rs `SkillDto`). */
export interface SkillDto {
  /** Skill display name (matches its directory name, not frontmatter). */
  name: string;
  /** The skill's own directory on disk, as a display string. */
  source_dir: string;
}

/** One hook entry (listings.rs `HookDto`). */
export interface HookDto {
  name: string;
  event: string;
  matcher?: string;
  timeout_ms: number;
  hook_type?: string;
  source?: string;
  content?: string;
  status_message?: string;
  blocking?: boolean;
  async?: boolean;
  async_rewake?: boolean;
  async_timeout_ms?: number;
  priority?: number;
  if_condition?: string;
}

/** One subagent entry (listings.rs `AgentDto`). */
export interface AgentDto {
  name: string;
  description: string;
  tools_allowed: string[];
}

/** One slash-command catalog entry (listings.rs `SlashCommandDto`). */
export interface SlashCommandDto {
  name: string;
  description: string;
  source: string;
  aliases?: string[];
  argument_hint?: string;
  argument_names?: string[];
  menu_description?: string;
  hidden?: boolean;
}

/** Memory tier (listings.rs `MemoryTierDto`). */
export type MemoryTierDto =
  | { type: 'session' }
  | { type: 'project' }
  | { type: 'team' }
  | { type: 'user' };

/** One LINGXI.md memory entry (listings.rs `MemoryEntryDto`). */
export interface MemoryEntryDto {
  path: string;
  tier: MemoryTierDto;
  body: string;
  age_days: number;
  size_bytes: number;
}

/** The `/status` panel snapshot (listings.rs `StatusSnapshotDto`). */
export interface StatusSnapshotDto {
  session_id: string;
  model: string;
  model_source?: string;
  n_messages: number;
  total_cost_usd: number;
  input_tokens: number;
  output_tokens: number;
  n_mcp_connected: number;
  n_mcp_total: number;
  n_hooks: number;
  n_agents: number;
  started_at: string;
  cwd: string;
  status_line?: string;
}

/** Outcome of a single doctor check (listings.rs `CheckStatusDto`). */
export type CheckStatusDto = { type: 'pass' } | { type: 'warn' } | { type: 'fail' };

/** One `/doctor` check result (listings.rs `DoctorCheckDto`). */
export interface DoctorCheckDto {
  name: string;
  status: CheckStatusDto;
  detail?: string;
}

/** Pass/warn/fail tallies (listings.rs `DoctorSummaryDto`). */
export interface DoctorSummaryDto {
  passed: number;
  warnings: number;
  failed: number;
}

/** Aggregate diagnostic report (listings.rs `DoctorReportDto`). */
export interface DoctorReportDto {
  checks: DoctorCheckDto[];
  summary: DoctorSummaryDto;
}

/** Task status (listings.rs `TaskStatusDto`). */
export type TaskStatusDto =
  | { type: 'pending' }
  | { type: 'running' }
  | { type: 'paused' }
  | { type: 'completed' }
  | { type: 'failed' }
  | { type: 'cancelled' };

// ─────────────────────────────────────────────────────────────────────────────
// events.rs
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A user-visible attachment surfaced during a turn (events.rs `AttachmentDto`).
 * Internally tagged on `type`; `#[non_exhaustive]` on the Rust side ⇒ a future
 * attachment kind is additive.
 */
export type AttachmentDto = { type: 'nested_memory'; display_path: string };

/** Coarse error class carried by {@link ClientEvent} `error` (events.rs `ErrorKindDto`). */
export type ErrorKindDto =
  | { type: 'transport' }
  | { type: 'protocol' }
  | { type: 'server' }
  | { type: 'max_turns' }
  | { type: 'rejected' }
  | { type: 'internal' };

/** How a turn ended (events.rs `TurnOutcomeDto`). */
export type TurnOutcomeDto =
  | { type: 'end_turn' }
  | { type: 'max_turns' }
  | { type: 'cancelled' };

/**
 * Durable execution state for a mobile turn. Backgrounding itself never
 * changes this state; only execution, a recovery gate, or an explicit cancel
 * does (events.rs `TurnRecoveryStateDto`). Internally tagged on `type`,
 * `snake_case`. `#[non_exhaustive]` on the Rust side ⇒ a future state is
 * additive.
 */
export type TurnRecoveryStateDto =
  | { type: 'running' }
  | { type: 'waiting_for_user' }
  | { type: 'paused_recoverable' }
  | { type: 'completed' }
  | { type: 'failed' }
  | { type: 'cancelled' };

/**
 * Snapshot clients use to decide whether a durable turn can be reattached or
 * needs explicit user intervention (events.rs `TurnRecoverySnapshotDto`).
 * Carried by {@link ClientEvent} `turn_recovery_state`.
 */
export interface TurnRecoverySnapshotDto {
  session_id: string;
  turn_id: number;
  state: TurnRecoveryStateDto;
  first_sequence: number;
  last_sequence: number;
  safe_to_resume: boolean;
  reason?: string;
}

/**
 * Account that served recorded responses. The credential slot stays in the
 * cost ledger and is not on this wire (events.rs `AccountUsageAttributionDto`).
 */
export interface AccountUsageAttributionDto {
  /** Logical provider id. `openai-chatgpt` is already folded to `openai`. */
  provider_id: string;
  account_id: string;
  /** Bumps when that account's credential is replaced. */
  identity_generation: number;
  /** `"api_key"` or `"oauth"`. */
  auth_kind: string;
}

/** One model slice for one account, or for requests with no selected account. */
export interface AccountUsageRowDto {
  /** Selected account. `null` is the unattributed bucket. */
  attribution: AccountUsageAttributionDto | null;
  model: string;
  /** Cumulative cost for this account and model, in nano-USD. */
  total_nano_usd: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
  reasoning_tokens: number;
  web_search_requests: number;
  /** Successful recorded responses, not a provider bill. */
  request_count: number;
}

/** Cumulative cost snapshot carried by `turn_ended` (events.rs `CostDto`). */
export interface CostDto {
  total_usd: number;
  input_tokens: number;
  output_tokens: number;
  api_calls: number;
  session_duration_secs: number;
  formatted: string;
  /** This session's usage by provider account and model. Empty when none is recorded. */
  by_account: AccountUsageRowDto[];
}

/**
 * Provider fallback message retained for native transcript parity.
 */
export interface ServerFallbackProviderMessageDto {
  id?: string;
  model?: string;
  stop_reason?: string;
  stop_details_json?: string;
  usage_json?: string;
  /** Serialized JSON array of all provider content blocks. */
  content_json: string;
}

export interface ServerFallbackTombstoneMessageDto {
  uuid: string;
  /** Native row type; currently emitted for assistant rows. */
  type: string;
  timestamp: string;
  request_id?: string;
  /** Serialized request-reference payload, kept opaque at this boundary. */
  request_ref_json?: string;
  message: ServerFallbackProviderMessageDto;
  is_api_error_message?: boolean;
  supersedes_uuids?: string[];
}

export type RefusalContinuationPhaseDto = 'begin';
export type RefusalContinuationJoinDto = 'exact';

// ─────────────────────────────────────────────────────────────────────────────
// error.rs
// ─────────────────────────────────────────────────────────────────────────────

/** A flat, FFI-ready call-result error (error.rs `ClientError`). */
export type ClientError =
  | { type: 'transport'; message: string }
  | { type: 'protocol'; message: string }
  | { type: 'rejected'; message: string }
  | { type: 'not_found'; message: string }
  | { type: 'internal'; message: string };

// ─────────────────────────────────────────────────────────────────────────────
// wire.rs — handshake + framing envelope
// ─────────────────────────────────────────────────────────────────────────────

/** Capability flags advertised in the handshake (wire.rs `Capabilities`). */
export interface Capabilities {
  supports_streaming: boolean;
  realtime_audio?: boolean;
  supports_tools: boolean;
  supports_skills: boolean;
  supports_commands: boolean;
  client_protocol_version: string;
  /** Device audio is unknown until the client publishes its initial snapshot. */
  audio?: AudioCapabilitySnapshotDto;
  /** Explicit modes supported by the host's shared MediaDeviceSession adapter. */
  media_session_modes?: MediaSessionModeDto[];
}

/** Client → server opening handshake (wire.rs `ClientHello`). */
export interface ClientHello {
  protocol_version: string;
  client_name: string;
  capabilities: Capabilities;
}

/** Server → client handshake reply (wire.rs `ServerHello`). */
export interface ServerHello {
  protocol_version: string;
  server_name: string;
  capabilities: Capabilities;
}

/** Wire-level error inside a {@link BridgeResponse} (wire.rs `BridgeWireError`). */
export interface BridgeWireError {
  code: number;
  message: string;
}

/**
 * A framed JSON-RPC-style request from client to server (wire.rs `BridgeRequest`).
 * `params` carries a {@link ClientCommand} (or a {@link ClientHello} when
 * `method === "hello"`).
 */
/** Standard W3C trace carrier supplied by a trusted caller with an actual parent span. */
export interface BridgeTraceContext { traceparent: string; tracestate?: string }

export interface BridgeRequest {
  trace_context?: BridgeTraceContext;
  id: number;
  method: string;
  params: unknown;
}

/** A framed reply to a {@link BridgeRequest} (wire.rs `BridgeResponse`). */
export interface BridgeResponse {
  id: number;
  result?: unknown | null;
  error?: BridgeWireError | null;
}

/** Private supervision events, never forwarded as chat events. */
export type DesktopStatus =
  | { turn_id: number; ended: true }
  | { turn_id: number; ended?: never; blocked: number; review: null | { id: number; action: string; input: string } };

/**
 * The post-handshake frame carried over the WebSocket text channel
 * (wire.rs `Frame`). ADJACENTLY tagged on `type` + `payload` (`snake_case`).
 */
export type Frame =
  | { type: 'desktop_status'; payload: DesktopStatus }
  | { type: 'request'; payload: BridgeRequest }
  | { type: 'response'; payload: BridgeResponse }
  | { type: 'event'; payload: ClientEvent }
  | { type: 'permission_request'; payload: PermissionRequest }
  | { type: 'computer_access_request'; payload: ComputerAccessRequestDto };

// ─────────────────────────────────────────────────────────────────────────────
// Inline visualization host (bridge `visualization` request method)
// ─────────────────────────────────────────────────────────────────────────────

/** Host theme handed to a mount; token names are the upstream CSS variables. */
export interface VisualizationThemeDto {
  dark: boolean;
  tokens: Record<string, string>;
}

/** Parameters of the bridge `visualization` request, tagged by `op`. */
export type VisualizationRequest =
  | {
      op: 'mount';
      session_id: string;
      id: string;
      revision: number;
      theme: VisualizationThemeDto;
      locale: string;
      expanded: boolean;
    }
  | { op: 'serve'; path: string }
  | { op: 'read_source'; session_id: string; id: string; revision: number }
  | {
      op: 'write_state';
      token: string;
      generation: number;
      base_version: number;
      model_content: string;
      private_content: string;
    }
  | { op: 'unmount'; token: string }
  | { op: 'unmount_session'; session_id: string }
  | { op: 'list'; session_id: string }
  | { op: 'notices' };

/** A granted mount; `null` from the bridge means "unavailable". */
export interface VisualizationMountDto {
  token: string;
  generation: number;
  doc_url: string;
  title: string;
}

/** One scheme-handler response; the body is base64. */
export interface VisualizationServeDto {
  status: number;
  headers: Array<[string, string]>;
  body_base64: string;
}

/** Parameters of the bridge `private_page` request. */
export type PrivatePageRequest = { op: 'serve' | 'read_source'; id: string; revision: number };

/** One private-page scheme-handler response; the body is base64. */
export interface PrivatePageServeDto {
  status: number;
  headers: Array<[string, string]>;
  body_base64: string;
}

/** Outcome of a compare-and-swap state write. */
export interface VisualizationStateWriteDto {
  saved: boolean;
  version: number;
  reason?: string;
  /** On `conflict`, the winning `{version, modelContent, privateContent}`. */
  current_state?: unknown;
}

/** One stored revision of a conversation. */
export interface VisualizationRevisionDto {
  id: string;
  revision: number;
  title: string;
  created_at_ms: number;
}

export * from './turnFiles.js';
