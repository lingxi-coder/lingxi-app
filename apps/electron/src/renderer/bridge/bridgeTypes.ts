import type { ChatRecording } from '../../shared/realtimeAudio';
import type { ProviderAccountsApi } from '../../shared/providerAccounts';
import type { NativeRealtimeAudioCommand, NativeRealtimeAudioState } from '../../shared/realtimeAudio.js';
import type {
  AgentDto,
  AskUserQuestionRequestDto,
  AudioOperationDto,
  ClientEvent,
  ComputerAccessRequestDto,
  ComputerAccessResponseDto,
  ConfigurationDomainDto,
  CronJobDto,
  CronRequestDto,
  CronRunDto,
  FusionAdminCommandDto,
  HookAdminCommandDto,
  HookDto,
  ImageRefDto,
  McpAdminCommandDto,
  NativeProactivityLevelDto,
  PermissionBehaviorDto,
  PermissionModeId,
  PermissionResponseDto,
  PluginAdminCommandDto,
  ReasoningSelectionDto,
  SkillAdminCommandDto,
  SessionUsageContext,
  SessionUsageRevision,
  WritableScopeDto,
} from '@lingxi/bridge-client';
import type { AudioConfigurationV4 } from '../../shared/generatedAudioConfiguration.js';
import type {
  MicrophonePermissionStatus as VoicePermissionStatus,
} from '../../shared/microphoneAccess.js';
import type {
  NativeAudioCommand,
  NativeAudioCommandResult,
  NativeAudioOperationResponse,
  NativeAudioFlowLease,
  NativeBotReplyLease,
  NativeAudioSnapshot,
} from '../../shared/nativeAudio.js';
import type { NotificationPreferences } from '../../shared/notificationPreferences.js';
import type { HostPermissionRequest } from '../../shared/permission.js';
import type { ScheduledContext, ScheduledScope } from '../../shared/scheduled.js';
import type { ModelPickerVisibilitySettings, PendingMessagePriority } from '../../shared/settings.js';
import type { SessionCatalogScope, SessionOpenSelection, SessionMetadataSelection, SessionWorkspaceOperation } from '../../shared/sessionWorkspace.js';
import type { VoicePreferences } from '../../shared/voicePreferences.js';
import type { VisualizationContextChip, VisualizationFollowup } from '../model/runItem.js';
import type { ConversationState, UsageSnapshot } from './conversation.js';
import type { DesktopState } from './desktopState.js';
import type {
  BootstrapState,
  ConnectionState,
  DiagnosticEntry,
  PluginSecretCleanupResult,
  PluginSecretMetadata,
  ProjectSessionCatalogState,
  SessionPinInput,
  SessionRef,
  SystemSettingsPane,
  WorkspaceFilePreview,
  WorkspaceFileSearchResult,
  WorkspaceMetadata,
} from './lingxi.js';
import type {
  RuntimeCenterItemRef,
  RuntimeCenterSection,
  RuntimeCenterState,
} from './runtimeCenterState.js';
import type { SlashCommandTerminalResult } from './slashCommandTerminals.js';

/**
 * The wire shape of `ClientEvent::SettingsSnapshot`, unparsed. The settings
 * shell (not this hook) turns its JSON-string fields into structured data —
 * this hook's job stops at "the latest one the engine sent", the same way
 * `bootstrap` stops at the raw `BootstrapState` DTO without interpreting it.
 */
export type SettingsSnapshotEvent = Extract<ClientEvent, { type: 'settings_snapshot' }>;

/** The wire shape of the MCP server listing (`ClientEvent::McpServers`), unparsed — same "latest one wins, one per app not per session" treatment as {@link SettingsSnapshotEvent}. */
export type McpServersEvent = Extract<ClientEvent, { type: 'mcp_servers' }>;

/** The wire shape of the discovered-skills listing (`ClientEvent::Skills`), unparsed. */
export type SkillsEvent = Extract<ClientEvent, { type: 'skills' }>;

