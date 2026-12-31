import type { ChatRecording } from '../../shared/realtimeAudio';
import type { DesktopInboxApi } from '../../shared/inbox.js';
import type { ProviderAccountSnapshot } from '../../shared/providerAccounts.js';
import type { SessionHistoryPreview, SessionImagePayload, SessionImageSize, SessionResumePreview, TranscriptHistoryCursor, TranscriptHistoryRead } from '../../shared/sessionHistory.js';
import type { ProviderAccountsApi } from '../../shared/providerAccounts.js';
import type { LocalAppsApi, LocalAppEditRequest } from '../../shared/localApps';
import type { ProjectCreationPurpose, ProjectFolderSelection } from '../../shared/projectCreation';
import type { AccountApi } from '../../shared/account.js';
import type { DesktopTeamsApi } from '../../../../../packages/teams';
import type { DesktopFriendsApi } from '../../../../../packages/teams/friends';
import type { NativeRealtimeAudioRequest, NativeRealtimeAudioCommand, NativeRealtimeAudioState } from '../../shared/realtimeAudio.js';
import type { ScheduledApi } from '../../shared/scheduled';
import type { RemoteControlApi } from '../../shared/remoteControl';
import type { BotsApi } from '../../shared/bots';
import type { VisualizationGuestEvent, VisualizationMount, VisualizationReference, VisualizationStateWrite, VisualizationTheme } from '../../shared/visualization';
import type { GitApi } from '../../shared/git.js';
import type { TerminalApi } from '../../shared/terminal.js';
import type { CronJobDto, SessionUsageContext, SessionUsageRevision } from '@lingxi/bridge-client';
import type {
  AskUserQuestionRequestDto,
  AudioOperationDto,
  ClientEvent,
  ComputerAccessRequestDto,
  ComputerAccessResponseDto,
  ImageRefDto,
  MessageDto,
  NativeUiControlRequest,
  NativeUiControlResponseFor,
  PermissionResponseDto,
  UiClientFrameEventDto,
  UiClientOperation,
  UiClientOperationResponseFor,
  UiControlCallResultDto,
  UiInvalidateEventDto,
} from '@lingxi/bridge-client';
import type { HostPermissionRequest } from '../../shared/permission.js';
import type { AllowedClientCommand } from '../../shared/clientCommands.js';
import type {
  NativeAudioCommand,
  NativeAudioOperationResponse,
  NativeAudioResponse,
  NativeAudioEvent,
  NativeAudioFlowLease,
  NativeBotReplyLease,
} from '../../shared/nativeAudio.js';
import type { PinnedSessionRecord, PublicSettings, SessionRef } from '../../shared/settings.js';
import type { MicrophonePermissionStatus } from '../../shared/microphoneAccess.js';
import type { AudioConfigurationV4 } from '../../shared/generatedAudioConfiguration.js';
import type { SessionCatalogRow, SessionCatalogScope, SessionOpenSelection, SessionMetadataSelection, SessionWorkspaceOperation } from '../../shared/sessionWorkspace.js';
import type { ComposerDraftContent } from '../../shared/composerDraft.js';
import type { ConversationSpace, ConversationSpacesSnapshot } from '../../shared/conversationSpaces.js';

export interface WorkspaceFilePreview {
  kind: 'text' | 'binary';
  path: string;
  size: number;
  content?: string;
  truncated: boolean;
}

export type { AllowedClientCommand } from '../../shared/clientCommands.js';
export type {
  PinnedSessionRecord,
  PublicSettings,
  SessionPinInput,
  SessionRef,
} from '../../shared/settings.js';

export type ConnectionState =
  | { status: 'idle' }
  | { status: 'spawning' }
  | { status: 'restarting' }
  | { status: 'connecting' }
  | { status: 'connected' }
  | { status: 'disconnected'; reason?: string }
  | { status: 'error'; message: string };

