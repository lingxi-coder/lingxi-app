import { CH_BROWSER_PANEL } from '../shared/browserPanel.js';
import { desktopFeatures } from '../shared/releaseFeatures.js';
import { CH_BOT_DESKTOP, CH_BOT_DESKTOP_CHANGED, type DesktopView } from '../shared/botDesktop.js';
import { createPresenceRouter } from './presenceRouter.js';
import type { ChatRecording } from '../shared/realtimeAudio';
import { inboxApi } from './inbox.js';
import type { DesktopInboxApi } from '../shared/inbox.js';
import { CH_BOTS_MARKET } from '../shared/botMarket.js';
import { CH_DECISION, CH_DECISION_CHANGED, type DecisionApi } from '../shared/decision.js';
import { DESKTOP_BRIDGE_GLOBAL } from '../shared/desktopBridge.js';
import { CH_SESSION_RECOVERY, type SessionRecoveryDiagnostic } from '../shared/sessionRecovery.js';
import type { ProviderAccountSnapshot } from '../shared/providerAccounts.js';
import { CH_SESSION_HISTORY, CH_SESSION_HISTORY_CANCEL, CH_SESSION_IMAGE, CH_SESSION_IMAGE_CANCEL, CH_SESSION_RESUME_PREVIEW, CH_STARTUP_RESTORE_CHANGED, type SessionHistoryPreview, type SessionImagePayload, type SessionImageSize, type SessionResumePreview, type TranscriptHistoryCursor, type TranscriptHistoryRead } from '../shared/sessionHistory.js';
import { CH_SESSION_MODEL_ACCOUNT, type SessionAccountState } from '../shared/sessionModelAccount.js';
import { CH_PROVIDER_IDENTITIES, CH_PROVIDER_SIGN_IN_PROGRESS, type ProviderAccountsApi } from '../shared/providerAccounts.js';
import { CH_LOCAL_APPS, CH_LOCAL_APPS_CHANGED, CH_LOCAL_APP_LOG, type LocalAppsApi, type LocalAppEditRequest } from '../shared/localApps.js';
import { CH_IMAGE_SAVE, type ImageSaveRequest } from '../shared/imageSave.js';
import { CH_APPLICATION_ICON, type ApplicationIconApi } from '../shared/applicationIcon.js';
import { CH_PROJECT_SETTINGS, type ProjectSettingsRequest } from '../shared/projectSettings.js';
import { CH_PLUGIN_INSTALL_COUNTS, type PluginInstallCounts } from '../shared/pluginInstallCounts.js';
import { IM_COMMAND, type ImApi } from '../shared/imChannels.js';
import { CH_MCP_PREPARE, type McpPrepareApi } from '../shared/mcpPrepare.js';
import { CH_DESKTOP_UPDATES, CH_DESKTOP_UPDATES_CHANGED, type DesktopUpdatesApi } from '../shared/desktopUpdates.js';
import { CH_INTERFACE_LOCALE } from '../shared/interfaceLocale.js';
import { CH_BROWSER_PREVIEW, type BrowserFrame, CH_COMPUTER_SETTINGS, CH_COMPUTER_SETTINGS_CHANGED, type ComputerSettingsApi } from '../shared/computerSettings.js';
import { ModUiIpcQueue } from '../shared/modUiIpcQueue';
import { unwrapSessionReply } from '../shared/sessionIpc';
import { CH_SAFETY_REPORT, CH_AI_REVOKE, type DesktopSafetyApi } from '../shared/desktopSafety.js';
import { publicDesktop } from '../shared/releaseFeatures.js';
import type { AccountApi, AccountState } from '../shared/account.js';
import { CH_ACCOUNT_SKILLS, CH_ACCOUNT_SKILLS_CHANGED, type AccountSkillsApi } from '../shared/accountSkills.js';
import type { DesktopTeamsApi, TeamRosterSnapshot } from '../../../../packages/teams';
import type { DesktopFriendsApi } from '../../../../packages/teams/friends';
import { CH_VOICE_OVERLAY_ACTION, CH_VOICE_OVERLAY_UPDATE, type VoiceOverlayAction, type VoiceOverlayView } from '../shared/voiceOverlay.js';
import { CH_APPLICATION_MENU, type ApplicationMenuAction } from '../shared/applicationMenu.js';
import { CH_PROJECT_APPS_DEFAULT, CH_PROJECT_CREATE, CH_PROJECT_FOLDER_PICK, type ProjectCreationPurpose, type ProjectFolderSelection } from '../shared/projectCreation.js';
import { CH_REALTIME_AUDIO_COMMAND, CH_REALTIME_AUDIO_STATE, type NativeRealtimeAudioRequest, type NativeRealtimeAudioCommand, type NativeRealtimeAudioState } from '../shared/realtimeAudio.js';
import { CH_SCHEDULED, type ScheduledApi } from '../shared/scheduled.js';
import {
  CH_BOTS_AVAILABILITY,
  CH_BOTS_CREATE,
  CH_BOTS_DELETE,
  CH_BOTS_GET,
  CH_BOTS_LIST,
  CH_BOTS_LOGIN_ITEM_GET,
  CH_BOTS_LOGIN_ITEM_SET,
  CH_BOTS_LOGIN_ITEMS_OPEN,
  CH_BOTS_MEMORY_DELETE,
  CH_BOTS_MEMORY_LIST,
  CH_BOTS_MEMORY_READ,
  CH_BOTS_MEMORY_WRITE,
  CH_BOTS_PERSONA_GET,
  CH_BOTS_PERSONA_SET,
  CH_BOTS_PROMPT_SENT,
  CH_BOTS_REACH_DATASET,
  CH_BOTS_REACH_LOCAL_APP,
  CH_BOTS_SESSION_OPEN,
  CH_BOTS_SESSION_SHOWN,
  CH_BOTS_SESSIONS_LIST,
  CH_BOTS_SKILL_DELETE,
  CH_BOTS_SKILL_IMPORT,
  CH_BOTS_SKILL_CREATE,
  CH_BOTS_SKILLS_CATALOG,
  CH_BOTS_SKILLS_CHANGED,
  CH_BOTS_SKILLS_IMPORTABLE,
  CH_BOTS_SKILLS_LIST,
  CH_BOTS_TASK_CANCEL,
  CH_BOTS_TASKS_CHANGED,
  CH_BOTS_TASKS_LIST,
  CH_BOTS_UPDATE,
  CH_BOTS_WORKSPACE_REQUEST_DECIDE,
  CH_BOTS_WORKSPACE_REQUESTS_CHANGED,
  CH_BOTS_WORKSPACE_REQUESTS_LIST,
  type BotsApi,
} from '../shared/bots.js';
import {
  CH_REMOTE_AT_STARTUP_GET,
  CH_REMOTE_AT_STARTUP_SET,
  CH_REMOTE_DEVICE_REVOKE,
  CH_REMOTE_DEVICES_LIST,
  CH_REMOTE_ENABLED_SET,
  CH_REMOTE_PROMPT_ECHO,
  CH_REMOTE_SESSION_SET,
  CH_REMOTE_SESSIONS_EVENT,
  CH_REMOTE_SESSIONS_GET,
  CH_REMOTE_STATUS_EVENT,
  CH_REMOTE_STATUS_GET,
  type RemoteControlApi,
} from '../shared/remoteControl.js';
import type { VisualizationGuestEvent, VisualizationMount, VisualizationReference, VisualizationStateWrite, VisualizationTheme } from '../shared/visualization.js';
import { CH_GIT_REQUEST, CH_GIT_EVENT } from '../shared/git.js';
import type { GitApi } from '../shared/git.js';
import { CH_TERMINAL_REQUEST, CH_TERMINAL_EVENT } from '../shared/terminal.js';
import type { TerminalApi } from '../shared/terminal.js';
import type { CronJobDto, SessionUsageContext, SessionUsageRevision } from '@lingxi/bridge-client';
import { CH_BOT_SPEECH_INPUT } from '../../../../packages/teams/voice-input.js';
import type { DesktopBotAudio } from '../shared/botVoice.js';
import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';
import type {
  AskUserQuestionRequestDto,
  AudioOperationDto,
  ClientEvent,
  ComputerAccessRequestDto,
  ComputerAccessResponseDto,
  ImageRefDto,
  NativeUiControlRequest,
  NativeUiControlResponseFor,
  PermissionResponseDto,
  UiClientFrameEventDto,
  UiClientOperation,
  UiClientOperationResponseFor,
  UiControlCallResultDto,
  UiInvalidateEventDto,
} from '@lingxi/bridge-client';
import type { HostPermissionRequest } from '../shared/permission.js';
import { createRuntimeEventReplayBuffer, requestRuntimeEventReplay, type SequencedRuntimeEventEnvelope } from './event-replay.js';
import type { AllowedClientCommand } from '../shared/clientCommands.js';
import {
  CH_NATIVE_AUDIO_CANCEL,
  CH_NATIVE_AUDIO_EVENT,
  CH_NATIVE_AUDIO_FINISH_LISTEN,
  CH_NATIVE_AUDIO_FLOW_LEASE,
  CH_NATIVE_AUDIO_OPERATION,
  CH_NATIVE_AUDIO_PREVIEW,
  CH_NATIVE_AUDIO_REQUEST,
} from '../shared/nativeAudio.js';
import type {
  NativeAudioCommand,
  NativeAudioCommandResult,
  NativeAudioEvent,
  NativeAudioFlowLease,
  NativeBotReplyLease,
  NativeAudioOperationResponse,
  NativeAudioResponse,
} from '../shared/nativeAudio.js';
import type { PublicSettings, SessionPinInput, SessionRef } from '../shared/settings.js';
import type { MicrophonePermissionStatus } from '../shared/microphoneAccess.js';
import type { AudioConfigurationV4 } from '../shared/generatedAudioConfiguration.js';
import { CH_SESSION_WORKSPACE, type SessionCatalogRow, type SessionCatalogScope, type SessionOpenSelection, type SessionMetadataSelection, type SessionWorkspaceOperation } from '../shared/sessionWorkspace.js';
import type { ComposerDraftContent } from '../shared/composerDraft.js';
import { CH_COMPOSER_DRAFT_READ, CH_COMPOSER_DRAFT_SAVE, CH_CONVERSATION_SHOWN, CH_CONVERSATION_SPACE, CH_PROJECT_OPEN, CH_SESSION_BRANCH, CH_SESSION_HANDOFF, CH_SESSION_HANDOFF_CANCEL, type ConversationSpace, type ConversationSpacesSnapshot } from '../shared/conversationSpaces.js';
import type { PluginSecretCleanupResult, PluginSecretMetadata, WorkspaceFilePreview } from '../main/host.js';

