import type { SessionModelAccount } from '../shared/sessionModelAccount.js';
import type { ProviderAccountSnapshot, ProviderAccountRouting } from '../shared/providerAccounts.js';
import type { BotSkillProfile } from '../shared/bots.js';
import type { TranscriptHistoryCursor } from '../shared/sessionHistory.js';
import type { RuntimeProviderAccountCredential } from './provider-accounts.js';
import type {
  AudioCapabilitySnapshotDto,
  AudioOperationIdDto,
  AudioOperationRequestDto,
  AudioOperationResultDto,
  AudioOwnerDto,
  MediaDeviceRequestEnvelopeDto,
  MediaDeviceResponseDto,
  MediaSessionModeDto,
  ClientEvent,
  MessageDto,
  ConversationControlsDto,
  PermissionModeId,
} from '@lingxi/bridge-client';
import type { RemotePending, RemotePromptOrigin, RemoteRecord, RemoteTurnState } from '@lingxi/bridge-client/remote';
import type { SessionRuntime } from './bridge.js';
import type { ProcessCommand } from './bridgeDiscovery.js';
import { DiagnosticBuffer } from './host-utils.js';
import type { HostNotifier } from './notifications.js';

export type { HostPermissionRequest } from '../shared/permission.js';

export interface DesktopAudioService {
  refreshHostedCapabilities?(): Promise<void>;
  getCapabilities(): AudioCapabilitySnapshotDto;
  getMediaSessionModes?(): MediaSessionModeDto[];
  initializeCapabilities(): Promise<void>;
  executeAudioRequest(request: AudioOperationRequestDto): Promise<AudioOperationResultDto>;
  /** Callback is bound to this exact helper/resource/owner flight. */
  executeAudioRequestWithCloseReceipt?(request: AudioOperationRequestDto, onExactClose: () => void, admissionToken?: object): Promise<AudioOperationResultDto>;
  reserveAudioAdmission?(request: AudioOperationRequestDto): object | undefined;
  cancelReservedAudioAdmission?(identity: AudioOperationIdDto, token: object): boolean;
  /** Fence and prove this identity has not been dispatched to native audio. */
  rejectAudioRequestBeforeDispatch?(identity: AudioOperationIdDto): boolean;
  /** Native media lease callback shares the same helper's physical-device coordinator. */
  executeMediaDevice?(request: MediaDeviceRequestEnvelopeDto): Promise<MediaDeviceResponseDto>;
  hasMediaRequestId?(requestId: string): boolean;
  /** Resolve only after every prior native open flight has a confirmed terminal cleanup receipt. */
  drainMediaOpenFlights?(signal?: AbortSignal): Promise<void>;
  cancelAudioRequest(identity: AudioOperationIdDto, admissionToken?: object): Promise<void | 'verified'>;
  endAudioOwner(owner: AudioOwnerDto): Promise<void>;
  onEvent(callback: (event: { type: string; snapshot?: { capabilities?: AudioCapabilitySnapshotDto; mediaSessionModes?: MediaSessionModeDto[] } }) => void): () => void;
}

export type ConnectionState =
  | { status: 'idle' }
  | { status: 'spawning' }
  | { status: 'restarting' }
  | { status: 'connecting' }
  | { status: 'connected' }
  | { status: 'disconnected'; reason?: string }
  | { status: 'error'; message: string };