export interface RuntimeEventEnvelope<T = unknown> {
  sessionId: string;
  event: T;
}
export interface SequencedRuntimeEventEnvelope<T = unknown> extends RuntimeEventEnvelope<T> {
  sequence: number;
  historyBefore?: TranscriptHistoryCursor;
  historyOverview?: MessageDto[];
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
}
export interface ProjectSessionCatalogState {
  sessions: SessionCatalogRow[];
  error?: string;
}
export interface WorkspaceMetadata {
  path?: string;
  trusted: boolean;
  fingerprint?: string;
  recovery?: {
    state: 'missing';
    message: string;
  };
}
export interface PluginSecretMetadata {
  pluginId: string;
  key: string;
  configured: boolean;
  maskedValue?: string;
  storageError?: string;
  restartRequired?: boolean;
}

export interface PluginSecretCleanupResult {
  pluginId: string;
  status: 'cleared' | 'retained' | 'deferred' | 'partial';
  deletedCount: number;
  failedCount: number;
  restartRequired?: boolean;
}

export interface DiagnosticEntry {
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  source: 'host' | 'bridge';
  message: string;
}
export interface BootstrapState {
  startupSessionRestore?: SessionHistoryPreview;
  scheduledWorkspace?: string;
  conversationSpaces: ConversationSpacesSnapshot;
  revision: number;
  settings: PublicSettings;
  workspace: WorkspaceMetadata;
  activeSession?: SessionRef;
  runtimes: SessionRuntimeSummary[];
  projectCatalogs: Record<string, ProjectSessionCatalogState>;
  /** Whether credentials can be queried without a connected engine. */
  credentialBrokerAvailable?: boolean;
  pendingAskUserQuestions?: AskUserQuestionRequestDto[];
  providerAccountSnapshot?: ProviderAccountSnapshot;
  connection: ConnectionState;
  /** The three numbers the About page shows. `engine` is absent until a bridge runtime has connected at least once. */
  versions: { app: string; electron: string; engine?: { serverName: string; serverProtocol: string; clientProtocol: string } };
}
export interface WorkspaceFileSearchResult { files: string[]; directories?: string[]; truncated: boolean }
export type Unsubscribe = () => void;
export interface NativeAudioApi {
  botVoice: import('../../shared/botVoice.js').DesktopBotAudio | null;
  retainFlow(sessionId: string, leaseId: string, retain: boolean): Promise<void>;
  realtime(command: NativeRealtimeAudioCommand, request?: NativeRealtimeAudioRequest): Promise<void>;
  onRealtimeState(callback: (state: NativeRealtimeAudioState) => void): () => void;
  request(command: NativeAudioCommand, onPreview?: (snapshot: NativeAudioResponse['snapshot']) => void): Promise<NativeAudioResponse>;
  execute(operation: AudioOperationDto, configurationRevision?: number, configurationOverride?: AudioConfigurationV4, flow?: NativeAudioFlowLease | NativeBotReplyLease | 'settings'): Promise<NativeAudioOperationResponse>;
  cancel(flow?: NativeAudioFlowLease | NativeBotReplyLease | 'settings'): Promise<void>;
  finishListen(flow?: NativeAudioFlowLease | 'settings'): Promise<void>;
  onEvent(cb: (event: NativeAudioEvent) => void): Unsubscribe;
}

export interface ModUiApi {
  control<T extends NativeUiControlRequest>(
    sessionId: string,
    request: T,
  ): Promise<UiControlCallResultDto<NativeUiControlResponseFor<T>>>;
  operation<T extends UiClientOperation>(
    sessionId: string,
    operation: T,
  ): Promise<UiClientOperationResponseFor<T>>;
  onFrame(callback: (event: UiClientFrameEventDto) => void): Unsubscribe;
  onInvalidate(callback: (event: UiInvalidateEventDto) => void): Unsubscribe;
}