export type { AllowedClientCommand } from '../shared/clientCommands.js';
export type {
  PinnedSessionRecord,
  PublicSettings,
  SessionPinInput,
  SessionRef,
} from '../shared/settings.js';

const CH_SEND_PROMPT = 'lingxi:sendPrompt';
const CH_WITHDRAW_PROMPT = 'lingxi:withdrawPendingPrompt';
const CH_PROMPT_INCORPORATED = 'lingxi:promptIncorporated';
const CH_APPROVE = 'lingxi:approve';
const CH_DENY = 'lingxi:deny';
const CH_APPROVE_COMPUTER_ACCESS = 'lingxi:approveComputerAccess';
const CH_DENY_COMPUTER_ACCESS = 'lingxi:denyComputerAccess';
const CH_ANSWER_ASK_USER_QUESTION = 'lingxi:answerAskUserQuestion';
const CH_CANCEL_ASK_USER_QUESTION = 'lingxi:cancelAskUserQuestion';
const CH_CANCEL = 'lingxi:cancel';
const CH_COMMAND = 'lingxi:command';
const CH_MOD_UI_CONTROL = 'lingxi:modUi:control';
const CH_MOD_UI_OPERATION = 'lingxi:modUi:operation';
const CH_MOD_UI_FRAME = 'lingxi:modUi:frame';
const CH_MOD_UI_INVALIDATE = 'lingxi:modUi:invalidate';
const CH_CONNECTION_STATE = 'lingxi:connectionState';
const CH_EVENT = 'lingxi:event';
const CH_EVENT_REPLAY = 'lingxi:event:replay';
const CH_PERMISSION = 'lingxi:permission';
const CH_COMPUTER_ACCESS = 'lingxi:computerAccess';
const CH_STATE_CHANGED = 'lingxi:connectionStateChanged';
const CH_OPEN_SYSTEM_SETTINGS = 'lingxi:openSystemSettings';
const CH_MICROPHONE_ACCESS_GET = 'lingxi:microphone-access:get';
const CH_BOOTSTRAP = 'lingxi:bootstrap';
const CH_SETTINGS_GET = 'lingxi:settings:get';
const CH_SETTINGS_FILE_OPEN = 'lingxi:settings:file:open';
const CH_SETTINGS_UPDATE = 'lingxi:settings:update';
const CH_WORKSPACE_PICK = 'lingxi:workspace:pick';
const CH_WORKSPACE_SET = 'lingxi:workspace:set';
const CH_PROJECT_REMOVE = 'lingxi:project:remove';
const CH_SESSION_PIN_SET = 'lingxi:session-pin:set';
const CH_WORKSPACE_FILES_SEARCH = 'lingxi:workspace-files:search';
const CH_PLUGIN_SECRET_GET = 'lingxi:plugin-secret:get';
const CH_PLUGIN_SECRET_SET = 'lingxi:plugin-secret:set';
const CH_PLUGIN_SECRET_CLEAR = 'lingxi:plugin-secret:clear';
const CH_PLUGIN_SECRET_CLEANUP = 'lingxi:plugin-secret:cleanup-after-uninstall';
const CH_BRIDGE_RESTART = 'lingxi:bridge:restart';
const modUiIpcQueue = new ModUiIpcQueue();
const CH_DIAGNOSTICS_GET = 'lingxi:diagnostics:get';
const CH_DIAGNOSTICS_COPY = 'lingxi:diagnostics:copy';
const CH_DIAGNOSTICS_EXPORT = 'lingxi:diagnostics:export';
const CH_CLIPBOARD_WRITE_TEXT = 'lingxi:clipboard:writeText';
const CH_ASSISTANT_FEEDBACK = 'lingxi:telemetry:assistant-feedback';
const CH_PROJECT_SESSIONS_LIST = 'lingxi:project-sessions:list';
const CH_SESSION_NEW = 'lingxi:session:new';
const CH_SESSION_OPEN = 'lingxi:session:open';
const CH_SESSION_ARCHIVE = 'lingxi:session:archive';
const CH_SESSION_ARCHIVE_PREFLIGHT = 'lingxi:session:archive-preflight';
const CH_SESSION_CLEAR = 'lingxi:session:clear';
const CH_SESSION_TOUCH = 'lingxi:session:touch';
const CH_SESSION_RENAME = 'lingxi:session:rename';
const CH_SESSION_METADATA_CAPTURE = 'lingxi:session:metadata-capture';
const CH_SESSION_METADATA_RELEASE = 'lingxi:session:metadata-release';
const CH_WORKSPACE_FILE_PREVIEW = 'lingxi:workspace-file:preview';
const CH_SESSION_USAGE_CONTEXT = 'lingxi:session:usage-context';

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
  settings: PublicSettings;
  workspace: WorkspaceMetadata;
  activeSession?: SessionRef;
  runtimes: SessionRuntimeSummary[];
  projectCatalogs: Record<string, ProjectSessionCatalogState>;
  pendingAskUserQuestions?: AskUserQuestionRequestDto[];
  providerAccountSnapshot?: ProviderAccountSnapshot;
  credentialBrokerAvailable?: boolean;
  connection: ConnectionState;
  diagnostics: DiagnosticEntry[];
}
export interface WorkspaceFileSearchResult { files: string[]; directories?: string[]; truncated: boolean }