export interface BridgeLaunchConfig {
  /** Device-owned policy, never merged from workspace settings. */
  telemetry?: import('./telemetryPolicy.js').DesktopTelemetryConfig;
  workspace: string;
  /** Stable identity for the engine process and its persisted transcript. */
  sessionId?: string;
  /** Explicit session directory grants retained across a directory remount. */
  additionalDirectories?: readonly string[];
  promptDirectories?: readonly string[];
  settingsEnvironment?: Readonly<Record<string, string>>;
  /** Main-process authority, kept separate from user/workspace environment snapshots. */
  openBrowserTransport?: () => { path: string; dispose(): void } | undefined;
  computerUseEnvironment?: Readonly<{
    LINGXI_DESKTOP_COMPUTER_POLICY: string;
    LINGXI_DESKTOP_BROWSER_DESCRIPTOR: string;
  }>;
  initialProjectRoot?: string;
  configHome?: string;
  globalConfigPath?: string;
  /** Load only the config home's user settings; the workspace's project and local settings never apply (Bot sessions). */
  userSettingsOnly?: boolean;
  botSkillProfile?: BotSkillProfile;
  /** Main-process only. Identifies the Bot settings and files used by this launch. */
  botLaunchKey?: string;
  /** Digest of the launch-only Bot settings. Never contains user paths. */
  botLaunchBase?: string;
  providerAccounts?: ProviderAccountSnapshot;
  providerAccountHome?: string;
  providerAccountBackend?: 'desktop-broker:development' | 'desktop-broker:production';
  providerAccountCredentials?: Record<string, RuntimeProviderAccountCredential>;
  /** Broker-owned sensitive plugin options, passed only over child stdin. */
  pluginSecrets?: Record<string, Record<string, string>>;
  trusted: boolean;
  /** Local host policy verdict forwarded to the private bridge process. */
  allowInsights?: boolean;
  /** Local host policy verdict forwarded to the private bridge process. */
  allowTeamOnboarding?: boolean;
  scheduledController?: boolean;
  remoteControlEnabled?: boolean;
  /** How long the engine waits for a permission answer from a remote device; its remote default (30 minutes) when absent. */
  permissionTimeoutSecs?: number;
  model?: string;
  apiBaseUrl?: string;
}

export interface BridgeRuntimeVersions {
  serverName: string;
  serverProtocol: string;
  clientProtocol: string;
}