export type ConfigurationOperationEvent = Extract<ClientEvent, { type: 'configuration_operation' }>;

export type SkillCatalogEvent = Extract<ClientEvent, { type: 'skill_catalog' }>;

export type SkillDocumentEvent = Extract<ClientEvent, { type: 'skill_document' }>;

export type McpConfigurationSnapshotEvent = Extract<ClientEvent, { type: 'mcp_configuration_snapshot' }>;
export type FusionCatalogEvent = Extract<ClientEvent, { type: 'fusion_catalog' }>;

export type PluginCatalogEvent = Extract<ClientEvent, { type: 'plugin_catalog' }>;

export type TrackedPromptPurpose = 'composer' | 'flow';

export interface DesktopTurnToken {
  readonly sessionId: string;
  readonly clientTurnId: string;
  readonly purpose: TrackedPromptPurpose;
  /** Correlates admission and cancellation before the first engine event. */
  readonly turnId?: number;
}

export type TrackedSpeechTerminal = 'turn_ended' | 'stale' | 'withdrawn' | 'incorporated' | 'cancelled' | 'api_error' | 'quota_exhausted';

export interface TrackedSpeechEvent {
  readonly type: 'started' | 'delta' | 'message' | 'quota_exhausted' | 'api_error' | 'completion';
  readonly token: DesktopTurnToken;
  readonly text: string;
  readonly sequence: number;
  readonly turnId?: number;
  readonly terminal?: TrackedSpeechTerminal;
}