/** The macOS System Settings deep links this app opens: the computer-access TCC panel's two panes, plus the voice settings page's `microphone` row. */
export type SystemSettingsPane = 'accessibility' | 'screen_recording' | 'microphone' | 'speech_recognition';

export interface VisualizationApi {
  source(sessionId: string, reference: VisualizationReference, kind: 'visualization' | 'page'): Promise<{ title: string; html: string } | null>;
  mount(sessionId: string, reference: VisualizationReference, theme: VisualizationTheme, locale: string, expanded: boolean): Promise<VisualizationMount | null>;
  writeState(sessionId: string, token: string, generation: number, baseVersion: number, modelContent: string, privateContent: string): Promise<VisualizationStateWrite>;
  unmount(sessionId: string, token: string): Promise<void>;
  onGuestEvent(callback: (event: VisualizationGuestEvent) => void): () => void;
}

export interface LingxiApi {
  projectSettings: import('../../shared/projectSettings.js').ProjectSettingsRequest;
  pluginInstallCounts?(): Promise<import('../../shared/pluginInstallCounts.js').PluginInstallCounts>;
  decision: import('../../shared/decision').DecisionApi;
  computerSettings: import('../../shared/computerSettings').ComputerSettingsApi;
  saveImage(request: import('../../shared/imageSave').ImageSaveRequest): Promise<boolean>;
  applicationIcon: import('../../shared/applicationIcon').ApplicationIconApi;
  imChannels?: import('../../shared/imChannels').ImApi;
  mcpPrepare?: import('../../shared/mcpPrepare').McpPrepareApi;
  desktopUpdates?: import('../../shared/desktopUpdates').DesktopUpdatesApi;
  localApps?: LocalAppsApi;
  onLocalAppEdit?(listener: (app: LocalAppEditRequest) => void): () => void;
  scheduled?: ScheduledApi;
  remoteControl?: RemoteControlApi;
  bots?: BotsApi;
  git?: GitApi;
  terminal: TerminalApi;
  getPathForFile(file: File): string;
  platform: NodeJS.Platform;
  isElectron: true;
  accountSkills: import('../../shared/accountSkills.js').AccountSkillsApi;
  safety?: import('../../shared/desktopSafety.js').DesktopSafetyApi;
  account: AccountApi;
  inbox: DesktopInboxApi;
  teams: DesktopTeamsApi;
  friends: DesktopFriendsApi;
  bootstrap(): Promise<BootstrapState>;
  settings(): Promise<PublicSettings>;
  openSettingsFile(path: string): Promise<void>;
  updateSettings(patch: {
    telemetryEnabled?: boolean;
    theme?: 'dark' | 'light' | 'system';
    collapseThoughtsByDefault?: boolean;
    botsKeepAwake?: boolean;
    pendingMessagePriority?: PublicSettings['pendingMessagePriority'];
    voiceFlowUseNow?: boolean;
    audioDurationSeconds?: number;
    model?: string | null;
    apiBaseUrl?: string | null;
    voice?: unknown;
    voiceRevision?: number;
    notifications?: unknown;
    modelPickerVisibility?: unknown;
    sidebar?: unknown;
  }): Promise<PublicSettings>;
  pickWorkspace(): Promise<WorkspaceMetadata | null>;
  pickProjectFolder(purpose?: ProjectCreationPurpose, appendTo?: string): Promise<ProjectFolderSelection | null>;
  defaultAppProjectFolder(): Promise<ProjectFolderSelection | null>;
  createProject(selectionId: string, directoryName?: string, additionalSelectionIds?: readonly string[]): Promise<WorkspaceMetadata>;
  setWorkspace(path: string): Promise<WorkspaceMetadata>;
  openProject(path: string): Promise<BootstrapState>;
  removeProject(path: string): Promise<BootstrapState>;
  setSessionPinned(session: SessionPinInput, pinned: boolean): Promise<PublicSettings>;
  searchWorkspaceFiles(query: string): Promise<WorkspaceFileSearchResult>;
  previewWorkspaceFile(sessionId: string, path: string): Promise<WorkspaceFilePreview>;
  getSessionUsageContext(revision: SessionUsageRevision): Promise<SessionUsageContext>;
  providerAccounts: ProviderAccountsApi;
  providerVault?: import('../../shared/providerVault.js').ProviderVaultApi;
  providerSettings(patch?: Record<string, unknown>, expected?: Record<string, unknown>): Promise<import('../../shared/providerAccounts.js').HostProviderSettings>;
  pluginSecret(pluginId: string, key: string): Promise<PluginSecretMetadata>;
  setPluginSecret(pluginId: string, key: string, secret: string): Promise<PluginSecretMetadata>;
  clearPluginSecret(pluginId: string, key: string): Promise<PluginSecretMetadata>;
  cleanupPluginSecretsAfterUninstall?(pluginId: string, lastScopeRemoved: true): Promise<PluginSecretCleanupResult>;
  restartBridge(sessionId: string): Promise<void>;
  diagnostics(): Promise<DiagnosticEntry[]>;
  reportSessionRecovery?(sample: import('../../shared/sessionRecovery').SessionRecoveryDiagnostic): void;
  copyDiagnostics(): Promise<void>;
  copyText(text: string): Promise<void>;
  recordAssistantFeedback?(feedback: import('../../../../../packages/chat-ui/responseReaction').ResponseReaction): Promise<void>;
  setInterfaceLocale(locale: string, followSystem: boolean): Promise<void>;
  exportDiagnostics(): Promise<string | null>;
  listProjectSessions(projectPath: string, scope?: SessionCatalogScope): Promise<ProjectSessionCatalogState & { projectPath: string; conversationSpaces: ConversationSpacesSnapshot }>;
  updateSessionWorkspace(sessionId: string, operation: SessionWorkspaceOperation): Promise<BootstrapState | null>;
  newSession(projectPath: string | null, model?: string, purpose?: import('../../shared/settings').NewSessionPurpose): Promise<BootstrapState>;
  switchConversationSpace(mode: ConversationSpace): Promise<BootstrapState>;
  readComposerDraft(scope: string, sessionId: string): Promise<ComposerDraftContent | null>;
  saveComposerDraft(scope: string, sessionId: string, content: ComposerDraftContent | null): Promise<void>;
  branchSession(sourceId: string, messageUuid: string): Promise<BootstrapState | null>;
  prepareSessionHandoff(sourceId: string, target: ConversationSpace, requestId: string, retry?: boolean, targetProjectId?: string | null): Promise<{ snapshot: BootstrapState; summary: string; requestId: string } | null>;
  cancelSessionHandoff(requestId: string): Promise<void>;
  onConversationShown?(callback: (snapshot: BootstrapState) => void): Unsubscribe;
  openSession(projectPath: string, sessionId: string, selection?: SessionOpenSelection, linkedMode?: import('../../shared/conversationSpaces').ConversationSpace, authoringAppId?: string, authoringVersion?: number): Promise<BootstrapState>;
  openSessionWithPreview?(projectPath: string, sessionId: string, selection: SessionOpenSelection | undefined, linkedMode: ConversationSpace | undefined, requestId: string): Promise<BootstrapState>;
  onSessionResumePreview?(callback: (preview: SessionResumePreview) => void): Unsubscribe;
  onStartupRestoreChanged?(callback: () => void): Unsubscribe;
  loadSessionHistory(sessionId: string, before: TranscriptHistoryCursor, requestId?: string): Promise<TranscriptHistoryRead>;
  cancelSessionHistory(requestId: string): Promise<void>;
  loadSessionImage(sessionId: string, reference: string, size: SessionImageSize, requestId?: string): Promise<SessionImagePayload>;
  cancelSessionImage(requestId: string): Promise<void>;
  prepareSessionMetadata(projectPath: string, sessionId: string, selection?: SessionOpenSelection): Promise<SessionMetadataSelection>;
  releaseSessionMetadata(selection: SessionMetadataSelection): Promise<void>;
  preflightSessionArchive(projectPath: string, sessionId: string, selection: SessionMetadataSelection): Promise<CronJobDto[]>;
  archiveSession(projectPath: string, sessionId: string, selection: SessionMetadataSelection): Promise<BootstrapState>;
  touchSession(projectPath: string, sessionId: string, selection?: SessionOpenSelection): Promise<ProjectSessionCatalogState & { projectPath: string }>;
  renameSession(projectPath: string, sessionId: string, title: string, selection: SessionMetadataSelection): Promise<ProjectSessionCatalogState & { projectPath: string }>;
  clearSession(sessionId: string, name?: string): Promise<void>;
  sendPrompt(sessionId: string, text: string, images?: ImageRefDto[], turnId?: number, visualizationContext?: VisualizationReference, recording?: ChatRecording, flowLeaseId?: string, draftScope?: string): Promise<void | 'withdrawn'>;
  withdrawPendingPrompt(sessionId: string, turnId: number): Promise<{ foregroundActive: boolean } | null>;
  approve(sessionId: string, requestId: number, response?: PermissionResponseDto): Promise<void>;
  deny(sessionId: string, requestId: number): Promise<void>;
  approveComputerAccess(sessionId: string, requestId: number, response: ComputerAccessResponseDto): Promise<void>;
  denyComputerAccess(sessionId: string, requestId: number): Promise<void>;
  answerAskUserQuestion(sessionId: string, requestId: number, answers: Record<string, string>): Promise<void>;
  cancelAskUserQuestion(sessionId: string, requestId: number): Promise<void>;
  openSystemSettings(pane: SystemSettingsPane): Promise<void>;
  /** The OS microphone grant, read in the main process — see `shared/microphoneAccess.ts` for why the renderer cannot read it itself. */
  microphoneAccess(): Promise<MicrophonePermissionStatus>;
  cancel(sessionId: string, turnId?: number): Promise<void>;
  command(sessionId: string, command: AllowedClientCommand): Promise<void>;
  connectionState(sessionId: string): Promise<ConnectionState>;
  onEvent(cb: (event: SequencedRuntimeEventEnvelope<ClientEvent>) => void): Unsubscribe;
  onPromptIncorporated(cb: (payload: { sessionId: string; turnId: number }) => void): Unsubscribe;
  onPermission(cb: (request: RuntimeEventEnvelope<HostPermissionRequest>) => void): Unsubscribe;
  onComputerAccess(cb: (request: RuntimeEventEnvelope<ComputerAccessRequestDto>) => void): Unsubscribe;
  onConnectionStateChanged(cb: (state: RuntimeEventEnvelope<ConnectionState>) => void): Unsubscribe;
  deepLinks: {
    copySessionLink(projectPath: string, sessionId: string, messageUuid?: string): Promise<void>;
    next(): Promise<{ id: string; target: import('../../../../../packages/deep-links/index').DeepLinkTarget; projectPath?: string } | null>;
    acknowledge(id: string, error?: string): Promise<void>;
    onAvailable(callback: () => void): Unsubscribe;
  };
  onApplicationMenu(cb: (action: import('../../shared/applicationMenu').ApplicationMenuAction) => void): Unsubscribe;
  /** The voice conversation shown above every app; null when it ended. */
  voiceOverlay: {
    update(view: import('../../shared/voiceOverlay').VoiceOverlayView | null): void;
    onAction(callback: (action: import('../../shared/voiceOverlay').VoiceOverlayAction) => void): Unsubscribe;
  };
  audio: NativeAudioApi;
  visualization: VisualizationApi;
  modUi: ModUiApi;
}

declare global {
  interface Window {
    lingxi?: LingxiApi;
  }
}