export type Unsubscribe = () => void;
export interface NativeAudioApi {
  botVoice: DesktopBotAudio | null;
  retainFlow(sessionId: string, leaseId: string, retain: boolean): Promise<void>;
  realtime(command: NativeRealtimeAudioCommand, request?: NativeRealtimeAudioRequest): Promise<void>;
  onRealtimeState(callback: (state: NativeRealtimeAudioState) => void): () => void;
  request(command: NativeAudioCommand, onPreview?: (snapshot: NativeAudioResponse['snapshot']) => void): Promise<NativeAudioCommandResult>;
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
  computerSettings: ComputerSettingsApi;
  saveImage(request: ImageSaveRequest): Promise<boolean>;
  applicationIcon: ApplicationIconApi;
  imChannels: ImApi;
  mcpPrepare: McpPrepareApi;
  projectSettings: ProjectSettingsRequest;
  pluginInstallCounts(): Promise<PluginInstallCounts>;
  desktopUpdates: DesktopUpdatesApi;
  localApps?: LocalAppsApi;
  onLocalAppEdit?(listener: (app: LocalAppEditRequest) => void): () => void;
  scheduled: ScheduledApi;
  remoteControl: RemoteControlApi;
  bots: BotsApi;
  git?: GitApi;
  terminal: TerminalApi;
  getPathForFile(file: File): string;
  platform: NodeJS.Platform;
  isElectron: true;
  accountSkills: AccountSkillsApi;
  safety?: DesktopSafetyApi;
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
  defaultAppProjectFolder?(): Promise<ProjectFolderSelection | null>;
  createProject(selectionId: string, directoryName?: string, additionalSelectionIds?: readonly string[]): Promise<WorkspaceMetadata>;
  setWorkspace(path: string): Promise<WorkspaceMetadata>;
  openProject(path: string): Promise<BootstrapState>;
  removeProject(path: string): Promise<BootstrapState>;
  setSessionPinned(session: SessionPinInput, pinned: boolean): Promise<PublicSettings>;
  searchWorkspaceFiles(query: string): Promise<WorkspaceFileSearchResult>;
  previewWorkspaceFile(sessionId: string, path: string): Promise<WorkspaceFilePreview>;
  getSessionUsageContext(revision: SessionUsageRevision): Promise<SessionUsageContext>;
  decision: DecisionApi;
  providerAccounts: ProviderAccountsApi;
  providerSettings(patch?: Record<string, unknown>, expected?: Record<string, unknown>): Promise<import('../shared/providerAccounts.js').HostProviderSettings>;
  providerVault: import('../shared/providerVault.js').ProviderVaultApi;
  pluginSecret(pluginId: string, key: string): Promise<PluginSecretMetadata>;
  setPluginSecret(pluginId: string, key: string, secret: string): Promise<PluginSecretMetadata>;
  clearPluginSecret(pluginId: string, key: string): Promise<PluginSecretMetadata>;
  cleanupPluginSecretsAfterUninstall?(pluginId: string, lastScopeRemoved: true): Promise<PluginSecretCleanupResult>;
  restartBridge(sessionId: string): Promise<void>;
  diagnostics(): Promise<DiagnosticEntry[]>;
  reportSessionRecovery(sample: SessionRecoveryDiagnostic): void;
  copyDiagnostics(): Promise<void>;
  copyText(text: string): Promise<void>;
  recordAssistantFeedback(feedback: import('../../../../packages/chat-ui/responseReaction.js').ResponseReaction): Promise<void>;
  setInterfaceLocale(locale: string, followSystem: boolean): Promise<void>;
  exportDiagnostics(): Promise<string | null>;
  listProjectSessions(projectPath: string, scope?: SessionCatalogScope): Promise<ProjectSessionCatalogState & { projectPath: string; conversationSpaces: ConversationSpacesSnapshot }>;
  updateSessionWorkspace(sessionId: string, operation: SessionWorkspaceOperation): Promise<BootstrapState | null>;
  newSession(projectPath: string | null, model?: string, purpose?: import('../shared/settings.js').NewSessionPurpose): Promise<BootstrapState>;
  switchConversationSpace(mode: ConversationSpace): Promise<BootstrapState>;
  readComposerDraft(scope: string, sessionId: string): Promise<ComposerDraftContent | null>;
  saveComposerDraft(scope: string, sessionId: string, content: ComposerDraftContent | null): Promise<void>;
  branchSession(sourceId: string, messageUuid: string): Promise<BootstrapState | null>;
  prepareSessionHandoff(sourceId: string, target: ConversationSpace, requestId: string, retry?: boolean, targetProjectId?: string | null): Promise<{ snapshot: BootstrapState; summary: string; requestId: string } | null>;
  cancelSessionHandoff(requestId: string): Promise<void>;
  onConversationShown(callback: (snapshot: BootstrapState) => void): Unsubscribe;
  openSession(projectPath: string, sessionId: string, selection?: SessionOpenSelection, linkedMode?: ConversationSpace, authoringAppId?: string, authoringVersion?: number): Promise<BootstrapState>;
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
  /**
   * The OS microphone grant, read in the main process
   * (`systemPreferences.getMediaAccessStatus`). The renderer has no
   * equivalent: `navigator.permissions.query({name:'microphone'})` reports
   * the page permission this app grants itself, which can say `granted`
   * while macOS denies the device — see `shared/microphoneAccess.ts`.
   */
  microphoneAccess(): Promise<MicrophonePermissionStatus>;
  cancel(sessionId: string, turnId?: number): Promise<void>;
  /** Only the bounded Desktop model/session/task/slash surface is accepted by the main process. */
  command(sessionId: string, command: AllowedClientCommand): Promise<void>;
  connectionState(sessionId: string): Promise<ConnectionState>;
  onEvent(cb: (event: SequencedRuntimeEventEnvelope<ClientEvent>) => void): Unsubscribe;
  onPromptIncorporated(cb: (payload: { sessionId: string; turnId: number }) => void): Unsubscribe;
  onPermission(cb: (request: RuntimeEventEnvelope<HostPermissionRequest>) => void): Unsubscribe;
  onComputerAccess(cb: (request: RuntimeEventEnvelope<ComputerAccessRequestDto>) => void): Unsubscribe;
  onConnectionStateChanged(cb: (state: RuntimeEventEnvelope<ConnectionState>) => void): Unsubscribe;
  deepLinks: {
    copySessionLink(projectPath: string, sessionId: string, messageUuid?: string): Promise<void>;
    next(): Promise<{ id: string; target: import('../../../../packages/deep-links/index').DeepLinkTarget; projectPath?: string } | null>;
    acknowledge(id: string, error?: string): Promise<void>;
    onAvailable(callback: () => void): Unsubscribe;
  };
  onApplicationMenu(cb: (action: ApplicationMenuAction) => void): Unsubscribe;
  voiceOverlay: {
    update(view: VoiceOverlayView | null): void;
    onAction(callback: (action: VoiceOverlayAction) => void): Unsubscribe;
  };
  audio: NativeAudioApi;
  visualization: VisualizationApi;
  modUi: ModUiApi;
}