export interface UseBridge {
  /** This settings surface targets files in a directory without a conversation runtime. */
  settingsOnly?: boolean;
  projectSettings?: import('../../shared/projectSettings.js').ProjectSettingsRequest;
  providerSettings?: Record<string, unknown>;
  providerSettingsLocked?: string[];
  providerSettingsError?: string;
  providerSettingsApplyPending?: boolean;
  providerAccounts?: ProviderAccountsApi;
  readonly providerAccountsRefreshing?: boolean;
  linkDraft: { sessionId: string; text: string; requestId: string } | null;
  /** The successful navigation that turned a temporary editor into a real session. */
  readonly draftAdoption?: { pendingId: string; sessionId: string };
  readonly draftPreviews?: ReadonlyMap<string, string>;
  noteDraftStored?(sessionId: string, preview: string | null): void;
  offerLinkDraft(value: { sessionId: string; text: string; requestId: string }): void;
  clearLinkDraft(): void;
  /** Stable per-renderer identity shared by ui_attach and parent UI requests. */
  readonly uiSurfaceClientId: string;
  updatePromptSuggestionContext(context: { session_id: string; focus: 'focused' | 'blurred' | 'unknown'; input_empty: boolean; pending_permission: boolean; elicitation_active: boolean }): Promise<void>;
  promptSuggestionFeedback(sessionId: string, uuid: string, action: 'shown' | 'accepted' | 'dismissed'): Promise<void>;
  readonly hosted: boolean;
  readonly loading: boolean;
  readonly bootstrap: BootstrapState | null;
  readonly settingsSnapshotEvent: SettingsSnapshotEvent | null;
  readonly mcpServersEvent: McpServersEvent | null;
  readonly skillsEvent: SkillsEvent | null;
  readonly skillCatalogEvent: SkillCatalogEvent | null;
  readonly skillDocumentEvent: SkillDocumentEvent | null;
  readonly mcpConfigurationSnapshotEvent: McpConfigurationSnapshotEvent | null;
  readonly fusionCatalogEvent: FusionCatalogEvent | null;
  readonly pluginCatalogEvent: PluginCatalogEvent | null;
  readonly configurationOperations: Readonly<Partial<Record<ConfigurationDomainDto, ConfigurationOperationEvent>>>;
  readonly activeSession: SessionRef | undefined;
  /** The Bot whose chat is displayed. A Bot's folder is not a project, so project-only parts of the window leave such a chat alone. */
  readonly activeBotId: string | undefined;
  readonly sessionLoading: boolean;
  readonly resumeApprovalPending: boolean;
  readonly sessionResumePreview?: { conversation: ConversationState; pickerRequestId?: number };
  readonly history: import('../../shared/sessionHistory.js').TranscriptHistoryState;
  loadMoreHistory(): Promise<void>;
  prepareHistory?(): void;
  readonly connection: ConnectionState;
  readonly connected: boolean;
  readonly conversation: ConversationState;
  readonly desktop: DesktopState;
  readonly hooksCatalog: readonly HookDto[];
  readonly agentCatalog: readonly AgentDto[];
  readonly cost: DesktopState['lastCost'];
  readonly lastCompaction: DesktopState['lastCompaction'];
  readonly retryState: DesktopState['lastApiRetry'];
  readonly runtimeCenter: RuntimeCenterState;
  readonly usage: UsageSnapshot | null;
  readonly running: boolean;
  readonly isCancelling: boolean;
  readonly pendingPermission: HostPermissionRequest | null;
  readonly pendingComputerAccess: ComputerAccessRequestDto | null;
  readonly pendingAskUserQuestion: AskUserQuestionRequestDto | null;
  readonly error: string | null;
  readonly audioSnapshot: NativeAudioSnapshot;
  readonly audioRealtimeState: NativeRealtimeAudioState;
  audioRealtimeCommand(command: NativeRealtimeAudioCommand, requestId?: string): Promise<void>;
  clearError(): void;
  dismissCommandResult(): void;
  sendTrackedPrompt(
    text: string,
    images?: ImageRefDto[],
    imageNames?: string[],
    filePaths?: string[],
    options?: { purpose?: TrackedPromptPurpose; visualizationContext?: VisualizationContextChip; sessionId?: string; recording?: ChatRecording; flowLeaseId?: string; draftScope?: string },
  ): { token: DesktopTurnToken; queued: Promise<void> } | null;
  /** A follow-up a widget in the active session drafted, until the composer takes it. */
  readonly visualizationFollowup: VisualizationFollowup | null;
  offerVisualizationFollowup(followup: VisualizationFollowup): void;
  clearVisualizationFollowup(): void;
  subscribeTrackedSpeech(token: DesktopTurnToken, listener: (event: TrackedSpeechEvent) => void): () => void;
  sendPrompt(text: string, images?: ImageRefDto[], imageNames?: string[], filePaths?: string[]): Promise<void>;
  runSlashCommand(raw: string, images: ImageRefDto[], onTerminal?: (result: SlashCommandTerminalResult) => void): Promise<boolean>;
  /** Echo a slash line the desktop is handling locally; makes no `running` claim. */
  beginLocalCommand(raw: string): Promise<void>;
  /** Push a locally-produced command's own output into the transcript. */
  emitCommandOutput(output: string, isError: boolean, sessionId?: string): void;
  cancel(turnId?: number): Promise<void>;
  cancelTrackedPrompt(token: DesktopTurnToken): Promise<void>;
  canWithdrawPendingPrompt(sessionId: string, rowToken: string): boolean;
  withdrawPendingPrompt(sessionId: string, prompt: ConversationState['items'][number], canRestore: () => boolean): Promise<DesktopTurnToken | null>;
  approve(requestId: number, response?: PermissionResponseDto): Promise<void>;
  deny(requestId: number): Promise<void>;
  approveComputerAccess(requestId: number, response: ComputerAccessResponseDto, rememberRevision?: string): Promise<void>;
  denyComputerAccess(requestId: number): Promise<void>;
  answerAskUserQuestion(requestId: number, answers: Record<string, string>): Promise<void>;
  cancelAskUserQuestion(requestId: number): Promise<void>;
  openSystemSettings(pane: SystemSettingsPane): Promise<void>;
  /**
   * The OS microphone grant, read by the MAIN process
   * (`systemPreferences.getMediaAccessStatus`). The renderer has no honest
   * equivalent — `navigator.permissions.query({name:'microphone'})` reports
   * the page permission this app grants itself — so the voice settings page
   * asks through here. Never rejects: an unreachable host, a failed IPC call
   * or an answer this renderer cannot interpret are all `'unavailable'`
   * ("cannot determine"), which the 麦克风权限 row renders as 无法确定. It is
   * deliberately NOT routed through `capture`: a permission probe that the
   * page already renders as an honest state has nothing to say in the
   * shell's global error banner.
   */
  microphonePermission(): Promise<VoicePermissionStatus>;
  addProject(purpose?: import('../../shared/projectCreation').ProjectCreationPurpose): Promise<WorkspaceMetadata | null>;
  readonly projectCreationOpen: boolean;
  readonly projectCreationPurpose: import('../../shared/projectCreation').ProjectCreationPurpose;
  pickProjectFolder(appendTo?: string): Promise<import('../../shared/projectCreation').ProjectFolderSelection | null>;
  defaultAppProjectFolder(): Promise<import('../../shared/projectCreation').ProjectFolderSelection | null>;
  confirmProjectCreation(selectionId: string, directoryName?: string, additionalSelectionIds?: readonly string[]): Promise<void>;
  cancelProjectCreation(): void;
  activateProject(path: string): Promise<WorkspaceMetadata | null>;
  openProject(path: string): Promise<void>;
  removeProject(path: string): Promise<void>;
  /** Save sidebar preferences; the keys left out keep their saved value. */
  updateSidebarPreferences(preferences: Partial<import('../../shared/settings').SidebarPreferences>): Promise<void>;
  prepareSessionMetadata(projectPath: string, sessionId: string, selection?: SessionOpenSelection): Promise<SessionMetadataSelection>;
  releaseSessionMetadata(selection: SessionMetadataSelection): Promise<void>;
  preflightSessionArchive(projectPath: string, sessionId: string, selection: SessionMetadataSelection): Promise<CronJobDto[]>;
  archiveSession(projectPath: string, sessionId: string, selection: SessionMetadataSelection): Promise<void>;
  touchSession(projectPath: string, sessionId: string, selection?: SessionOpenSelection): Promise<void>;
  renameSession(projectPath: string, sessionId: string, title: string, selection: SessionMetadataSelection): Promise<void>;
  setSessionPinned(session: SessionPinInput, pinned: boolean): Promise<void>;
  openSession(projectPath: string, sessionId: string, selection?: SessionOpenSelection, linkedMode?: import('../../shared/conversationSpaces').ConversationSpace, authoringAppId?: string, authoringVersion?: number, pickerRequestId?: number): Promise<SessionRef | false>;
  /** Show a chat of a Bot in the chat view; a new one when `sessionId` is absent, in the folder `workspaceId` names (the Bot's own if it is left out). Rejects with the reason it could not start. */
  openBotSession(botId: string, sessionId?: string, transcriptPath?: string, workspaceId?: string): Promise<import('../../shared/bots').BotSessionRefUi>;
  /** Follow the host, which made a chat of a Bot the displayed one on its own (the owner clicked a notification). */
  showBotSession(session: import('../../shared/bots').BotSessionRefUi): Promise<void>;
  deleteBot(botId: string): Promise<void>;
  pickBotFolder(): Promise<import('../../shared/projectCreation').ProjectFolderSelection | null>;
  listProjectSessions(projectPath: string, scope?: SessionCatalogScope): Promise<(ProjectSessionCatalogState & { projectPath: string }) | undefined>;
  updateSessionWorkspace(sessionId: string, operation: SessionWorkspaceOperation): Promise<BootstrapState | null>;
  sessionRuntimeStatus(sessionId: string): SessionRuntimeStatus | undefined;
  searchWorkspaceFiles(query: string): Promise<WorkspaceFileSearchResult>;
  pluginSecret(pluginId: string, key: string): Promise<PluginSecretMetadata>;
  setPluginSecret(pluginId: string, key: string, secret: string): Promise<PluginSecretMetadata>;
  clearPluginSecret(pluginId: string, key: string): Promise<PluginSecretMetadata>;
  cleanupPluginSecretsAfterUninstall?(pluginId: string, lastScopeRemoved: true): Promise<PluginSecretCleanupResult>;
  setThemePreference(theme: 'dark' | 'light' | 'system'): Promise<void>;
  setPendingMessagePriority(priority: PendingMessagePriority): Promise<void>;
  setVoiceFlowUseNow(enabled: boolean): Promise<void>;
  setCollapseThoughtsByDefault(collapseThoughtsByDefault: boolean): Promise<void>;
  /** Keep this computer awake while Bots work; the host holds the preference and acts on it. */
  setAudioDurationSeconds(seconds: number): Promise<void>;
  setBotsKeepAwake(botsKeepAwake: boolean): Promise<void>;
  /**
   * Writes the WHOLE notification-preferences object at once, like
   * `setVoicePreferences`. The main process pushes the result straight at
   * `HostNotifier`, which holds armed timers and so cannot notice a change it
   * is not told about.
   */
  setNotificationPreferences(notifications: NotificationPreferences): Promise<void>;
  /** The device-level (Electron store) custom API base URL override — `null` clears it. Distinct from `updateEngineSettings` below, which writes to an engine settings FILE layer. */
  setApiBaseUrl(apiBaseUrl: string | null): Promise<void>;
  /**
   * Writes the WHOLE voice-preferences object at once, through the same
   * device-settings path `setThemePreference`/`setApiBaseUrl` already use
   * (`host.updateSettings({ voice })` → `SettingsStore.update()` →
   * `parseVoicePreferences`, Task 4). The voice settings page is the only
   * caller and always supplies a complete `VoicePreferences`, matching how
   * both phones persist voice settings (whole-snapshot writes, never a
   * partial per-field merge) — see `shared/voicePreferences.ts`'s own doc.
   * Never restarts the bridge: unlike `model`/`apiBaseUrl`, nothing here
   * changes what the running engine talks to.
   */
  setVoicePreferences(voice: VoicePreferences, expectedRevision: number): Promise<void>;
  setModelPickerVisibility(modelPickerVisibility: ModelPickerVisibilitySettings): Promise<void>;
  /**
   * Writes a JSON-object patch into one engine settings file layer via the
   * `update_settings` wire command (`patch_json`; a `null` value in the patch
   * deletes that key at this layer). This is the ONLY write path a `layered`
   * settings page (`nav.ts`'s `layered: true`) has — there is no per-key
   * command for `settings.providers` / `settings.routing`, unlike
   * `permissions`/`workspace directories`, which get their own typed
   * commands. Refetches the snapshot afterward so the page's own `snapshot`
   * prop reflects the write without a separate caller-side refresh call.
   */
  updateEngineSettings(destination: 'user' | 'project' | 'local', patch: Record<string, unknown>): Promise<void>;
  /** Save provider settings and wait for confirmation from the persisted file layer. */
  updateProviderSettings(patch: Record<string, unknown>): Promise<void>;
  /** Reads provider settings again after the main process changed them (a provider pulled from the cloud vault). */
  reloadProviderSettings?(): Promise<void>;
  /**
   * `update_permission_rules` — the ONLY write path for `permissions.{allow,deny,ask}`.
   * `apply_patch` refuses the `permissions` key outright, so there is no
   * generic-patch alternative to fall back to. `add`/`remove` are rule
   * strings; parsing is infallible on the engine side
   * (`PermissionRuleValue::from_rule_string` degrades malformed input to a
   * bare tool name, matching claude-code) — this wrapper does not validate
   * or reject anything either. Refetches the snapshot afterward so the
   * page renders the ACTUALLY persisted (possibly normalised) rule text,
   * never an optimistic echo of the raw input.
   */
  updatePermissionRules(
    destination: WritableScopeDto, behavior: PermissionBehaviorDto, add: string[], remove: string[],
  ): Promise<void>;
  /**
   * `set_default_permission_mode` — persists `permissions.defaultMode`.
   * The engine deliberately refuses `"bypassPermissions"` here (returns
   * `Ok(false)` and emits a `Rejected` error event) as a security property,
   * not a bug — see `permission::persist_permission_mode`. This wrapper
   * does not special-case that mode; it always refetches the snapshot
   * afterward so a caller can tell a refusal apart from a success by
   * comparing the requested mode against what the snapshot actually shows.
   */
  setDefaultPermissionMode(destination: WritableScopeDto, mode: string): Promise<void>;
  /** `update_workspace_directories` — the dedicated writer for `permissions.additionalDirectories`, same add/remove-delta shape as {@link updatePermissionRules}. */
  updateWorkspaceDirectories(destination: WritableScopeDto, add: string[], remove: string[]): Promise<void>;
  /** Re-pulls the MCP server listing (`refresh_listings{mcp}` → `ClientEvent::McpServers`). This is a RUNNING/merged view (name, status, transport) with no per-scope provenance — see `McpServers.tsx`'s own doc comment for why the page cannot decompose it by scope. */
  refreshMcpServers(): Promise<void>;
  /** Re-pulls the discovered-skills listing (`refresh_listings{skills}` → `ClientEvent::Skills`). Directory-discovered, NOT layered — `Skills.tsx` reads this the same way regardless of `editingLayer`. */
  refreshSkills(): Promise<void>;
  /** `upsert_mcp_server` — writes one server definition into exactly the named scope's own storage location (`~/.lingxi.json` for User/Local, `<project>/.mcp.json` for Project). Refetches the MCP listing afterward. `config` is a plain JS object; this wrapper owns the `JSON.stringify` the wire's `config_json: String` field requires. */
  upsertMcpServer(scope: WritableScopeDto, name: string, config: Record<string, unknown>): Promise<void>;
  /** `remove_mcp_server` — idempotent removal from exactly the named scope. Refetches the MCP listing afterward. */
  removeMcpServer(scope: WritableScopeDto, name: string): Promise<void>;
  /** Native Desktop skill administration. Write commands resolve only after the correlated terminal operation event. */
  scheduledScopes: ScheduledScope[];
  /** Ask the host for the scopes again, as when a Bot was made, renamed or deleted. */
  refreshScheduledScopes(): void;
  scheduledContext(scopeId: string): Promise<ScheduledContext>;
  /** `folderId` names the folder of a Bot that its routine runs in, when the routine is made or changed. */
  manageScheduled(scopeId: string, request: CronRequestDto, folderId?: string): Promise<CronJobDto[]>;
  /** The folder each routine of a Bot runs in, by routine id; a routine that is not listed runs in the Bot's own folder. */
  scheduledRoutineFolders(scopeId: string): Promise<Record<string, string>>;
  readScheduledHistory(scopeId: string, jobId: string): Promise<CronRunDto[]>;
  openScheduledSession(scopeId: string, sessionId: string): Promise<boolean>;
  skillAdmin(command: SkillAdminCommandDto): Promise<ConfigurationOperationEvent | void>;
  /** Native Desktop MCP administration with strict validation, revision/CAS, approval, and live reconcile. */
  mcpAdmin(command: McpAdminCommandDto): Promise<ConfigurationOperationEvent | void>;
  fusionAdmin(command: FusionAdminCommandDto): Promise<ConfigurationOperationEvent | void>;
  /** Native Desktop plugin catalog/package/config administration. */
  pluginAdmin(command: PluginAdminCommandDto): Promise<ConfigurationOperationEvent | void>;
  /** Native Desktop hook document validation and persistence. */
  hookAdmin(command: HookAdminCommandDto): Promise<ConfigurationOperationEvent | void>;
  restartBridge(sessionId?: string): Promise<void>;
  refreshDiagnostics(): Promise<DiagnosticEntry[]>;
  copyDiagnostics(): Promise<void>;
  copyText(text: string): Promise<void>;
  exportDiagnostics(): Promise<string | null>;
  audioRequest(command: NativeAudioCommand, onPreview?: (snapshot: NativeAudioSnapshot) => void): Promise<NativeAudioCommandResult>;
  audioExecute(operation: AudioOperationDto, configurationRevision?: number, configurationOverride?: AudioConfigurationV4, flow?: NativeAudioFlowLease | NativeBotReplyLease | 'settings'): Promise<NativeAudioOperationResponse>;
  audioCancel(flow?: NativeAudioFlowLease | NativeBotReplyLease | 'settings'): Promise<void>;
  audioRetainFlow(sessionId: string, leaseId: string, retain: boolean): Promise<void>;
  audioFinishListen(flow?: NativeAudioFlowLease | 'settings'): Promise<void>;
  refresh(): Promise<void>;
  newSession(projectPath?: string, purpose?: import('../../shared/settings').NewSessionPurpose): Promise<import("../../shared/settings").SessionRef | undefined>;
  resumeSession(sessionId: string): Promise<void>;
  switchConversationSpace(mode: 'chat' | 'code'): Promise<boolean>;
  branchSession(sourceId: string, messageUuid: string): Promise<void>;
  readonly handoffPending: boolean;
  readonly handoffRetryAvailable: boolean;
  /** Pass null for a new global handoff. Omit the argument only to retry. */
  prepareSessionHandoff(targetProjectId?: string | null): Promise<void>;
  cancelSessionHandoff(): Promise<void>;
  openHandoffSource(source: import('../../shared/conversationSpaces').HandoffBacklink): Promise<void>;
  setModel(model: string): Promise<void>;
  setReasoningSelection(selection: ReasoningSelectionDto): Promise<void>;
  setFastMode(enabled: boolean): Promise<void>;
  setPlanMode(enabled: boolean): Promise<void>;
  setPermissionMode(mode: PermissionModeId): Promise<void>;
  initializeProactivity(proactivity: boolean, reinitialize?: boolean): Promise<void>;
  setProactivityLevel(level: NativeProactivityLevelDto, offerBypass?: boolean): Promise<void>;
  forceCompact(instructions?: string): Promise<void>;
  clearSession(name?: string): Promise<void>;
  refreshTasks(options?: { preserve?: boolean }): Promise<void>;
  refreshHooks(): Promise<void>;
  refreshAgents(): Promise<void>;
  refreshStatus(): Promise<void>;
  refreshDoctor(): Promise<void>;
  /** Re-pulls the live engine slash-command registry for completion and the command palette. */
  refreshSlashCommands(): Promise<void>;
  /**
   * Re-pulls everything the model picker shows: the catalog (`ModelList` +
   * `ProviderModelCatalog`) and the reasoning controls.
   *
   * The once-per-connection listing batch is the only other thing that asks for
   * either, so without this a single lost reply left the picker with nothing to
   * offer — and its Effort row dead — until the app was restarted.
   */
  refreshModelPicker(trigger?: 'settings' | 'manual'): Promise<void>;
  refreshSessionAgents(): Promise<void>;
  loadSessionAgentTranscript(agentId: string): Promise<void>;
  openRuntimeItem(item: RuntimeCenterItemRef): void;
  closeRuntimeItem(item: RuntimeCenterItemRef): void;
  setRuntimeCenterOverviewOpen(open: boolean): void;
  setRuntimeInspectorOpen(open: boolean): void;
  toggleRuntimeCenterSection(section: RuntimeCenterSection): void;
  previewWorkspaceFile(path: string): Promise<WorkspaceFilePreview>;
  getSessionUsageContext?: (revision: SessionUsageRevision) => Promise<SessionUsageContext>;
  taskOutput(taskId: string, incremental?: boolean): Promise<void>;
  stopTask(taskId: string): Promise<void>;
  refreshSettingsSnapshot(): Promise<void>;
}

export interface SessionRuntimeStatus {
  readonly backgroundAgentsRunning?: boolean;
  readonly connection: ConnectionState;
  readonly turnActive: boolean;
  readonly pendingInteractions: number;
  readonly pendingAskUserQuestions: number;
  readonly error?: string;
}