export interface BridgeManagerOptions {
  consent?: import('./desktopSafety.js').DesktopConsent;
  /** Checked synchronously at admission, after any asynchronous preparation. */
  assertTurnStartAllowed?(workspace: string): void;
  sideChatStorage?: import('./sideChatStore.js').SideChatStorage;
  retainDailyUsage?: (scope: string, session: string) => () => void;
  onDailyUsage?: (scope: string, session: string, rows: readonly import('@lingxi/bridge-client').AccountUsageRowDto[], baseline: boolean | 'seed') => void;
  onProviderAccountRouting?: (event: ProviderAccountRouting) => void;
  renewProviderAccount?: (accountId: string, identityGeneration: number, credentialRevision: number) => Promise<void>;
  resolveProviderAccounts?: () => Promise<{providerAccounts: ProviderAccountSnapshot; providerAccountCredentials: Record<string, RuntimeProviderAccountCredential>;providerAccountHome?: string} | undefined>;
  /** Actual desktop package version; absent in deterministic test hosts. */
  appVersion?: string;
  telemetryUploads?: import('./firebaseTelemetry.js').TelemetryUploads;
  getTelemetryConfig?: () => import('./telemetryPolicy.js').DesktopTelemetryConfig;
  /** Development-only binary override. Ignored in packaged builds. */
  serverBin?: string;
  /** Parent for owner-only, per-launch discovery directories. */
  bridgeRoot?: string;
  lockfileTimeoutMs?: number;
  sessionResumeTimeoutMs?: number;
  /** Exact catalog selection retained when an idle runtime is recreated. */
  resumeTranscriptPath?: string;
  /** Immutable owner checked by the engine before it claims a resumed transcript. */
  expectedSessionMode?: RuntimeSessionMode;
  /** Ephemeral same-UUID controls used only during a directory remount. */
  remountControls?: string;
  stopTimeoutMs?: number;
  isPackaged?: boolean;
  resourcesPath?: string;
  launchConfig: () => BridgeLaunchConfig | Promise<BridgeLaunchConfig>;
  prepareLaunchConfig?: () => Promise<() => BridgeLaunchConfig>;
  /** Resolve credentials only after discovery establishes that an engine must spawn. */
  loadPluginSecrets?: () => Promise<NonNullable<BridgeLaunchConfig['pluginSecrets']>>;
  /** Provider ids whose shared secure-store status is cached after connect. */
  providerIds?: readonly string[];
  /** Host-only, validated account instructions for ordinary desktop sessions. */
  accountSkills?: (projectPath: string, sessionId: string) => string | undefined;
  /** Synchronous trust snapshot used by privileged IPC checks. */
  accessState?: () => { workspace?: string; trusted: boolean };
  /** Stable session identity owned by the Electron host. */
  sessionId?: string;
  /** Project path associated with this runtime. */
  projectPath?: string;
  /** Wrap renderer-bound payloads in `{ sessionId, event }`. */
  envelopeEvents?: boolean;
  diagnostics?: DiagnosticBuffer;
  /** Main-process device service. Engine audio is dispatched here directly. */
  audioService?: DesktopAudioService;
  /** Main-process global Decision service; never supplied by a renderer. */
  decisionService?: import('./decisionToolBridge.js').DesktopDecisionService;
  /** Main-process data plane of the signed-in owner, for the Agent data tools; never supplied by a renderer. */
  dataHost?: import('./dataToolBridge.js').DesktopDataHost;
  /** Bare persisted AudioConfigurationV4 JSON snapshot for the shared media router. */
  getMediaAudioConfigurationJson?: () => string;
  /** Internal process-inspection seam used to recover detached Desktop runtimes after a main-process restart. */
  readProcessCommand?: (pid: number) => string | undefined | Promise<string | undefined>;
  /** Internal process-table seam used to attach sessions still owned by another local Desktop/test host. */
  listProcessCommands?: () => readonly ProcessCommand[] | Promise<readonly ProcessCommand[]>;
  onCronRunRequested?: (runtime: SessionRuntime, event: Extract<ClientEvent, { type: 'cron_run_requested' }>) => Promise<{ sessionId: string; summary: string }>;
  onModelChanged?: (model: string) => void;
  /** Persist only an explicitly requested, engine-confirmed model selection. */
  onModelSelected?: (model: string, source?: PromptSource) => void;
  getPendingMessagePriority?: (sessionId: string, flow?: { sender: import('electron').WebContents; leaseId: string }) =>
    import('../shared/settings.js').PendingMessagePriority | undefined;
  /** This session’s explicit selection; never the default for new sessions. */
  getSavedModel?: () => string | undefined;
  sessionAccounts?: {
    get(ref: SessionRef): SessionModelAccount | undefined;
    save(ref: SessionRef, model: string, account: SessionModelAccount): void;
  };
  getSavedPermissionMode?: () => PermissionModeId | undefined;
  onPermissionModeSelected?: (mode: PermissionModeId) => void;
  getSavedFastMode?: () => boolean | undefined;
  onFastModeSelected?: (enabled: boolean) => void;
  /**
   * OS notifications. Lives here rather than in the renderer because the
   * renderer's session denies every Web permission but `media`, and because
   * `permission_request` never reaches the renderer as a `ClientEvent` — it
   * is a separate `Frame` arm handled by `client.on('permission')` below.
   */
  notifier?: HostNotifier;
  /** Internal cache hook used by SessionRuntimeManager; never exposed to renderer IPC. */
  onActivityChanged?: () => void;
  onSkillCatalogChanged?: () => void;
  /** A durable result or interaction changed the source-owned inbox projection. */
  onInboxActivity?: () => void;
  /** Invalidate Electron-main launch material after a credential/config mutation. */
  onFirstPromptSent?: () => boolean | void;
  /** A user prompt crossed the authenticated bridge boundary. */
  onPromptAdmitted?: () => void;
  /** A new scheduled turn has crossed the bridge boundary. */
  onDurableSessionActivity?: () => void;
  /** SECURITY: consulted before a `set_permission_mode: bypassPermissions`
   * command is forwarded to the engine. Must show a blocking acceptance dialog
   * (once — persisted) and resolve `true` only on explicit consent. When absent,
   * bypassPermissions is refused (never one-click enabled). */
  confirmBypassPermissions?: () => Promise<boolean>;
}


export interface SessionRef {
  projectPath: string;
  sessionId: string;
  projectId?: string | null;
  /** A scheduled Bot turn keeps its expected owner through runtime launch. */
  expectedBotId?: string;
  mode?: RuntimeSessionMode;
}

export type RuntimeSessionMode = 'code' | 'chat';

export interface RuntimeEventEnvelope<T = unknown> {
  sessionId: string;
  event: T;
}

export interface SequencedRuntimeEventEnvelope<T = unknown> extends RuntimeEventEnvelope<T> {
  sequence: number;
  historyBefore?: TranscriptHistoryCursor;
  historyOverview?: MessageDto[];
  /** Replay-only equivalent span, inclusive through `sequence`. Live frames have no span. */
  replayFromSequence?: number;
}

export interface SessionRuntimeSummary {
  projectPath: string;
  sessionId: string;
  /** Set when the session is a Bot's. It is not a project's session and is listed with its Bot, not with the projects. */
  botId?: string;
  connection: ConnectionState;
  turnActive: boolean;
  pendingInteractions: number;
  pendingAskUserQuestions: number;
  runtimeVersions?: BridgeRuntimeVersions;
}