async function teamsRequest<T>(command: unknown): Promise<T> {
  const result = await ipcRenderer.invoke('lingxi:teams', command) as { value: T; error?: string };
  if (result.error) throw new Error(result.error);
  return result.value;
}
async function friendsRequest<T>(command: unknown): Promise<T> {
  const result = await ipcRenderer.invoke('lingxi:friends', command) as { value: T; error?: string };
  if (result.error) throw new Error(result.error);
  return result.value;
}
function subscribe<T>(channel: string, callback: (payload: T) => void): Unsubscribe {
  const listener = (_event: IpcRendererEvent, payload: T): void => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

let nextDesktopWatch = 0;
const subscribePresence = createPresenceRouter(listener => subscribe('lingxi:teams:presence', listener));

/** One of the account's three Friends collections, as plain rows on every change; a failed watch is reported once and is over. */
function watchFriends<T>(uid: string, collection: 'friends' | 'blocks' | 'teamOffers', next: (rows: T[]) => void, failed: (code: string) => void): Unsubscribe {
  const leaseId = crypto.randomUUID();
  let closed = false;
  const stopRows = subscribe('lingxi:friends:rows', (event: { leaseId: string; rows: T[] }) => { if (event.leaseId === leaseId) next(event.rows); });
  const stopFailed = subscribe('lingxi:friends:failed', (event: { leaseId: string; code: string }) => { if (event.leaseId === leaseId) failed(event.code); });
  void friendsRequest({ type: 'watch', uid, collection, leaseId }).catch(error => { if (!closed) failed(error instanceof Error ? error.message : 'SERVICE_UNAVAILABLE'); });
  return () => { closed = true; stopRows(); stopFailed(); void friendsRequest({ type: 'unwatch', uid, leaseId }).catch(() => undefined); };
}

const recoveryDocumentId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
let recoverySubscriptionId = 0;
function reportSessionRecovery(sample: SessionRecoveryDiagnostic): void {
  const fields = Object.fromEntries(Object.entries(sample).filter(([, value]) => value !== undefined));
  // No reply is needed, and late shutdown samples must not invoke an IPC
  // handler that the main process has already removed.
  try { ipcRenderer.send(CH_SESSION_RECOVERY, { ...fields, documentId: recoveryDocumentId }); }
  catch { /* The renderer frame may already be closing. */ }
}

function subscribeRuntimeEvents(callback: (payload: SequencedRuntimeEventEnvelope<ClientEvent>) => void): Unsubscribe {
  const subscriptionId = ++recoverySubscriptionId;
  reportSessionRecovery({ phase: 'preload_subscribe', subscriptionId });
  const replayBuffer = createRuntimeEventReplayBuffer(callback);
  const listener = (_event: IpcRendererEvent, payload: SequencedRuntimeEventEnvelope<ClientEvent>): void => {
    replayBuffer.push(payload);
  };
  ipcRenderer.on(CH_EVENT, listener);
  const cancelReplay = requestRuntimeEventReplay(
    () => ipcRenderer.invoke(CH_EVENT_REPLAY) as Promise<SequencedRuntimeEventEnvelope<ClientEvent>[]>,
    replayBuffer,
    undefined,
    sample => reportSessionRecovery({ ...sample, subscriptionId }),
  );
  return () => {
    reportSessionRecovery({ phase: 'preload_dispose', subscriptionId });
    cancelReplay();
    replayBuffer.dispose();
    ipcRenderer.removeListener(CH_EVENT, listener);
  };
}

const api: LingxiApi = {
  decision: {
    snapshot: () => ipcRenderer.invoke(CH_DECISION, { action: 'get' }),
    mutate: command => ipcRenderer.invoke(CH_DECISION, command),
    evaluate: (operationId, input, providerId, revision) => ipcRenderer.invoke(CH_DECISION, {
      action: 'evaluate', operationId, input, ...(providerId === undefined ? {} : { providerId }), ...(revision === undefined ? {} : { revision }),
    }),
    cancel: operationId => ipcRenderer.invoke(CH_DECISION, { action: 'cancel', operationId }),
    onChanged: listener => {
      const handler = (_event: IpcRendererEvent, snapshot: Parameters<typeof listener>[0]) => listener(snapshot);
      ipcRenderer.on(CH_DECISION_CHANGED, handler);
      return () => ipcRenderer.removeListener(CH_DECISION_CHANGED, handler);
    },
  },
  computerSettings: {
    panel: (session, command) => ipcRenderer.invoke(CH_BROWSER_PANEL, session, command),
    watchBrowser(session, listener) {
      const token = crypto.randomUUID();
      const receive = (_event: IpcRendererEvent, id: string, frame: BrowserFrame | null) => {
        if (id === token) listener(frame);
      };
      ipcRenderer.on(CH_BROWSER_PREVIEW, receive);
      void ipcRenderer.invoke(CH_BROWSER_PREVIEW, token, session).catch(() => undefined);
      return () => {
        ipcRenderer.removeListener(CH_BROWSER_PREVIEW, receive);
        void ipcRenderer.invoke(CH_BROWSER_PREVIEW, token, null).catch(() => undefined);
      };
    },
    execute: command => ipcRenderer.invoke(CH_COMPUTER_SETTINGS, command),
    onChanged: listener => {
      const callback = (_event: IpcRendererEvent, snapshot: Parameters<typeof listener>[0]) => listener(snapshot);
      ipcRenderer.on(CH_COMPUTER_SETTINGS_CHANGED, callback);
      return () => ipcRenderer.removeListener(CH_COMPUTER_SETTINGS_CHANGED, callback);
    },
  },
  saveImage: request => ipcRenderer.invoke(CH_IMAGE_SAVE, request),
  applicationIcon: { get: bundleId => ipcRenderer.invoke(CH_APPLICATION_ICON, bundleId) },
  projectSettings: (path, command) => ipcRenderer.invoke(CH_PROJECT_SETTINGS, path, command),
  pluginInstallCounts: () => ipcRenderer.invoke(CH_PLUGIN_INSTALL_COUNTS),
  imChannels: command => ipcRenderer.invoke(IM_COMMAND, command),
  mcpPrepare: { prepare: request => ipcRenderer.invoke(CH_MCP_PREPARE, request) },
  desktopUpdates: {
    getState: () => ipcRenderer.invoke(CH_DESKTOP_UPDATES, 'get'),
    download: () => ipcRenderer.invoke(CH_DESKTOP_UPDATES, 'download'),
    remindLater: () => ipcRenderer.invoke(CH_DESKTOP_UPDATES, 'later'),
    onChanged: listener => subscribe(CH_DESKTOP_UPDATES_CHANGED, listener),
  },
  ...(desktopFeatures.localApps ? {
    localApps: {
      list: async () => (await ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'list' })).apps,
      dataBinding: (id, revision, alias) => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'data-binding', id, revision, alias }),
      setDataBinding: (id, revision, alias, binding) => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'set-data-binding', id, revision, alias, binding }),
      remoteSettings: () => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'remote-settings' }),
      remoteConfiguration: () => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'remote-configuration' }),
      setRemoteAccess: (id, enabled) => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'remote-access', id, enabled }),
      open: id => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'open', id }),
      stop: id => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'stop', id }),
      restart: id => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'restart', id }),
      repair: id => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'repair', id }),
      logs: async (id, after) => (await ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'logs', id, after })).logs,
      onLogChanged: callback => subscribe(CH_LOCAL_APP_LOG, callback),
      versions: id => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'versions', id }),
      useVersion: (id, revision, expectedCurrentRevision) => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'useVersion', id, revision, expectedCurrentRevision }),
      openData: id => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'openData', id }),
      remove: id => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'remove', id }),
      setBackground: (id, enabled) => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'background', id, enabled }),
      revoke: id => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'revoke', id }),
      edit: id => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'edit', id }),
      bindAuthoring: (id, session, setCurrent, sourceRequestId) => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'bindAuthoring', id, session, setCurrent, sourceRequestId }),
      prepareAuthoring: session => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'prepareAuthoring', session }),
      pendingPublications: () => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'pendingPublications' }),
      resumePublication: requestId => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'resumePublication', requestId }),
      pendingSourceCopies: () => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'pendingSourceCopies' }),
      resumeSourceCopy: requestId => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'resumeSourceCopy', requestId }),
      pendingAuthoringSessions: () => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'pendingAuthoringSessions' }),
      authoringSessions: () => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'authoringSessions' }),
      resumeAuthoringSession: requestId => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'resumeAuthoringSession', requestId }),
      marketBrowse: () => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'marketBrowse' }),
      marketInstallLink: remoteId => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'marketInstallLink', remoteId }),
      marketInstall: (remoteId, id, expectedRevision) => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'marketInstall', remoteId, id, expectedRevision }),
      marketPublish: (id, metadata, expectedRevision) => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'marketPublish', id, metadata, expectedRevision }),
      marketManage: () => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'marketManage' }),
      restoreSource: id => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'restoreSource', id }),
      remix: id => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'remix', id }),
      agentCatalog: id => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'agent-catalog', id }),
      setAgentSettings: (id, settings) => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'agent-settings', id, settings }),
      agentQuestions: () => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'agent-questions' }),
      answerAgentQuestion: (id, answers) => ipcRenderer.invoke(CH_LOCAL_APPS, { action: 'agent-answer', questionId: id, answers }),
      onChanged: callback => subscribe(CH_LOCAL_APPS_CHANGED, callback),
    },
    onLocalAppEdit: callback => subscribe('lingxi:local-app:edit', callback),
  } : {}),
  git: {
    request: (scope, request) => ipcRenderer.invoke(CH_GIT_REQUEST, scope, request),
    onChanged: (callback) => subscribe(CH_GIT_EVENT, callback),
  },
  terminal: {
    listTabs: (scope) => ipcRenderer.invoke(CH_TERMINAL_REQUEST, { kind: 'listTabs', scope }),
    snapshot: (scope, terminalId) => ipcRenderer.invoke(CH_TERMINAL_REQUEST, { kind: 'snapshot', scope, terminalId }),
    create: (scope) => ipcRenderer.invoke(CH_TERMINAL_REQUEST, { kind: 'create', scope }),
    input: (terminalId, data) => ipcRenderer.invoke(CH_TERMINAL_REQUEST, { kind: 'input', terminalId, data }),
    resize: (terminalId, cols, rows) => ipcRenderer.invoke(CH_TERMINAL_REQUEST, { kind: 'resize', terminalId, cols, rows }),
    close: (terminalId) => ipcRenderer.invoke(CH_TERMINAL_REQUEST, { kind: 'close', terminalId }),
    acknowledge: (terminalId, sequence) => ipcRenderer.invoke(CH_TERMINAL_REQUEST, { kind: 'acknowledge', terminalId, sequence }),
    onEvent: (callback) => subscribe(CH_TERMINAL_EVENT, callback),
  },
  getPathForFile: (file) => webUtils.getPathForFile(file),
  platform: process.platform,
  isElectron: true,
  accountSkills: {
    request: command => ipcRenderer.invoke(CH_ACCOUNT_SKILLS, command),
    onChanged: callback => subscribe(CH_ACCOUNT_SKILLS_CHANGED, callback),
  },
  ...(publicDesktop ? { safety: {
    report: (report, uid) => ipcRenderer.invoke(CH_SAFETY_REPORT, report, uid),
    revoke: () => ipcRenderer.invoke(CH_AI_REVOKE),
  } satisfies DesktopSafetyApi } : {}),
  account: {
    request: command => ipcRenderer.invoke('lingxi:account', command) as Promise<AccountState>,
    onChanged: callback => {
      const listener = (_event: Electron.IpcRendererEvent, state: AccountState) => callback(state);
      ipcRenderer.on('lingxi:account:changed', listener);
      return () => { ipcRenderer.removeListener('lingxi:account:changed', listener); };
    },
  },
  inbox: inboxApi,
  teams: {
    inviteProjectId: process.argv.find(arg => arg.startsWith('--lingxi-teams-project='))?.slice('--lingxi-teams-project='.length),
    openBotMarket: () => ipcRenderer.invoke(CH_BOTS_MARKET, {action: 'browse'}),
    localBots: uid => teamsRequest({ type: 'localBots', uid }),
    publishLocalBot: (uid, input) => teamsRequest({ type: 'publishLocalBot', uid, input }),
    selectSharedFiles: (uid, instanceId) => teamsRequest({ type: 'selectSharedFiles', uid, instanceId }),
    publishedKnowledge: (uid, teamId, sharedBotId) => teamsRequest({ type: 'publishedKnowledge', uid, teamId, sharedBotId }),
    hostStatus: uid => teamsRequest({ type: 'hostStatus', uid }),
    triageTargets: (uid, instanceId) => teamsRequest({ type: 'triageTargets', uid, instanceId }),
    triageLog: (uid, request) => teamsRequest({ type: 'triageLog', uid, request }),
    offerSharedBot: (uid, input) => teamsRequest({ type: 'offerSharedBot', uid, input }),
    acceptSharedBot: (uid, input) => teamsRequest({ type: 'acceptSharedBot', uid, input }),
    list: uid => teamsRequest({ type: 'list', uid }),
    heartbeat: uid => teamsRequest({ type: 'heartbeat', uid }),
    watchPresence: (uid, scope, next) => {
      const leaseId = crypto.randomUUID();
      let closed = false;
      const stop = subscribePresence(leaseId, next);
      void teamsRequest({ type: 'watchTeamRoster', presence: true, uid, scope, leaseId }).catch(error => {
        if (!closed) next({ error: /INVALID_SESSION|INVALID_INPUT|MEMBERSHIP_REQUIRED/.test(error.message) ? 'denied' : 'temporary' });
      });
      return () => { closed = true; stop(); void teamsRequest({ type: 'unwatchTeamRoster', uid, leaseId }).catch(() => undefined); };
    },
    detail: (uid, teamId) => teamsRequest({ type: 'detail', uid, teamId }),
    watchTeamRoster: (uid, scope, next) => {
      const leaseId = crypto.randomUUID();
      let closed = false;
      const stop = subscribe('lingxi:teams:roster', (event: { leaseId: string; snapshot: TeamRosterSnapshot }) => {
        if (event.leaseId === leaseId) next(event.snapshot);
      });
      void teamsRequest({ type: 'watchTeamRoster', uid, scope, leaseId }).catch(() => {
        if (!closed) next({ invalidated: true, terminal: true });
      });
      return () => { closed = true; stop(); void teamsRequest({ type: 'unwatchTeamRoster', uid, leaseId }).catch(() => undefined); };
    },
    historyPage: (uid,scope,conversationId,beforeSeq) => teamsRequest({type:'historyPage',uid,scope,conversationId,beforeSeq}),
    teamVoice: (uid, request) => teamsRequest({ type:'teamVoice',uid,request }),
    roomMedia: (uid,request) => teamsRequest({type:'roomMedia',uid,request}),
    onRoomFrame: callback=>subscribe('lingxi:teams:room-frame',callback),
    datasets: (uid, request, readId) => teamsRequest({ type: 'datasets', uid, request, readId }),
    cancelVisualizationRead: (uid, readId) => teamsRequest({ type: 'cancelVisualizationRead', uid, readId }),
    approveDatasetTask: (uid, draft) => teamsRequest({ type: 'approveDatasetTask', uid, draft }),
    revokeScheduledDatasetTask: (uid, task) => teamsRequest({ type: 'revokeScheduledDatasetTask', uid, task }),
    revokeBotDatasetTask: (uid, scope) => teamsRequest({ type: 'revokeBotDatasetTask', uid, scope }),
    ...(desktopFeatures.localProviders ? { dataProviders: (uid, request) => teamsRequest({ type: 'dataProviders', uid, request }) } : {}),
    messages: (uid, command, readId) => teamsRequest({ type: 'messages', uid, command, readId }),
    cancelBotRead: (uid, readId) => teamsRequest({ type: 'cancelBotRead', uid, readId }),
    services: (uid, command) => teamsRequest({ type: 'services', uid, command }),
    serviceMessages: (uid, command) => teamsRequest({ type: 'serviceMessages', uid, command }),
    onMessagesChanged: callback => subscribe('lingxi:teams:messages', callback),
    prefetchMessages: (uid, scope, conversationId) => {
      const leaseId = crypto.randomUUID();
      void teamsRequest({ type: 'watchMessages', uid, scope, conversationId, leaseId, prefetch: true }).catch(() => undefined);
      return () => { void teamsRequest({ type: 'unwatchMessages', uid, leaseId }).catch(() => undefined); };
    },
    watchMessages: (uid, scope, conversationId, next, postId) => {
      const leaseId = crypto.randomUUID();
      let closed = false;
      const stop = subscribe('lingxi:teams:snapshot', (event: { leaseId: string; snapshot: import('../../../../packages/teams/messages').MessageSnapshot }) => { if (event.leaseId === leaseId && event.snapshot.uid === uid) next(event.snapshot); });
      void teamsRequest({ type: 'watchMessages', uid, scope, conversationId, leaseId, postId }).catch(error => { if (!closed) next({ uid, ...scope, kind: 'error', fromCache: true, error: error instanceof Error ? error.message : 'MESSAGE_LISTENER_FAILED' }); });
      return () => { closed = true; stop(); void teamsRequest({ type: 'unwatchMessages', uid, leaseId }).catch(() => undefined); };
    },
    execute: (uid, command) => teamsRequest({ type: 'execute', uid, command }),
    onChanged: callback => subscribe('lingxi:teams:changed', callback),
  },
  friends: {
    profile: uid => friendsRequest({ type: 'profile', uid }),
    execute: (uid, command) => friendsRequest({ type: 'execute', uid, command }),
    watchCards: (uid, next, failed) => watchFriends(uid, 'friends', next, failed),
    watchBlocks: (uid, next, failed) => watchFriends(uid, 'blocks', next, failed),
    watchOffers: (uid, next, failed) => watchFriends(uid, 'teamOffers', next, failed),
    readProfile: (uid, friendUid) => friendsRequest({ type: 'readProfile', uid, friendUid }),
    searchHandles: (uid, query, requestId) => ipcRenderer.invoke('lingxi:friends', { type: 'searchHandles', uid, query, requestId }),
    cancelSearch: (uid, requestId) => friendsRequest({ type: 'cancelSearch', uid, requestId }),
  },
  scheduled: {
    context: (scopeId) => ipcRenderer.invoke(CH_SCHEDULED, { action: 'context', scopeId }),
    scopes: () => ipcRenderer.invoke(CH_SCHEDULED, { action: 'scopes' }),
    manage: (scopeId, request, folderId) => ipcRenderer.invoke(CH_SCHEDULED, { action: 'manage', scopeId, request, ...(folderId !== undefined ? { folderId } : {}) }),
    routineFolders: (scopeId) => ipcRenderer.invoke(CH_SCHEDULED, { action: 'folders', scopeId }),
    openSession: (scopeId, sessionId) => ipcRenderer.invoke(CH_SCHEDULED, { action: 'open', scopeId, sessionId }),
  } satisfies ScheduledApi,
  remoteControl: {
    status: () => ipcRenderer.invoke(CH_REMOTE_STATUS_GET),
    onStatus: callback => subscribe(CH_REMOTE_STATUS_EVENT, callback),
    setEnabled: enabled => ipcRenderer.invoke(CH_REMOTE_ENABLED_SET, enabled),
    atStartup: () => ipcRenderer.invoke(CH_REMOTE_AT_STARTUP_GET),
    setAtStartup: enabled => ipcRenderer.invoke(CH_REMOTE_AT_STARTUP_SET, enabled),
    devices: () => ipcRenderer.invoke(CH_REMOTE_DEVICES_LIST),
    revokeDevice: deviceId => ipcRenderer.invoke(CH_REMOTE_DEVICE_REVOKE, deviceId),
    sessions: () => ipcRenderer.invoke(CH_REMOTE_SESSIONS_GET),
    setSession: (sessionId, enabled) => ipcRenderer.invoke(CH_REMOTE_SESSION_SET, sessionId, enabled),
    onSessions: callback => subscribe(CH_REMOTE_SESSIONS_EVENT, callback),
    onPromptEcho: callback => subscribe(CH_REMOTE_PROMPT_ECHO, callback),
  } satisfies RemoteControlApi,
  bots: {
    desktop: command => ipcRenderer.invoke(CH_BOT_DESKTOP, command),
    watchDesktop: (bot, directory, next, failed) => {
      const id = ++nextDesktopWatch;
      let active = true;
      const off = subscribe<{id:number;view:DesktopView}>(CH_BOT_DESKTOP_CHANGED, event => {
        if (active && event.id === id) next(event.view);
      });
      void ipcRenderer.invoke(CH_BOT_DESKTOP_CHANGED,id,bot,directory).catch(() => { if (active) failed(); });
      return () => {
        active = false;
        off();
        void ipcRenderer.invoke(CH_BOT_DESKTOP_CHANGED,id).catch(() => {});
      };
    },
    market: request => ipcRenderer.invoke(CH_BOTS_MARKET, request),
    availability: () => ipcRenderer.invoke(CH_BOTS_AVAILABILITY),
    list: () => ipcRenderer.invoke(CH_BOTS_LIST),
    get: botId => ipcRenderer.invoke(CH_BOTS_GET, botId),
    create: request => ipcRenderer.invoke(CH_BOTS_CREATE, request),
    update: (botId, expectedRevision, patch) => ipcRenderer.invoke(CH_BOTS_UPDATE, botId, expectedRevision, patch),
    delete: botId => ipcRenderer.invoke(CH_BOTS_DELETE, botId),
    openSession: (botId, sessionId, transcriptPath, workspaceId) => (sessionId === undefined
      ? ipcRenderer.invoke(CH_BOTS_SESSION_OPEN, botId, undefined, undefined, workspaceId)
      : ipcRenderer.invoke(CH_BOTS_SESSION_OPEN, botId, sessionId, transcriptPath)),
    onSessionShown: callback => subscribe(CH_BOTS_SESSION_SHOWN, callback),
    listSessions: botId => ipcRenderer.invoke(CH_BOTS_SESSIONS_LIST, botId),
    persona: {
      get: botId => ipcRenderer.invoke(CH_BOTS_PERSONA_GET, botId),
      set: (botId, text, revision, previous) => ipcRenderer.invoke(CH_BOTS_PERSONA_SET, botId, text, revision, previous),
    },
    memory: {
      list: botId => ipcRenderer.invoke(CH_BOTS_MEMORY_LIST, botId),
      read: (botId, name) => ipcRenderer.invoke(CH_BOTS_MEMORY_READ, botId, name),
      write: (botId, name, content) => ipcRenderer.invoke(CH_BOTS_MEMORY_WRITE, botId, name, content),
      delete: (botId, name) => ipcRenderer.invoke(CH_BOTS_MEMORY_DELETE, botId, name),
    },
    skills: {
      list: botId => ipcRenderer.invoke(CH_BOTS_SKILLS_LIST, botId),
      catalog: (botId, folders, accountOnly) => ipcRenderer.invoke(CH_BOTS_SKILLS_CATALOG, botId, folders, accountOnly),
      onChanged: callback => subscribe(CH_BOTS_SKILLS_CHANGED, callback),
      create: (botId, skill) => ipcRenderer.invoke(CH_BOTS_SKILL_CREATE, botId, skill),
      delete: (botId, name) => ipcRenderer.invoke(CH_BOTS_SKILL_DELETE, botId, name),
      importFromUser: (botId, name) => ipcRenderer.invoke(CH_BOTS_SKILL_IMPORT, botId, name),
      inventory: () => ipcRenderer.invoke(CH_BOTS_SKILLS_IMPORTABLE),
    },
    tasks: {
      list: botId => ipcRenderer.invoke(CH_BOTS_TASKS_LIST, botId),
      cancel: (botId, taskId) => ipcRenderer.invoke(CH_BOTS_TASK_CANCEL, botId, taskId),
      onChanged: callback => subscribe(CH_BOTS_TASKS_CHANGED, callback),
    },
    workspaceRequests: {
      list: botId => ipcRenderer.invoke(CH_BOTS_WORKSPACE_REQUESTS_LIST, botId),
      decide: (botId, requestId, decision) => ipcRenderer.invoke(CH_BOTS_WORKSPACE_REQUEST_DECIDE, botId, requestId, decision),
      onChanged: callback => subscribe(CH_BOTS_WORKSPACE_REQUESTS_CHANGED, callback),
    },
    onPromptSent: callback => subscribe(CH_BOTS_PROMPT_SENT, callback),
    loginItem: {
      status: () => ipcRenderer.invoke(CH_BOTS_LOGIN_ITEM_GET),
      set: enabled => ipcRenderer.invoke(CH_BOTS_LOGIN_ITEM_SET, enabled),
      openSettings: () => ipcRenderer.invoke(CH_BOTS_LOGIN_ITEMS_OPEN),
    },
    reach: {
      ...(desktopFeatures.localApps ? { localApp: appId => ipcRenderer.invoke(CH_BOTS_REACH_LOCAL_APP, appId) } : {}),
      dataset: (dataset) => ipcRenderer.invoke(CH_BOTS_REACH_DATASET, dataset),
    },
  } satisfies BotsApi,
  bootstrap: () => ipcRenderer.invoke(CH_BOOTSTRAP) as Promise<BootstrapState>,
  settings: () => ipcRenderer.invoke(CH_SETTINGS_GET) as Promise<PublicSettings>,
  openSettingsFile: (path) => ipcRenderer.invoke(CH_SETTINGS_FILE_OPEN, path) as Promise<void>,
  updateSettings: (patch) => ipcRenderer.invoke(CH_SETTINGS_UPDATE, patch) as Promise<PublicSettings>,
  pickWorkspace: () => ipcRenderer.invoke(CH_WORKSPACE_PICK) as Promise<WorkspaceMetadata | null>,
  pickProjectFolder: (purpose, appendTo) => ipcRenderer.invoke(CH_PROJECT_FOLDER_PICK, purpose, appendTo) as Promise<ProjectFolderSelection | null>,
  ...(desktopFeatures.localApps ? { defaultAppProjectFolder: () => ipcRenderer.invoke(CH_PROJECT_APPS_DEFAULT) as Promise<ProjectFolderSelection | null> } : {}),
  createProject: (selectionId, directoryName, additionalSelectionIds) => ipcRenderer.invoke(CH_PROJECT_CREATE, selectionId, directoryName, additionalSelectionIds) as Promise<WorkspaceMetadata>,
  setWorkspace: (path) => ipcRenderer.invoke(CH_WORKSPACE_SET, path) as Promise<WorkspaceMetadata>,
  openProject: (path) => ipcRenderer.invoke(CH_PROJECT_OPEN, path) as Promise<BootstrapState>,
  removeProject: (path) => ipcRenderer.invoke(CH_PROJECT_REMOVE, path) as Promise<BootstrapState>,
  setSessionPinned: (session, pinned) => ipcRenderer.invoke(CH_SESSION_PIN_SET, session, pinned) as Promise<PublicSettings>,
  searchWorkspaceFiles: (query) => ipcRenderer.invoke(CH_WORKSPACE_FILES_SEARCH, query) as Promise<WorkspaceFileSearchResult>,
  previewWorkspaceFile: (sessionId, path) => ipcRenderer.invoke(CH_WORKSPACE_FILE_PREVIEW, sessionId, path) as Promise<WorkspaceFilePreview>,
  getSessionUsageContext: revision => ipcRenderer.invoke(CH_SESSION_USAGE_CONTEXT, revision),
  providerAccounts: {
    onSignInProgress: callback => subscribe(CH_PROVIDER_SIGN_IN_PROGRESS, callback),
    sessionAccount: (sessionId, change) => ipcRenderer.invoke(CH_SESSION_MODEL_ACCOUNT, sessionId, change)
      .then(unwrapSessionReply<SessionAccountState>),
    displayIdentities: (providerId, scope, revision, mode) => ipcRenderer.invoke(CH_PROVIDER_IDENTITIES, providerId, scope, revision, mode),
    accountLimits: key => ipcRenderer.invoke('lingxi:usage:account-limits', key),
    accountWeek: key => ipcRenderer.invoke('lingxi:usage:account-week', key),
    onDailyUsageChanged: callback => subscribe('lingxi:usage:changed', callback),
    dailyUsage: key => ipcRenderer.invoke('lingxi:usage:daily', key),
    usage: () => ipcRenderer.invoke('lingxi:usage:report'),
    queryUsage: query => ipcRenderer.invoke('lingxi:usage:query', query),
    syncUsage: expectedUid => ipcRenderer.invoke('lingxi:usage:sync', expectedUid),
    routing: () => ipcRenderer.invoke('lingxi:provider-accounts:routing:get'),
    onRouting: callback => subscribe('lingxi:provider-accounts:routing', callback),
    snapshot: () => ipcRenderer.invoke('lingxi:provider-accounts'),
    command: (request, credential) => ipcRenderer.invoke('lingxi:provider-accounts', request, credential),
    cancel: operationId => ipcRenderer.invoke('lingxi:provider-accounts:cancel', operationId),
  },
  providerSettings: (patch, expected) => ipcRenderer.invoke('lingxi:provider-settings', patch, expected),
  providerVault: {
    command: command => ipcRenderer.invoke('lingxi:provider-vault', command),
    onSynced: callback => {
      const listener = (_event: Electron.IpcRendererEvent, result: import('../shared/providerVault.js').ProviderVaultSynced) => callback(result);
      ipcRenderer.on('lingxi:provider-vault:synced', listener);
      return () => { ipcRenderer.removeListener('lingxi:provider-vault:synced', listener); };
    },
  },
  pluginSecret: (pluginId, key) => ipcRenderer.invoke(CH_PLUGIN_SECRET_GET, pluginId, key) as Promise<PluginSecretMetadata>,
  setPluginSecret: (pluginId, key, secret) => ipcRenderer.invoke(CH_PLUGIN_SECRET_SET, pluginId, key, secret) as Promise<PluginSecretMetadata>,
  clearPluginSecret: (pluginId, key) => ipcRenderer.invoke(CH_PLUGIN_SECRET_CLEAR, pluginId, key) as Promise<PluginSecretMetadata>,
  cleanupPluginSecretsAfterUninstall: (pluginId, lastScopeRemoved) => ipcRenderer.invoke(CH_PLUGIN_SECRET_CLEANUP, pluginId, lastScopeRemoved) as Promise<PluginSecretCleanupResult>,
  restartBridge: (sessionId) => ipcRenderer.invoke(CH_BRIDGE_RESTART, sessionId) as Promise<void>,
  diagnostics: () => ipcRenderer.invoke(CH_DIAGNOSTICS_GET) as Promise<DiagnosticEntry[]>,
  reportSessionRecovery,
  copyDiagnostics: () => ipcRenderer.invoke(CH_DIAGNOSTICS_COPY) as Promise<void>,
  copyText: (text) => ipcRenderer.invoke(CH_CLIPBOARD_WRITE_TEXT, text) as Promise<void>,
  recordAssistantFeedback: feedback => ipcRenderer.invoke(CH_ASSISTANT_FEEDBACK, feedback) as Promise<void>,
  setInterfaceLocale: (locale, followSystem) => ipcRenderer.invoke(CH_INTERFACE_LOCALE, locale, followSystem) as Promise<void>,
  exportDiagnostics: () => ipcRenderer.invoke(CH_DIAGNOSTICS_EXPORT) as Promise<string | null>,
  listProjectSessions: (projectPath, scope) => ipcRenderer.invoke(CH_PROJECT_SESSIONS_LIST, projectPath, scope) as Promise<ProjectSessionCatalogState & { projectPath: string; conversationSpaces: ConversationSpacesSnapshot }>,
  updateSessionWorkspace: (sessionId, operation) => ipcRenderer.invoke(CH_SESSION_WORKSPACE, sessionId, operation) as Promise<BootstrapState | null>,
  newSession: (projectPath, model, purpose) => (purpose === undefined
    ? ipcRenderer.invoke(CH_SESSION_NEW, projectPath, model)
    : ipcRenderer.invoke(CH_SESSION_NEW, projectPath, model, purpose)) as Promise<BootstrapState>,
  switchConversationSpace: (mode) => ipcRenderer.invoke(CH_CONVERSATION_SPACE, mode) as Promise<BootstrapState>,
  readComposerDraft: (scope, sessionId) => ipcRenderer.invoke(CH_COMPOSER_DRAFT_READ, scope, sessionId) as Promise<ComposerDraftContent | null>,
  saveComposerDraft: (scope, sessionId, content) => ipcRenderer.invoke(CH_COMPOSER_DRAFT_SAVE, scope, sessionId, content) as Promise<void>,
  branchSession: (sourceId, messageUuid) => ipcRenderer.invoke(CH_SESSION_BRANCH, sourceId, messageUuid) as Promise<BootstrapState | null>,
  prepareSessionHandoff: (sourceId, target, requestId, retry, targetProjectId) => ipcRenderer.invoke(CH_SESSION_HANDOFF, sourceId, target, requestId, retry, targetProjectId) as Promise<{ snapshot: BootstrapState; summary: string; requestId: string } | null>,
  cancelSessionHandoff: (requestId) => ipcRenderer.invoke(CH_SESSION_HANDOFF_CANCEL, requestId) as Promise<void>,
  onConversationShown: (callback) => subscribe(CH_CONVERSATION_SHOWN, callback),
  onSessionResumePreview: (callback) => subscribe(CH_SESSION_RESUME_PREVIEW, callback),
  onStartupRestoreChanged: (callback) => subscribe(CH_STARTUP_RESTORE_CHANGED, callback),
  loadSessionHistory: (sessionId, before, requestId) => ipcRenderer.invoke(CH_SESSION_HISTORY, sessionId, before, requestId),
  cancelSessionHistory: requestId => ipcRenderer.invoke(CH_SESSION_HISTORY_CANCEL, requestId),
  loadSessionImage: (sessionId, reference, size, requestId) => ipcRenderer.invoke(CH_SESSION_IMAGE, sessionId, reference, size, requestId),
  cancelSessionImage: (requestId) => ipcRenderer.invoke(CH_SESSION_IMAGE_CANCEL, requestId),
  openSession: (projectPath, sessionId, selection, linkedMode, authoringAppId, authoringVersion) => (authoringAppId !== undefined
    ? ipcRenderer.invoke(CH_SESSION_OPEN, projectPath, sessionId, selection, linkedMode, authoringAppId, authoringVersion)
    : linkedMode !== undefined
    ? ipcRenderer.invoke(CH_SESSION_OPEN, projectPath, sessionId, selection, linkedMode)
    : selection === undefined
    ? ipcRenderer.invoke(CH_SESSION_OPEN, projectPath, sessionId)
    : ipcRenderer.invoke(CH_SESSION_OPEN, projectPath, sessionId, selection)) as Promise<BootstrapState>,
  openSessionWithPreview: (projectPath, sessionId, selection, linkedMode, requestId) => ipcRenderer.invoke(
    CH_SESSION_OPEN, projectPath, sessionId, selection, linkedMode, undefined, undefined, requestId,
  ) as Promise<BootstrapState>,
  prepareSessionMetadata: (projectPath, sessionId, selection) => ipcRenderer.invoke(CH_SESSION_METADATA_CAPTURE, projectPath, sessionId, selection) as Promise<SessionMetadataSelection>,
  releaseSessionMetadata: (selection) => ipcRenderer.invoke(CH_SESSION_METADATA_RELEASE, selection) as Promise<void>,
  preflightSessionArchive: (projectPath, sessionId, selection) => ipcRenderer.invoke(CH_SESSION_ARCHIVE_PREFLIGHT, projectPath, sessionId, selection) as Promise<CronJobDto[]>,
  archiveSession: (projectPath, sessionId, selection) => ipcRenderer.invoke(CH_SESSION_ARCHIVE, projectPath, sessionId, selection) as Promise<BootstrapState>,
  touchSession: (projectPath, sessionId, selection) => ipcRenderer.invoke(CH_SESSION_TOUCH, projectPath, sessionId, selection) as Promise<ProjectSessionCatalogState & { projectPath: string }>,
  renameSession: (projectPath, sessionId, title, selection) => ipcRenderer.invoke(CH_SESSION_RENAME, projectPath, sessionId, title, selection) as Promise<ProjectSessionCatalogState & { projectPath: string }>,
  clearSession: (sessionId, name) => ipcRenderer.invoke(CH_SESSION_CLEAR, sessionId, name) as Promise<void>,
  sendPrompt: (sessionId, text, images, turnId, visualizationContext, recording, flowLeaseId, draftScope) => ipcRenderer.invoke(CH_SEND_PROMPT, sessionId, text, images ?? [], turnId, visualizationContext, recording, flowLeaseId, draftScope) as Promise<void | 'withdrawn'>,
  withdrawPendingPrompt: (sessionId, turnId) => ipcRenderer.invoke(CH_WITHDRAW_PROMPT, sessionId, turnId),
  approve: (sessionId, requestId, response) => ipcRenderer.invoke(CH_APPROVE, sessionId, requestId, response) as Promise<void>,
  deny: (sessionId, requestId) => ipcRenderer.invoke(CH_DENY, sessionId, requestId) as Promise<void>,
  approveComputerAccess: (sessionId, requestId, response) => ipcRenderer.invoke(CH_APPROVE_COMPUTER_ACCESS, sessionId, requestId, response) as Promise<void>,
  denyComputerAccess: (sessionId, requestId) => ipcRenderer.invoke(CH_DENY_COMPUTER_ACCESS, sessionId, requestId) as Promise<void>,
  answerAskUserQuestion: (sessionId, requestId, answers) => ipcRenderer.invoke(CH_ANSWER_ASK_USER_QUESTION, sessionId, requestId, answers) as Promise<void>,
  cancelAskUserQuestion: (sessionId, requestId) => ipcRenderer.invoke(CH_CANCEL_ASK_USER_QUESTION, sessionId, requestId) as Promise<void>,
  openSystemSettings: (pane) => ipcRenderer.invoke(CH_OPEN_SYSTEM_SETTINGS, pane) as Promise<void>,
  microphoneAccess: () => ipcRenderer.invoke(CH_MICROPHONE_ACCESS_GET) as Promise<MicrophonePermissionStatus>,
  cancel: (sessionId, turnId) => ipcRenderer.invoke(CH_CANCEL, sessionId, turnId) as Promise<void>,
  command: (sessionId, command) => ipcRenderer.invoke(CH_COMMAND, sessionId, command).then(unwrapSessionReply<void>),
  connectionState: (sessionId) => ipcRenderer.invoke(CH_CONNECTION_STATE, sessionId) as Promise<ConnectionState>,
  onEvent: (callback) => subscribeRuntimeEvents(callback),
  onPromptIncorporated: (callback) => subscribe(CH_PROMPT_INCORPORATED, callback),
  onPermission: (callback) => subscribe(CH_PERMISSION, callback),
  onComputerAccess: (callback) => subscribe(CH_COMPUTER_ACCESS, callback),
  onConnectionStateChanged: (callback) => subscribe(CH_STATE_CHANGED, callback),
  deepLinks: {
    copySessionLink: (projectPath, sessionId, messageUuid) => ipcRenderer.invoke('lingxi:deep-link:session-url', projectPath, sessionId, messageUuid),
    next: () => ipcRenderer.invoke('lingxi:deep-link:next'),
    acknowledge: (id, error) => ipcRenderer.invoke('lingxi:deep-link:ack', id, error),
    onAvailable: callback => subscribe('lingxi:deep-link:available', callback),
  },
  onApplicationMenu: (callback) => subscribe(CH_APPLICATION_MENU, callback),
  voiceOverlay: {
    update: (view) => ipcRenderer.send(CH_VOICE_OVERLAY_UPDATE, view),
    onAction: (callback) => subscribe(CH_VOICE_OVERLAY_ACTION, callback),
  },
  modUi: {
    control: <T extends NativeUiControlRequest>(sessionId: string, request: T) =>
      modUiIpcQueue.request(
        request.subtype === 'ui_render'
          ? JSON.stringify([sessionId, request.surface, request.component, request.instance_id, request.client_id])
          : undefined,
        request,
        () => ipcRenderer.invoke(CH_MOD_UI_CONTROL, sessionId, request).then(unwrapSessionReply),
      ) as Promise<UiControlCallResultDto<NativeUiControlResponseFor<T>>>,
    operation: <T extends UiClientOperation>(sessionId: string, operation: T) =>
      modUiIpcQueue.request(undefined, operation, () =>
        ipcRenderer.invoke(CH_MOD_UI_OPERATION, sessionId, operation).then(unwrapSessionReply)) as Promise<UiClientOperationResponseFor<T>>,
    onFrame: (callback) => subscribe(CH_MOD_UI_FRAME, (envelope: RuntimeEventEnvelope<Omit<UiClientFrameEventDto, 'sessionId'>>) => {
      callback({ sessionId: envelope.sessionId, ...envelope.event });
    }),
    onInvalidate: (callback) => subscribe(CH_MOD_UI_INVALIDATE, (envelope: RuntimeEventEnvelope<Omit<UiInvalidateEventDto, 'sessionId'>>) => {
      callback({ sessionId: envelope.sessionId, ...envelope.event });
    }),
  },
  visualization: {
    source: (sessionId, reference, kind) => ipcRenderer.invoke('lingxi:visualization:source', sessionId, reference, kind),
    mount: (sessionId, reference, theme, locale, expanded) => ipcRenderer.invoke('lingxi:visualization:mount', sessionId, reference, theme, locale, expanded) as Promise<VisualizationMount | null>,
    writeState: (sessionId, token, generation, baseVersion, modelContent, privateContent) =>
      ipcRenderer.invoke('lingxi:visualization:writeState', sessionId, token, generation, baseVersion, modelContent, privateContent) as Promise<VisualizationStateWrite>,
    unmount: (sessionId, token) => ipcRenderer.invoke('lingxi:visualization:unmount', sessionId, token) as Promise<void>,
    onGuestEvent: (callback) => subscribe('lingxi:visualization:guestEvent', callback),
  },
  audio: {
    botVoice: process.platform === 'darwin' ? {
      speech: request => ipcRenderer.invoke(CH_BOT_SPEECH_INPUT, request),
      request: (session, command) => ipcRenderer.invoke('lingxi:audio:bot-live', session, command),
      listen: listener => subscribe('lingxi:audio:bot-live-event', listener),
    } : null,
    retainFlow: (sessionId, leaseId, retain) => ipcRenderer.invoke(CH_NATIVE_AUDIO_FLOW_LEASE, sessionId, leaseId, retain) as Promise<void>,
    realtime: (command, request) => ipcRenderer.invoke(CH_REALTIME_AUDIO_COMMAND, command, request) as Promise<void>,
    onRealtimeState: (callback) => subscribe(CH_REALTIME_AUDIO_STATE, callback),
    request: async (command, onPreview) => {
      if (command.type !== 'get_snapshot' || !command.configuration || !onPreview) {
        return ipcRenderer.invoke(CH_NATIVE_AUDIO_REQUEST, command);
      }
      const previewId = crypto.randomUUID();
      const off = subscribe<{ previewId: string; snapshot: NativeAudioResponse['snapshot'] }>(CH_NATIVE_AUDIO_PREVIEW, value => {
        if (value.previewId === previewId) onPreview(value.snapshot);
      });
      try { return await ipcRenderer.invoke(CH_NATIVE_AUDIO_REQUEST, command, previewId); }
      finally { off(); }
    },
    execute: (operation, configurationRevision, configurationOverride, flow) => ipcRenderer.invoke(CH_NATIVE_AUDIO_OPERATION, operation, configurationRevision, configurationOverride, flow) as Promise<NativeAudioOperationResponse>,
    cancel: (flow) => ipcRenderer.invoke(CH_NATIVE_AUDIO_CANCEL, flow) as Promise<void>,
    finishListen: (flow) => ipcRenderer.invoke(CH_NATIVE_AUDIO_FINISH_LISTEN, flow) as Promise<void>,
    onEvent: (callback) => subscribe(CH_NATIVE_AUDIO_EVENT, callback),
  },
};

contextBridge.exposeInMainWorld(DESKTOP_BRIDGE_GLOBAL, api);
