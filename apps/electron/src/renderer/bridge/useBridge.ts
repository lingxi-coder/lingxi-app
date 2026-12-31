import { ComputerApprovals } from './computerApproval';
import { HANDOFF_PROJECT_UNAVAILABLE, HANDOFF_RETRY_EXPIRED, type ConversationSpace } from '../../shared/conversationSpaces.js';
import { tr } from '../i18n/locale';
import type { ChatRecording } from '../../shared/realtimeAudio';
import { FUSION_AVAILABLE, unavailableFusionCommand } from '../../shared/fusionAvailability.js';
import type { SessionMetadataSelection } from '../../shared/sessionWorkspace.js';
import { EMPTY_TRANSCRIPT_HISTORY, initialHistory, recentTranscript, type SessionHistoryPreview, type SessionResumePreview } from '../../shared/sessionHistory.js';
import { historyReadAhead } from './historyReadAhead.js';
import { prependHistory } from './conversation.js';
import { prependRuntimeHistory } from './runtimeCenterState.js';
import { desktopCommandIsShadowed } from './slashDispatch';
import type { ProviderAccountsApi } from '../../shared/providerAccounts';
import { COMPACT_DURING_TURN, isCompactTurnRejection } from './compactRejection';
import { isGoalClearCommand } from '../../shared/clientCommands.js';
import { RealtimeAudioRequests } from './realtimeAudioRequests.js';
import type { NativeRealtimeAudioCommand, NativeRealtimeAudioState } from '../../shared/realtimeAudio.js';
import type {
  AudioOperationDto,
  ClientEvent,
  ComputerAccessResponseDto,
  ConfigurationDomainDto,
  CronRequestDto,
  CronRunDto,
  FusionAdminCommandDto,
  HookAdminCommandDto,
  ImageRefDto,
  McpAdminCommandDto,
  NativeProactivityLevelDto,
  PermissionBehaviorDto,
  PermissionModeId,
  PermissionResponseDto,
  PluginAdminCommandDto,
  ReasoningSelectionDto,
  SkillAdminCommandDto,
  WritableScopeDto,
} from '@lingxi/bridge-client';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { SlashCommandTerminalRegistry } from './slashCommandTerminals.js';
import type { SlashCommandTerminalResult } from './slashCommandTerminals.js';
import { createProviderAccountSnapshotRefresh, providerAccountRecoveryState, watchCredentialRecovery } from './credentialRecovery.js';
import { audioConfigurationDefaults, type AudioConfigurationV4 } from '../../shared/generatedAudioConfiguration.js';
import { hostMicrophonePermissionReader } from '../../shared/microphoneAccess.js';
import { subscribeMicrophoneGrantChanges } from '../audio/microphoneLifecycle.js';
import type {
  MicrophonePermissionStatus as VoicePermissionStatus,
} from '../../shared/microphoneAccess.js';
import { defaultNativeAudioSnapshot } from '../../shared/nativeAudio.js';
import { voiceDirectoryKey, voiceQuotaDeadlines, withKnownVoiceQuota } from '../audio/voiceAccounts';
import { VoicePreviewRequests, watchVoiceQuotaDeadlines } from '../audio/voiceQuotaRefresh';
import type {
  NativeAudioCommand,
  NativeAudioFlowLease,
  NativeBotReplyLease,
  NativeAudioOperationResponse,
  NativeAudioResponse,
  NativeAudioSnapshot,
} from '../../shared/nativeAudio.js';
import type { NotificationPreferences } from '../../shared/notificationPreferences.js';
import type { ScheduledContext, ScheduledScope } from '../../shared/scheduled.js';
import type { ModelPickerVisibilitySettings } from '../../shared/settings.js';
import type { SessionCatalogScope, SessionOpenSelection, SessionWorkspaceOperation } from '../../shared/sessionWorkspace.js';
import type { VoicePreferences } from '../../shared/voicePreferences.js';
import type { VisualizationContextChip, VisualizationFollowup } from '../model/runItem.js';
import {
  isPermissionRequestGone,
  messageFrom,
  restartBridgePreconditionError,
  restartBridgeSingleFlight,
  restartBridgeWithTimeout,
  stopSessionSubagents,
} from './bridgeConnection.js';
import {
  beginProjectCatalogRequest,
  claimSlashTurn,
  clearCancellationRuntime,
  clearSlashTurnClaim,
  displayedSession,
  emptyRuntimeState,
  isLatestOperation,
  isLatestProjectCatalogRequest,
  isRuntimeRemovedState,
  isRuntimeReplacementState,
  nextOperationId,
  pendingAskQueueFromBootstrap,
  pendingCountAfterResponse,
  pruneRuntimeMaps,
  reconcilePendingCount,
  recoverLatestNavigationFailure,
  removeRuntimeFromMaps,
  retireTurnAskUserQuestions,
  seedDesktopFromCache,
  shouldApplyBootstrapSnapshot,
  shouldClearPendingPermissions,
  shouldReleaseSlashTurn,
  shouldResetBridgeRuntime,
  updateSharedDesktopCache,
} from './bridgeRuntimeState.js';
import type { RuntimeState, SharedDesktopCache } from './bridgeRuntimeState.js';
import type {
  ConfigurationOperationEvent,
  DesktopTurnToken,
  FusionCatalogEvent,
  McpConfigurationSnapshotEvent,
  McpServersEvent,
  PluginCatalogEvent,
  SessionRuntimeStatus,
  SettingsSnapshotEvent,
  SkillCatalogEvent,
  SkillDocumentEvent,
  SkillsEvent,
  TrackedPromptPurpose,
  TrackedSpeechTerminal,
  UseBridge,
} from './bridgeTypes.js';
import {
  acknowledgePromptDispatch,
  appendPendingUserPrompt,
  appendRemoteUserPrompt,
  appendUserPrompt,
  applyGoalClearResult,
  beginCompaction,
  beginLocalSlashCommand,
  beginSlashCommand,
  conversationFromMessages,
  emptyConversation,
  failPendingUserPrompts,
  failSlashCommand,
  isPendingFusionSessionRestore,
  removePendingUserPrompt,
  reduceEvent,
  reduceEventWithPendingFusion,
  slashCommandEchoesRequest,
} from './conversation.js';
import type { ConversationState } from './conversation.js';
import { beginTaskRefresh, emptyDesktopState, reduceDesktopEvent } from './desktopState.js';
import type {
  LingxiApi,
  BootstrapState,
  ConnectionState,
  ProjectSessionCatalogState,
  SequencedRuntimeEventEnvelope,
  SessionPinInput,
  SessionRef,
  SessionRuntimeSummary,
  WorkspaceMetadata,
  SystemSettingsPane,
  WorkspaceFilePreview,
} from './lingxi.js';
import type { ProjectCreationPurpose } from '../../shared/projectCreation';
import { createUiSurfaceClientId, UiSurfaceLifecycleQueue } from './uiSurfaceLifecycle.js';
import {
  interruptConfigurationOperations,
  requestConfigurationOperation,
  settleConfigurationOperation,
} from './configurationOperations.js';
import type { PendingConfigurationOperation } from './configurationOperations.js';
import {
  addRuntimeResources,
  agentTranscriptLoader,
  closeRuntimeCenterItem,
  commitRuntimeResources,
  emptyRuntimeCenterState,
  interruptedSideQuestionAgents,
  openRuntimeCenterItem,
  promptRuntimeResources,
  reduceRuntimeCenterEvent,
  reduceRuntimeCenterPermission,
  resetRuntimeCenterConnection,
  resourcesFromRestoredMessages,
  rollbackRuntimeResources,
  runningSubagentIds,
  setRuntimeCenterOverviewOpen,
  setRuntimeInspectorOpen,
  toggleRuntimeCenterSection,
} from './runtimeCenterState.js';
import type { RuntimeCenterItemRef, RuntimeCenterSection } from './runtimeCenterState.js';
import {
  SIDE_QUESTION_AGENT_PREFIX,
  beginSideQuestion,
  finishSideQuestion,
  isSideQuestionCommand,
} from './sideQuestion.js';
import { firstSubmittedSession, reconcileSubmittedSessions, submittedSessionCatalogs } from './submittedSessionCatalog.js';
import { botIdOfSession, isBotSession, pendingBotPath } from './botSession.js';
import type { BotSessionRefUi } from '../../shared/bots.js';
import type { SubmittedSession } from './submittedSessionCatalog.js';
import {
  MAX_TRACKED_SPEECH_SUBSCRIBERS,
  appendTrackedTurnDelta,
  acceptTrackedMessages,
  allocateTrackedTurnId,
  identifyTrackedMessage,
  markTrackedApiFailure,
  sealTrackedMessage,
  retractTrackedMessage,
  bindTrackedTurn,
  clearTrackedTurnState,
  incorporateTrackedPrompt,
  settlePendingSpeech,
  completeTrackedTurn,
  createDesktopTurnToken,
  dequeueTrackedTurn,
  emitTrackedSpeech,
  enqueueTrackedTurn,
  trackedListenerKey,
} from './trackedTurns.js';
import type { ActiveTrackedTurn, TrackedSpeechListener } from './trackedTurns.js';

const CONFIGURATION_OPERATION_TIMEOUT_MS = 5 * 60_000;

function configurationOperationId(
  command: SkillAdminCommandDto | McpAdminCommandDto | PluginAdminCommandDto | HookAdminCommandDto,
): number | undefined {
  return 'operation_id' in command && typeof command.operation_id === 'number' ? command.operation_id : undefined;
}

function previewConversation({ session, messages }: SessionHistoryPreview) {
  return { ...conversationFromMessages(recentTranscript(messages)), sessionKey: session.sessionId };
}

function getHost(): LingxiApi | undefined {
  return typeof window !== 'undefined' ? window.lingxi : undefined;
}

interface PendingCatalogMutation {
  sessions: ProjectSessionCatalogState['sessions'];
  refreshing: boolean;
}

interface RuntimeSnapshot {
  states: Map<string, RuntimeState>;
  submitted: ReadonlyMap<string, SubmittedSession>;
}

type AudioSnapshotOwner = { sessionId: string | null };
const EMPTY_AUDIO_SNAPSHOT = defaultNativeAudioSnapshot();

// Startup, Settings and a blocked Flow gesture can all ask for the same
// committed capabilities. Share only the in-flight read, never a cached result.
export function createCommittedAudioRefresh(
  owner: () => AudioSnapshotOwner,
  read: () => Promise<NativeAudioResponse>,
  apply: (snapshot: NativeAudioSnapshot) => void,
  previews = new VoicePreviewRequests(),
  checked: (started: number) => void = () => {},
) {
  let pending: { owner: AudioSnapshotOwner; version: number; request: Promise<NativeAudioResponse> } | undefined;
  return (afterDeadline = false) => {
    const current = owner();
    const version = previews.version;
    if (!afterDeadline && pending?.owner === current && pending.version === version) return pending.request;
    const request = previews.refresh(current.sessionId, read,
      snapshot => { if (owner() === current) apply(snapshot); },
      started => { if (owner() === current) checked(started); },
    ).finally(() => {
      if (pending?.request === request) pending = undefined;
    });
    pending = { owner: current, version, request };
    return request;
  };
}