type SavedSessionTranscript = { path: string; mode: RuntimeSessionMode };

export interface SessionRuntimeManagerOptions extends Omit<BridgeManagerOptions, 'launchConfig' | 'loadPluginSecrets' | 'accessState' | 'onModelChanged' | 'onModelSelected' | 'getSavedModel' | 'getSavedPermissionMode' | 'onPermissionModeSelected' | 'getSavedFastMode' | 'onFastModeSelected' | 'onFirstPromptSent' | 'onPromptAdmitted' | 'onDurableSessionActivity' | 'onActivityChanged' | 'onSkillCatalogChanged' | 'onInboxActivity' | 'sessionId' | 'projectPath' | 'envelopeEvents'> {
  onRendererVisibility?: (sender: import('electron').WebContents, hiddenAndFocused: boolean) => void;
  onInboxActivity?: (ref: SessionRef) => void;
  /** What a session of a working directory is launched with; it is told which session, for settings that belong to the one. */
  workspaceSettings?: (projectPath: string, ref: SessionRef) => Promise<WorkspaceLaunchSettings>;
  launchConfig: (ref: SessionRef, resumeModel?: string) => BridgeLaunchConfig | Promise<BridgeLaunchConfig>;
  loadPluginSecrets?: (ref: SessionRef) => Promise<NonNullable<BridgeLaunchConfig['pluginSecrets']>>;
  accessState?: (ref: SessionRef) => { workspace?: string; trusted: boolean };
  onModelChanged?: (ref: SessionRef, model: string) => void;
  onModelSelected?: (ref: SessionRef, model: string, source?: PromptSource) => void;
  getSavedModel?: (ref: SessionRef) => string | undefined;
  // The owner's last permission mode and Fast mode are preferences of the owner's sessions; asking per session lets a Bot's sessions keep clear of them.
  getSavedPermissionMode?: (ref: SessionRef) => PermissionModeId | undefined;
  onPermissionModeSelected?: (ref: SessionRef, mode: PermissionModeId) => void;
  getSavedFastMode?: (ref: SessionRef) => boolean | undefined;
  onFastModeSelected?: (ref: SessionRef, enabled: boolean) => void;
  /** A mode resolved from the saved transcript may also return that validated source. */
  resolveSessionMode?: (ref: SessionRef) => Promise<RuntimeSessionMode | SavedSessionTranscript | undefined>;
  /** Revalidate a previously selected transcript before a cold runtime opens it. */
  resolveSavedTranscript?: (ref: SessionRef) => Promise<SavedSessionTranscript | undefined>;
  captureSessionSource?: (ref: SessionRef, runtime: SessionRuntime, scheduled: boolean) => Promise<string | undefined>;
  onFirstPromptSent?: (ref: SessionRef, isActive: boolean) => boolean | void;
  onPromptAdmitted?: (ref: SessionRef) => void;
  /** Maximum retained runtimes when enough idle sessions are evictable. */
  maxCachedRuntimes?: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Remote Control's view of a runtime
// ─────────────────────────────────────────────────────────────────────────────

/** Who is sending a prompt (or a slash command); a prompt from the desktop's own window is the default. */
export interface PromptSource {
  origin: RemotePromptOrigin;
  /** The sending device when `origin` is `device`. */
  deviceName?: string;
  /** The sending Bot when `origin` is `bot`. */
  fromBotName?: string;
}

/** Recheck remote prompt ownership and attachment admission before the bridge send. */
export interface PromptAdmission {
  composer?: boolean;
  queuePriority?: import('../shared/settings.js').PendingMessagePriority;
  desktopSent?(): void;
  desktopUpdate?(update: import('@lingxi/bridge-client').DesktopStatus | undefined): void;
  observeOnly?: boolean;
  requireIdleFor?: 'desktop' | 'images' | 'files' | 'audio';
  recording?: import('../shared/realtimeAudio').ChatRecording;
  authorize?: () => void;
}

/** How {@link SessionRuntime.runHostTurn} is asked to run a turn. */
export interface HostTurnOptions {
  /** Who the prompt shows as coming from; the host's own by default. */
  source?: PromptSource;
  /** Aborting it cancels the turn, which then ends as `cancelled`. */
  signal?: AbortSignal;
  /** How long a cancelled turn is given to end before it is let go as `cancelled` all the same; ten seconds by default. */
  cancelGraceMs?: number;
  /** Checked immediately before dispatch, after provider account loading. */
  authorize?: () => void;
  /** Called once the engine has been handed the prompt, and not at all when it was not. */
  onSent?: () => void;
}

/** How a turn that {@link SessionRuntime.runHostTurn} ran ended. */
export interface HostTurnResult {
  /** `failed`: the engine reported an error, or the reply was cut short. */
  status: 'completed' | 'failed' | 'cancelled';
  /** The last thing the assistant said in the turn. */
  text: string;
  /** What went wrong, when `status` is `failed`. */
  error?: string;
  /** What the turn cost, in US dollars, when the engine said. */
  costUsd?: number;
}

/**
 * One prompt the user sent, remembered by the runtime because the engine's
 * event stream does not contain prompts (the renderer adds them itself).
 */
export interface PromptJournalEntry {
  /** The runtime's event sequence at the moment the prompt was sent. */
  sequence: number;
  turnId: number;
  text: string;
  origin: RemotePromptOrigin;
  deviceName?: string;
  fromBotName?: string;
  /** The bytes are kept for the latest entries that have images; an older entry keeps only the media type. */
  images: ReadonlyArray<{ media_type: string; base64?: string }>;
}

/** A permission or computer-access request, remembered in the order it arrived among the events. */
export interface InteractionRecord {
  sequence: number;
  record: Extract<RemoteRecord, { type: 'permission_request' | 'computer_access_request' }>;
}

/** What a remote observer is told, in the order things happen. */
export type RemoteObservation =
  | { type: 'event'; envelope: SequencedRuntimeEventEnvelope<ClientEvent> }
  | { type: 'prompt'; entry: PromptJournalEntry }
  | { type: 'prompts_removed' }
  | { type: 'interaction'; interaction: InteractionRecord }
  /** A permission, question or computer-access request became pending or was settled. */
  | { type: 'pending' }
  | { type: 'state'; state: ConnectionState }
  | { type: 'action_readiness'; ready: boolean }
  | { type: 'disposed' };

export type RemoteObserver = (observation: RemoteObservation) => void;

/**
 * Everything a snapshot is built from, read in one go. The arrays and
 * envelopes are the runtime's own (frozen); nothing here may be changed.
 */
export interface RemoteRuntimeView {
  sessionId: string;
  /** Confirmed creation mode, including drafts with no transcript base. */
  sessionMode?: RuntimeSessionMode;
  /** Names this instance of the runtime, so that a recreated runtime never reuses an epoch. */
  runtimeId: string;
  /** `runtimeId` plus the sequence of the current base event: a new base is a new epoch. */
  epoch: string;
  /** Sequence of the base event; 0 while the runtime has none. */
  baseSequence: number;
  base: SequencedRuntimeEventEnvelope<ClientEvent> | undefined;
  /** Exact transcript cursor preceding the retained display base. */
  historyBefore?: TranscriptHistoryCursor;
  /** The retained transcript events after the base, in sequence order. */
  events: readonly SequencedRuntimeEventEnvelope<ClientEvent>[];
  /** The latest `model_changed`, `permission_mode_changed`, `conversation_controls_changed`, `fast_mode_changed` and `slash_command_catalog`. */
  state: readonly SequencedRuntimeEventEnvelope<ClientEvent>[];
  prompts: readonly PromptJournalEntry[];
  interactions: readonly InteractionRecord[];
  /**
   * Earlier records may have been dropped from bounded journals or rewritten
   * into equivalent replay spans, so an older cursor requires a snapshot.
   */
  droppedThroughSequence: number;
  /** The newest sequence handed out. */
  lastSequence: number;
  pending: RemotePending;
  turn: RemoteTurnState;
  controls: ConversationControlsDto | undefined;
  model: string | undefined;
  connection: ConnectionState;
}

export interface WorkspaceLaunchSettings {
  environment: Record<string, string>;
  configHome: string;
  globalConfigPath?: string;
  /** A Bot's own settings are the only file-backed settings its sessions read, whichever folder they run in. */
  userSettingsOnly?: boolean;
  botSkillProfile?: BotSkillProfile;
  /** Main-process only. Identifies the Bot settings and files used by this launch. */
  botLaunchKey?: string;
  /** Digest of the launch-only Bot settings. Never contains user paths. */
  botLaunchBase?: string;
  /** Directories granted to every session of this workspace unless the session carries grants of its own. */
  additionalDirectories?: readonly string[];
}