export function useBridge(): UseBridge {
  const hostRef = useRef(getHost());
  // Use the existing live stream. A fresh preload subscription replays old results.
  const computerApprovals = useRef(new ComputerApprovals());
  const host = hostRef.current;
  const removedRuntimeIds = useRef(new Set<string>());
  const uiSurfaceClientId = useRef<string | null>(null);
  if (uiSurfaceClientId.current === null) uiSurfaceClientId.current = createUiSurfaceClientId();
  const stableUiSurfaceClientId = uiSurfaceClientId.current;
  const uiSurfaceLifecycle = useRef<UiSurfaceLifecycleQueue | null>(null);
  const attachedUiSurfaces = useRef(new Set<string>());
  if (uiSurfaceLifecycle.current === null) {
    uiSurfaceLifecycle.current = new UiSurfaceLifecycleQueue((sessionId) => (
      !removedRuntimeIds.current.has(sessionId)
      && runtimeStatesRef.current.get(sessionId)?.connection.status === 'connected'
    ));
  }
  const hosted = host !== undefined;
  const [loading, setLoading] = useState(hosted);
  const [projectCreationOpen, setProjectCreationOpen] = useState(false);
  const [projectCreationPurpose, setProjectCreationPurpose] = useState<ProjectCreationPurpose>('project');
  const pendingProjectCreation = useRef<{
    purpose: ProjectCreationPurpose;
    promise: Promise<WorkspaceMetadata | null>;
    resolve(workspace: WorkspaceMetadata | null): void;
  } | null>(null);
  useEffect(() => () => {
    pendingProjectCreation.current?.resolve(null);
    pendingProjectCreation.current = null;
  }, []);
  const [bootstrap, setBootstrap] = useState<BootstrapState | null>(null);
  const [pendingSession, setPendingSession] = useState<SessionRef | null>(null);
  const [draftAdoption, setDraftAdoption] = useState<UseBridge['draftAdoption']>();
  // A new runtime can be used as soon as its bridge handshake completes. The
  // host may still be finishing bootstrap metadata in parallel, so keep that
  // separate from the navigation target itself.
  const [sessionReady, setSessionReady] = useState(false);
  const [resumePreview, setResumePreview] = useState<({ requestId: string } & NonNullable<UseBridge['sessionResumePreview']>) | null>(null);
  const [{ states: runtimeStates, submitted: submittedSessions }, setRuntimeSnapshot] = useState<RuntimeSnapshot>(() => ({
    states: new Map(), submitted: new Map(),
  }));
  const setRuntimeStates = useCallback((updater: (previous: Map<string, RuntimeState>) => Map<string, RuntimeState>) => {
    setRuntimeSnapshot((previous) => {
      const states = updater(previous.states);
      return states === previous.states ? previous : {
        states, submitted: reconcileSubmittedSessions(previous.submitted, states),
      };
    });
  }, []);
  const sharedDesktopCacheRef = useRef(new Map<string, SharedDesktopCache>());
  // `updateRuntime` replaces this Map on every engine event, so any callback
  // that lists it as a dependency changes identity per streamed token. Consumers
  // that only need to READ the latest snapshot at call time go through the ref
  // and stay referentially stable — `bridge.cancel` is keyed on by an effect
  // that disposes and rebuilds the voice-flow controller.
  const runtimeStatesRef = useRef(runtimeStates);
  runtimeStatesRef.current = runtimeStates;
  const [handoffPending, setHandoffPending] = useState(false);
  const branchOperation = useRef<number>();
  const handoffRef = useRef<{ requestId: string; sourceId: string; target: ConversationSpace; projectId: string | null; failed: boolean } | null>(null);
  const [handoffRetrySource, setHandoffRetrySource] = useState<string | null>(null);
  const [linkDraft, setLinkDraft] = useState<{ sessionId: string; text: string; requestId: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [visualizationOffer, setVisualizationOffer] = useState<(VisualizationFollowup & { readonly sessionId: string }) | null>(null);
  const clearError = useCallback(() => setError(null), []);
  const [audioRealtimeStates, setAudioRealtimeStates] = useState<Map<string, NativeRealtimeAudioState>>(new Map());
  const [realtimeRequests] = useState(() => new RealtimeAudioRequests(state => {
    const id = state.sessionId;
    if (!id) return;
    setAudioRealtimeStates(current => {
      const previous = current.get(id);
      if (!state.requestId && (previous?.requestId || state.generation < (previous?.generation ?? 0))) return current;
      return new Map(current).set(id, state);
    });
  }));
  const [audioState, setAudioState] = useState<{ owner: AudioSnapshotOwner; snapshot: NativeAudioSnapshot }>();
  // Settings are file-layer state, not per-conversation state, so this is
  // one value for the whole app rather than something keyed into `runtimeStates`.
  const [settingsSnapshotEvent, setSettingsSnapshotEvent] = useState<SettingsSnapshotEvent | null>(null);
  // Same "one value for the whole app" treatment as `settingsSnapshotEvent`
  // above: MCP server definitions and discovered skills are not per-session
  // state either.
  const [mcpServersEvent, setMcpServersEvent] = useState<McpServersEvent | null>(null);
  const [skillsEvent, setSkillsEvent] = useState<SkillsEvent | null>(null);
  const [skillCatalogEvent, setSkillCatalogEvent] = useState<SkillCatalogEvent | null>(null);
  const [skillDocumentEvent, setSkillDocumentEvent] = useState<SkillDocumentEvent | null>(null);
  const [mcpConfigurationSnapshotEvent, setMcpConfigurationSnapshotEvent] = useState<McpConfigurationSnapshotEvent | null>(null);
  const [fusionCatalogEvent, setFusionCatalogEvent] = useState<FusionCatalogEvent | null>(null);
  const [pluginCatalogEvent, setPluginCatalogEvent] = useState<PluginCatalogEvent | null>(null);
  const [configurationOperations, setConfigurationOperations] = useState<Partial<Record<ConfigurationDomainDto, ConfigurationOperationEvent>>>({});
  const pendingConfigurationOperations = useRef(new Map<string, PendingConfigurationOperation>());
  const turnActiveRefs = useRef(new Map<string, boolean>());
  const engineTurnActiveRefs = useRef(new Map<string, boolean>());
  const slashPendingRefs = useRef(new Map<string, boolean>());
  const pendingFusionDispatches = useRef(new Map<string, { raw: string }>());
  const sideQuestionTurns = useRef(new Map<string, Set<number>>());
  const nextSideQuestionTurn = useRef(Date.now());
  const slashCommandTerminals = useRef(new SlashCommandTerminalRegistry());
  const goalClearTerminals = useRef(new SlashCommandTerminalRegistry());
  const cancellingRefs = useRef(new Map<string, { current: boolean }>());
  const cancellationTasks = useRef(new Map<string, { current: Promise<void> | null }>());
  const bootstrapRef = useRef<BootstrapState | null>(null);
  const [draftPreviews, setDraftPreviews] = useState<ReadonlyMap<string, string>>(() => new Map());
  const noteDraftStored = useCallback((sessionId: string, preview: string | null) => {
    // Only keep labels for unsent, live owners. Submitted conversations
    // already have catalog rows and should never acquire a second title.
    const drafts = bootstrapRef.current?.conversationSpaces.drafts;
    if (!drafts?.some(draft => draft.sessionId === sessionId)) return;
    setDraftPreviews(previous => {
      const next = new Map(previous);
      if (preview === null) next.delete(sessionId);
      else next.set(sessionId, preview);
      return next;
    });
  }, []);
  const pendingSessionRef = useRef<SessionRef | null>(null);
  const resumePreviewRequest = useRef<{
    requestId: string;
    sessionId: string;
    mode: SessionResumePreview['session']['mode'];
    pickerRequestId?: number;
    published?: boolean;
  } | null>(null);
  const sessionLoadingRef = useRef(false);
  const latestBootstrapRevisionRef = useRef<number | null>(null);
  const latestBootstrapProjectPathsRef = useRef(new Set<string>());
  const navigationOperationRef = useRef(0);
  const historyFlights = useRef(new Map<string, { before: object; promise: Promise<void> }>());
  const requestedSpaceRef = useRef<'chat' | 'code' | null>(null);
  const confirmedSpaceRef = useRef<'chat' | 'code' | null>(null);
  const pinOperationRef = useRef(0);
  const restartOperationsRef = useRef(new Map<string, Promise<void>>());
  const catalogRefreshTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const catalogRequestGenerations = useRef(new Map<string, number>());
  const pendingCatalogMutations = useRef(new Map<string, PendingCatalogMutation>());
  const [catalogMutationRevision, setCatalogMutationRevision] = useState(0);
  const providerAccountSourceGeneration = useRef(0);
  const providerAccountSourceMounted = useRef(true);
  const [providerAccountsRefreshing, setProviderAccountsRefreshing] = useState(false);
  const trackedTurnSequence = useRef(0);
  const pendingTrackedTurns = useRef(new Map<string, DesktopTurnToken[]>());
  const activeTrackedTurns = useRef(new Map<string, ActiveTrackedTurn>());
  const trackedSpeechListeners = useRef(new Map<string, Set<TrackedSpeechListener>>());
  const cancelledTrackedTokens = useRef(new Set<string>());
  const pendingTrackedDispatches = useRef(new Set<string>());

  useEffect(() => () => {
    pendingCatalogMutations.current.clear();
    interruptConfigurationOperations(pendingConfigurationOperations.current);
    for (const sessionId of new Set<string>([
      ...pendingTrackedTurns.current.keys(),
      ...activeTrackedTurns.current.keys(),
    ])) {
      const tracked = completeTrackedTurn(activeTrackedTurns.current, sessionId);
      if (tracked) {
        const speechToken = tracked.speechToken ?? tracked.token;
        emitTrackedSpeech(trackedSpeechListeners.current, {
          type: 'completion',
          token: speechToken,
          text: '',
          sequence: tracked.sequence,
          turnId: tracked.turnId,
          terminal: 'stale',
        });
        trackedSpeechListeners.current.delete(trackedListenerKey(speechToken));
      }
      clearTrackedTurnState(pendingTrackedTurns.current, activeTrackedTurns.current, trackedSpeechListeners.current, sessionId);
    }
  }, []);

  const persistedActiveSession = bootstrap?.activeSession ?? bootstrap?.settings.activeSession;
  const activeSession = displayedSession(persistedActiveSession, pendingSession);
  const restoring = bootstrap?.startupSessionRestore;
  const startupSession = !pendingSession && navigationOperationRef.current === 0 && restoring
    && restoring.session.sessionId === persistedActiveSession?.sessionId
    && restoring.session.projectPath === persistedActiveSession.projectPath
    && restoring.session.mode === bootstrap?.conversationSpaces.activeMode ? restoring : undefined;
  const sessionLoading = (pendingSession !== null && !sessionReady) || Boolean(startupSession);
  const startupPreview = useMemo(() => startupSession?.messages.length
    ? { conversation: previewConversation(startupSession) } : undefined, [startupSession]);
  const activeSessionId = activeSession?.sessionId ?? null;
  const runtime = activeSessionId ? runtimeStates.get(activeSessionId) : undefined;
  const connection: ConnectionState = sessionLoading
    ? { status: 'spawning' }
    : runtime?.connection ?? bootstrap?.connection ?? { status: 'idle' };
  const audioRealtimeState = (activeSessionId && audioRealtimeStates.get(activeSessionId)) ||
    { phase: 'paused' as const, detail: '实时会话已停止', generation: 0 };
  // A Bot's chat is shown in the chat view but is not a project's: the project-only parts of the window leave it alone.
  const activeBotId = useMemo(() => botIdOfSession(bootstrap?.runtimes ?? [], activeSession), [bootstrap?.runtimes, activeSession]);
  const providerSettingsSaves = useRef(new Set<AbortController>());
  useEffect(() => () => {
    for (const controller of providerSettingsSaves.current) controller.abort();
    providerSettingsSaves.current.clear();
  }, [activeSessionId]);
  const activeSessionIdRef = useRef<string | null>(null);
  activeSessionIdRef.current = activeSessionId;
  sessionLoadingRef.current = sessionLoading;
  bootstrapRef.current = bootstrap;

  // A new handshake, session, store or settings revision invalidates the
  // previous route. Health updates refresh it without dropping live capture.
  const audioOwner = useMemo(() => ({ sessionId: activeSessionId }), [
    activeSessionId, connection.status === 'connected', bootstrap?.settings.voiceRevision,
    bootstrap?.providerAccountSnapshot?.storeScope, bootstrap?.credentialBrokerAvailable,
  ]);
  const audioOwnerRef = useRef(audioOwner);
  audioOwnerRef.current = audioOwner;
  const audioSnapshot = audioState?.owner === audioOwner ? audioState.snapshot : EMPTY_AUDIO_SNAPSHOT;
  const setAudioSnapshot = useCallback((snapshot: NativeAudioSnapshot) => {
    const owner = audioOwnerRef.current;
    if (snapshot.sessionContext && snapshot.sessionContext.sessionId !== owner.sessionId) return;
    setAudioState({ owner, snapshot });
  }, []);
  const voiceDirectory = useMemo(() => voiceDirectoryKey(bootstrap?.providerAccountSnapshot), [bootstrap?.providerAccountSnapshot]);
  const [previews] = useState(() => new VoicePreviewRequests());
  const [quotaCheckedAt, setQuotaCheckedAt] = useState(Date.now);
  const accountScope = audioSnapshot.sessionContext?.accountScope;
  const profileId = audioSnapshot.sessionContext?.profileId;
  useLayoutEffect(() => () => previews.invalidate(), [previews, host, audioOwner, voiceDirectory]);
  const refreshAudioSnapshot = useMemo(() => createCommittedAudioRefresh(
    () => audioOwnerRef.current,
    async () => {
      if (!host?.audio) throw new Error('native audio is unavailable on this host');
      return host.audio.request({ type: 'get_snapshot' });
    },
    setAudioSnapshot, previews, setQuotaCheckedAt,
  ), [host, previews, setAudioSnapshot]);
  const directory = bootstrap?.providerAccountSnapshot;
  const voice = bootstrap?.settings.voice;
  const cooldowns = useMemo(() => voiceQuotaDeadlines(voice ?? audioConfigurationDefaults(), audioSnapshot, directory).join(','),
    [voice, audioSnapshot, directory]);
  // Hold a directory-only block through expiry until a post-deadline preview
  // succeeds. A failed recheck leaves the original issue and retry available.
  const checkedAudioSnapshot = useMemo(() => withKnownVoiceQuota(voice ?? audioConfigurationDefaults(),
    audioSnapshot, directory, quotaCheckedAt), [voice, audioSnapshot, directory, quotaCheckedAt]);
  useLayoutEffect(() => {
    if (!host?.audio || !cooldowns) return;
    return watchVoiceQuotaDeadlines(cooldowns.split(',').map(Number), () => {
      void refreshAudioSnapshot(true).catch(() => {});
    }, { window, document }, quotaCheckedAt);
  }, [host, quotaCheckedAt, activeSessionId, bootstrap?.settings.voiceRevision, accountScope, profileId, cooldowns, refreshAudioSnapshot]);
  useEffect(() => {
    let cancelled = false;
    if (!host?.audio) {
      setAudioSnapshot(defaultNativeAudioSnapshot());
      if (host) {
        void hostMicrophonePermissionReader(host)().then((microphone) => {
          if (!cancelled) setAudioSnapshot({
            ...defaultNativeAudioSnapshot(),
            permissions: { microphone, speech: 'unavailable' },
          });
        });
      }
      return () => { cancelled = true; };
    }
    void refreshAudioSnapshot().catch(() => {
      // Preserve the last known issue when a transport failure prevents a check.
    });
    return () => { cancelled = true; };
  }, [host, audioOwner, voiceDirectory, refreshAudioSnapshot, setAudioSnapshot]);

  useEffect(() => {
    if (!host?.audio) return;
    let cancelled = false;
    const offRealtime = host.audio.onRealtimeState((state) => {
      if (!cancelled) realtimeRequests.receive(state);
    });
    const offAudio = host.audio.onEvent((event) => {
      if (cancelled || event.type === 'input_level' || event.type === 'capture_chunk') return;
      if (event.snapshot.sessionContext && event.snapshot.sessionContext.sessionId !== activeSessionIdRef.current) return;
      previews.published(event.snapshot);
      setAudioSnapshot(event.snapshot);
    });
    return () => {
      cancelled = true;
      offAudio();
      offRealtime();
    };
  }, [host, previews, realtimeRequests, setAudioSnapshot]);

  // Settings are captured per-CONNECTION on the engine side (`SettingsContext`
  // is built once per `assemble_with_account_credentials` call), so a snapshot from
  // a previous session/project is not a valid answer for a new one — without
  // this, switching sessions would leave the old session's `project`/`local`
  // values on screen until a fresh snapshot happened to arrive.
  useEffect(() => {
    setSettingsSnapshotEvent(null);
    setSkillCatalogEvent(null);
    setSkillDocumentEvent(null);
    setMcpConfigurationSnapshotEvent(null);
    setFusionCatalogEvent(null);
    setPluginCatalogEvent(null);
    setConfigurationOperations({});
  }, [activeSessionId]);

  const capture = useCallback((cause: unknown) => {
    const message = messageFrom(cause);
    setError(message);
    throw cause;
  }, []);

  const completeTrackedSpeech = useCallback((sessionId: string, terminal: TrackedSpeechTerminal): void => {
    const tracked = completeTrackedTurn(activeTrackedTurns.current, sessionId);
    if (!tracked) {
      if (terminal === 'stale') {
        clearTrackedTurnState(
          pendingTrackedTurns.current,
          activeTrackedTurns.current,
          trackedSpeechListeners.current,
          sessionId,
        );
      }
      return;
    }
    const speechToken = tracked.speechToken ?? tracked.token;
    if (tracked.apiFailure && (terminal === 'turn_ended' || terminal === 'cancelled')) terminal = tracked.apiFailure;
    emitTrackedSpeech(trackedSpeechListeners.current, {
      type: 'completion',
      token: speechToken,
      text: terminal === 'turn_ended' ? tracked.text : '',
      sequence: tracked.sequence,
      turnId: tracked.turnId,
      terminal,
    });
    trackedSpeechListeners.current.delete(trackedListenerKey(speechToken));
    if (terminal === 'stale') {
      clearTrackedTurnState(
        pendingTrackedTurns.current,
        activeTrackedTurns.current,
        trackedSpeechListeners.current,
        sessionId,
      );
    }
  }, []);

  const conversation = runtime?.conversation ?? emptyConversation();
  const reportedRecovery = useRef(new Map<string, { signature: string; itemCount: number }>());
  useEffect(() => {
    const reportVisibility = () => host?.reportSessionRecovery?.({ phase: 'renderer_visibility',
      visibility: document.visibilityState, focused: document.hasFocus() });
    reportVisibility();
    document.addEventListener('visibilitychange', reportVisibility);
    window.addEventListener('focus', reportVisibility);
    window.addEventListener('blur', reportVisibility);
    return () => {
      document.removeEventListener('visibilitychange', reportVisibility);
      window.removeEventListener('focus', reportVisibility);
      window.removeEventListener('blur', reportVisibility);
    };
  }, [host]);
  useEffect(() => {
    for (const [sessionId, state] of runtimeStates) {
      const signature = JSON.stringify([state.connection.status, state.conversation.sessionKey, state.conversation.items.length]);
      const previous = reportedRecovery.current.get(sessionId);
      if (previous?.signature === signature) continue;
      host?.reportSessionRecovery?.({ phase: 'renderer_commit', sessionId, sessionKey: state.conversation.sessionKey,
        connection: state.connection.status, itemCount: state.conversation.items.length, previousItemCount: previous?.itemCount ?? 0,
        visibility: document.visibilityState, focused: document.hasFocus() });
      reportedRecovery.current.set(sessionId, { signature, itemCount: state.conversation.items.length });
    }
    for (const id of reportedRecovery.current.keys()) if (!runtimeStates.has(id)) reportedRecovery.current.delete(id);
  }, [host, runtimeStates]);
  const desktop = runtime?.desktop ?? emptyDesktopState();
  const runtimeCenter = runtime?.runtimeCenter ?? emptyRuntimeCenterState();
  const permissionQueue = runtime?.permissionQueue ?? [];
  const computerAccessQueue = runtime?.computerAccessQueue ?? [];
  const askUserQuestionQueue = runtime?.askUserQuestionQueue ?? [];
  const isCancelling = runtime?.isCancelling ?? false;

  useEffect(() => {
    if (!host || !activeSessionId || connection.status !== 'connected') return;
    const clientId = stableUiSurfaceClientId;
    const lifecycle = uiSurfaceLifecycle.current;
    if (sessionLoading || !clientId || !lifecycle || attachedUiSurfaces.current.has(activeSessionId)) return;
    attachedUiSurfaces.current.add(activeSessionId);
    void lifecycle.attach(host, activeSessionId, clientId).catch(() => {
      attachedUiSurfaces.current.delete(activeSessionId);
    });
  }, [activeSessionId, connection.status, host, sessionLoading, stableUiSurfaceClientId]);

  // A hidden conversation still owns its desktop surface. Switching views
  // must not detach it; only a real disconnect or window teardown releases it.
  useEffect(() => {
    for (const sessionId of attachedUiSurfaces.current) {
      if (runtimeStates.get(sessionId)?.connection.status !== 'connected') attachedUiSurfaces.current.delete(sessionId);
    }
  }, [runtimeStates]);
  useEffect(() => () => {
    const lifecycle = uiSurfaceLifecycle.current;
    if (host && lifecycle && stableUiSurfaceClientId) {
      for (const sessionId of attachedUiSurfaces.current) {
        void lifecycle.detach(host, sessionId, stableUiSurfaceClientId).catch(() => undefined);
      }
    }
    attachedUiSurfaces.current.clear();
  }, [host, stableUiSurfaceClientId]);

  const updateRuntime = useCallback((sessionId: string, updater: (state: RuntimeState) => RuntimeState): void => {
    setRuntimeSnapshot((previous) => {
      const current = previous.states.get(sessionId) ?? emptyRuntimeState();
      const next = updater(current);
      if (next === current) return previous;
      const copy = new Map(previous.states);
      copy.set(sessionId, next);
      return { states: copy, submitted: next.submittedSession === current.submittedSession
        ? previous.submitted : reconcileSubmittedSessions(previous.submitted, copy) };
    });
  }, []);

  // A paired device sent a prompt through Remote Control. The engine's event
  // stream carries no user prompts, so the window shows the row itself, for any
  // session whose state it keeps (a session that is not loaded reads it back
  // from its transcript the next time it opens).
  useEffect(() => {
    const remote = host?.remoteControl;
    if (!remote) return undefined;
    return remote.onPromptEcho((echo) => {
      if (!runtimeStatesRef.current.has(echo.sessionId)) return;
      updateRuntime(echo.sessionId, (state) => {
        const conversation = appendRemoteUserPrompt(state.conversation, {
          turnId: echo.turnId, text: echo.text, images: echo.images, deviceName: echo.deviceName,
        });
        return conversation === state.conversation ? state : { ...state, conversation };
      });
    });
  }, [host, updateRuntime]);

  // The host handed a task to a Bot and sent its session the prompt that says so. The engine's event
  // stream carries no user prompts, so the window shows the row itself, as the first message of a
  // chat it may not have heard of yet: the events of the task follow. A session the window already
  // keeps gets the row of a follow-up after the messages it has.
  useEffect(() => {
    const bots = host?.bots;
    if (!bots) return undefined;
    return bots.onPromptSent(({ sessionId, text }) => {
      if (removedRuntimeIds.current.has(sessionId)) return;
      updateRuntime(sessionId, (state) => {
        const conversation = appendUserPrompt(state.conversation, text);
        return conversation === state.conversation ? state : { ...state, conversation };
      });
    });
  }, [host, updateRuntime]);

  const acknowledgeInteraction = useCallback((
    sessionId: string,
    requestId: number,
    kind: 'permission' | 'computerAccess' | 'askUserQuestion',
    request: { request_id: number },
  ): void => {
    const summary = bootstrapRef.current?.runtimes.find((runtime) => runtime.sessionId === sessionId);
    updateRuntime(sessionId, (state) => {
      const queue = kind === 'permission' ? state.permissionQueue
        : kind === 'computerAccess' ? state.computerAccessQueue : state.askUserQuestionQueue;
      const pending = queue.find((entry) => entry.request_id === requestId);
      if (pending !== request) return state;
      const next: RuntimeState = { ...state };
      if (kind === 'permission') {
        if (state.resolvedPermissionIds.has(requestId)) return state;
        next.permissionQueue = state.permissionQueue.filter((entry) => entry.request_id !== requestId);
        next.resolvedPermissionIds = new Set(state.resolvedPermissionIds).add(requestId);
      } else if (kind === 'computerAccess') {
        next.computerAccessQueue = state.computerAccessQueue.filter((entry) => entry.request_id !== requestId);
      } else {
        if (state.resolvedAskUserQuestionIds.has(requestId)) return state;
        next.askUserQuestionQueue = state.askUserQuestionQueue.filter((entry) => entry.request_id !== requestId);
        const resolvedAskUserQuestionIds = new Set(state.resolvedAskUserQuestionIds);
        resolvedAskUserQuestionIds.add(requestId);
        next.resolvedAskUserQuestionIds = resolvedAskUserQuestionIds;
      }
      const localPendingInteractions = state.permissionQueue.length
        + state.computerAccessQueue.length
        + state.askUserQuestionQueue.length;
      const fallbackPendingInteractions = Math.max(summary?.pendingInteractions ?? 0, localPendingInteractions);
      next.pendingInteractionsOverride = Math.max(
        next.permissionQueue.length + next.computerAccessQueue.length + next.askUserQuestionQueue.length,
        pendingCountAfterResponse(state.pendingInteractionsOverride, fallbackPendingInteractions),
      );
      if (kind === 'askUserQuestion') {
        const fallbackPendingQuestions = Math.max(summary?.pendingAskUserQuestions ?? 0, state.askUserQuestionQueue.length);
        next.pendingAskUserQuestionsOverride = Math.max(
          next.askUserQuestionQueue.length,
          pendingCountAfterResponse(state.pendingAskUserQuestionsOverride, fallbackPendingQuestions),
        );
      }
      return next;
    });
  }, [updateRuntime]);

  const applyBootstrap = useCallback((snapshot: BootstrapState, temporary?: SessionRef): void => {
    const selected = snapshot.activeSession ?? snapshot.settings.activeSession;
    // A newer background refresh may already contain this same owner. Keep
    // the operation's acknowledgement without applying the older snapshot.
    if (temporary && selected && (temporary.sessionId.startsWith('pending-new:') || temporary.sessionId.startsWith('pending-space:'))
      && (!temporary.mode || (temporary.mode === selected.mode && temporary.projectId === selected.projectId))) {
      setDraftAdoption({ pendingId: temporary.sessionId, sessionId: selected.sessionId });
    }
    if (!shouldApplyBootstrapSnapshot(latestBootstrapRevisionRef.current, snapshot.revision)) return;
    if (bootstrapRef.current?.conversationSpaces.composer?.scope !== snapshot.conversationSpaces.composer?.scope) {
      setDraftPreviews(new Map());
      setLinkDraft(null);
      handoffRef.current = null;
      setHandoffPending(false);
      setHandoffRetrySource(null);
    }
    setDraftPreviews(previous => {
      if (!previous.size) return previous;
      const live = new Set(snapshot.conversationSpaces.drafts?.map(entry => entry.sessionId));
      if ([...previous.keys()].every(id => live.has(id))) return previous;
      return new Map([...previous].filter(([id]) => live.has(id)));
    });
    host?.reportSessionRecovery?.({ phase: 'renderer_bootstrap', revision: snapshot.revision,
      runtimeCount: snapshot.runtimes?.length ?? 0, sessionId: snapshot.activeSession?.sessionId ?? snapshot.settings.activeSession?.sessionId });
    latestBootstrapRevisionRef.current = Number.isFinite(snapshot.revision) ? snapshot.revision : 0;
    confirmedSpaceRef.current = snapshot.conversationSpaces.activeMode;
    if (!pendingSessionRef.current) requestedSpaceRef.current = snapshot.conversationSpaces.activeMode;
    latestBootstrapProjectPathsRef.current = new Set(snapshot.settings.projects);
    if (snapshot.scheduledWorkspace) latestBootstrapProjectPathsRef.current.add(snapshot.scheduledWorkspace);
    for (const workspace of Object.values(snapshot.conversationSpaces.globalWorkspaces)) latestBootstrapProjectPathsRef.current.add(workspace);
    const pending = pendingSessionRef.current;
    setRuntimeStates((previous) => {
      const next = new Map(previous);
      const summaries = snapshot.runtimes ?? [];
      const runtimeIds = new Set(summaries.map((summary) => summary.sessionId));
      if (pending) runtimeIds.add(pending.sessionId);
      // The snapshot is authoritative, so disposal markers have been
      // reconciled once it arrives and must not accumulate across sessions.
      removedRuntimeIds.current.clear();
      pruneRuntimeMaps(runtimeIds, next, turnActiveRefs.current, engineTurnActiveRefs.current, slashPendingRefs.current, pendingFusionDispatches.current, sideQuestionTurns.current, cancellingRefs.current, cancellationTasks.current);
      for (const sessionId of new Set<string>([
        ...pendingTrackedTurns.current.keys(),
        ...activeTrackedTurns.current.keys(),
      ])) {
        if (!runtimeIds.has(sessionId)) completeTrackedSpeech(sessionId, 'stale');
      }
      for (const summary of summaries) {
        const current = next.get(summary.sessionId) ?? emptyRuntimeState(summary.connection);
        const nextState: RuntimeState = {
          ...current,
          connection: summary.connection,
          ...(summary.connection.status === 'connected' ? { error: undefined } : {}),
        };
        const pendingInteractionsOverride = reconcilePendingCount(
          current.pendingInteractionsOverride,
          summary.pendingInteractions,
        );
        const pendingAskUserQuestionsOverride = reconcilePendingCount(
          current.pendingAskUserQuestionsOverride,
          summary.pendingAskUserQuestions,
        );
        if (pendingInteractionsOverride === undefined) delete nextState.pendingInteractionsOverride;
        else nextState.pendingInteractionsOverride = pendingInteractionsOverride;
        if (pendingAskUserQuestionsOverride === undefined) delete nextState.pendingAskUserQuestionsOverride;
        else nextState.pendingAskUserQuestionsOverride = pendingAskUserQuestionsOverride;
        next.set(summary.sessionId, nextState);
        turnActiveRefs.current.set(summary.sessionId, summary.turnActive);
        engineTurnActiveRefs.current.set(summary.sessionId, summary.turnActive);
      }
      const sessionId = pending?.sessionId ?? snapshot.activeSession?.sessionId ?? snapshot.settings.activeSession?.sessionId;
      if (!pending && sessionId && snapshot.pendingAskUserQuestions) {
        const current = next.get(sessionId) ?? emptyRuntimeState();
        next.set(sessionId, {
          ...current,
          askUserQuestionQueue: pendingAskQueueFromBootstrap(snapshot)
            .filter((request) => !current.resolvedAskUserQuestionIds.has(request.request_id)),
        });
      }
      return next;
    });
    setBootstrap(snapshot);
    const activeProjects = new Set(snapshot.settings.projects);
    for (const projectPath of sharedDesktopCacheRef.current.keys()) {
      if (!activeProjects.has(projectPath)) sharedDesktopCacheRef.current.delete(projectPath);
    }
  }, [completeTrackedSpeech, host]);

  const clearResumePreview = useCallback(() => {
    resumePreviewRequest.current = null;
    setResumePreview(null);
  }, []);

  const acceptResumePreview = useCallback(({ requestId, session, messages, useLiveHistory }: SessionResumePreview) => {
    const request = resumePreviewRequest.current;
    if (!request || request.published || request.requestId !== requestId
      || request.sessionId !== session.sessionId || request.mode !== session.mode) return;
    if (useLiveHistory) {
      const live = runtimeStatesRef.current.get(session.sessionId);
      if (live?.connection.status !== 'connected' || !live.conversation.items.length) return;
      request.published = true;
      setResumePreview({ requestId, pickerRequestId: request.pickerRequestId, conversation: live.conversation });
      return;
    }
    request.published = true;
    // The preview belongs only to the transcript display. Normal lifecycle
    // events still own permissions, runtime state and final replay.
    setResumePreview({ requestId, pickerRequestId: request.pickerRequestId, conversation: previewConversation({ session, messages }) });
  }, []);

  const beginNavigationOperation = useCallback((): number => {
    pendingSessionRef.current = null;
    clearResumePreview();
    setSessionReady(false);
    sessionLoadingRef.current = false;
    setPendingSession(null);
    const operationId = nextOperationId(navigationOperationRef.current);
    navigationOperationRef.current = operationId;
    return operationId;
  }, [clearResumePreview]);

  const isCurrentNavigationOperation = useCallback((operationId: number): boolean => (
    isLatestOperation(operationId, navigationOperationRef.current)
  ), []);

  const patchBootstrap = useCallback((patch: Partial<BootstrapState>) => {
    setBootstrap((previous) => previous ? { ...previous, ...patch } : previous);
  }, []);

  const accountSnapshotRefresh = useMemo(() => createProviderAccountSnapshotRefresh({
    read: () => host?.providerAccounts?.snapshot() ?? Promise.reject(new Error('Provider accounts unavailable.')),
    source: () => ({ sessionId: activeSessionIdRef.current, storeScope: bootstrapRef.current?.providerAccountSnapshot?.storeScope,
      navigation: navigationOperationRef.current, generation: providerAccountSourceGeneration.current }),
    isCurrent: source => providerAccountSourceMounted.current && source.sessionId === activeSessionIdRef.current
      && source.storeScope === bootstrapRef.current?.providerAccountSnapshot?.storeScope
      && source.navigation === navigationOperationRef.current && source.generation === providerAccountSourceGeneration.current
      && (!source.sessionId || !removedRuntimeIds.current.has(source.sessionId)),
    apply: (providerAccountSnapshot, source) => setBootstrap(previous => previous
      && providerAccountSourceMounted.current && source.generation === providerAccountSourceGeneration.current && source.sessionId === activeSessionIdRef.current
      && source.navigation === navigationOperationRef.current && source.storeScope === previous.providerAccountSnapshot?.storeScope
      && (!source.storeScope || providerAccountSnapshot.storeScope === source.storeScope)
      && providerAccountSnapshot.configRevision >= (previous.providerAccountSnapshot?.configRevision ?? 0)
      ? { ...previous, providerAccountSnapshot } : previous),
    pending: setProviderAccountsRefreshing,
  }), [host]);
  useEffect(() => {
    providerAccountSourceMounted.current = true;
    return () => { providerAccountSourceMounted.current = false; providerAccountSourceGeneration.current++; };
  }, [accountSnapshotRefresh]);
  useEffect(() => {
    if (host?.providerAccounts && bootstrap) void accountSnapshotRefresh.refresh().catch(() => undefined);
  }, [accountSnapshotRefresh, activeSessionId, Boolean(bootstrap), host]);

  // Returns the catalog it fetched as well as writing it into `bootstrap`. A
  // caller acting on a click cannot read the bootstrap it just triggered — the
  // `bridge` it closed over is that render's snapshot — so handing back the
  // value is what lets "switch to this project" open the newest session instead
  // of falling through to a stray new one.
  const listProjectSessions = useCallback(async (
    projectPath: string,
    scope: SessionCatalogScope = 'current',
  ): Promise<(ProjectSessionCatalogState & { projectPath: string }) | undefined> => {
    if (!host) return undefined;
    const bootstrapRevision = latestBootstrapRevisionRef.current;
    const requestKey = `${scope}\0${projectPath}`;
    const generation = beginProjectCatalogRequest(catalogRequestGenerations.current, requestKey);
    const updateCatalog = (catalog: ProjectSessionCatalogState, spaces?: BootstrapState['conversationSpaces']): void => {
      if (scope !== 'current') return;
      // Settings and sidebar rows retain their requested directory key, even
      // when the host resolves it to a canonical path. Recheck at React commit
      // time so a queued result cannot overwrite a newer request or navigation.
      setBootstrap((previous) => previous && latestBootstrapRevisionRef.current === bootstrapRevision
        && isLatestProjectCatalogRequest(catalogRequestGenerations.current, requestKey, generation) ? {
          ...previous,
          ...(spaces ? { conversationSpaces: spaces } : {}),
          projectCatalogs: { ...previous.projectCatalogs, [projectPath]: catalog },
        } : previous);
    };
    const result = await host.listProjectSessions(projectPath, scope).catch((cause) => {
      updateCatalog({ sessions: [], error: messageFrom(cause) });
      throw cause;
    });
    // A move, removal or other accepted host snapshot owns its complete
    // sidebar catalog. An older list must not merge disposed rows back in.
    if (scope === 'current' && latestBootstrapRevisionRef.current !== bootstrapRevision) return undefined;
    if (!isLatestProjectCatalogRequest(catalogRequestGenerations.current, requestKey, generation)) return undefined;
    const catalog: ProjectSessionCatalogState = {
      sessions: result.sessions.map((session) => ({ ...session })),
      ...(result.error ? { error: result.error } : {}),
    };
    updateCatalog(catalog, result.conversationSpaces);
    return { ...catalog, projectPath: result.projectPath };
  }, [host]);

  const refreshCatalogMutation = useCallback(async (projectPath: string, mutation: PendingCatalogMutation): Promise<void> => {
    if (mutation.refreshing || pendingCatalogMutations.current.get(projectPath) !== mutation) return;
    mutation.refreshing = true;
    try {
      const catalog = await listProjectSessions(projectPath);
      if (catalog && pendingCatalogMutations.current.get(projectPath) === mutation) mutation.sessions = catalog.sessions;
    } catch (cause) {
      if (pendingCatalogMutations.current.get(projectPath) === mutation) pendingCatalogMutations.current.delete(projectPath);
      throw cause;
    } finally {
      mutation.refreshing = false;
      if (pendingCatalogMutations.current.get(projectPath) === mutation) setCatalogMutationRevision((previous) => previous + 1);
    }
  }, [listProjectSessions]);

  const reconcileCatalogMutations = useCallback((): void => {
    for (const [projectPath, mutation] of pendingCatalogMutations.current) {
      if (!latestBootstrapProjectPathsRef.current.has(projectPath)
        || (bootstrap?.revision === latestBootstrapRevisionRef.current
          && bootstrap.projectCatalogs[projectPath]?.sessions === mutation.sessions)) {
        pendingCatalogMutations.current.delete(projectPath);
      } else if (!mutation.refreshing) {
        void refreshCatalogMutation(projectPath, mutation).catch((cause) => {
          if (latestBootstrapProjectPathsRef.current.has(projectPath)) setError(messageFrom(cause));
        });
      }
    }
  }, [bootstrap, refreshCatalogMutation]);

  // State updaters can be queued past navigation. Keep completed writes until
  // their catalog is observed in a committed render, or a fresh read replaces it.
  useEffect(reconcileCatalogMutations, [reconcileCatalogMutations, catalogMutationRevision]);

  const mutateSessionCatalog = useCallback(async (
    projectPath: string,
    mutate: () => ReturnType<LingxiApi['touchSession']>,
  ): Promise<void> => {
    const bootstrapRevision = latestBootstrapRevisionRef.current;
    const requestKey = `current\0${projectPath}`;
    const generation = beginProjectCatalogRequest(catalogRequestGenerations.current, requestKey);
    const result = await mutate();
    if (latestBootstrapRevisionRef.current !== bootstrapRevision && !latestBootstrapProjectPathsRef.current.has(projectPath)) return;
    const catalog: ProjectSessionCatalogState = {
      sessions: result.sessions.map((session) => ({ ...session })),
      ...(result.error ? { error: result.error } : {}),
    };
    const pending = { sessions: catalog.sessions, refreshing: false };
    pendingCatalogMutations.current.set(projectPath, pending);
    setCatalogMutationRevision((previous) => previous + 1);
    if (latestBootstrapRevisionRef.current !== bootstrapRevision) {
      // Navigation may have captured this project's catalog before the write
      // committed. Refresh retained projects, but never resurrect removed ones.
      await refreshCatalogMutation(projectPath, pending);
      return;
    }
    if (!isLatestProjectCatalogRequest(catalogRequestGenerations.current, requestKey, generation)) {
      // A read started while the write was pending may contain the old title
      // or order. Read again after the mutation has actually committed.
      await refreshCatalogMutation(projectPath, pending);
      return;
    }
    setBootstrap((previous) => previous && latestBootstrapRevisionRef.current === bootstrapRevision
      && isLatestProjectCatalogRequest(catalogRequestGenerations.current, requestKey, generation) ? {
        ...previous,
        projectCatalogs: { ...previous.projectCatalogs, [projectPath]: catalog },
      } : previous);
  }, [refreshCatalogMutation]);

  const scheduleProjectCatalogRefresh = useCallback((sessionId: string): void => {
    const summary = bootstrapRef.current?.runtimes.find((runtime) => runtime.sessionId === sessionId);
    // A Bot lists its own chats; its folder is not a project and has no catalog to refresh.
    if (isBotSession(bootstrapRef.current?.runtimes ?? [], sessionId)) return;
    const projectPath = summary?.projectPath
      ?? (bootstrapRef.current?.activeSession?.sessionId === sessionId ? bootstrapRef.current.activeSession.projectPath : undefined);
    if (!projectPath || !host) return;
    const previous = catalogRefreshTimers.current.get(projectPath);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(() => {
      catalogRefreshTimers.current.delete(projectPath);
      void listProjectSessions(projectPath).catch((cause) => setError(messageFrom(cause)));
    }, 250);
    timer.unref?.();
    catalogRefreshTimers.current.set(projectPath, timer);
  }, [host, listProjectSessions]);

  const requestTaskList = useCallback(async (
    sessionId = activeSessionIdRef.current,
    options?: { preserve?: boolean; reportError?: boolean },
  ) => {
    if (sessionLoadingRef.current || !host || !sessionId) return;
    // [Finding 5, rework round 2] A background poll (fired every 1.5s while
    // a task is in flight) must NOT wipe `tasks`/`taskOutput` before the
    // fresh `task_row` lands -- clearing here made `orderedTasks(...)` (and
    // therefore `hasActiveTask`/`hasInFlightTask`) flip false for the one
    // render between the wipe and the reply, which re-triggered any effect
    // keyed on that flag and produced a self-amplifying task_list storm.
    // Only the user-initiated, one-shot refreshes (session connect, the
    // manual refresh button, opening the Tasks pane) still wipe first, the
    // way every other `refresh_listings` call in this file already does.
    if (!options?.preserve) {
      updateRuntime(sessionId, (state) => {
        const desktopState = beginTaskRefresh(state.desktop);
        return desktopState === state.desktop ? state : { ...state, desktop: desktopState };
      });
    }
    try {
      await host.command(sessionId, { type: 'task_list' });
    } catch (cause) {
      if (options?.reportError !== false && activeSessionIdRef.current === sessionId
        && !removedRuntimeIds.current.has(sessionId)) capture(cause);
      throw cause;
    }
  }, [capture, host, updateRuntime]);

  useEffect(() => {
    if (!host) {
      setLoading(false);
      setError('LingXi Desktop must run inside the signed Electron application.');
      return;
    }

    let disposed = false;
    let bootstrapRequest = 0;
    const offIncorporated = host.onPromptIncorporated?.(({ sessionId, turnId }) => {
      if (disposed || removedRuntimeIds.current.has(sessionId)) return;
      const token = incorporateTrackedPrompt(pendingTrackedTurns.current, activeTrackedTurns.current,
        trackedSpeechListeners.current, sessionId, turnId);
      if (!token) return;
      updateRuntime(sessionId, state => ({
        ...state,
        conversation: acknowledgePromptDispatch(state.conversation, state.conversation.items.find(item =>
          item.type === 'narration' && item.role === 'user' && item.transcriptRowToken === `client-turn:${turnId}`)),
        runtimeCenter: commitRuntimeResources(state.runtimeCenter, token.clientTurnId),
      }));
    });
    const offEvent = host.onEvent((envelope: SequencedRuntimeEventEnvelope<ClientEvent>) => {
      const sessionId = envelope.sessionId;
      if (removedRuntimeIds.current.has(sessionId)) return;
      computerApprovals.current.onEvent(envelope);
      const rawEvent = envelope.event;
      const event = rawEvent.type === 'session_resumed'
        ? { ...rawEvent, messages: [...recentTranscript(rawEvent.messages)] } : rawEvent;
      if (event.type === 'session_started' || event.type === 'session_resumed' || event.type === 'session_ended') {
        host.reportSessionRecovery?.({ phase: 'renderer_base', sessionId, sequence: envelope.sequence,
          eventType: event.type, messageCount: event.type === 'session_resumed' ? event.messages.length : 0 });
      }
      if (event.type === 'error' && isCompactTurnRejection(event.message)) {
        updateRuntime(sessionId, (state) => ({
          ...state, conversation: reduceEvent(state.conversation, event),
        }));
        if (activeSessionIdRef.current === sessionId) setError(COMPACT_DURING_TURN);
        return;
      }
      if (goalClearTerminals.current.observe(sessionId, event)) return;
      slashCommandTerminals.current.observe(sessionId, event);
      if (event.type === 'session_ended') {
        slashCommandTerminals.current.clearSession(sessionId);
        goalClearTerminals.current.clearSession(sessionId);
      }
      // Side envelopes belong solely to the RAM-only side controller.
      if (event.type.startsWith('side_chat_')) return;
      const eventProjectPath = bootstrapRef.current?.runtimes.find((runtime) => runtime.sessionId === sessionId)?.projectPath
        ?? (pendingSessionRef.current?.sessionId.startsWith('pending-new:')
          ? pendingSessionRef.current.projectPath
          : pendingSessionRef.current?.sessionId === sessionId ? pendingSessionRef.current.projectPath : undefined);
      if (eventProjectPath) {
        const cached = updateSharedDesktopCache(sharedDesktopCacheRef.current.get(eventProjectPath), event);
        if (cached) sharedDesktopCacheRef.current.set(eventProjectPath, cached);
      }
      // Side answers use the existing slash protocol, but never claim or release
      // the main turn, enter its transcript, or reach its speech/plan reducers.
      if (event.type === 'slash_command_result' && event.turn_id !== undefined
        && sideQuestionTurns.current.get(sessionId)?.has(event.turn_id)) {
        const turnId = event.turn_id;
        updateRuntime(sessionId, (state) => ({
          ...state,
          runtimeCenter: finishSideQuestion(state.runtimeCenter, sessionId, turnId, event.display, event.is_error),
        }));
        return;
      }
      if (event.type === 'turn_started') {
        turnActiveRefs.current.set(sessionId, true);
        engineTurnActiveRefs.current.set(sessionId, true);
      }
      if (event.type === 'turn_ended' || event.type === 'session_ended') {
        turnActiveRefs.current.set(sessionId, false);
        engineTurnActiveRefs.current.set(sessionId, false);
      }
      let startedPrompt: DesktopTurnToken | undefined;
      // /plan can be display-only or start a turn with its argument.
      if (host && (event.type === 'slash_command_result' || event.type === 'turn_started')
          && shouldReleaseSlashTurn(slashPendingRefs.current, sessionId)) {
        void host.command(sessionId, { type: 'get_conversation_controls' }).catch(() => undefined);
      }
      if (event.type === 'turn_started') {
        if (activeTrackedTurns.current.has(sessionId)) completeTrackedSpeech(sessionId, 'stale');
        startedPrompt = bindTrackedTurn(pendingTrackedTurns.current, activeTrackedTurns.current, sessionId, event)?.token;
        if (startedPrompt?.purpose === 'flow') {
          emitTrackedSpeech(trackedSpeechListeners.current, {
            type: 'started', token: startedPrompt, text: '', sequence: 0, turnId: event.turn_id,
          });
        }
        clearSlashTurnClaim(slashPendingRefs.current, sessionId);
      }
      // The reducer resets `pendingSlashName` to null on every one of these
      // three events (a fresh `emptyConversation()`/`conversationFromMessages`
      // state). The refs half of the claim must reset in lockstep, or a stale
      // `slashPendingRefs` entry can survive a session reset and later arm the
      // `error` release branch below against an unrelated turn.
      const pendingFusion = pendingFusionDispatches.current.get(sessionId);
      const restoringFusion = isPendingFusionSessionRestore(event, sessionId, pendingFusion?.raw);
      if (event.type === 'session_started' || event.type === 'session_ended' || event.type === 'session_resumed') {
        if (restoringFusion) {
          claimSlashTurn(slashPendingRefs.current, sessionId);
          turnActiveRefs.current.set(sessionId, true);
        } else {
          pendingFusionDispatches.current.delete(sessionId);
          clearSlashTurnClaim(slashPendingRefs.current, sessionId);
        }
      }
      if (event.type === 'slash_command_result' || event.type === 'error' || event.type === 'turn_started') {
        pendingFusionDispatches.current.delete(sessionId);
      }
      if (event.type === 'slash_command_result' && shouldReleaseSlashTurn(slashPendingRefs.current, sessionId)) {
        clearSlashTurnClaim(slashPendingRefs.current, sessionId);
        turnActiveRefs.current.set(sessionId, false);
        // This release is terminal for the session's cancellation bookkeeping
        // too: a display-only command (e.g. `/status`) makes Stop the user's
        // only affordance while the composer is locked, and pressing it sets
        // `cancelling.current`/`isCancelling` with only `turn_ended` wired to
        // clear them (`:587-597`) -- which a display-only command never
        // produces. Left set, `cancelling.current` never resets, so `cancel()`
        // (`:800`) early-returns forever after, and `isCancelling` renders the
        // Stop button `disabled` on the user's next real turn.
        const cancelling = cancellingRefs.current.get(sessionId);
        const task = cancellationTasks.current.get(sessionId);
        if (cancelling && task) clearCancellationRuntime(cancelling, task);
        updateRuntime(sessionId, (state) => ({ ...state, isCancelling: false }));
      }
      // A dispatch that never reaches the engine, or an engine with no
      // dispatcher wired (`bridge-server/src/router.rs:953` emits `error`
      // instead of `slash_command_result`), is this claim's only terminal
      // event -- no `turn_started`/`turn_ended` will ever arrive to release
      // it otherwise. Same guard as above: only while the claim is still
      // outstanding, so an ordinary turn's error is untouched.
      if (event.type === 'error' && shouldReleaseSlashTurn(slashPendingRefs.current, sessionId)) {
        clearSlashTurnClaim(slashPendingRefs.current, sessionId);
        turnActiveRefs.current.set(sessionId, false);
        // Same terminal-release reasoning as the slash_command_result branch
        // above: this error is the claim's only terminal event, so it must
        // also reset the cancellation bookkeeping it may have armed.
        const cancelling = cancellingRefs.current.get(sessionId);
        const task = cancellationTasks.current.get(sessionId);
        if (cancelling && task) clearCancellationRuntime(cancelling, task);
        updateRuntime(sessionId, (state) => ({ ...state, isCancelling: false }));
      }
      if (event.type === 'terminal_api_error') {
        // The runtime appends a synthetic text delta followed by this marker.
        // Keep the transcript intact and wait for turn_ended to release its owner.
        markTrackedApiFailure(activeTrackedTurns.current, sessionId, event);
        const failedTurn = activeTrackedTurns.current.get(sessionId);
        const listener = failedTurn?.speechToken ?? failedTurn?.token;
        if (failedTurn?.apiFailure && listener?.purpose === 'flow') {
          // Surface the failure immediately. Only turn_ended releases the tracked owner.
          emitTrackedSpeech(trackedSpeechListeners.current, {
            type: failedTurn.apiFailure, token: listener, text: '', sequence: failedTurn.sequence, turnId: failedTurn.turnId,
          });
        }
      }
      if (event.type === 'text_delta' || event.type === 'tool_use_started' || event.type === 'tool_use_result'
        || event.type === 'tool_heartbeat' || event.type === 'turn_ended') {
        for (const accepted of acceptTrackedMessages(activeTrackedTurns.current, sessionId)) {
          emitTrackedSpeech(trackedSpeechListeners.current, accepted);
        }
      }
      if (event.type === 'message_identity') identifyTrackedMessage(activeTrackedTurns.current, sessionId, event.message_id);
      if (event.type === 'message_retracted') retractTrackedMessage(activeTrackedTurns.current, sessionId, event.message_id);
      if (event.type === 'message_complete') sealTrackedMessage(activeTrackedTurns.current, sessionId);
      if (event.type === 'text_delta') {
        const tracked = appendTrackedTurnDelta(activeTrackedTurns.current, sessionId, event.text);
        if (tracked) {
          emitTrackedSpeech(trackedSpeechListeners.current, {
            type: 'delta',
            token: tracked.token,
            text: event.text,
            sequence: tracked.sequence,
            turnId: tracked.turnId,
          });
        }
      }
      if (event.type === 'turn_ended' || event.type === 'session_ended' || event.type === 'session_started' || event.type === 'session_resumed') {
        completeTrackedSpeech(sessionId, event.type !== 'turn_ended' ? 'stale'
          : event.outcome?.type === 'cancelled' ? 'cancelled' : 'turn_ended');
      }
      updateRuntime(sessionId, (state) => {
        const overviewEvent = event.type === 'session_resumed' && envelope.historyOverview
          ? { ...event, messages: [...envelope.historyOverview, ...event.messages] }
          : event;
        let next: RuntimeState = { ...state, conversation: reduceEventWithPendingFusion(state.conversation, event, sessionId, restoringFusion ? pendingFusion?.raw : undefined), desktop: reduceDesktopEvent(state.desktop, event), runtimeCenter: reduceRuntimeCenterEvent(state.runtimeCenter, overviewEvent, sessionId) };
        if (startedPrompt) next.runtimeCenter = commitRuntimeResources(next.runtimeCenter, startedPrompt.clientTurnId);
        if (event.type === 'session_started' || event.type === 'session_ended') next.history = undefined;
        if (event.type === 'session_resumed') {
          next = {
            ...next,
            history: envelope.historyBefore ? { before: { ...envelope.historyBefore }, loading: false } : initialHistory(event.messages),
            runtimeCenter: addRuntimeResources(
              next.runtimeCenter,
              resourcesFromRestoredMessages(sessionId, overviewEvent.type === 'session_resumed' ? overviewEvent.messages : event.messages),
            ),
          };
        }
        if (event.type === 'turn_started') next = { ...next, error: undefined };
        if (event.type === 'ask_user_question') {
          if (state.resolvedAskUserQuestionIds.has(event.request.request_id)) return next;
          const alreadyQueued = state.askUserQuestionQueue.some((entry) => entry.request_id === event.request.request_id);
          next = {
            ...next,
            askUserQuestionQueue: [
              ...state.askUserQuestionQueue.filter((entry) => entry.request_id !== event.request.request_id),
              event.request,
            ],
            ...(state.pendingInteractionsOverride !== undefined && !alreadyQueued
              ? { pendingInteractionsOverride: state.pendingInteractionsOverride + 1 }
              : {}),
            ...(state.pendingAskUserQuestionsOverride !== undefined && !alreadyQueued
              ? { pendingAskUserQuestionsOverride: state.pendingAskUserQuestionsOverride + 1 }
              : {}),
          };
        }
        if (event.type === 'ask_user_question_resolved') {
          if (state.resolvedAskUserQuestionIds.has(event.request_id)) return next;
          const resolvedAskUserQuestionIds = new Set(state.resolvedAskUserQuestionIds);
          resolvedAskUserQuestionIds.add(event.request_id);
          const summary = bootstrapRef.current?.runtimes.find((runtime) => runtime.sessionId === sessionId);
          const questionWasQueued = state.askUserQuestionQueue.some((entry) => entry.request_id === event.request_id);
          const remainingQuestions = state.askUserQuestionQueue.filter((entry) => entry.request_id !== event.request_id).length;
          const pendingInteractions = questionWasQueued
            ? pendingCountAfterResponse(
                state.pendingInteractionsOverride,
                Math.max(summary?.pendingInteractions ?? 0,
                  state.permissionQueue.length + state.computerAccessQueue.length + state.askUserQuestionQueue.length),
              )
            : state.pendingInteractionsOverride;
          const pendingQuestions = questionWasQueued
            ? pendingCountAfterResponse(state.pendingAskUserQuestionsOverride,
                Math.max(summary?.pendingAskUserQuestions ?? 0, state.askUserQuestionQueue.length))
            : state.pendingAskUserQuestionsOverride;
          next = {
            ...next,
            askUserQuestionQueue: state.askUserQuestionQueue.filter((entry) => entry.request_id !== event.request_id),
            resolvedAskUserQuestionIds,
            pendingInteractionsOverride: pendingInteractions === undefined ? undefined
              : Math.max(pendingInteractions, state.permissionQueue.length + state.computerAccessQueue.length + remainingQuestions),
            pendingAskUserQuestionsOverride: pendingQuestions === undefined ? undefined : Math.max(pendingQuestions, remainingQuestions),
          };
        }
        if (event.type === 'permission_request_resolved') {
          if (state.resolvedPermissionIds.has(event.request_id)) return next;
          const resolvedPermissionIds = new Set(state.resolvedPermissionIds);
          resolvedPermissionIds.add(event.request_id);
          const summary = bootstrapRef.current?.runtimes.find((runtime) => runtime.sessionId === sessionId);
          const requestWasQueued = state.permissionQueue.some((entry) => entry.request_id === event.request_id);
          const remainingInteractions = state.permissionQueue.filter((entry) => entry.request_id !== event.request_id).length
            + state.computerAccessQueue.length + state.askUserQuestionQueue.length;
          // The host can resolve a request whose scope check never admitted a
          // card here. That resolution must not consume a different worker's
          // pending count, nor hide any interactions we can still verify.
          const pendingInteractions = requestWasQueued
            ? pendingCountAfterResponse(
                state.pendingInteractionsOverride,
                Math.max(
                  summary?.pendingInteractions ?? 0,
                  state.permissionQueue.length + state.computerAccessQueue.length + state.askUserQuestionQueue.length,
                ),
              )
            : state.pendingInteractionsOverride;
          next = {
            ...next,
            permissionQueue: state.permissionQueue.filter((entry) => entry.request_id !== event.request_id),
            resolvedPermissionIds,
            pendingInteractionsOverride: pendingInteractions === undefined
              ? undefined : Math.max(pendingInteractions, remainingInteractions),
          };
        }
        if (event.type === 'turn_ended' || event.type === 'session_ended') {
          // A detached SDK worker owns a separate permission entry. Its card
          // remains actionable after the foreground turn has already ended.
          const permissionQueue = event.type === 'turn_ended'
            ? state.permissionQueue.filter((entry) => entry.backgroundOwned === true)
            : [];
          const resolvedPermissionIds = event.type === 'session_ended' ? new Set<number>() : new Set(state.resolvedPermissionIds);
          const { askUserQuestionQueue, resolvedAskUserQuestionIds } = event.type === 'turn_ended'
            ? retireTurnAskUserQuestions(state)
            : { askUserQuestionQueue: [], resolvedAskUserQuestionIds: new Set<number>() };
          if (event.type === 'turn_ended') {
            for (const entry of state.permissionQueue) {
              if (entry.backgroundOwned !== true) resolvedPermissionIds.add(entry.request_id);
            }
          }
          next = {
            ...next,
            permissionQueue,
            computerAccessQueue: [],
            askUserQuestionQueue,
            pendingInteractionsOverride: permissionQueue.length + askUserQuestionQueue.length,
            pendingAskUserQuestionsOverride: askUserQuestionQueue.length,
            resolvedPermissionIds,
            resolvedAskUserQuestionIds,
            isCancelling: false,
          };
        }
        return next;
      });
      // `cost_update`/`turn_ended` normally carry the new cumulative totals,
      // but the durable status ledger is the recovery source for engines that
      // emit a delayed or incomplete cost snapshot. Pull it after the turn has
      // fully settled so the toolbar cannot remain pinned to the previous
      // session total.
      if ((event.type === 'provider_model_catalog' || event.type === 'model_list') && activeSessionIdRef.current === sessionId) {
        void accountSnapshotRefresh.refresh().catch(() => undefined);
      }
      if (event.type === 'turn_ended' && host) {
        void accountSnapshotRefresh.refresh().catch(() => undefined);
        void host.command(sessionId, { type: 'refresh_listings', which: [{ type: 'status' }] }).catch(() => undefined);
      }
      // A background subagent can settle after the parent turn has already
      // ended. Its usage is written to the session cost ledger at the same
      // lifecycle edge, so refresh the toolbar totals when that edge arrives.
      if (event.type === 'session_agent_updated' && event.agent.status !== 'running' && host) {
        void host.command(sessionId, { type: 'refresh_listings', which: [{ type: 'status' }] }).catch(() => undefined);
      }
      if (event.type === 'session_started' || event.type === 'turn_ended') scheduleProjectCatalogRefresh(sessionId);
      if (event.type === 'settings_snapshot' && activeSessionIdRef.current === sessionId) setSettingsSnapshotEvent(event);
      if (event.type === 'mcp_servers' && activeSessionIdRef.current === sessionId) setMcpServersEvent(event);
      if (event.type === 'skills' && activeSessionIdRef.current === sessionId) setSkillsEvent(event);
      if (event.type === 'configuration_operation') {
        settleConfigurationOperation(pendingConfigurationOperations.current, sessionId, event);
      }
      if (activeSessionIdRef.current === sessionId) {
        if (event.type === 'skill_catalog') setSkillCatalogEvent(event);
        if (event.type === 'skill_document') setSkillDocumentEvent(event);
        if (event.type === 'mcp_configuration_snapshot') setMcpConfigurationSnapshotEvent(event);
        if (event.type === 'fusion_catalog' && FUSION_AVAILABLE) setFusionCatalogEvent(event);
        if (event.type === 'plugin_catalog') setPluginCatalogEvent(event);
        if (event.type === 'configuration_operation') {
          setConfigurationOperations((previous) => ({ ...previous, [event.domain]: event }));
        }
      }
      if (event.type === 'error' && !/^force_compact failed:\s*/i.test(event.message)) {
        updateRuntime(sessionId, (state) => ({ ...state, error: event.message }));
        if (activeSessionIdRef.current === sessionId) setError(event.message);
      }
    });
    const offState = host.onConnectionStateChanged((envelope) => {
      const sessionId = envelope.sessionId;
      const state = envelope.event;
      host.reportSessionRecovery?.({ phase: 'renderer_connection', sessionId, connection: state.status });
      if (state.status !== 'connected') {
        computerApprovals.current.interrupt(sessionId);
        interruptConfigurationOperations(pendingConfigurationOperations.current, sessionId);
      }
      if (isRuntimeRemovedState(state)) {
        bootstrapRequest += 1;
        removedRuntimeIds.current.add(sessionId);
        slashCommandTerminals.current.clearSession(sessionId);
        goalClearTerminals.current.clearSession(sessionId);
        setBootstrap((previous) => {
          if (!previous) return previous;
          const previousActiveSession = previous.activeSession ?? previous.settings.activeSession;
          const activeSession = previousActiveSession?.sessionId === sessionId ? undefined : previous.activeSession;
          const settings = previous.settings.activeSession?.sessionId === sessionId
            ? { ...previous.settings, activeSession: undefined }
            : previous.settings;
          return {
            ...previous,
            settings,
            activeSession,
            ...(previousActiveSession?.sessionId === sessionId ? { connection: { status: 'idle' as const } } : {}),
            runtimes: previous.runtimes.filter((runtime) => runtime.sessionId !== sessionId),
          };
        });
        setRuntimeStates((previous) => {
          const next = new Map(previous);
          removeRuntimeFromMaps(sessionId, next);
          return next.size === previous.size ? previous : next;
        });
        removeRuntimeFromMaps(sessionId, turnActiveRefs.current, engineTurnActiveRefs.current, slashPendingRefs.current, pendingFusionDispatches.current, sideQuestionTurns.current, cancellingRefs.current, cancellationTasks.current);
        completeTrackedSpeech(sessionId, 'stale');
        return;
      }
      if (removedRuntimeIds.current.has(sessionId)) return;
      if (state.status === 'error' || state.status === 'disconnected' || state.status === 'idle') pendingFusionDispatches.current.delete(sessionId);
      const stateProjectPath = bootstrapRef.current?.runtimes.find((runtime) => runtime.sessionId === sessionId)?.projectPath
        ?? (pendingSessionRef.current?.sessionId.startsWith('pending-new:')
          ? pendingSessionRef.current.projectPath
          : pendingSessionRef.current?.sessionId === sessionId ? pendingSessionRef.current.projectPath : undefined);
      const cachedDesktop = stateProjectPath ? sharedDesktopCacheRef.current.get(stateProjectPath) : undefined;
      // Capture ownership before completeTrackedSpeech clears the tracking maps.
      const interrupted = shouldClearPendingPermissions(state)
        ? pendingTrackedTurns.current.get(sessionId)?.slice()
        : undefined;
      updateRuntime(sessionId, (current) => {
        const next: RuntimeState = {
          ...current,
          connection: state,
          desktop: seedDesktopFromCache(current.desktop, cachedDesktop),
        };
        if (shouldResetBridgeRuntime(state)) {
          const reset = emptyRuntimeState(state);
          return {
            ...reset,
            connection: state,
            desktop: seedDesktopFromCache(reset.desktop, cachedDesktop),
            runtimeCenter: resetRuntimeCenterConnection(current.runtimeCenter),
          };
        }
        if (shouldClearPendingPermissions(state)) {
          next.runtimeCenter = {
            ...current.runtimeCenter,
            agents: { ...current.runtimeCenter.agents, ...interruptedSideQuestionAgents(current.runtimeCenter) },
          };
          next.conversation = reduceEvent(current.conversation, {
            type: 'compaction_status', phase: 'error',
            error: 'Connection lost during compaction',
          });
          if (interrupted?.length) {
            next.conversation = failPendingUserPrompts(next.conversation,
              new Set(interrupted.map(token => `client-turn:${token.turnId}`)));
            for (const token of interrupted) {
              next.runtimeCenter = rollbackRuntimeResources(next.runtimeCenter, token.clientTurnId);
            }
          }
          next.permissionQueue = [];
          next.computerAccessQueue = [];
          next.askUserQuestionQueue = [];
          next.pendingInteractionsOverride = 0;
          next.pendingAskUserQuestionsOverride = 0;
          next.resolvedPermissionIds = new Set();
          next.resolvedAskUserQuestionIds = new Set();
          next.isCancelling = false;
        }
        return next;
      });
      if (shouldClearPendingPermissions(state) && !pendingFusionDispatches.current.has(sessionId)) {
        turnActiveRefs.current.set(sessionId, false);
        engineTurnActiveRefs.current.set(sessionId, false);
        // Same lockstep requirement as the session-event reset above: a
        // connection reset (respawn/disconnect/error/idle) clears the turn
        // claim, so the outstanding slash claim it may have been carrying
        // must be cleared with it.
        clearSlashTurnClaim(slashPendingRefs.current, sessionId);
        completeTrackedSpeech(sessionId, 'stale');
      }
      if (activeSessionIdRef.current === sessionId && state.status === 'error') setError(state.message);
      if (activeSessionIdRef.current === sessionId && state.status === 'disconnected' && state.reason && !isRuntimeReplacementState(state)) setError(state.reason);
      if (state.status === 'connected') {
        const request = ++bootstrapRequest;
        void host.bootstrap().then((snapshot) => {
          if (disposed || request !== bootstrapRequest || removedRuntimeIds.current.has(sessionId)) return;
          // `newSession` publishes a synthetic target while the main process
          // finishes its navigation transaction. Once the actual runtime has
          // handshaken, promote that target immediately so prompt/model/file
          // actions can use the live bridge while catalog
          // metadata continue to arrive in the background.
          const pending = pendingSessionRef.current;
          // A normal draft has an operation-specific owner, which cannot be
          // inferred from a connected runtime's cwd. Only the newSession IPC
          // response can promote it. Bot drafts retain their separate path.
          const connectedRuntime = pending?.mode === undefined && pending?.sessionId.startsWith('pending-new:')
            ? snapshot.runtimes.find((runtime) => runtime.sessionId === sessionId
              && runtime.projectPath === pending.projectPath
              && runtime.connection.status === 'connected')
            : undefined;
          if (connectedRuntime && pending && pendingSessionRef.current?.sessionId === pending.sessionId) {
            const target = { projectPath: connectedRuntime.projectPath, sessionId: connectedRuntime.sessionId } satisfies SessionRef;
            setDraftAdoption({ pendingId: pending.sessionId, sessionId: target.sessionId });
            pendingSessionRef.current = target;
            setPendingSession(target);
            setSessionReady(true);
          }
          applyBootstrap(snapshot);
          setLoading(false);
        }).catch((cause) => {
          if (!disposed && request === bootstrapRequest) setError(messageFrom(cause));
        });
      }
    });
    const offPermission = host.onPermission((envelope) => {
      if (removedRuntimeIds.current.has(envelope.sessionId)) return;
      updateRuntime(envelope.sessionId, (state) => {
        if (state.resolvedPermissionIds.has(envelope.event.request_id)) return state;
        const alreadyQueued = state.permissionQueue.some((entry) => entry.request_id === envelope.event.request_id);
        return {
          ...state,
          runtimeCenter: reduceRuntimeCenterPermission(state.runtimeCenter, envelope.event, envelope.sessionId),
          permissionQueue: [
            ...state.permissionQueue.filter((entry) => entry.request_id !== envelope.event.request_id),
            envelope.event,
          ],
          ...(state.pendingInteractionsOverride !== undefined && !alreadyQueued
            ? { pendingInteractionsOverride: state.pendingInteractionsOverride + 1 }
            : {}),
        };
      });
    });
    const offConversationShown = host.onConversationShown?.((snapshot) => {
      navigationOperationRef.current = nextOperationId(navigationOperationRef.current);
      pendingSessionRef.current = null;
      clearResumePreview();
      sessionLoadingRef.current = false;
      setPendingSession(null);
      setSessionReady(false);
      applyBootstrap(snapshot);
    });
    const offSessionResumePreview = host.onSessionResumePreview?.(acceptResumePreview);
    const offComposerAccount = host.account?.onChanged?.(state => {
      if (state.busy) return;
      void host.bootstrap().then(snapshot => {
        if (!disposed && snapshot.conversationSpaces.composer?.scope !== bootstrapRef.current?.conversationSpaces.composer?.scope) {
          applyBootstrap(snapshot);
        }
      }).catch(cause => { if (!disposed) capture(cause); });
    });
    const offStartupRestore = host.onStartupRestoreChanged?.(() => {
      if (navigationOperationRef.current !== 0) return;
      void host.bootstrap().then(snapshot => {
        if (!disposed && navigationOperationRef.current === 0) applyBootstrap(snapshot);
      }).catch(cause => { if (!disposed && navigationOperationRef.current === 0) setError(messageFrom(cause)); });
    });
    const offComputerAccess = host.onComputerAccess((envelope) => {
      if (removedRuntimeIds.current.has(envelope.sessionId)) return;
      updateRuntime(envelope.sessionId, (state) => {
        const alreadyQueued = state.computerAccessQueue.some((entry) => entry.request_id === envelope.event.request_id);
        return {
          ...state,
          computerAccessQueue: [
            ...state.computerAccessQueue.filter((entry) => entry.request_id !== envelope.event.request_id),
            envelope.event,
          ],
          ...(state.pendingInteractionsOverride !== undefined && !alreadyQueued
            ? { pendingInteractionsOverride: state.pendingInteractionsOverride + 1 }
            : {}),
        };
      });
    });

    const initialRequest = ++bootstrapRequest;
    void host.bootstrap()
      .then((snapshot) => {
        if (disposed) return;
        // A background runtime can retire while a reopened macOS window
        // waits for its first credential-backed snapshot. A fresh snapshot
        // of another owner must still initialize that renderer.
        const initializesLiveOwner = bootstrapRef.current === null
          && !snapshot.runtimes.some((runtime) => removedRuntimeIds.current.has(runtime.sessionId))
          && ![snapshot.activeSession, snapshot.settings.activeSession]
            .some((ref) => ref && removedRuntimeIds.current.has(ref.sessionId));
        if (initialRequest === bootstrapRequest || initializesLiveOwner) applyBootstrap(snapshot);
        setLoading(false);
      })
      .catch((cause) => {
        if (disposed) return;
        if (initialRequest === bootstrapRequest) setError(messageFrom(cause));
        setLoading(false);
      });

    return () => {
      disposed = true;
      offEvent();
      computerApprovals.current.interrupt();
      offIncorporated?.();
      slashCommandTerminals.current.clear();
      goalClearTerminals.current.clear();
      offState();
      offPermission();
      offComputerAccess();
      offConversationShown?.();
      offSessionResumePreview?.();
      offStartupRestore?.();
      offComposerAccount?.();
    };
  }, [acceptResumePreview, accountSnapshotRefresh, applyBootstrap, capture, clearResumePreview, completeTrackedSpeech, host, scheduleProjectCatalogRefresh, updateRuntime]);

  useEffect(() => {
    if (sessionLoading || !host || !activeSessionId || connection.status !== 'connected') return;
    const trusted = bootstrap?.workspace.trusted;
    if (!trusted) return;
    let cancelled = false;
    // The host already supplies projectCatalogs. A second list_sessions here
    // would scan every transcript on the same queue as the first user prompt.
    void Promise.all([
      host.command(activeSessionId, { type: 'list_models' }),
      host.command(activeSessionId, { type: 'get_conversation_controls' }),
      requestTaskList(activeSessionId, { reportError: false }),
      host.command(activeSessionId, { type: 'list_session_agents' }),
      host.command(activeSessionId, {
        type: 'refresh_listings',
        which: [{ type: 'status' }, { type: 'doctor' }, { type: 'slash_commands' }, { type: 'hooks' }, { type: 'agents' }],
      }),
      host.command(activeSessionId, { type: 'refresh_listings', which: [{ type: 'mcp' }, { type: 'skills' }] }),
      host.command(activeSessionId, { type: 'skill_admin', command: { action: 'get_catalog' } }),
      host.command(activeSessionId, { type: 'mcp_admin', command: { action: 'get_snapshot' } }),
      FUSION_AVAILABLE && host.command(activeSessionId, { type: 'fusion_admin', command: { action: 'get_catalog' } }),
      host.command(activeSessionId, { type: 'plugin_admin', command: { action: 'get_catalog' } }),
      host.command(activeSessionId, { type: 'hook_admin', command: { action: 'get_document' } }),
    ]).catch((cause) => {
      if (!cancelled && activeSessionIdRef.current === activeSessionId
        && !sessionLoadingRef.current && !removedRuntimeIds.current.has(activeSessionId)) setError(messageFrom(cause));
    });
    return () => { cancelled = true; };
  }, [activeSessionId, bootstrap?.workspace.trusted, connection.status, host, requestTaskList, sessionLoading]);

  const submittedSessionFor = useCallback((sessionId: string, text: string): SubmittedSession | undefined => {
    // A Bot's chats never get a row in a project's catalog.
    if (isBotSession(bootstrapRef.current?.runtimes ?? [], sessionId)) return undefined;
    const spaces = bootstrapRef.current?.conversationSpaces;
    const ref = spaces?.drafts?.find((entry) => entry.sessionId === sessionId)
      ?? spaces?.sessions.find((entry) => entry.sessionId === sessionId)
      ?? bootstrapRef.current?.runtimes.find((entry) => entry.sessionId === sessionId)
      ?? (activeSessionIdRef.current === sessionId
        ? pendingSessionRef.current ?? bootstrapRef.current?.activeSession ?? bootstrapRef.current?.settings.activeSession : undefined);
    const saved = ref && bootstrapRef.current?.projectCatalogs[ref.projectPath]?.sessions.find((entry) => entry.uuid === sessionId);
    return firstSubmittedSession(ref, text, saved);
  }, []);

  const sendTrackedPrompt = useCallback((
    text: string,
    images: ImageRefDto[] = [],
    imageNames: string[] = [],
    filePaths: string[] = [],
    options: { purpose?: TrackedPromptPurpose; visualizationContext?: VisualizationContextChip; sessionId?: string; recording?: ChatRecording; flowLeaseId?: string; draftScope?: string } = {},
  ): { token: DesktopTurnToken; queued: Promise<void> } | null => {
    const trimmed = text.trim();
    const boundFlow = options.purpose === 'flow' && Boolean(options.sessionId);
    if (!boundFlow && options.sessionId && options.sessionId !== activeSessionIdRef.current) return null;
    const sessionId = boundFlow ? options.sessionId : activeSessionIdRef.current;
    if ((!boundFlow && sessionLoadingRef.current) || !trimmed || !host || !sessionId
      || removedRuntimeIds.current.has(sessionId)) return null;
    // A finalized Flow transcript is a normal composer prompt. The engine
    // owns admission, batching and interruption, including while busy.
    const followup = !options.recording &&
      (turnActiveRefs.current.get(sessionId) === true || Boolean(pendingTrackedTurns.current.get(sessionId)?.length));
    const waitingForSlash = followup && slashPendingRefs.current.get(sessionId) === true;
    turnActiveRefs.current.set(sessionId, true);
    trackedTurnSequence.current += 1;
    const token = createDesktopTurnToken(sessionId, trackedTurnSequence.current, options.purpose ?? 'composer', allocateTrackedTurnId());
    enqueueTrackedTurn(pendingTrackedTurns.current, token);
    const sendToken = token.clientTurnId;
    const resources = promptRuntimeResources(sessionId, sendToken, images, imageNames, filePaths);
    const submittedSession = submittedSessionFor(sessionId, trimmed);
    let promptItem: ConversationState['items'][number] | undefined;
    updateRuntime(sessionId, (state) => {
      let conversation = appendPendingUserPrompt(state.conversation, trimmed, images, Date.now(), token.turnId === undefined ? undefined : `client-turn:${token.turnId}`);
      // An outstanding command still needs its display-only terminal. A bare
      // picker has no live claim and keeps the normal stale-claim cleanup.
      if (waitingForSlash && state.conversation.pendingSlashName) {
        conversation = { ...conversation, pendingSlashName: state.conversation.pendingSlashName,
          pendingSlashPrompt: state.conversation.pendingSlashPrompt };
      }
      promptItem = conversation.items.at(-1);
      // A widget follow-up shows its chip from the first frame, exactly as
      // the replayed `visualization_context` will.
      if (options.visualizationContext && conversation !== state.conversation
        && promptItem?.type === 'narration' && promptItem.role === 'user') {
        promptItem = { ...promptItem, visualizationContext: options.visualizationContext };
        conversation = { ...conversation, items: [...conversation.items.slice(0, -1), promptItem] };
      }
      return {
        ...state,
        submittedSession: state.submittedSession ?? submittedSession,
        conversation,
        runtimeCenter: addRuntimeResources(state.runtimeCenter, resources),
      };
    });
    pendingTrackedDispatches.current.add(token.clientTurnId);
    const context = options.visualizationContext;
    const queued = host.sendPrompt(sessionId, trimmed, images, token.turnId,
      context ? { id: context.id, revision: context.revision } : undefined, options.recording, options.flowLeaseId, options.draftScope).then((result) => {
      pendingTrackedDispatches.current.delete(token.clientTurnId);
      cancelledTrackedTokens.current.delete(token.clientTurnId);
      // A stop before admission has no engine turn_ended. An ordinary
      // withdrawal still belongs to withdrawPendingPrompt (draft restoration).
      if (result === 'withdrawn' && cancellingRefs.current.get(sessionId)?.current) {
        dequeueTrackedTurn(pendingTrackedTurns.current, token);
        settlePendingSpeech(trackedSpeechListeners.current, token, 'withdrawn');
        const running = activeTrackedTurns.current.has(sessionId)
          || Boolean(pendingTrackedTurns.current.get(sessionId)?.length) || slashPendingRefs.current.get(sessionId) === true;
        turnActiveRefs.current.set(sessionId, running);
        if (!running) {
          engineTurnActiveRefs.current.set(sessionId, false);
          cancellingRefs.current.get(sessionId)!.current = false;
        }
        if (!removedRuntimeIds.current.has(sessionId)) updateRuntime(sessionId, state => ({
          ...state, isCancelling: running && state.isCancelling,
          conversation: { ...failPendingUserPrompts(state.conversation, new Set([`client-turn:${token.turnId}`])), running },
          runtimeCenter: rollbackRuntimeResources(state.runtimeCenter, sendToken),
        }));
      }
      // A follow-up stays editable until its own turn_started or a Next receipt.
      if (result === 'withdrawn' || followup || removedRuntimeIds.current.has(sessionId)) return;
      updateRuntime(sessionId, (state) => ({
        ...state,
        conversation: acknowledgePromptDispatch(state.conversation, promptItem),
        runtimeCenter: commitRuntimeResources(state.runtimeCenter, sendToken),
      }));
    }).catch((cause) => {
      pendingTrackedDispatches.current.delete(token.clientTurnId);
      dequeueTrackedTurn(pendingTrackedTurns.current, token);
      trackedSpeechListeners.current.delete(trackedListenerKey(token));
      const stillRunning = () => engineTurnActiveRefs.current.get(sessionId) === true
        || activeTrackedTurns.current.has(sessionId) || Boolean(pendingTrackedTurns.current.get(sessionId)?.length)
        || slashPendingRefs.current.get(sessionId) === true;
      turnActiveRefs.current.set(sessionId, stillRunning());
      if (!removedRuntimeIds.current.has(sessionId)) {
        updateRuntime(sessionId, (state) => ({
          ...state,
          conversation: {
            ...reduceEvent({ ...state.conversation, items: state.conversation.items.map((item) =>
              item === promptItem && item.type === 'narration' ? { ...item, delivery: 'failed' as const } : item) }, stillRunning()
              ? { type: 'system_notice', message: 'Failed to queue the pending message.', is_error: true }
              : { type: 'error', kind: { type: 'transport' }, message: 'Failed to send the prompt to the engine.' }),
            running: stillRunning(),
          },
          runtimeCenter: rollbackRuntimeResources(state.runtimeCenter, sendToken),
        }));
      }
      if (!cancelledTrackedTokens.current.delete(token.clientTurnId) && activeSessionIdRef.current === sessionId) capture(cause);
      throw cause;
    });
    return { token, queued };
  }, [capture, host, submittedSessionFor, updateRuntime]);

  const pendingComposerToken = useCallback((sessionId: string, rowToken: string) =>
    pendingTrackedTurns.current.get(sessionId)?.find(entry =>
      entry.turnId !== undefined && rowToken === `client-turn:${entry.turnId}`), []);

  const withdrawTrackedPrompt = useCallback(async (token: DesktopTurnToken, restoreDraft?: {
    prompt: ConversationState['items'][number]; canRestore: () => boolean;
  }) => {
    if (!host || !token.turnId) return null;
    const { sessionId } = token;
    const receipt = await host.withdrawPendingPrompt(sessionId, token.turnId);
    if (!receipt) return null;
    dequeueTrackedTurn(pendingTrackedTurns.current, token);
    settlePendingSpeech(trackedSpeechListeners.current, token, 'withdrawn');
    if (removedRuntimeIds.current.has(sessionId)) return { restored: false };
    // A bootstrap may have counted this very prompt's preparation as active.
    // The receipt reports the foreground owner after removing the prompt.
    const foreground = receipt.foregroundActive || activeTrackedTurns.current.has(sessionId);
    engineTurnActiveRefs.current.set(sessionId, foreground);
    const running = foreground
      || Boolean(pendingTrackedTurns.current.get(sessionId)?.length) || slashPendingRefs.current.get(sessionId) === true;
    turnActiveRefs.current.set(sessionId, running);
    const restore = restoreDraft?.canRestore() === true;
    const rowToken = `client-turn:${token.turnId}`;
    updateRuntime(sessionId, state => {
      const conversation = restore && restoreDraft ? removePendingUserPrompt(state.conversation, restoreDraft.prompt)
        : failPendingUserPrompts(state.conversation, new Set([rowToken]));
      return { ...state, conversation: { ...conversation, running },
        submittedSession: conversation.items.some(item => item.type === 'narration' && item.role === 'user')
          ? state.submittedSession : undefined,
        runtimeCenter: rollbackRuntimeResources(state.runtimeCenter, token.clientTurnId) };
    });
    return { restored: restore };
  }, [host, updateRuntime]);

  const withdrawPendingPrompt = useCallback<UseBridge['withdrawPendingPrompt']>(async (sessionId, prompt, canRestore) => {
    if (!host || sessionLoadingRef.current || sessionId !== activeSessionIdRef.current
      || prompt.type !== 'narration' || prompt.role !== 'user' || prompt.delivery !== 'pending'
      || !prompt.transcriptRowToken || !runtimeStatesRef.current.get(sessionId)?.conversation.items.includes(prompt)) return null;
    const token = pendingComposerToken(sessionId, prompt.transcriptRowToken);
    if (!token) return null;
    const receipt = await withdrawTrackedPrompt(token, { prompt, canRestore });
    return receipt?.restored ? token : null;
  }, [host, pendingComposerToken, withdrawTrackedPrompt]);

  const offerVisualizationFollowup = useCallback((followup: VisualizationFollowup) => {
    const sessionId = activeSessionIdRef.current;
    if (sessionId) setVisualizationOffer({ ...followup, sessionId });
  }, []);
  const clearVisualizationFollowup = useCallback(() => setVisualizationOffer(null), []);

  const sendPrompt = useCallback(async (
    text: string,
    images: ImageRefDto[] = [],
    imageNames: string[] = [],
    filePaths: string[] = [],
  ) => {
    const tracked = sendTrackedPrompt(text, images, imageNames, filePaths);
    if (!tracked) return;
    await tracked.queued;
  }, [sendTrackedPrompt]);

  const subscribeTrackedSpeech = useCallback((token: DesktopTurnToken, listener: TrackedSpeechListener): (() => void) => {
    const key = trackedListenerKey(token);
    const listeners = trackedSpeechListeners.current.get(key) ?? new Set<TrackedSpeechListener>();
    if (listeners.size >= MAX_TRACKED_SPEECH_SUBSCRIBERS) {
      throw new Error('too many tracked speech subscribers for one turn');
    }
    listeners.add(listener);
    trackedSpeechListeners.current.set(key, listeners);
    return () => {
      const current = trackedSpeechListeners.current.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) trackedSpeechListeners.current.delete(key);
    };
  }, []);

  /** Cancellation follows the submitted owner, including admission before turn_started. */
  const cancelTrackedPrompt = useCallback(async (token: DesktopTurnToken): Promise<void> => {
    if (!host || token.turnId === undefined || removedRuntimeIds.current.has(token.sessionId)) return;
    const pending = pendingTrackedTurns.current.get(token.sessionId)?.some((entry) => entry.clientTurnId === token.clientTurnId);
    const active = activeTrackedTurns.current.get(token.sessionId)?.token.clientTurnId === token.clientTurnId;
    if (!pending && !active) return;
    if (pendingTrackedDispatches.current.has(token.clientTurnId)) cancelledTrackedTokens.current.add(token.clientTurnId);
    try {
      // Pending turns have no terminal event on cancellation. Retire the
      // journal and pending row using the same receipt as composer editing.
      if (pending && await withdrawTrackedPrompt(token)) return;
      if (removedRuntimeIds.current.has(token.sessionId)) return;
      await host.cancel(token.sessionId, token.turnId);
    }
    catch (cause) {
      cancelledTrackedTokens.current.delete(token.clientTurnId);
      throw cause;
    }
    if (pending && pendingTrackedTurns.current.get(token.sessionId)?.includes(token)) {
      dequeueTrackedTurn(pendingTrackedTurns.current, token);
      trackedSpeechListeners.current.delete(trackedListenerKey(token));
      if (!activeTrackedTurns.current.has(token.sessionId) && !(pendingTrackedTurns.current.get(token.sessionId)?.length)
        && engineTurnActiveRefs.current.get(token.sessionId) !== true && slashPendingRefs.current.get(token.sessionId) !== true) {
        turnActiveRefs.current.set(token.sessionId, false);
        updateRuntime(token.sessionId, (state) => ({ ...state, conversation: { ...state.conversation, running: false } }));
      }
    }
  }, [host, updateRuntime, withdrawTrackedPrompt]);

  const runSlashCommand = useCallback(async (raw: string, images: ImageRefDto[], onTerminal?: (result: SlashCommandTerminalResult) => void): Promise<boolean> => {
    const command = raw.trim();
    if (unavailableFusionCommand(command)) return false;
    const sessionId = activeSessionIdRef.current;
    if (sessionLoadingRef.current || !host || !sessionId || !command.startsWith('/')) return false;
    const catalog = runtimeStatesRef.current.get(sessionId)?.desktop.slashCommands ?? [];
    if (isGoalClearCommand(command) && !desktopCommandIsShadowed(command, catalog)) {
      if (images.length) return false;
      const turnId = ++nextSideQuestionTurn.current;
      goalClearTerminals.current.register(sessionId, turnId, (result) => {
        updateRuntime(sessionId, (state) => ({
          ...state, conversation: applyGoalClearResult(state.conversation, command, result.display, result.isError),
        }));
        onTerminal?.(result);
      });
      try {
        await host.command(sessionId, { type: 'run_slash_command', raw: command, images, turn_id: turnId });
        return true;
      } catch (cause) {
        goalClearTerminals.current.observe(sessionId, {
          type: 'slash_command_result', turn_id: turnId, display: messageFrom(cause), is_error: true,
        });
        return false;
      }
    }
    if (isSideQuestionCommand(command, catalog)) {
      const turnId = ++nextSideQuestionTurn.current;
      if (onTerminal) slashCommandTerminals.current.register(sessionId, turnId, onTerminal);
      const turns = sideQuestionTurns.current.get(sessionId) ?? new Set<number>();
      turns.add(turnId);
      sideQuestionTurns.current.set(sessionId, turns);
      updateRuntime(sessionId, (state) => ({
        ...state, runtimeCenter: beginSideQuestion(state.runtimeCenter, sessionId, turnId, command),
      }));
      try {
        await host.command(sessionId, { type: 'run_slash_command', raw: command, images, turn_id: turnId });
      } catch (cause) {
        const display = messageFrom(cause);
        slashCommandTerminals.current.observe(sessionId, { type: 'slash_command_result', turn_id: turnId, display, is_error: true });
        updateRuntime(sessionId, (state) => ({
          ...state, runtimeCenter: finishSideQuestion(state.runtimeCenter, sessionId, turnId, display, true),
        }));
        return false;
      }
      return true;
    }
    const turnId = ++nextSideQuestionTurn.current;
    if (onTerminal) slashCommandTerminals.current.register(sessionId, turnId, onTerminal);
    const pendingFusion = /^\/fusion(?:\s|$)/i.test(command) ? { raw: command } : undefined;
    if (pendingFusion) pendingFusionDispatches.current.set(sessionId, pendingFusion);
    turnActiveRefs.current.set(sessionId, true);
    claimSlashTurn(slashPendingRefs.current, sessionId);
    const submittedSession = slashCommandEchoesRequest(command)
      ? submittedSessionFor(sessionId, command)
      : undefined;
    updateRuntime(sessionId, (state) => ({
      ...state,
      submittedSession: state.submittedSession ?? submittedSession,
      conversation: beginSlashCommand(state.conversation, command),
    }));
    try {
      const wireCommand = command.toLowerCase() === '/usage' && !desktopCommandIsShadowed(command, catalog) ? '/usage --json' : command;
      await host.command(sessionId, { type: 'run_slash_command', raw: wireCommand, images, turn_id: turnId });
    } catch (cause) {
      slashCommandTerminals.current.observe(sessionId, {
        type: 'slash_command_result', turn_id: turnId, display: messageFrom(cause), is_error: true,
      });
      // A genuine dispatch failure: the command never ran, so release both
      // claims and surface the error exactly as before. This is also
      // terminal for the session's cancellation bookkeeping -- see the
      // matching reset on the slash_command_result/error release branches
      // in the event fan-out above.
      turnActiveRefs.current.set(sessionId, false);
      clearSlashTurnClaim(slashPendingRefs.current, sessionId);
      {
        const cancelling = cancellingRefs.current.get(sessionId);
        const task = cancellationTasks.current.get(sessionId);
        if (cancelling && task) clearCancellationRuntime(cancelling, task);
      }
      updateRuntime(sessionId, (state) => ({
        ...state,
        conversation: failSlashCommand(state.conversation, command,
          pendingFusion ? messageFrom(cause) : 'Failed to run the slash command.'),
        isCancelling: false,
      }));
      capture(cause);
      return false;
    } finally {
      if (pendingFusionDispatches.current.get(sessionId) === pendingFusion) pendingFusionDispatches.current.delete(sessionId);
    }
    try {
      // Best-effort refresh of the slash-command listing (a command can
      // register/deregister others). It runs after dispatch already
      // succeeded — possibly starting a real turn — so its own failure must
      // not mislabel that success as a dispatch failure, nor release a claim
      // or turn that may still be live.
      await host.command(sessionId, { type: 'refresh_listings', which: [{ type: 'slash_commands' }] });
    } catch (cause) {
      capture(cause);
    }
    return true;
  }, [capture, host, submittedSessionFor, updateRuntime]);

  const beginLocalCommand = useCallback(async (raw: string) => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) return;
    await host?.command(sessionId, { type: 'record_prompt_suggestion_submission', text: raw }).catch(() => undefined);
    updateRuntime(sessionId, (state) => ({ ...state, conversation: beginLocalSlashCommand(state.conversation, raw) }));
  }, [host, updateRuntime]);

  const dismissCommandResult = useCallback(() => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) return;
    updateRuntime(sessionId, (state) => ({
      ...state, conversation: { ...state.conversation, commandResult: null },
    }));
  }, [updateRuntime]);

  const emitCommandOutput = useCallback((output: string, isError: boolean, sessionId = activeSessionIdRef.current) => {
    if (!sessionId) return;
    updateRuntime(sessionId, (state) => ({
      ...state,
      conversation: reduceEvent(state.conversation, { type: 'slash_command_result', display: output, is_error: isError }),
    }));
  }, [updateRuntime]);

  const cancel = useCallback((turnId?: number): Promise<void> => {
    const sessionId = activeSessionIdRef.current;
    if (sessionLoadingRef.current || !host || !sessionId) return Promise.resolve();
    const foregroundActive = turnActiveRefs.current.get(sessionId) === true;
    const agentIds = runningSubagentIds(runtimeStatesRef.current.get(sessionId)?.runtimeCenter);
    if (!foregroundActive && !agentIds.length) return Promise.resolve();
    const cancelling = cancellingRefs.current.get(sessionId) ?? { current: false };
    const taskRef = cancellationTasks.current.get(sessionId) ?? { current: null };
    cancellingRefs.current.set(sessionId, cancelling);
    cancellationTasks.current.set(sessionId, taskRef);
    if (cancelling.current) return taskRef.current ?? Promise.resolve();
    cancelling.current = true;
    pendingFusionDispatches.current.delete(sessionId);
    updateRuntime(sessionId, (state) => ({ ...state, isCancelling: true }));
    let task: Promise<void>;
    const stop = foregroundActive
      ? host.cancel(sessionId, turnId)
      : stopSessionSubagents(host, sessionId, agentIds);
    task = stop.then(() => {
      updateRuntime(sessionId, (state) => {
        const permissionQueue = state.permissionQueue.filter((entry) => entry.backgroundOwned === true);
        const resolvedPermissionIds = new Set(state.resolvedPermissionIds);
        for (const entry of state.permissionQueue) {
          if (entry.backgroundOwned !== true) resolvedPermissionIds.add(entry.request_id);
        }
        const { askUserQuestionQueue, resolvedAskUserQuestionIds } = retireTurnAskUserQuestions(state);
        return {
          ...state,
          permissionQueue,
          computerAccessQueue: [],
          askUserQuestionQueue,
          pendingInteractionsOverride: permissionQueue.length + askUserQuestionQueue.length,
          pendingAskUserQuestionsOverride: askUserQuestionQueue.length,
          resolvedPermissionIds,
          resolvedAskUserQuestionIds,
        };
      });
    }).catch((cause) => {
      if (taskRef.current === task) {
        cancelling.current = false;
        taskRef.current = null;
        updateRuntime(sessionId, (state) => ({ ...state, isCancelling: false }));
      }
      capture(cause);
    }).finally(() => {
      // Background-only cancellation has no turn_ended event to release this latch.
      if (!foregroundActive && taskRef.current === task) {
        clearCancellationRuntime(cancelling, taskRef);
        updateRuntime(sessionId, (state) => ({ ...state, isCancelling: false }));
      }
    });
    taskRef.current = task;
    return task;
  }, [capture, host, updateRuntime]);

  const approve = useCallback(async (requestId: number, response?: PermissionResponseDto) => {
    const sessionId = activeSessionId;
    const permission = permissionQueue.find((entry) => entry.request_id === requestId);
    if (!host || !sessionId || !permission || removedRuntimeIds.current.has(sessionId)
      || runtimeStatesRef.current.get(sessionId)?.permissionQueue.find((entry) => entry.request_id === requestId) !== permission) return;
    try { await host.approve(sessionId, requestId, response); acknowledgeInteraction(sessionId, requestId, 'permission', permission); }
    catch (cause) {
      if (isPermissionRequestGone(cause)) {
        acknowledgeInteraction(sessionId, requestId, 'permission', permission);
        return;
      }
      if (!removedRuntimeIds.current.has(sessionId)) updateRuntime(sessionId, (state) => ({ ...state, error: messageFrom(cause) }));
      if (activeSessionIdRef.current === sessionId) capture(cause);
      throw cause;
    }
  }, [acknowledgeInteraction, activeSessionId, capture, host, permissionQueue, updateRuntime]);

  const deny = useCallback(async (requestId: number) => {
    const sessionId = activeSessionId;
    const permission = permissionQueue.find((entry) => entry.request_id === requestId);
    if (!host || !sessionId || !permission || removedRuntimeIds.current.has(sessionId)
      || runtimeStatesRef.current.get(sessionId)?.permissionQueue.find((entry) => entry.request_id === requestId) !== permission) return;
    try { await host.deny(sessionId, requestId); acknowledgeInteraction(sessionId, requestId, 'permission', permission); }
    catch (cause) {
      if (isPermissionRequestGone(cause)) {
        acknowledgeInteraction(sessionId, requestId, 'permission', permission);
        return;
      }
      if (!removedRuntimeIds.current.has(sessionId)) updateRuntime(sessionId, (state) => ({ ...state, error: messageFrom(cause) }));
      if (activeSessionIdRef.current === sessionId) capture(cause);
      throw cause;
    }
  }, [acknowledgeInteraction, activeSessionId, capture, host, permissionQueue, updateRuntime]);

  const approveComputerAccess = useCallback(async (requestId: number, response: ComputerAccessResponseDto, rememberRevision?: string) => {
    const sessionId = activeSessionId;
    const request = computerAccessQueue.find((entry) => entry.request_id === requestId);
    if (!host || !sessionId || !request || removedRuntimeIds.current.has(sessionId)
      || runtimeStatesRef.current.get(sessionId)?.computerAccessQueue.find((entry) => entry.request_id === requestId) !== request) return;
    try {
      if (rememberRevision) {
        await computerApprovals.current.approveAndRemember(host, sessionId, request, response, rememberRevision,
          () => acknowledgeInteraction(sessionId, requestId, 'computerAccess', request));
      } else {
        await host.approveComputerAccess(sessionId, requestId, response);
        acknowledgeInteraction(sessionId, requestId, 'computerAccess', request);
      }
    }
    catch (cause) {
      if (!removedRuntimeIds.current.has(sessionId)
        && (rememberRevision || runtimeStatesRef.current.get(sessionId)?.computerAccessQueue.find((entry) => entry.request_id === requestId) === request)) {
        updateRuntime(sessionId, (state) => ({ ...state, error: messageFrom(cause) }));
        if (activeSessionIdRef.current === sessionId) capture(cause);
      }
      throw cause;
    }
  }, [acknowledgeInteraction, activeSessionId, capture, computerAccessQueue, host, updateRuntime]);

  const denyComputerAccess = useCallback(async (requestId: number) => {
    const sessionId = activeSessionId;
    const request = computerAccessQueue.find((entry) => entry.request_id === requestId);
    if (!host || !sessionId || !request || removedRuntimeIds.current.has(sessionId)
      || runtimeStatesRef.current.get(sessionId)?.computerAccessQueue.find((entry) => entry.request_id === requestId) !== request) return;
    try { await host.denyComputerAccess(sessionId, requestId); acknowledgeInteraction(sessionId, requestId, 'computerAccess', request); }
    catch (cause) {
      if (!removedRuntimeIds.current.has(sessionId)
        && runtimeStatesRef.current.get(sessionId)?.computerAccessQueue.find((entry) => entry.request_id === requestId) === request) {
        updateRuntime(sessionId, (state) => ({ ...state, error: messageFrom(cause) }));
        if (activeSessionIdRef.current === sessionId) capture(cause);
      }
      throw cause;
    }
  }, [acknowledgeInteraction, activeSessionId, capture, computerAccessQueue, host, updateRuntime]);

  const answerAskUserQuestion = useCallback(async (requestId: number, answers: Record<string, string>) => {
    const sessionId = activeSessionId;
    const request = askUserQuestionQueue.find((entry) => entry.request_id === requestId);
    if (!host || !sessionId || !request || removedRuntimeIds.current.has(sessionId)
      || runtimeStatesRef.current.get(sessionId)?.askUserQuestionQueue.find((entry) => entry.request_id === requestId) !== request) return;
    try { await host.answerAskUserQuestion(sessionId, requestId, answers); acknowledgeInteraction(sessionId, requestId, 'askUserQuestion', request); }
    catch (cause) {
      if (!removedRuntimeIds.current.has(sessionId)
        && runtimeStatesRef.current.get(sessionId)?.askUserQuestionQueue.find((entry) => entry.request_id === requestId) === request) {
        updateRuntime(sessionId, (state) => ({ ...state, error: messageFrom(cause) }));
        if (activeSessionIdRef.current === sessionId) capture(cause);
      }
      throw cause;
    }
  }, [acknowledgeInteraction, activeSessionId, askUserQuestionQueue, capture, host, updateRuntime]);

  const cancelAskUserQuestion = useCallback(async (requestId: number) => {
    const sessionId = activeSessionId;
    const request = askUserQuestionQueue.find((entry) => entry.request_id === requestId);
    if (!host || !sessionId || !request || removedRuntimeIds.current.has(sessionId)
      || runtimeStatesRef.current.get(sessionId)?.askUserQuestionQueue.find((entry) => entry.request_id === requestId) !== request) return;
    try { await host.cancelAskUserQuestion(sessionId, requestId); acknowledgeInteraction(sessionId, requestId, 'askUserQuestion', request); }
    catch (cause) {
      if (!removedRuntimeIds.current.has(sessionId)
        && runtimeStatesRef.current.get(sessionId)?.askUserQuestionQueue.find((entry) => entry.request_id === requestId) === request) {
        updateRuntime(sessionId, (state) => ({ ...state, error: messageFrom(cause) }));
        if (activeSessionIdRef.current === sessionId) capture(cause);
      }
      throw cause;
    }
  }, [acknowledgeInteraction, activeSessionId, askUserQuestionQueue, capture, host, updateRuntime]);

  const openSystemSettings = useCallback(async (pane: SystemSettingsPane) => {
    if (!host) return;
    try { await host.openSystemSettings(pane); } catch (cause) { capture(cause); }
  }, [capture, host]);

  const microphonePermission = useCallback(async (): Promise<VoicePermissionStatus> => {
    try { return await hostMicrophonePermissionReader(host)(); } catch { return 'unavailable'; }
  }, [host]);

  const addProject = useCallback((purpose: ProjectCreationPurpose = 'project'): Promise<WorkspaceMetadata | null> => {
    if (!host) return Promise.resolve(null);
    if (sessionLoadingRef.current) return Promise.reject(new Error('Wait for the session to finish opening before navigating.'));
    if (pendingProjectCreation.current) {
      return pendingProjectCreation.current.purpose === purpose ? pendingProjectCreation.current.promise
        : Promise.reject(new Error('Finish the current project dialog before creating another project.'));
    }
    let resolve!: (workspace: WorkspaceMetadata | null) => void;
    const promise = new Promise<WorkspaceMetadata | null>((complete) => { resolve = complete; });
    pendingProjectCreation.current = { purpose, promise, resolve };
    setProjectCreationPurpose(purpose);
    setProjectCreationOpen(true);
    return promise;
  }, [host]);

  const cancelProjectCreation = useCallback(() => {
    pendingProjectCreation.current?.resolve(null);
    pendingProjectCreation.current = null;
    setProjectCreationOpen(false);
  }, []);

  const pickProjectFolder = useCallback(async (appendTo?: string) => {
    if (!host || !pendingProjectCreation.current) throw new Error('Open Create project before choosing a folder.');
    return host.pickProjectFolder(pendingProjectCreation.current.purpose, appendTo);
  }, [host]);

  const defaultAppProjectFolder = useCallback(async () => {
    if (!host || pendingProjectCreation.current?.purpose !== 'local-app') throw new Error('Open Create project for an app before choosing its default directory.');
    return host.defaultAppProjectFolder();
  }, [host]);

  const confirmProjectCreation = useCallback(async (selectionId: string, directoryName?: string, additionalSelectionIds?: readonly string[]) => {
    const request = pendingProjectCreation.current;
    if (!host || !request) throw new Error('Open Create project before choosing a folder.');
    const operationId = beginNavigationOperation();
    try {
      const workspace = await host.createProject(selectionId, directoryName, additionalSelectionIds);
      if (pendingProjectCreation.current === request && isCurrentNavigationOperation(operationId)) {
        try {
          const snapshot = await host.bootstrap();
          if (pendingProjectCreation.current === request && isCurrentNavigationOperation(operationId)) applyBootstrap(snapshot);
        } catch (cause) {
          if (pendingProjectCreation.current === request && isCurrentNavigationOperation(operationId)) {
            setError(`Project created; refreshing the project list failed: ${messageFrom(cause)}`);
          }
        }
      }
      if (pendingProjectCreation.current === request) {
        pendingProjectCreation.current = null;
        setProjectCreationOpen(false);
        request.resolve(workspace);
      }
    } catch (cause) {
      // The host persists the first project before starting its initial
      // session. Recover that saved project even if engine startup fails.
      if (pendingProjectCreation.current === request && isCurrentNavigationOperation(operationId)) {
        try {
          const snapshot = await host.bootstrap();
          if (pendingProjectCreation.current === request && isCurrentNavigationOperation(operationId)) applyBootstrap(snapshot);
        } catch { /* Preserve the original project/startup error. */ }
      }
      throw cause;
    }
  }, [applyBootstrap, beginNavigationOperation, host, isCurrentNavigationOperation]);

  const activateProject = useCallback(async (path: string) => {
    if (!host) throw new Error('Desktop host unavailable.');
    const operationId = beginNavigationOperation();
    try {
      const workspace = await host.setWorkspace(path);
      const settings = await host.settings();
      if (isCurrentNavigationOperation(operationId)) patchBootstrap({ settings });
      return workspace;
    } catch (cause) {
      if (isCurrentNavigationOperation(operationId)) return capture(cause);
      return null;
    }
  }, [beginNavigationOperation, capture, host, isCurrentNavigationOperation, patchBootstrap]);

  const openProject = useCallback(async (projectPath: string) => {
    if (!host || !bootstrapRef.current) return;
    const pendingMode = pendingSessionRef.current?.mode;
    const operationId = beginNavigationOperation();
    const mode = pendingMode ?? bootstrapRef.current.conversationSpaces.activeMode;
    const target = { projectPath, projectId: projectPath, mode, sessionId: `pending-project:${operationId}` };
    pendingSessionRef.current = target;
    sessionLoadingRef.current = true;
    setPendingSession(target);
    setError(null);
    let snapshot: BootstrapState;
    try {
      snapshot = await host.openProject(projectPath);
    } catch (cause) {
      if (pendingMode && isCurrentNavigationOperation(operationId)) {
        pendingSessionRef.current = null;
        await recoverLatestNavigationFailure(operationId, isCurrentNavigationOperation, () => host.bootstrap(), applyBootstrap)
          .catch(() => undefined);
      }
      if (isCurrentNavigationOperation(operationId)) capture(cause);
      return;
    } finally {
      if (isCurrentNavigationOperation(operationId)) {
        pendingSessionRef.current = null;
        sessionLoadingRef.current = false;
        setPendingSession(null);
      }
    }
    if (isCurrentNavigationOperation(operationId)) applyBootstrap(snapshot);
  }, [applyBootstrap, beginNavigationOperation, capture, host, isCurrentNavigationOperation]);

  const updateSessionWorkspace = useCallback(async (
    sessionId: string,
    operation: SessionWorkspaceOperation,
  ): Promise<BootstrapState | null> => {
    if (!host) throw new Error('Desktop host unavailable.');
    if (!sessionId || !activeSessionIdRef.current) throw new Error('An active session is required to change its workspace.');
    if (activeSessionIdRef.current !== sessionId) throw new Error('The active session changed before its workspace could be updated.');
    if (sessionLoadingRef.current) throw new Error('Wait for the session to finish opening before changing its workspace.');
    // A canceled native picker must preserve the current UI. Reserve the
    // navigation generation without clearing readiness or the active session.
    const operationId = nextOperationId(navigationOperationRef.current);
    navigationOperationRef.current = operationId;
    try {
      const snapshot = await host.updateSessionWorkspace(sessionId, operation);
      if (snapshot && isCurrentNavigationOperation(operationId) && activeSessionIdRef.current === sessionId) {
        applyBootstrap(snapshot);
        setError(null);
      }
      return snapshot;
    } catch (cause) {
      if (isCurrentNavigationOperation(operationId) && activeSessionIdRef.current === sessionId) capture(cause);
      throw cause;
    }
  }, [applyBootstrap, capture, host, isCurrentNavigationOperation]);

  const removeProject = useCallback(async (path: string) => {
    if (!host) return;
    const operationId = beginNavigationOperation();
    try {
      const snapshot = await host.removeProject(path);
      if (isCurrentNavigationOperation(operationId)) applyBootstrap(snapshot);
    }
    catch (cause) { if (isCurrentNavigationOperation(operationId)) capture(cause); }
  }, [applyBootstrap, beginNavigationOperation, capture, host, isCurrentNavigationOperation]);

  const prepareSessionMetadata = useCallback((projectPath: string, sessionId: string, selection?: SessionOpenSelection) => {
    if (!host) return Promise.reject(new Error('Desktop host unavailable.'));
    return host.prepareSessionMetadata(projectPath, sessionId, selection);
  }, [host]);
  const releaseSessionMetadata = useCallback((selection: SessionMetadataSelection) => {
    if (!host) return Promise.resolve();
    return host.releaseSessionMetadata(selection);
  }, [host]);
  const preflightSessionArchive = useCallback((projectPath: string, sessionId: string, selection: SessionMetadataSelection) => {
    if (!host) return Promise.reject(new Error('Desktop host unavailable.'));
    return host.preflightSessionArchive(projectPath, sessionId, selection);
  }, [host]);
  const archiveSession = useCallback(async (projectPath: string, sessionId: string, selection: SessionMetadataSelection) => {
    if (!host) throw new Error('Desktop host unavailable.');
    const operationId = beginNavigationOperation();
    try {
      const snapshot = await host.archiveSession(projectPath, sessionId, selection);
      if (isCurrentNavigationOperation(operationId)) applyBootstrap(snapshot);
    } catch (error) {
      try { const snapshot = await host.bootstrap(); if (isCurrentNavigationOperation(operationId)) applyBootstrap(snapshot); } catch { /* Preserve the original archival error. */ }
      throw error;
    }
  }, [host, beginNavigationOperation, isCurrentNavigationOperation, applyBootstrap]);
  const setSessionPinned = useCallback(async (session: SessionPinInput, pinned: boolean) => {
    if (!host) return;
    const operationId = nextOperationId(pinOperationRef.current);
    pinOperationRef.current = operationId;
    try {
      const settings = await host.setSessionPinned(session, pinned);
      if (isLatestOperation(operationId, pinOperationRef.current)) patchBootstrap({ settings });
    }
    catch (cause) { if (isLatestOperation(operationId, pinOperationRef.current)) capture(cause); }
  }, [capture, host, patchBootstrap]);
  const updateSidebarPreferences = useCallback(async (sidebar: Partial<import('../../shared/settings').SidebarPreferences>) => {
    if (!host) return;
    try { patchBootstrap({ settings: await host.updateSettings({ sidebar }) }); }
    catch (cause) { capture(cause); }
  }, [capture, host, patchBootstrap]);
  const touchSession = useCallback(async (projectPath: string, sessionId: string, selection?: SessionOpenSelection) => {
    if (!host) return;
    try {
      await mutateSessionCatalog(projectPath, () => host.touchSession(projectPath, sessionId, selection));
    } catch (cause) { setError(messageFrom(cause)); }
  }, [host, mutateSessionCatalog]);
  const renameSession = useCallback(async (projectPath: string, sessionId: string, title: string, selection: SessionMetadataSelection) => {
    if (!host) throw new Error('Desktop host unavailable.');
    try {
      await mutateSessionCatalog(projectPath, () => host.renameSession(projectPath, sessionId, title, selection));
    } catch (cause) {
      capture(cause);
      throw cause;
    }
  }, [capture, host, mutateSessionCatalog]);

  const openSession = useCallback(async (projectPath: string, sessionId: string, selection?: SessionOpenSelection,
    linkedMode?: import('../../shared/conversationSpaces').ConversationSpace, authoringAppId?: string, authoringVersion?: number,
    pickerRequestId?: number) => {
    if (!host) throw new Error('Desktop host unavailable.');
    const operationId = beginNavigationOperation();
    // Keep the displayed owner while the host verifies an app's source/cwd.
    const target = authoringAppId === undefined ? { projectPath, sessionId } satisfies SessionRef
      : bootstrapRef.current?.activeSession ?? bootstrapRef.current?.settings.activeSession ?? { projectPath, sessionId };
    const previewSupported = authoringAppId === undefined && host.openSessionWithPreview && host.onSessionResumePreview;
    const mode = previewSupported ? linkedMode ?? bootstrapRef.current?.conversationSpaces.activeMode : undefined;
    const previewRequest = mode ? { requestId: crypto.randomUUID(), sessionId: sessionId.toLowerCase(), mode, pickerRequestId } : null;
    if (previewRequest) resumePreviewRequest.current = previewRequest;
    pendingSessionRef.current = target;
    setSessionReady(false);
    sessionLoadingRef.current = true;
    setPendingSession(target);
    if (authoringAppId === undefined) removedRuntimeIds.current.delete(sessionId);
    try {
      const snapshot = previewRequest && host.openSessionWithPreview
        ? await host.openSessionWithPreview(projectPath, sessionId, selection, linkedMode, previewRequest.requestId)
        : authoringAppId !== undefined
        ? await host.openSession(projectPath, sessionId, selection, linkedMode, authoringAppId, authoringVersion)
        : linkedMode !== undefined
        ? await host.openSession(projectPath, sessionId, selection, linkedMode)
        : selection === undefined
        ? await host.openSession(projectPath, sessionId)
        : await host.openSession(projectPath, sessionId, selection);
      if (isCurrentNavigationOperation(operationId)) {
        removedRuntimeIds.current.delete(sessionId);
        pendingSessionRef.current = null;
        clearResumePreview();
        setSessionReady(false);
        sessionLoadingRef.current = false;
        setPendingSession(null);
        applyBootstrap(snapshot);
        setError(null);
        const opened = snapshot.activeSession ?? snapshot.settings.activeSession;
        return opened?.sessionId.toLowerCase() === sessionId.toLowerCase() ? { ...opened } : false;
      }
      return false;
    }
    catch (cause) {
      if (!isCurrentNavigationOperation(operationId)) return false;
      pendingSessionRef.current = null;
      clearResumePreview();
      setSessionReady(false);
      sessionLoadingRef.current = false;
      setPendingSession(null);
      try {
        await recoverLatestNavigationFailure(
          operationId,
          isCurrentNavigationOperation,
          () => host.bootstrap(),
          applyBootstrap,
        );
      } catch {
        // Preserve the navigation failure as the user-facing error. A bootstrap
        // refresh failure cannot make the stale local selection authoritative.
      }
      if (isCurrentNavigationOperation(operationId)) capture(cause);
      return false;
    }
  }, [applyBootstrap, beginNavigationOperation, capture, clearResumePreview, host, isCurrentNavigationOperation]);

  /**
   * Show a chat of a Bot in the chat view once `open` has had the host start it
   * and make it the displayed session; this follows with a snapshot. A failure
   * is thrown to the caller, who tells the owner where they are, and is not put
   * in the window's error banner.
   */
  const followBotSession = useCallback(async <T,>(botId: string, sessionId: string | undefined, open: () => Promise<T>, onApplied?: (snapshot: BootstrapState) => void): Promise<T> => {
    if (!host) throw new Error('Desktop host unavailable.');
    const operationId = beginNavigationOperation();
    const target = { projectPath: pendingBotPath(botId), sessionId: sessionId ?? `pending-new:${operationId}` } satisfies SessionRef;
    pendingSessionRef.current = target;
    setSessionReady(false);
    sessionLoadingRef.current = true;
    setPendingSession(target);
    removedRuntimeIds.current.delete(target.sessionId);
    setError(null);
    try {
      const opened = await open();
      const snapshot = await host.bootstrap();
      if (isCurrentNavigationOperation(operationId)) {
        pendingSessionRef.current = null;
        setSessionReady(false);
        sessionLoadingRef.current = false;
        setPendingSession(null);
        const selected = snapshot.activeSession ?? snapshot.settings.activeSession;
        const openedId = opened && typeof opened === 'object' && 'sessionId' in opened ? opened.sessionId : undefined;
        applyBootstrap(snapshot, !sessionId && selected?.sessionId === openedId ? target : undefined);
        onApplied?.(snapshot);
      }
      return opened;
    } catch (cause) {
      if (isCurrentNavigationOperation(operationId)) {
        pendingSessionRef.current = null;
        setSessionReady(false);
        sessionLoadingRef.current = false;
        setPendingSession(null);
        try {
          await recoverLatestNavigationFailure(operationId, isCurrentNavigationOperation, () => host.bootstrap(), applyBootstrap);
        } catch {
          // The failure to start the chat is what the owner needs to read; a failed refresh cannot make the stale selection authoritative.
        }
      }
      throw cause;
    }
  }, [applyBootstrap, beginNavigationOperation, host, isCurrentNavigationOperation]);

  /** Show a chat of a Bot in the chat view: a new one, or the one named. */
  const openBotSession = useCallback(async (botId: string, sessionId?: string, transcriptPath?: string, workspaceId?: string): Promise<BotSessionRefUi> => {
    const bots = host?.bots;
    if (!bots) throw new Error('Desktop host unavailable.');
    return followBotSession(botId, sessionId, () => bots.openSession(botId, sessionId, transcriptPath, workspaceId));
  }, [followBotSession, host]);

  /** The host opened a chat of a Bot on its own: show it, and say so in the error banner if the window cannot. */
  const showBotSession = useCallback(async (session: BotSessionRefUi): Promise<void> => {
    try { await followBotSession(session.botId, session.sessionId, async () => session); }
    catch (cause) { capture(cause); }
  }, [capture, followBotSession]);

  /** Choose a folder with the system dialog, for a Bot to be given. It is not added to the projects. */
  const pickBotFolder = useCallback(async () => {
    if (!host) throw new Error('Desktop host unavailable.');
    return host.pickProjectFolder('project');
  }, [host]);

  /** Delete a Bot, then take the host's view of the sessions, since the Bot's chats were stopped with it. */
  const deleteBot = useCallback(async (botId: string): Promise<void> => {
    const bots = host?.bots;
    if (!host || !bots) throw new Error('Desktop host unavailable.');
    await bots.delete(botId);
    try { applyBootstrap(await host.bootstrap()); }
    catch { /* The disposed chats already left the window's view; the next snapshot completes it. */ }
  }, [applyBootstrap, host]);

  const sessionRuntimeStatus = useCallback((sessionId: string): SessionRuntimeStatus | undefined => {
    const summary: SessionRuntimeSummary | undefined = bootstrap?.runtimes.find((runtime) => runtime.sessionId === sessionId);
    const state = runtimeStates.get(sessionId);
    if (!summary && !state) return undefined;
    return {
      backgroundAgentsRunning: runningSubagentIds(state?.runtimeCenter).length > 0,
      connection: state?.connection ?? summary?.connection ?? { status: 'idle' },
      turnActive: turnActiveRefs.current.get(sessionId) ?? summary?.turnActive ?? false,
      pendingInteractions: state?.pendingInteractionsOverride
        ?? (state
          ? Math.max(
            state.permissionQueue.length + state.computerAccessQueue.length + state.askUserQuestionQueue.length,
            summary?.pendingInteractions ?? 0,
          )
          : summary?.pendingInteractions ?? 0),
      pendingAskUserQuestions: state?.pendingAskUserQuestionsOverride
        ?? (state
          ? Math.max(state.askUserQuestionQueue.length, summary?.pendingAskUserQuestions ?? 0)
          : summary?.pendingAskUserQuestions ?? 0),
      ...(state?.error ? { error: state.error } : {}),
    };
  }, [bootstrap, runtimeStates]);

  const searchWorkspaceFiles = useCallback(async (query: string) => {
    // A Bot's folder is not a project, so the project file search would refuse it.
    if (!host || activeBotId) return { files: [], truncated: false };
    try { return await host.searchWorkspaceFiles(query); } catch (cause) { return capture(cause); }
  }, [activeBotId, capture, host]);

  const pluginSecret = useCallback(async (pluginId: string, key: string) => {
    if (!host) throw new Error('Desktop host unavailable.');
    try { return await host.pluginSecret(pluginId, key); }
    catch (cause) { return capture(cause); }
  }, [capture, host]);

  const setPluginSecret = useCallback(async (pluginId: string, key: string, secret: string) => {
    if (!host) throw new Error('Desktop host unavailable.');
    try { return await host.setPluginSecret(pluginId, key, secret); }
    catch (cause) { return capture(cause); }
  }, [capture, host]);

  const clearPluginSecret = useCallback(async (pluginId: string, key: string) => {
    if (!host) throw new Error('Desktop host unavailable.');
    try { return await host.clearPluginSecret(pluginId, key); }
    catch (cause) { return capture(cause); }
  }, [capture, host]);

  const cleanupPluginSecretsAfterUninstall = useCallback(async (pluginId: string, lastScopeRemoved: true) => {
    if (!host?.cleanupPluginSecretsAfterUninstall) throw new Error('Plugin credential cleanup is unavailable.');
    return host.cleanupPluginSecretsAfterUninstall(pluginId, lastScopeRemoved);
  }, [host]);

  const setThemePreference = useCallback(async (theme: 'dark' | 'light' | 'system') => {
    if (!host) return;
    try { patchBootstrap({ settings: await host.updateSettings({ theme }) }); } catch (cause) { capture(cause); }
  }, [capture, host, patchBootstrap]);

  const setCollapseThoughtsByDefault = useCallback(async (collapseThoughtsByDefault: boolean) => {
    if (!host) return;
    try { patchBootstrap({ settings: await host.updateSettings({ collapseThoughtsByDefault }) }); } catch (cause) { capture(cause); }
  }, [capture, host, patchBootstrap]);

  const setPendingMessagePriority = useCallback<UseBridge['setPendingMessagePriority']>(async (pendingMessagePriority) => {
    if (!host) return;
    try { patchBootstrap({ settings: await host.updateSettings({ pendingMessagePriority }) }); }
    catch (cause) { capture(cause); }
  }, [host, patchBootstrap, capture]);

  const setVoiceFlowUseNow = useCallback(async (voiceFlowUseNow: boolean) => {
    if (!host) return;
    try { patchBootstrap({ settings: await host.updateSettings({ voiceFlowUseNow }) }); } catch (cause) { capture(cause); }
  }, [capture, host, patchBootstrap]);

  const setAudioDurationSeconds = useCallback(async (audioDurationSeconds: number) => {
    if (!host) return;
    try { patchBootstrap({ settings: await host.updateSettings({ audioDurationSeconds }) }); } catch (cause) { capture(cause); }
  }, [capture, host, patchBootstrap]);

  const setBotsKeepAwake = useCallback(async (botsKeepAwake: boolean) => {
    if (!host) return;
    try { patchBootstrap({ settings: await host.updateSettings({ botsKeepAwake }) }); } catch (cause) { capture(cause); }
  }, [capture, host, patchBootstrap]);

  const setApiBaseUrl = useCallback(async (apiBaseUrl: string | null) => {
    if (!host) return;
    try { patchBootstrap({ settings: await host.updateSettings({ apiBaseUrl }) }); } catch (cause) { capture(cause); }
  }, [capture, host, patchBootstrap]);

  const setVoicePreferences = useCallback(async (voice: VoicePreferences, expectedRevision: number) => {
    if (!host) throw new Error('settings host is unavailable');
    patchBootstrap({ settings: await host.updateSettings({ voice, voiceRevision: expectedRevision }) });
  }, [host, patchBootstrap]);

  const setNotificationPreferences = useCallback(async (notifications: NotificationPreferences) => {
    if (!host) return;
    try { patchBootstrap({ settings: await host.updateSettings({ notifications }) }); } catch (cause) { capture(cause); }
  }, [capture, host, patchBootstrap]);

  const setModelPickerVisibility = useCallback(async (modelPickerVisibility: ModelPickerVisibilitySettings) => {
    if (!host) return;
    try { patchBootstrap({ settings: await host.updateSettings({ modelPickerVisibility }) }); } catch (cause) { capture(cause); }
  }, [capture, host, patchBootstrap]);

  const restartBridge = useCallback(async (requestedSessionId?: string) => {
    const sessionId = requestedSessionId ?? activeSessionIdRef.current;
    const preconditionError = restartBridgePreconditionError(sessionLoadingRef.current, Boolean(host), sessionId);
    if (preconditionError) return capture(preconditionError);
    // Keep the values narrowed after the pure validation helper; this branch
    // is defensive if its validation rules are ever changed independently.
    if (!host || !sessionId) return capture(new Error('The engine restart request is missing its host or session.'));
    setError(null);
    try {
      await restartBridgeWithTimeout(() => restartBridgeSingleFlight(
        restartOperationsRef.current,
        sessionId,
        () => host.restartBridge(sessionId),
      ));
    } catch (cause) {
      capture(cause);
    }
  }, [capture, host]);

  const refreshDiagnostics = useCallback(async () => {
    if (!host) return [];
    try { return await host.diagnostics(); }
    catch (cause) { return capture(cause); }
  }, [capture, host]);

  const copyDiagnostics = useCallback(async () => {
    if (!host) return;
    try { await host.copyDiagnostics(); } catch (cause) { capture(cause); }
  }, [capture, host]);

  const copyText = useCallback(async (text: string) => {
    if (!host) return;
    try { await host.copyText(text); } catch (cause) { capture(cause); }
  }, [capture, host]);

  const exportDiagnostics = useCallback(async () => {
    if (!host) return null;
    try { return await host.exportDiagnostics(); } catch (cause) { return capture(cause); }
  }, [capture, host]);

  const audioRequest = useCallback(async (value: NativeAudioCommand, onPreview?: (snapshot: NativeAudioSnapshot) => void): Promise<NativeAudioResponse> => {
    if (!host?.audio) {
      return {
        type: 'error',
        snapshot: defaultNativeAudioSnapshot(),
        error: { code: 'unavailable', message: 'native audio is unavailable on this host' },
      };
    }
    try {
      if (value.type === 'get_snapshot' && !value.configuration) return await refreshAudioSnapshot();
      const owner = audioOwnerRef.current;
      const response = await host.audio.request(value, onPreview && (snapshot => {
        if (owner === audioOwnerRef.current) onPreview(snapshot);
      }));
      if (owner === audioOwnerRef.current && value.type !== 'get_snapshot' && value.type !== 'cancel_settings_probe') {
        previews.published(response.snapshot);
        setAudioSnapshot(response.snapshot);
      }
      return response;
    } catch (cause) {
      capture(cause);
      return {
        type: 'error',
        snapshot: defaultNativeAudioSnapshot(),
        error: { code: 'native-error', message: messageFrom(cause) },
      };
    }
  }, [capture, host, previews, refreshAudioSnapshot, setAudioSnapshot]);

  // A user may fix a denial in System Settings without leaving the current chat.
  const { microphone, speech } = audioSnapshot.permissions;
  const recognitionSource = bootstrap?.settings.voice?.recognition.source ?? 'automatic';
  const permissionDenied = microphone === 'denied' || (
    (recognitionSource === 'system' || recognitionSource === 'automatic') && (speech === 'denied' || speech === 'restricted')
  );
  useEffect(() => {
    if (!host?.audio || !permissionDenied) return;
    let refreshing = false;
    return subscribeMicrophoneGrantChanges(() => {
      if (refreshing) return;
      refreshing = true;
      void audioRequest({ type: 'get_snapshot' }).finally(() => { refreshing = false; });
    }, { window, document });
  }, [host, audioRequest, permissionDenied]);

  const audioExecute = useCallback(async (
    operation: AudioOperationDto,
    configurationRevision?: number,
    configurationOverride?: AudioConfigurationV4,
    flow?: NativeAudioFlowLease | NativeBotReplyLease | 'settings',
  ): Promise<NativeAudioOperationResponse> => {
    if (!host?.audio) throw new Error('native audio is unavailable on this host');
    const owner = audioOwnerRef.current;
    const sessionId = flow && flow !== 'settings' ? flow.sessionId : activeSessionIdRef.current;
    const update = previews.version;
    const response = await host.audio.execute(operation, configurationRevision, configurationOverride, flow);
    if (owner === audioOwnerRef.current && sessionId === owner.sessionId && update === previews.version) {
      previews.published(response.snapshot);
      setAudioSnapshot(response.snapshot);
    }
    return response;
  }, [host, previews, setAudioSnapshot]);

  const audioRealtimeCommand = useCallback((command: NativeRealtimeAudioCommand, requestId?: string) =>
    realtimeRequests.run(activeSessionIdRef.current, command, async (action, request) => {
      if (!host?.audio) throw new Error('native realtime audio is unavailable');
      await host.audio.realtime(action, request);
    }, requestId), [host, realtimeRequests]);

  const audioCancel = useCallback(async (flow?: NativeAudioFlowLease | NativeBotReplyLease | 'settings') => {
    if (!host?.audio) throw new Error('native audio is unavailable on this host');
    await host.audio.cancel(flow);
  }, [host]);

  const audioRetainFlow = useCallback(async (sessionId: string, leaseId: string, retain: boolean) => {
    if (!host?.audio) throw new Error('native audio is unavailable on this host');
    await host.audio.retainFlow(sessionId, leaseId, retain);
  }, [host]);

  const audioFinishListen = useCallback(async (flow?: NativeAudioFlowLease | 'settings') => {
    if (!host?.audio) throw new Error('native audio is unavailable on this host');
    await host.audio.finishListen(flow);
  }, [host]);

  const command = useCallback(async (value: Parameters<NonNullable<typeof host>['command']>[1]) => {
    const sessionId = activeSessionIdRef.current;
    if (sessionLoadingRef.current || !host || !sessionId) return;
    try { await host.command(sessionId, value); } catch (cause) { capture(cause); }
  }, [capture, host]);

  const refresh = useCallback(async () => {
    await Promise.all([
      command({ type: 'list_models' }),
      command({ type: 'get_conversation_controls' }),
      requestTaskList(),
      command({ type: 'list_session_agents' }),
      command({
        type: 'refresh_listings',
        which: [{ type: 'status' }, { type: 'doctor' }, { type: 'slash_commands' }, { type: 'hooks' }, { type: 'agents' }],
      }),
      command({ type: 'refresh_listings', which: [{ type: 'mcp' }, { type: 'skills' }] }),
      command({ type: 'skill_admin', command: { action: 'get_catalog' } }),
      command({ type: 'mcp_admin', command: { action: 'get_snapshot' } }),
      FUSION_AVAILABLE && command({ type: 'fusion_admin', command: { action: 'get_catalog' } }),
      command({ type: 'plugin_admin', command: { action: 'get_catalog' } }),
      command({ type: 'hook_admin', command: { action: 'get_document' } }),
      command({ type: 'list_sessions', limit: 100 }),
    ]);
  }, [command, requestTaskList]);

  const newSession = useCallback(async (requestedProjectPath?: string, purpose?: import('../../shared/settings').NewSessionPurpose) => {
    if (!host || !bootstrap) return;
    const projectId = requestedProjectPath ?? null;
    const pendingMode = pendingSessionRef.current?.mode;
    const mode = pendingMode ?? bootstrap.conversationSpaces.activeMode;
    const projectPath = projectId ?? bootstrap.conversationSpaces.globalWorkspaces[mode];
    const operationId = beginNavigationOperation();
    // Reserve a local draft while the host creates the real session and starts its engine.
    const app = purpose?.kind === 'local-app' || purpose?.kind === 'recover-local-app';
    const target = { projectPath, projectId, mode, sessionId: app ? `pending-new:app:${operationId}` : `pending-new:${operationId}` };
    pendingSessionRef.current = target;
    setSessionReady(false);
    sessionLoadingRef.current = true;
    setPendingSession(target);
    setError(null);
    try {
      const model = desktop.currentModelSource ?? desktop.currentModel ?? undefined;
      const snapshot = purpose === undefined ? await host.newSession(projectId, model) : await host.newSession(projectId, model, purpose);
      if (isCurrentNavigationOperation(operationId)) {
        pendingSessionRef.current = null;
        setSessionReady(false);
        sessionLoadingRef.current = false;
        setPendingSession(null);
        const opened = snapshot.activeSession ?? snapshot.settings.activeSession;
        const matched = purpose !== undefined || (opened?.mode === mode && opened.projectId === projectId);
        applyBootstrap(snapshot, matched ? target : undefined);
        if (matched) return opened;
      }
    }
    catch (cause) {
      if (!isCurrentNavigationOperation(operationId)) return;
      pendingSessionRef.current = null;
      setSessionReady(false);
      sessionLoadingRef.current = false;
      setPendingSession(null);
      if (pendingMode) {
        // This action superseded the renderer's mode switch, so it also
        // owns recovery if that switch failed in the host.
        await recoverLatestNavigationFailure(operationId, isCurrentNavigationOperation, () => host.bootstrap(), applyBootstrap)
          .catch(() => undefined);
        if (!isCurrentNavigationOperation(operationId)) return;
      }
      // The Local App flow owns the saved-project recovery message. Let it
      // present one classified error rather than also showing the raw cause.
      if (purpose?.kind === 'local-app') throw cause;
      capture(cause);
    }
  }, [applyBootstrap, beginNavigationOperation, bootstrap, capture, desktop.currentModel, desktop.currentModelSource, host, isCurrentNavigationOperation]);

  const resumeSession = useCallback(async (sessionId: string) => {
    const projectPath = activeSession?.projectPath ?? bootstrap?.settings.activeProject;
    if (!projectPath || !host) return;
    await openSession(projectPath, sessionId);
  }, [activeSession?.projectPath, bootstrap?.settings.activeProject, host, openSession]);

  const switchConversationSpace = useCallback(async (mode: 'chat' | 'code') => {
    if (!host || !bootstrap) return false;
    if (requestedSpaceRef.current === mode) return confirmedSpaceRef.current === mode && !sessionLoadingRef.current;
    requestedSpaceRef.current = mode;
    const operationId = beginNavigationOperation();
    const target = bootstrap.conversationSpaces.navigation[mode].session ?? {
      projectPath: bootstrap.conversationSpaces.globalWorkspaces[mode], projectId: null, mode,
      sessionId: `pending-space:${operationId}`,
    };
    pendingSessionRef.current = target;
    setPendingSession(target);
    setSessionReady(false);
    sessionLoadingRef.current = true;
    patchBootstrap({ conversationSpaces: { ...bootstrap.conversationSpaces, activeMode: mode } });
    try {
      const snapshot = await host.switchConversationSpace(mode);
      if (isCurrentNavigationOperation(operationId)) {
        pendingSessionRef.current = null;
        setPendingSession(null);
        applyBootstrap(snapshot, target);
        return snapshot.conversationSpaces.activeMode === mode;
      }
    } catch (cause) {
      if (isCurrentNavigationOperation(operationId)) {
        pendingSessionRef.current = null;
        setPendingSession(null);
        // The optimistic tab is not a confirmed owner. Restore the latest
        // accepted host mode before recovery, even if bootstrap also fails or
        // returns an already-seen revision. A later navigation owns its state.
        const confirmedMode = confirmedSpaceRef.current;
        if (confirmedMode) {
          requestedSpaceRef.current = confirmedMode;
          setBootstrap((previous) => previous ? {
            ...previous,
            conversationSpaces: { ...previous.conversationSpaces, activeMode: confirmedMode },
          } : previous);
        }
        try {
          const snapshot = await host.bootstrap();
          if (isCurrentNavigationOperation(operationId)) applyBootstrap(snapshot);
        } catch { /* Keep the original navigation error. */ }
        if (isCurrentNavigationOperation(operationId)) capture(cause);
      }
    } finally {
      if (isCurrentNavigationOperation(operationId)) sessionLoadingRef.current = false;
    }
    return false;
  }, [applyBootstrap, beginNavigationOperation, bootstrap, capture, host, isCurrentNavigationOperation, patchBootstrap]);
  const branchSession = useCallback(async (sourceId: string, messageUuid: string) => {
    if (!host || activeSessionIdRef.current !== sourceId || sessionLoadingRef.current || handoffPending
      || branchOperation.current === navigationOperationRef.current || turnActiveRefs.current.get(sourceId)) return;
    const operation = beginNavigationOperation();
    branchOperation.current = operation;
    setError(null);
    try {
      const snapshot = await host.branchSession(sourceId, messageUuid);
      if (snapshot && isCurrentNavigationOperation(operation)) applyBootstrap(snapshot);
    } catch (cause) {
      if (isCurrentNavigationOperation(operation) && activeSessionIdRef.current === sourceId) capture(cause);
    } finally {
      if (branchOperation.current === operation) branchOperation.current = undefined;
    }
  }, [applyBootstrap, beginNavigationOperation, capture, handoffPending, host, isCurrentNavigationOperation]);

  const prepareSessionHandoff = useCallback(async (targetProjectId?: string | null) => {
    const sourceId = activeSessionIdRef.current;
    const snapshot = bootstrapRef.current;
    if (!host || !sourceId || !snapshot || sessionLoadingRef.current || handoffPending
      || (handoffRef.current && !handoffRef.current.failed)) return;
    const source = snapshot.conversationSpaces.sessions.find((entry) => entry.sessionId === sourceId);
    if (!source || source.mode !== snapshot.conversationSpaces.activeMode) return;
    const target = source.mode === 'chat' ? 'code' : 'chat';
    const prior = handoffRef.current;
    const retry = targetProjectId === undefined && !!prior?.failed && prior.sourceId === sourceId && prior.target === target;
    const projectId = retry ? prior!.projectId : targetProjectId ?? null;
    if (prior && !retry) void host.cancelSessionHandoff(prior.requestId).catch(() => undefined);
    const requestId = retry ? prior!.requestId : crypto.randomUUID();
    const operation = navigationOperationRef.current;
    const handoff = { requestId, sourceId, target, projectId, failed: false } as const;
    handoffRef.current = handoff;
    setHandoffRetrySource(null);
    setHandoffPending(true);
    let failed = false;
    try {
      const result = await host.prepareSessionHandoff(sourceId, target, requestId, retry, projectId);
      if (!result || handoffRef.current?.requestId !== requestId || !isCurrentNavigationOperation(operation)) return;
      const draft = result.snapshot.activeSession ?? result.snapshot.settings.activeSession;
      if (activeSessionIdRef.current !== sourceId && activeSessionIdRef.current !== draft?.sessionId) return;
      const linked = result.snapshot.conversationSpaces.sessions.find(entry => entry.sessionId === draft?.sessionId);
      if (!draft || draft.mode !== target || draft.projectId !== projectId || result.requestId !== requestId
        || result.snapshot.conversationSpaces.activeMode !== target || linked?.handoff?.requestId !== requestId
        || linked.handoff.sourceSessionId !== sourceId || linked.handoff.sourceMode !== source.mode) {
        throw new Error('The handoff draft is unavailable.');
      }
      applyBootstrap(result.snapshot);
      if (!result.snapshot.conversationSpaces.composer?.entries.some(entry => entry.sessionId === draft.sessionId)) {
        setLinkDraft({ sessionId: draft.sessionId, text: result.summary, requestId });
      }
    } catch (cause) {
      if (handoffRef.current?.requestId === requestId && isCurrentNavigationOperation(operation)
        && activeSessionIdRef.current === sourceId) {
        if (String(cause).includes(HANDOFF_PROJECT_UNAVAILABLE)) {
          capture(new Error(tr('desktop_handoff_invalid_project')));
        } else if (String(cause).includes(HANDOFF_RETRY_EXPIRED)) {
          capture(new Error(tr('desktop_handoff_expired')));
        } else {
          failed = true;
          handoffRef.current = { ...handoff, failed: true };
          setHandoffRetrySource(sourceId);
          capture(cause);
        }
      }
    } finally {
      if (handoffRef.current?.requestId === requestId) {
        if (!failed) handoffRef.current = null;
        setHandoffPending(false);
      }
    }
  }, [applyBootstrap, capture, handoffPending, host, isCurrentNavigationOperation]);

  const cancelSessionHandoff = useCallback(async () => {
    const pending = handoffRef.current;
    if (!host || !pending) return;
    handoffRef.current = null;
    setHandoffRetrySource(null);
    setHandoffPending(false);
    const operation = navigationOperationRef.current;
    await host.cancelSessionHandoff(pending.requestId).catch(capture);
    // Publication is synchronous. A cancel can arrive after it has committed
    // but before the original IPC reply has delivered the selected draft.
    if (bootstrapRef.current?.conversationSpaces.composer && operation === navigationOperationRef.current) {
      try {
        const snapshot = await host.bootstrap();
        if (operation === navigationOperationRef.current) applyBootstrap(snapshot);
      } catch (cause) { capture(cause); }
    }
  }, [applyBootstrap, capture, host]);

  const openHandoffSource = useCallback(async (source: import('../../shared/conversationSpaces').HandoffBacklink) => {
    if (!host || sessionLoadingRef.current) return;
    const owner = bootstrapRef.current?.conversationSpaces.sessions.find((entry) => entry.sessionId === source.sourceSessionId
      && entry.mode === source.sourceMode);
    // The linked open validates the source and rolls the space back if it
    // can't be resumed. Never mount an unrelated last-used session first.
    await openSession(owner?.projectPath ?? source.sourceProjectPath, source.sourceSessionId, undefined, source.sourceMode);
  }, [host, openSession]);

  const setModel = useCallback((model: string) => command({ type: 'set_model', model }), [command]);
  const setReasoningSelection = useCallback((selection: ReasoningSelectionDto) => command({ type: 'set_reasoning_selection', selection }), [command]);
  const setFastMode = useCallback((enabled: boolean) => command({ type: 'set_fast_mode', enabled }), [command]);
  const setPlanMode = useCallback((enabled: boolean) => command({ type: 'set_plan_mode', enabled }), [command]);
  const setPermissionMode = useCallback((mode: PermissionModeId) => command({ type: 'set_permission_mode', mode }), [command]);
  const initializeProactivity = useCallback(
    (proactivity: boolean, reinitialize?: boolean) => command({ type: 'initialize_proactivity', proactivity, reinitialize }),
    [command],
  );
  const setProactivityLevel = useCallback(
    (level: NativeProactivityLevelDto, offerBypass?: boolean) => command({ type: 'set_proactivity_level', level, offer_bypass: offerBypass }),
    [command],
  );
  const forceCompact = useCallback(async (instructions?: string) => {
    const sessionId = activeSessionIdRef.current;
    if (sessionLoadingRef.current || !host || !sessionId) return;
    if (turnActiveRefs.current.get(sessionId) || runtimeStatesRef.current.get(sessionId)?.conversation.running) {
      updateRuntime(sessionId, (state) => ({
        ...state, conversation: reduceEvent(state.conversation, { type: 'error', kind: { type: 'protocol' }, message: COMPACT_DURING_TURN }),
      }));
      setError(COMPACT_DURING_TURN);
      return;
    }
    setError(null);
    updateRuntime(sessionId, (state) => ({
      ...state,
      error: undefined,
      conversation: beginCompaction(state.conversation),
    }));
    try {
      await host.command(sessionId, instructions?.trim()
        ? { type: 'run_slash_command', raw: `/compact ${instructions.trim()}`, images: [] }
        : { type: 'force_compact' });
    } catch (cause) {
      if (isCompactTurnRejection(messageFrom(cause))) {
        updateRuntime(sessionId, (state) => ({
          ...state, conversation: reduceEvent(state.conversation, { type: 'error', kind: { type: 'protocol' }, message: COMPACT_DURING_TURN }),
        }));
        if (activeSessionIdRef.current === sessionId) setError(COMPACT_DURING_TURN);
        return;
      }
      updateRuntime(sessionId, (state) => ({
        ...state,
        conversation: reduceEvent(state.conversation, {
          type: 'error',
          kind: { type: 'transport' },
          message: `force_compact failed: ${messageFrom(cause)}`,
        }),
      }));
      capture(cause);
    }
  }, [capture, host, updateRuntime]);
  const credentialStorageUnavailable = bootstrap?.credentialBrokerAvailable === false || (bootstrap?.providerAccountSnapshot?.health.some(entry => entry.status === 'storage_unavailable') ?? false);
  const accountRecovery = providerAccountRecoveryState(bootstrap?.providerAccountSnapshot);
  useEffect(() => {
    if (!host || (!credentialStorageUnavailable && !accountRecovery.recovering)) return;
    let disposed = false;
    const stop = watchCredentialRecovery({
      windowTarget: window,
      documentTarget: document,
      isVisible: () => document.visibilityState === 'visible',
      retryAtMs: accountRecovery.retryAtMs,
      pollIntervalMs: credentialStorageUnavailable ? 5_000 : 30_000,
      refresh: async () => {
        const snapshot = await host.bootstrap();
        if (!disposed) applyBootstrap(snapshot);
      },
    });
    return () => { disposed = true; stop(); };
  }, [accountRecovery.recovering, accountRecovery.retryAtMs, applyBootstrap, credentialStorageUnavailable, host]);

  const clearSession = useCallback(async (name?: string) => {
    const sessionId = activeSessionIdRef.current;
    if (sessionLoadingRef.current || !host || !sessionId) return;
    try {
      await host.clearSession(sessionId, name);
      const snapshot = await host.bootstrap();
      applyBootstrap(snapshot);
      setError(null);
    } catch (cause) {
      capture(cause);
    }
  }, [applyBootstrap, capture, host]);
  const refreshTasks = useCallback(
    (options?: { preserve?: boolean }) => requestTaskList(activeSessionIdRef.current, options),
    [requestTaskList],
  );
  const refreshHooks = useCallback(
    () => command({ type: 'refresh_listings', which: [{ type: 'hooks' }] }),
    [command],
  );
  const refreshAgents = useCallback(
    () => command({ type: 'refresh_listings', which: [{ type: 'agents' }] }),
    [command],
  );
  const refreshStatus = useCallback(
    () => command({ type: 'refresh_listings', which: [{ type: 'status' }] }),
    [command],
  );
  const refreshDoctor = useCallback(
    () => command({ type: 'refresh_listings', which: [{ type: 'doctor' }] }),
    [command],
  );
  const refreshSlashCommands = useCallback(
    () => command({ type: 'refresh_listings', which: [{ type: 'slash_commands' }] }),
    [command],
  );
  const providerAccountsApi = useMemo<ProviderAccountsApi | undefined>(() => {
    const api = host?.providerAccounts;
    if (!api) return undefined;
    const remember = (value: Awaited<ReturnType<ProviderAccountsApi['snapshot']>>) => {
      setBootstrap(previous => previous ? { ...previous, providerAccountSnapshot: value } : previous);
      return value;
    };
    return { ...api, snapshot: () => accountSnapshotRefresh.refresh(), command: (request, credential) => api.command(request, credential).then(value => {
      const result = remember(value);
      void accountSnapshotRefresh.refresh().catch(() => undefined);
      return result;
    }) };
  }, [accountSnapshotRefresh, host]);
  const refreshModelPicker = useCallback(async (trigger: 'settings' | 'manual' = 'settings') => {
    await command({ type: 'refresh_provider_catalog', trigger });
    await Promise.all([
      command({ type: 'get_conversation_controls' }),
      providerAccountsApi?.snapshot(),
    ]);
  }, [command, providerAccountsApi]);
  const refreshSessionAgents = useCallback(async () => {
    const sessionId = activeSessionIdRef.current;
    if (sessionLoadingRef.current || !host || !sessionId) return;
    try {
      await host.command(sessionId, { type: 'list_session_agents' });
    } catch (cause) {
      capture(cause);
    }
  }, [capture, host]);
  const readAgentTranscript = useMemo(() => agentTranscriptLoader(async (sessionId, agentId) => {
    try {
      await host?.command(sessionId, { type: 'load_session_agent_transcript', agent_id: agentId });
    } catch (cause) {
      capture(cause);
    }
  }), [capture, host]);
  const loadSessionAgentTranscript = useCallback(async (agentId: string) => {
    if (agentId.startsWith(SIDE_QUESTION_AGENT_PREFIX)) return;
    const sessionId = activeSessionIdRef.current;
    if (sessionLoadingRef.current || !host || !sessionId || !agentId.trim()) return;
    await readAgentTranscript(sessionId, agentId);
  }, [host, readAgentTranscript]);
  const openRuntimeItem = useCallback((item: RuntimeCenterItemRef): void => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId || sessionLoadingRef.current) return;
    updateRuntime(sessionId, (state) => ({
      ...state,
      runtimeCenter: openRuntimeCenterItem(state.runtimeCenter, item),
    }));
    if (item.kind === 'section' && item.id === 'agents') void refreshSessionAgents().catch(() => undefined);
  }, [refreshSessionAgents, updateRuntime]);
  const closeRuntimeItem = useCallback((item: RuntimeCenterItemRef): void => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) return;
    updateRuntime(sessionId, (state) => ({ ...state, runtimeCenter: closeRuntimeCenterItem(state.runtimeCenter, item) }));
  }, [updateRuntime]);
  const setRuntimeInspectorOpenAction = useCallback((open: boolean): void => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) return;
    updateRuntime(sessionId, (state) => ({ ...state, runtimeCenter: setRuntimeInspectorOpen(state.runtimeCenter, open) }));
  }, [updateRuntime]);
  const setRuntimeCenterOverviewOpenAction = useCallback((open: boolean): void => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId || sessionLoadingRef.current) return;
    updateRuntime(sessionId, (state) => ({ ...state, runtimeCenter: setRuntimeCenterOverviewOpen(state.runtimeCenter, open) }));
    if (open) void refreshSessionAgents().catch(() => undefined);
  }, [refreshSessionAgents, updateRuntime]);
  const toggleRuntimeCenterSectionAction = useCallback((section: RuntimeCenterSection): void => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) return;
    updateRuntime(sessionId, (state) => ({ ...state, runtimeCenter: toggleRuntimeCenterSection(state.runtimeCenter, section) }));
  }, [updateRuntime]);
  const previewWorkspaceFile = useCallback(async (path: string): Promise<WorkspaceFilePreview> => {
    const sessionId = activeSessionIdRef.current;
    if (!host || !sessionId) throw new Error('Open a session before previewing a file.');
    return host.previewWorkspaceFile(sessionId, path);
  }, [host]);
  const taskOutput = useCallback((taskId: string, incremental = false) => {
    const sessionId = activeSessionIdRef.current;
    const previous = incremental && sessionId ? runtimeStatesRef.current.get(sessionId)?.desktop.taskOutput[taskId] : undefined;
    return command({ type: 'task_output', task_id: taskId, offset: previous?.nextOffset ?? 0 });
  }, [command]);
  const stopTask = useCallback((taskId: string) => command({ type: 'task_stop', task_id: taskId }), [command]);
  const refreshSettingsSnapshot = useCallback(
    () => command({ type: 'refresh_listings', which: [{ type: 'settings' }] }),
    [command],
  );
  const [providerSettings, setProviderSettings] = useState<Record<string, unknown>>();
  const [providerSettingsLocked, setProviderSettingsLocked] = useState<string[]>();
  const [providerSettingsApplyPending, setProviderSettingsApplyPending] = useState(false);
  const [providerSettingsError, setProviderSettingsError] = useState<string>();
  const providerSettingsRef = useRef<Record<string, unknown>>();
  useEffect(() => {
    let live = true;
    if (host?.providerSettings) void host.providerSettings().then(value => {
      if (live) { providerSettingsRef.current = value.raw; setProviderSettings(value.effective); setProviderSettingsLocked(value.locked); setProviderSettingsError(undefined); }
    }).catch(error => { if (live) setProviderSettingsError(error instanceof Error ? error.message : 'Provider settings unavailable.'); });
    return () => { live = false; };
  }, [host]);
  const reloadProviderSettings = useCallback(async () => {
    if (!host?.providerSettings || providerSettingsSaves.current.size > 0) return;
    const value = await host.providerSettings();
    providerSettingsRef.current = value.raw; setProviderSettings(value.effective); setProviderSettingsLocked(value.locked); setProviderSettingsError(undefined);
  }, [host]);
  const updateProviderSettings = useCallback(
    async (patch: Record<string, unknown>) => {
      if (!host?.providerSettings || !providerSettingsRef.current) throw new Error('Provider settings are unavailable.');
      if (providerSettingsSaves.current.size > 0) throw new Error('A provider settings save is already in progress.');
      const controller = new AbortController();
      providerSettingsSaves.current.add(controller);
      try {
        const value = await host.providerSettings(patch, providerSettingsRef.current);
        providerSettingsRef.current = value.raw; setProviderSettings(value.effective); setProviderSettingsLocked(value.locked); setProviderSettingsError(undefined); setProviderSettingsApplyPending(false);
      } catch (error) {
        if (error instanceof Error && error.message.includes('Provider settings were saved but could not be applied')) setProviderSettingsApplyPending(true);
        const latest = await host.providerSettings().catch(() => undefined);
        if (latest) { providerSettingsRef.current = latest.raw; setProviderSettings(latest.effective); setProviderSettingsLocked(latest.locked); }
        throw error;
      } finally {
        providerSettingsSaves.current.delete(controller);
      }
    }, [host],
  );
  const updatePromptSuggestionContext = useCallback(
    (context: Parameters<UseBridge['updatePromptSuggestionContext']>[0]) =>
      command({ type: 'update_prompt_suggestion_context', ...context }), [command],
  );
  const promptSuggestionFeedback = useCallback(
    (sessionId: string, uuid: string, action: 'shown' | 'accepted' | 'dismissed') =>
      command({ type: 'prompt_suggestion_feedback', session_id: sessionId, uuid, action }), [command],
  );
  const updateEngineSettings = useCallback(
    async (destination: 'user' | 'project' | 'local', patch: Record<string, unknown>) => {
      await command({ type: 'update_settings', destination, patch_json: JSON.stringify(patch) });
      await refreshSettingsSnapshot();
    },
    [command, refreshSettingsSnapshot],
  );
  const updatePermissionRules = useCallback(
    async (destination: WritableScopeDto, behavior: PermissionBehaviorDto, add: string[], remove: string[]) => {
      await command({ type: 'update_permission_rules', destination, behavior, add, remove });
      await refreshSettingsSnapshot();
    },
    [command, refreshSettingsSnapshot],
  );
  const setDefaultPermissionMode = useCallback(
    async (destination: WritableScopeDto, mode: string) => {
      await command({ type: 'set_default_permission_mode', destination, mode });
      await refreshSettingsSnapshot();
    },
    [command, refreshSettingsSnapshot],
  );
  const updateWorkspaceDirectories = useCallback(
    async (destination: WritableScopeDto, add: string[], remove: string[]) => {
      await command({ type: 'update_workspace_directories', destination, add, remove });
      await refreshSettingsSnapshot();
    },
    [command, refreshSettingsSnapshot],
  );
  const refreshMcpServers = useCallback(
    () => command({ type: 'refresh_listings', which: [{ type: 'mcp' }] }),
    [command],
  );
  const refreshSkills = useCallback(
    () => command({ type: 'refresh_listings', which: [{ type: 'skills' }] }),
    [command],
  );
  const upsertMcpServer = useCallback(
    async (scope: WritableScopeDto, name: string, config: Record<string, unknown>) => {
      await command({ type: 'upsert_mcp_server', scope, name, config_json: JSON.stringify(config) });
      await refreshMcpServers();
    },
    [command, refreshMcpServers],
  );
  const removeMcpServer = useCallback(
    async (scope: WritableScopeDto, name: string) => {
      await command({ type: 'remove_mcp_server', scope, name });
      await refreshMcpServers();
    },
    [command, refreshMcpServers],
  );
  const [remoteScheduledScopes, setRemoteScheduledScopes] = useState<ScheduledScope[] | null>(null);
  // The scopes also include the Bots, which the window learns of by other means than the settings.
  const [scheduledScopesRevision, setScheduledScopesRevision] = useState(0);
  const refreshScheduledScopes = useCallback(() => setScheduledScopesRevision((revision) => revision + 1), []);
  useEffect(() => {
    let cancelled = false;
    void host?.scheduled?.scopes().then((scopes) => { if (!cancelled) setRemoteScheduledScopes(scopes); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [host, bootstrap?.settings.projects, bootstrap?.conversationSpaces.activeMode, scheduledScopesRevision]);
  const scheduledScopes = useMemo<ScheduledScope[]>(() => {
    const spaces = bootstrap?.conversationSpaces;
    const scopes: ScheduledScope[] = remoteScheduledScopes ?? [
      { id: 'global', label: 'No project' },
      ...(bootstrap?.settings.projects ?? []).map((path) => ({ id: path, projectPath: path, label: path.split('/').filter(Boolean).pop() ?? path })),
    ];
    return scopes.filter((scope) => !scope.projectPath || (spaces && spaces.projects[scope.projectPath]?.includes(spaces.activeMode)));
  }, [bootstrap?.settings.projects, bootstrap?.conversationSpaces, remoteScheduledScopes]);
  const scheduledContext = useCallback(async (scopeId: string): Promise<ScheduledContext> => {
    if (!host?.scheduled) throw new Error('Scheduled task service unavailable.');
    return host.scheduled.context(scopeId);
  }, [host, bootstrap?.conversationSpaces.activeMode]);
  const manageScheduled = useCallback(async (scopeId: string, request: CronRequestDto, folderId?: string) => {
    if (!host?.scheduled) throw new Error('Scheduled task service unavailable.');
    return host.scheduled.manage(scopeId, request, folderId);
  }, [host]);
  const scheduledRoutineFolders = useCallback(async (scopeId: string): Promise<Record<string, string>> => {
    if (!host?.scheduled) throw new Error('Scheduled task service unavailable.');
    return host.scheduled.routineFolders(scopeId);
  }, [host]);
  const readScheduledHistory = useCallback(async (scopeId: string, jobId: string): Promise<CronRunDto[]> => {
    const jobs = await manageScheduled(scopeId, { action: 'history', id: jobId });
    return jobs.find((job) => job.id === jobId)?.automation?.runs ?? [];
  }, [manageScheduled]);
  const openScheduledSession = useCallback(async (scopeId: string, sessionId: string) => {
    const scheduled = host?.scheduled;
    if (!host || !scheduled) throw new Error('Scheduled task service unavailable.');
    // A Bot's workspace is no project: the chat of a run opens as a Bot's chat does.
    const botId = scheduledScopes.find((scope) => scope.id === scopeId)?.botId;
    if (botId !== undefined) {
      let opened = false;
      await followBotSession(botId, sessionId, () => scheduled.openSession(scopeId, sessionId), snapshot => {
        const active = snapshot.activeSession ?? snapshot.settings.activeSession;
        opened = active?.sessionId.toLowerCase() === sessionId.toLowerCase();
      });
      return opened;
    }
    const operation = beginNavigationOperation();
    try {
      await scheduled.openSession(scopeId, sessionId);
      if (!isCurrentNavigationOperation(operation)) return false;
      const snapshot = await host.bootstrap();
      if (!isCurrentNavigationOperation(operation)) return false;
      applyBootstrap(snapshot);
      const opened = snapshot.activeSession ?? snapshot.settings.activeSession;
      return opened?.sessionId.toLowerCase() === sessionId.toLowerCase();
    } catch (error) {
      try { const snapshot = await host.bootstrap(); if (isCurrentNavigationOperation(operation)) applyBootstrap(snapshot); }
      catch { /* Preserve the original opening error. */ }
      throw error;
    }
  }, [host, applyBootstrap, followBotSession, scheduledScopes, beginNavigationOperation, isCurrentNavigationOperation]);
  const runConfigurationAdmin = useCallback(async (
    domain: ConfigurationDomainDto,
    envelope:
      | { type: 'skill_admin'; command: SkillAdminCommandDto }
      | { type: 'mcp_admin'; command: McpAdminCommandDto }
      | { type: 'fusion_admin'; command: FusionAdminCommandDto }
      | { type: 'plugin_admin'; command: PluginAdminCommandDto }
      | { type: 'hook_admin'; command: HookAdminCommandDto },
  ): Promise<ConfigurationOperationEvent | void> => {
    const operationId = configurationOperationId(envelope.command);
    if (operationId === undefined) {
      await command(envelope);
      return;
    }
    if (sessionLoadingRef.current || !host || !activeSessionIdRef.current) {
      throw new Error('Open a connected session before changing configuration.');
    }
    const sessionId = activeSessionIdRef.current;
    return requestConfigurationOperation(
      pendingConfigurationOperations.current,
      sessionId,
      domain,
      operationId,
      () => host.command(sessionId, envelope).catch((cause: unknown) => {
        if (activeSessionIdRef.current === sessionId) return capture(cause);
        throw cause;
      }),
      CONFIGURATION_OPERATION_TIMEOUT_MS,
    );
  }, [capture, command, host]);
  const skillAdmin = useCallback(
    (adminCommand: SkillAdminCommandDto) => runConfigurationAdmin('skill', { type: 'skill_admin', command: adminCommand }),
    [runConfigurationAdmin],
  );
  const mcpAdmin = useCallback(
    (adminCommand: McpAdminCommandDto) => runConfigurationAdmin('mcp', { type: 'mcp_admin', command: adminCommand }),
    [runConfigurationAdmin],
  );
  const fusionAdmin = useCallback(
    (adminCommand: FusionAdminCommandDto) => FUSION_AVAILABLE
      ? runConfigurationAdmin('fusion', { type: 'fusion_admin', command: adminCommand })
      : Promise.reject(new Error('This command is unavailable.')),
    [runConfigurationAdmin],
  );
  const pluginAdmin = useCallback(
    (adminCommand: PluginAdminCommandDto) => runConfigurationAdmin('plugin', { type: 'plugin_admin', command: adminCommand }),
    [runConfigurationAdmin],
  );
  const hookAdmin = useCallback(
    (adminCommand: HookAdminCommandDto) => runConfigurationAdmin('hook', { type: 'hook_admin', command: adminCommand }),
    [runConfigurationAdmin],
  );

  const historyCursor = runtime?.history?.before;
  const readAhead = useMemo(() => host && activeSessionId && historyCursor && !sessionLoading
    ? historyReadAhead(activeSessionId, historyCursor,
      requestId => host.loadSessionHistory(activeSessionId, historyCursor, requestId),
      requestId => host.cancelSessionHistory(requestId))
    : undefined, [host, activeSessionId, historyCursor, sessionLoading]);

  useEffect(() => () => readAhead?.release(), [readAhead]);

  const loadMoreHistory = useCallback((): Promise<void> => {
    const sessionId = activeSessionIdRef.current;
    if (!host || !sessionId || sessionLoadingRef.current) return Promise.resolve();
    const pending = historyFlights.current.get(sessionId);
    const current = runtimeStatesRef.current.get(sessionId)?.history;
    const before = current?.before;
    if (!before || current.stale || current.tooLarge) return Promise.resolve();
    if (pending?.before === before) return pending.promise;
    const prepared = readAhead?.take(sessionId, before);
    if (!prepared?.ready) updateRuntime(sessionId, state => state.history?.before !== before ? state
      : { ...state, history: { before, loading: true } });
    const loading = Promise.resolve().then(async () => {
      try {
        // A speculative failure is silent. Demand still gets a fresh attempt.
        const page = (prepared && await prepared.page) ?? await host.loadSessionHistory(sessionId, before);
        updateRuntime(sessionId, state => {
          if (state.history?.before !== before) return state;
          if ('tooLarge' in page) return { ...state, history: { before, loading: false, tooLarge: true, error: 'tooLarge' } };
          if ('stale' in page) return { ...state, history: { before, loading: false, stale: true, error: 'stale' } };
          const conversation = prependHistory(state.conversation, page.messages, `${before.uuid}:${before.offset ?? 'initial'}`);
          return {
            ...state, conversation,
            runtimeCenter: prependRuntimeHistory(state.runtimeCenter, sessionId, page.messages, conversation.items),
            history: { before: page.before, loading: false },
          };
        });
      } catch (cause) {
        updateRuntime(sessionId, state => state.history?.before !== before ? state : {
          ...state, history: { before, loading: false, error: messageFrom(cause) },
        });
      }
    }).finally(() => { if (historyFlights.current.get(sessionId)?.promise === loading) historyFlights.current.delete(sessionId); });
    historyFlights.current.set(sessionId, { before, promise: loading });
    return loading;
  }, [host, updateRuntime, readAhead]);

  const presentedCatalogs = useMemo(() => bootstrap ? submittedSessionCatalogs(
    bootstrap.projectCatalogs, submittedSessions.values(), bootstrap.settings.archivedSessions ?? [],
  ) : undefined, [bootstrap?.projectCatalogs, bootstrap?.settings.archivedSessions, submittedSessions]);
  const presentedBootstrap = useMemo(() => bootstrap && presentedCatalogs ? (
    presentedCatalogs === bootstrap.projectCatalogs ? bootstrap : { ...bootstrap, projectCatalogs: presentedCatalogs }
  ) : null, [bootstrap, presentedCatalogs]);

  return {
    projectSettings: host?.projectSettings,
    history: runtime?.history ?? EMPTY_TRANSCRIPT_HISTORY, loadMoreHistory, prepareHistory: readAhead?.prepare,
    draftAdoption, draftPreviews, noteDraftStored, linkDraft, offerLinkDraft: setLinkDraft, clearLinkDraft: () => setLinkDraft(null),
    scheduledScopes, refreshScheduledScopes, scheduledContext, manageScheduled, scheduledRoutineFolders, readScheduledHistory, openScheduledSession,
    uiSurfaceClientId: stableUiSurfaceClientId,
    updatePromptSuggestionContext, promptSuggestionFeedback,
    hosted,
    loading,
    bootstrap: presentedBootstrap,
    settingsSnapshotEvent,
    audioSnapshot: checkedAudioSnapshot,
    audioRealtimeState,
    audioRealtimeCommand,
    audioRetainFlow,
    mcpServersEvent,
    skillsEvent,
    skillCatalogEvent,
    skillDocumentEvent,
    mcpConfigurationSnapshotEvent,
    fusionCatalogEvent,
    pluginCatalogEvent,
    configurationOperations,
    activeSession,
    activeBotId,
    sessionLoading,
    // An ordinary load can be superseded. Keep an in-flight approval tied to
    // its target until the user has answered it.
    resumeApprovalPending: pendingSession !== null && !sessionReady
      && Boolean(permissionQueue.length || computerAccessQueue.length || askUserQuestionQueue.length),
    sessionResumePreview: sessionLoading && resumePreview && resumePreview.requestId === resumePreviewRequest.current?.requestId
      ? resumePreview : startupPreview,
    connection,
    connected: !sessionLoading && connection.status === 'connected',
    conversation,
    desktop,
    hooksCatalog: desktop.hooks,
    agentCatalog: desktop.agents,
    cost: desktop.lastCost,
    lastCompaction: desktop.lastCompaction,
    retryState: desktop.lastApiRetry,
    runtimeCenter,
    usage: conversation.usage,
    running: conversation.running,
    isCancelling,
    pendingPermission: permissionQueue[0] ?? null,
    pendingComputerAccess: computerAccessQueue[0] ?? null,
    pendingAskUserQuestion: askUserQuestionQueue[0] ?? null,
    error,
    clearError,
    sendTrackedPrompt,
    visualizationFollowup: visualizationOffer && visualizationOffer.sessionId === activeSessionId ? visualizationOffer : null,
    offerVisualizationFollowup,
    clearVisualizationFollowup,
    subscribeTrackedSpeech,
    cancelTrackedPrompt,
    canWithdrawPendingPrompt: (sessionId, rowToken) => !!pendingComposerToken(sessionId, rowToken),
    withdrawPendingPrompt,
    sendPrompt,
    runSlashCommand,
    beginLocalCommand,
    emitCommandOutput,
    dismissCommandResult,
    cancel,
    approve,
    deny,
    approveComputerAccess,
    denyComputerAccess,
    answerAskUserQuestion,
    cancelAskUserQuestion,
    openSystemSettings,
    microphonePermission,
    audioRequest,
    audioExecute,
    audioCancel,
    audioFinishListen,
    addProject,
    projectCreationOpen,
    projectCreationPurpose,
    pickProjectFolder,
    defaultAppProjectFolder,
    confirmProjectCreation,
    cancelProjectCreation,
    activateProject,
    openProject,
    updateSessionWorkspace,
    removeProject,
    updateSidebarPreferences,
    archiveSession,
    prepareSessionMetadata,
    releaseSessionMetadata,
    preflightSessionArchive,
    setSessionPinned,
    touchSession,
    renameSession,
    openSession,
    openBotSession,
    showBotSession,
    deleteBot,
    pickBotFolder,
    listProjectSessions,
    sessionRuntimeStatus,
    searchWorkspaceFiles,
    providerAccounts: providerAccountsApi,
    providerSettings,
    providerSettingsLocked,
    providerSettingsApplyPending,
    providerSettingsError,
    providerAccountsRefreshing,
    pluginSecret,
    setPluginSecret,
    clearPluginSecret,
    cleanupPluginSecretsAfterUninstall,
    setThemePreference,
    setPendingMessagePriority,
    setCollapseThoughtsByDefault,
    setVoiceFlowUseNow,
    setAudioDurationSeconds,
    setBotsKeepAwake,
    setApiBaseUrl,
    setVoicePreferences,
    setNotificationPreferences,
    setModelPickerVisibility,
    updateProviderSettings,
    reloadProviderSettings,
    updateEngineSettings,
    updatePermissionRules,
    setDefaultPermissionMode,
    updateWorkspaceDirectories,
    refreshMcpServers,
    refreshSkills,
    upsertMcpServer,
    removeMcpServer,
    skillAdmin,
    mcpAdmin,
    fusionAdmin,
    pluginAdmin,
    hookAdmin,
    restartBridge,
    refreshDiagnostics,
    copyDiagnostics,
    copyText,
    exportDiagnostics,
    refresh,
    newSession,
    resumeSession,
    switchConversationSpace,
    branchSession,
    handoffPending, handoffRetryAvailable: handoffRetrySource !== null && handoffRetrySource === activeSessionId, prepareSessionHandoff, cancelSessionHandoff, openHandoffSource,
    setModel,
    setReasoningSelection,
    setFastMode,
    setPlanMode,
    setPermissionMode,
    initializeProactivity,
    setProactivityLevel,
    forceCompact,
    clearSession,
    refreshTasks,
    refreshHooks,
    refreshAgents,
    refreshStatus,
    refreshDoctor,
    refreshSlashCommands,
    refreshModelPicker,
    refreshSessionAgents,
    loadSessionAgentTranscript,
    openRuntimeItem,
    closeRuntimeItem,
    setRuntimeCenterOverviewOpen: setRuntimeCenterOverviewOpenAction,
    setRuntimeInspectorOpen: setRuntimeInspectorOpenAction,
    toggleRuntimeCenterSection: toggleRuntimeCenterSectionAction,
    previewWorkspaceFile,
    getSessionUsageContext: host?.getSessionUsageContext,
    taskOutput,
    stopTask,
    refreshSettingsSnapshot,
  };
}
