import { fixtureAccountSnapshot } from './provider-accounts-mock';
import { fixtureConversationSpaces } from './conversation-spaces-mock';
import { setLanguagePreference } from '../../src/renderer/i18n/useI18n';
import { useEffect, useMemo, useState, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import '../../src/renderer/global.css';

import { resolveSessionAccount, type SessionModelAccount, type SessionAccountRequest } from '../../src/shared/sessionModelAccount';
import { SidebarModelButton } from '../../src/renderer/components/SidebarModelButton';
import { Voice } from '../../src/renderer/components/settings/pages/Voice';
import { BetaComposer } from '../../src/renderer/components/BetaDesktop';
import { Theme } from '../../src/renderer/theme/ThemeContext';
import { tokens } from '../../src/renderer/theme/tokens';
import { emptyRuntimeCenterState } from '../../src/renderer/bridge/runtimeCenterState';
import { emptyConversation } from '../../src/renderer/bridge/conversation';
import { audioConfigurationDefaults } from '../../src/shared/generatedAudioConfiguration';
import type { VoiceOverlayAction, VoiceOverlayView } from '../../src/shared/voiceOverlay';
import type { AudioOperationDto, AudioOperationResultDto } from '@lingxi/bridge-client';
import {
  defaultNativeAudioSnapshot,
  type NativeAudioCommand,
  type NativeAudioOperationResponse,
  type NativeAudioResponse,
} from '../../src/shared/nativeAudio';

// Interaction selectors use English independently of the host machine's locale.
setLanguagePreference('en');

const projectPath = '/tmp/composer-draft-project';
const openaiOAuthFixture = new URLSearchParams(location.search).has('openai-oauth');
const creditRecoveryFixture = new URLSearchParams(location.search).has('credit-recovery');
const mentionsFixture = new URLSearchParams(location.search).has('mentions');
const slashHintsFixture = new URLSearchParams(location.search).has('slash-hints');
const flowNowFixture = new URLSearchParams(location.search).has('flow-now');
const flowPrompts: Array<{ text: string; flowLeaseId?: string }> = [];
const quotaFixture = new URLSearchParams(location.search).has('voice-quota');
const flowRetryFixture = new URLSearchParams(location.search).has('flow-retry');
const suggestionFeedback: Array<{ sessionId: string; uuid: string; action: string }> = [];
const suggestionContexts: Array<Record<string, unknown>> = [];
const openedSettings: string[] = [];
const permissionChanges: string[] = [];
const mentionSearch = async (query: string) => {
  if (query === 'slow') await new Promise((resolve) => setTimeout(resolve, 250));
  return { files: ['src/main.ts', 'My Files/read me.md'].filter((path) => !query || path.toLowerCase().includes(query.toLowerCase())), directories: ['src', 'My Files'].filter((path) => !query || path.toLowerCase().includes(query.replace(/\/$/, '').toLowerCase())), truncated: false };
};
let resolvePendingSend: (() => void) | undefined;
let sendPending = false;
let lastSentPrompt = '';
let cancelCount = 0;
let modelRefreshCount = 0;
const slashCommands: string[] = [];
const audioRequests: NativeAudioCommand[] = [];
const audioOperationTypes: AudioOperationDto['type'][] = [];
let settlePendingAudioListen: ((result: AudioOperationResultDto) => void) | undefined;
type TestDictationAccount = { session: string; pinned?: string; generation?: number; exhausted?: string;
  trial?: 'recognition' | 'speech'; cooldownUntilMs?: number; standard?: boolean;
};
let heldDictation: typeof settlePendingAudioListen;
let rejectRelease = false;
let audioCancelCount = 0;
let audioFinishCount = 0;
const audioLeases = new Map<string, string>();
const audioOwnerEvents: Array<{ action: string; sessionId?: string; leaseId?: string }> = [];
const realtimeCommands: string[] = [];
let confirmRealtimeStart: (() => void) | undefined;
let heldClose: Promise<void> | undefined;
let resumeClose: (() => void) | undefined;
type AudioOwner = { sessionId: string; leaseId: string };

function supportedAudioSnapshot() {
  const snapshot = defaultNativeAudioSnapshot();
  snapshot.permissions.microphone = 'granted';
  snapshot.permissions.speech = 'authorized';
  snapshot.recognizerAvailable = true;
  snapshot.localeTag = 'en-US';
  snapshot.voices = [{ id: 'system:fixture', label: 'Fixture voice', languageTag: 'en-US', source: 'system', familyId: 'fixture', isDefault: true }];
  snapshot.capabilities!.supported_operations = ['listen', 'speak'];
  return snapshot;
}

const inputListeners = new Set<(event: import('../../src/shared/nativeAudio').NativeAudioEvent) => void>();

function executeAudioOperation(operation: AudioOperationDto, _revision?: number, _configuration?: unknown, owner?: AudioOwner): Promise<NativeAudioOperationResponse> {
  if (owner && audioLeases.get(owner.sessionId) !== owner.leaseId) throw new Error('Fixture audio execution has no owner');
  if (owner) audioOwnerEvents.push({ action: operation.type, ...owner });
  audioOperationTypes.push(operation.type);
  if (operation.type === 'listen') {
    for (const listener of inputListeners) listener({ type: 'input_level', owner: { kind: 'ui', id: '7' }, level: 0 });
    return new Promise((resolve) => {
      settlePendingAudioListen = (result) => {
        settlePendingAudioListen = undefined;
        resolve({ snapshot: supportedAudioSnapshot(), result });
      };
    });
  }
  const result: AudioOperationResultDto = operation.type === 'speak'
    ? { type: 'playback_completed' }
    : operation.type === 'synthesize'
      ? { type: 'synthesized', pcm_base64: 'AQI=', sample_rate_hz: 24_000 }
      : { type: 'failed', error: { kind: 'unsupported', message: 'fixture operation is unsupported' } };
  return Promise.resolve({ snapshot: supportedAudioSnapshot(), result });
}

function cancelAudioOperation(owner?: AudioOwner): Promise<void> {
  if (owner && audioLeases.get(owner.sessionId) !== owner.leaseId) throw new Error('Fixture audio cancellation has no owner');
  if (owner) audioOwnerEvents.push({ action: 'cancel', ...owner });
  audioCancelCount += 1;
  settlePendingAudioListen?.({ type: 'failed', error: { kind: 'cancelled', message: 'fixture audio was cancelled' } });
  return heldClose ?? Promise.resolve();
}

function finishAudioListen(owner?: AudioOwner): Promise<void> {
  if (owner && audioLeases.get(owner.sessionId) !== owner.leaseId) throw new Error('Fixture audio finish has no owner');
  if (owner) audioOwnerEvents.push({ action: 'finish', ...owner });
  audioFinishCount += 1;
  settlePendingAudioListen?.({ type: 'transcript', text: 'dictated text', language: 'en-US' });
  return Promise.resolve();
}

/** The catalog the engine's `model_list` normally fills in. */
const ALL_MODELS = [
  'openrouter/openrouter/auto',
  'openrouter/~anthropic/claude-opus-latest',
  'openrouter/openrouter/free',
  'openrouter/inclusionai/ling-3.0-flash-fin:free',
];

function audioResponse(command: NativeAudioCommand): NativeAudioResponse {
  const idleSnapshot = supportedAudioSnapshot();
  switch (command.type) {
    case 'request_authorization':
      return { type: 'authorization', snapshot: idleSnapshot };
    case 'start_listening':
      return {
        type: 'listening_started',
        snapshot: { ...idleSnapshot, owner: command.owner, activity: 'listening' },
      };
    case 'finish_listening':
      return {
        type: 'listening_finished',
        snapshot: idleSnapshot,
        transcript: { text: 'dictated text', language: 'en-US' },
      };
    case 'cancel':
      return { type: 'cancelled', snapshot: idleSnapshot };
    case 'speak':
      return { type: 'speaking_started', snapshot: { ...idleSnapshot, owner: command.owner, activity: 'speaking' } };
    case 'stop_speaking':
      return { type: 'speaking_stopped', snapshot: idleSnapshot };
    case 'list_models':
      return { type: 'models', snapshot: idleSnapshot, models: [] };
    case 'install_model':
    case 'cancel_model':
    case 'remove_model':
      return {
        type: 'model_operation',
        snapshot: idleSnapshot,
        model: { modelId: command.modelId, state: { type: 'not-installed' } },
      };
    case 'get_snapshot':
      return { type: 'snapshot', snapshot: idleSnapshot };
  }
}

/** Stands in for the overlay window: shows the view it is sent and returns button presses. */
const overlayStandIn = document.createElement('div');
document.documentElement.append(overlayStandIn);
let overlayAction: ((action: VoiceOverlayAction) => void) | undefined;
const voiceOverlay = {
  update(view: VoiceOverlayView | null) {
    overlayStandIn.replaceChildren();
    if (!view) return;
    const group = document.createElement('div');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', view.label);
    group.append(view.title, view.status, view.detail);
    const add = (action: VoiceOverlayAction, name: string, text = '') => {
      const button = document.createElement('button');
      button.setAttribute('aria-label', name);
      button.textContent = text;
      button.onclick = () => overlayAction?.(action);
      group.append(button);
    };
    add('orb', view.orbLabel);
    if (view.retryVisible) add('retry', view.retryLabel, view.retryLabel);
    add('close', view.closeLabel);
    overlayStandIn.append(group);
  },
  onAction(callback: (action: VoiceOverlayAction) => void) {
    overlayAction = callback;
    return () => { overlayAction = undefined; };
  },
};

if (!window.lingxi) (window as unknown as { lingxi: { audio: unknown; voiceOverlay: unknown } }).lingxi = {
  voiceOverlay,
  audio: {
    request: async (command: NativeAudioCommand) => {
      audioRequests.push(command);
      return audioResponse(command);
    },
    execute: executeAudioOperation,
    cancel: cancelAudioOperation,
    onEvent: (listener: (event: import('../../src/shared/nativeAudio').NativeAudioEvent) => void) => {
      inputListeners.add(listener);
      return () => inputListeners.delete(listener);
    },
  },
};

type DraftScope = { mode?: 'chat' | 'code'; projectId?: string | null; path?: string; bot?: boolean; app?: boolean };
const storedDrafts = new Map<string, string>();
function bridgeFixture(sessionId: string | null, running: boolean, backgroundStatus: string | undefined, isCancelling: boolean, models: string[], connected: boolean, sessionLoading: boolean, planActive: boolean, setPlanActive: (active: boolean) => void, scope: DraftScope) {
  const { mode = 'code', projectId = projectPath, path = projectPath } = scope;
  const activeSession = sessionId ? { projectPath: path, sessionId, mode, projectId } : null;
  const providerAccountSnapshot = openaiOAuthFixture
    ? fixtureAccountSnapshot(['openai-chatgpt'], models.map(reference => reference.replace('openai/', 'openai-chatgpt/')))
    : fixtureAccountSnapshot(['anthropic', 'openrouter'], models);
  if (creditRecoveryFixture) for (const row of providerAccountSnapshot.modelAvailability ?? []) {
    row.confirmedAccountIds = row.eligibleAccountIds;
    row.unverifiedAccountIds = [];
  }
  return {
    // Whether anything is up to take a command — all the model control is
    // gated on, and independent of the `ready` that gates SENDING.
    hosted: true,
    loading: false,
    activeBotId: scope.bot ? 'bot' : undefined,
    connected: connected && !sessionLoading,
    sessionLoading,
    audioSnapshot: supportedAudioSnapshot(),
    audioRealtimeState: { phase: 'idle' },
    audioRealtimeCommand: async () => undefined,
    audioExecute: executeAudioOperation,
    audioCancel: cancelAudioOperation,
    audioFinishListen: finishAudioListen,
    audioRetainFlow: async (owner: string, lease: string, retain: boolean) => {
      if (retain) {
        if (audioLeases.size > 0) throw new Error('Fixture audio is already owned');
        audioLeases.set(owner, lease);
      } else {
        if (rejectRelease) { rejectRelease = false; throw new Error('Delayed lease failure'); }
        if (audioLeases.get(owner) !== lease) throw new Error('Fixture audio lease does not match');
        audioLeases.delete(owner);
      }
      audioOwnerEvents.push({ action: retain ? 'retain' : 'release', sessionId: owner, leaseId: lease });
    },
    activeSession,
    bootstrap: {
      revision: 1,
      settings: {
        version: 1,
        projects: [projectPath],
        activeProject: projectPath,
        activeSession,
        pinnedSessions: [],
      },
      workspace: { path, trusted: true },
      conversationSpaces: fixtureConversationSpaces({ mode, projects: projectId ? [projectId] : [], selectedProject: projectId,
        activeSession: activeSession ?? undefined }),
      activeSession,
      runtimes: [],
      projectCatalogs: { [projectPath]: { sessions: [] } },
      providerAccountSnapshot,
      connection: { status: 'connected' },
      diagnostics: [],
    },
    desktop: {
      sessions: [],
      activeSessionId: sessionId,
      models,
      modelDetails: [
        { reference: 'openrouter/openrouter/auto', display_name: 'OpenRouter Auto', pricing: { billing_mode: 'per_token' } },
        { reference: 'openrouter/~anthropic/claude-opus-latest', display_name: 'Anthropic: Claude Opus Latest', pricing: { billing_mode: 'per_token' } },
        { reference: 'openrouter/openrouter/free', display_name: 'OpenRouter Free', pricing: { billing_mode: 'free' } },
        { reference: 'openrouter/inclusionai/ling-3.0-flash-fin:free', display_name: 'InclusionAI: Ling 3.0 Flash Fin (free)', pricing: { billing_mode: 'free' } },
      ],
      currentModel: creditRecoveryFixture ? 'openai/gpt-6.1-sol' : 'openrouter/openrouter/auto',
      conversationControls: null,
      fastMode: false,
      permissionMode: 'default',
      planActive,
      slashCommands: slashHintsFixture ? [
        { name: 'code-review', description: 'Review code', source: 'builtin', argument_hint: '[low|medium|high|xhigh|max|ultra] [--fix] [--comment] [<pr#>|<branch>|<path>] [--max-findings <n>|all]' },
        { name: 'deploy', description: 'Deploy', source: 'project', aliases: ['ship'], argument_hint: '[environment] [version] [region]', argument_names: ['environment', 'version', 'region'] },
        { name: 'raw', description: 'Raw hint', source: 'project', argument_hint: '  <文件>\t[选项]  ' },
      ] : mentionsFixture ? [{ name: 'goal', description: 'Set a goal to keep pursuing', source: 'builtin', aliases: [], hidden: false }, { name: 'plan', description: 'Turn plan mode on', source: 'builtin', aliases: [], hidden: false }] : [],
      tasks: {},
      taskOutput: {},
      status: null,
      doctor: null,
    },
    running,
    isCancelling,
    runtimeCenter: {
      ...emptyRuntimeCenterState(),
      agents: backgroundStatus ? {
        reviewer: { agent_id: 'reviewer', name: 'code-review', agent_type: 'general-purpose', status: backgroundStatus },
      } : {},
    },
    ...(mentionsFixture ? {
      skillsEvent: { skills: [{ name: 'review', source_dir: '/skills/review' }, { name: '设计规范', source_dir: '/skills/设计规范' }] },
      pluginCatalogEvent: { catalog_json: JSON.stringify({ installed: [{ id: 'browser@local', name: 'Browser', description: 'Control the in-app browser' }] }) },
      skillCatalogEvent: { catalog_json: JSON.stringify({ entries: [{ directory: '/skills/review', description: 'Review code changes' }] }) },
    } : {}),
    refreshSkills: async () => undefined,
    skillAdmin: async () => undefined,
    pluginAdmin: async () => undefined,
    searchWorkspaceFiles: mentionsFixture ? mentionSearch : async () => ({ files: [], truncated: false }),
    previewWorkspaceFile: async (path: string) => ({ kind: 'text', path, size: 20, content: 'export const value = 42;', truncated: false }),
    refreshModelPicker: async () => { modelRefreshCount += 1; },
    refreshSlashCommands: async () => undefined,
    setModel: async (reference: string) => { (window as any).__selectedModel = reference; },
    setReasoningSelection: async () => undefined,
    setFastMode: async () => undefined,
    setPlanMode: async (active: boolean) => setPlanActive(active),
    setPermissionMode: async (mode: string) => { permissionChanges.push(mode); },
    emitCommandOutput: () => undefined,
    beginLocalCommand: async () => undefined,
    runSlashCommand: async (command: string) => { slashCommands.push(command); return true; },
    sendPrompt: (text: string) => new Promise<void>((resolve) => {
      lastSentPrompt = text;
      sendPending = true;
      resolvePendingSend = () => {
        sendPending = false;
        resolvePendingSend = undefined;
        resolve();
      };
    }),
    cancel: async () => { cancelCount += 1; },
  };
}

function FixtureAccountRail({ bridge }: { bridge: ReturnType<typeof bridgeFixture> }) {
  const [model, setModel] = useState('openai-chatgpt/gpt-6.1-sol');
  const [choice, setChoice] = useState<SessionModelAccount>();
  const snapshot = fixtureAccountSnapshot(['openai', 'openai-chatgpt', 'openai-chatgpt', 'gemini'],
    ['openai/gpt-6.1-sol', 'openai-chatgpt/gpt-6.1-sol', 'gemini/gemini-pro', 'openai-chatgpt/gpt-6-astra']);
  ['Work', 'OpenAI', 'Team', 'Studio'].forEach((name, i) => { snapshot.accounts[i].displayName = name; });
  const quotaFixture = new URLSearchParams(location.search).has('quota-status');
  if (quotaFixture) snapshot.health[0].status = 'quota_exhausted';
  if (!choice) snapshot.health[3].status = 'needs_auth';
  snapshot.modelAvailability![1].eligibleAccountIds.push(snapshot.accounts[2].accountId);
  const sessionAccount = async (sessionId: string, input?: SessionAccountRequest) => {
    if (sessionId !== bridge.activeSession?.sessionId) throw new Error('Wrong session');
    if (!input) return { choice };
    if (!input.pinned && input.order.length && (window as any).__holdOrder) {
      await new Promise<void>((resolve, reject) => {
        (window as any).__finishOrder = (ok: boolean) => {
          (window as any).__holdOrder = false;
          (window as any).__finishOrder = undefined;
          if (ok) resolve(); else reject(new Error('Rejected order'));
        };
      });
    }
    const result = resolveSessionAccount(model, snapshot, input);
    setModel(result.model);
    setChoice(result.choice);
    return { choice: result.choice };
  };
  const displayIdentities = async (_provider: string, _scope: string, _revision: number, mode: string) =>
    [{ accountId: snapshot.accounts[1].accountId, identityGeneration: 1, name: 'Ari' },
      ...(mode === 'saved' ? [] : [{ accountId: snapshot.accounts[0].accountId, identityGeneration: 1, email: 'work@example.test' }])];
  const accountLimits = async ({ id }: { id: string }) => id === snapshot.accounts[1].accountId
    ? { shortWindow: { durationMins: 300, usedPercent: 21, resetsAt: null }, week: { usedPercent: 63, resetsAt: null } }
    : quotaFixture || choice ? {} : { status: 'needs_auth' };
  const dailyUsage = async ({ id }: { id: string }) => id === snapshot.accounts[0].accountId
    ? [{ day: new Date().toISOString().slice(0, 10), provider: 'key', input: 2300, output: 100, cacheRead: 500, cacheWrite: 0 }] : [];
  return <nav className="desktop-nav-rail" style={{ width: 44 }}>
    <SidebarModelButton bridge={{ ...bridge, cost: { by_account: [
      { attribution: { provider_id: 'openai', account_id: snapshot.accounts[0].accountId, identity_generation: 1, auth_kind: 'api_key' },
        model: 'gpt', input_tokens: 12, cache_read_input_tokens: 2, cache_creation_input_tokens: 3, output_tokens: 5,
        reasoning_tokens: 2, total_nano_usd: 1000000000, web_search_requests: 0, request_count: 1 },
    ] }, desktop: { ...bridge.desktop, currentModel: model },
      bootstrap: { ...bridge.bootstrap, providerAccountSnapshot: snapshot }, providerAccounts: { sessionAccount, displayIdentities, accountLimits, dailyUsage,
        snapshot: async () => snapshot, command: async (command: { action: string; accountId: string }) => {
          (window as any).__accountAction = [command.action, snapshot.accounts.find(a => a.accountId === command.accountId)?.displayName];
          return snapshot;
        } } } as any}
      onOpenSettings={page => openedSettings.push(page)} />
    <button className="desktop-rail-settings desktop-rail-button">FT</button>
  </nav>;
}

function Fixture() {
  const [voice, setVoice] = useState(audioConfigurationDefaults);
  const [dictationAccount, setDictationAccount] = useState<TestDictationAccount>();
  const [voiceRevision, setVoiceRevision] = useState(0);
  const [realtimeReady, setRealtimeReady] = useState(true);
  const [realtime, setRealtime] = useState<{ requestId?: string; phase: 'failed' | 'listening'; detail: string }>({
    phase: 'failed', detail: 'test connection closed',
  });
  const [sessionId, setSessionId] = useState<string | null>('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  const [draftAdoption, setDraftAdoption] = useState<{ pendingId: string; sessionId: string }>();
  const [draftScope, setDraftScope] = useState<DraftScope>(() => new URLSearchParams(location.search).has('space-drafts') ? { mode: 'chat' } : {});
  const [linkDraft, setLinkDraft] = useState<{ sessionId: string; requestId: string; text: string } | null>(null);
  const [planActive, setPlanActive] = useState(false);
  const [sessionLoading, setSessionLoading] = useState(false);
  const [running, setRunning] = useState(false);
  const [historyItems, setHistoryItems] = useState<import('../../src/renderer/model/runItem').RunItem[]>([]);
  const [suggestionState, setSuggestionState] = useState({ enabled: true, notice: null as string | null });
  const [suggestion, setSuggestion] = useState<{ text: string; turn: number; sessionId: string }>();
  const [backgroundStatuses, setBackgroundStatuses] = useState<Record<string, string | undefined>>({});
  const [cancellingSessions, setCancellingSessions] = useState<Record<string, boolean>>({});
  const [sidebarWidth, setSidebarWidth] = useState(0);
  const [models, setModels] = useState<string[]>(openaiOAuthFixture ? ['openai/gpt-6.1-sol', 'openai/gpt-6-astra'] : ALL_MODELS);
  const [ready, setReady] = useState(true);
  const [connected, setConnected] = useState(true);
  const [theme, setTheme] = useState<'dark' | 'light'>('dark');
  const [fusionDefault, setFusionDefault] = useState(false);
  const [fusionAdmission, setFusionAdmission] = useState({ user: true, project: true, local: false });

  useEffect(() => {
    window.__composerDraftTest = {
      setHistoryItems,
      switchSession: (next, pendingId, scope = {}) => {
        setDraftScope(scope);
        setDraftAdoption(next && pendingId ? { pendingId, sessionId: next } : undefined);
        setSessionId(next);
      },
      storedDraft: id => storedDrafts.get(id),
      offerLinkDraft: setLinkDraft,
      setSessionLoading,
      setFusionDefault,
      setFusionScopeAdmitted: (scope, admitted) => setFusionAdmission((current) => ({ ...current, [scope]: admitted })),
      setSidebarWidth,
      setRunning,
      setSuggestion: (text, turn, sessionId) => setSuggestion({ text, turn, sessionId }),
      setSuggestionState: (enabled, notice) => setSuggestionState({ enabled, notice }),
      suggestionFeedback: () => [...suggestionFeedback],
      suggestionContexts: () => [...suggestionContexts],
      setBackgroundStatus: (session, status) => setBackgroundStatuses((current) => ({ ...current, [session]: status })),
      setCancelling: (session, cancelling) => setCancellingSessions((current) => ({ ...current, [session]: cancelling })),
      cancelCount: () => cancelCount,
      slashCommands: () => [...slashCommands],
      sendPending: () => sendPending,
      lastSentPrompt: () => lastSentPrompt,
      resolveSend: () => resolvePendingSend?.(),
      clearAudioRequests: () => { audioRequests.length = 0; audioOperationTypes.length = 0; audioOwnerEvents.length = 0; },
      audioRequestTypes: () => audioRequests.map((request) => request.type),
      audioOperationTypes: () => [...audioOperationTypes],
      audioCancelCount: () => audioCancelCount,
      audioFinishCount: () => audioFinishCount,
      audioOwnerEvents: () => [...audioOwnerEvents],
      flowPrompts: () => [...flowPrompts],
      finishSpeech: () => settlePendingAudioListen?.({ type: 'transcript', text: 'spoken follow-up', language: 'en-US' }),
      setDictationAccount,
      holdDictation: () => {
        heldDictation = settlePendingAudioListen;
        settlePendingAudioListen = undefined;
      },
      resolveDictation: transcript => {
        heldDictation?.(transcript ? { type: 'transcript', text: 'stale transcript', language: 'en-US' } :
          { type: 'failed_without_resource', error: { kind: 'unavailable', message: 'Cloud audio quota exhausted' } });
        heldDictation = undefined;
      },
      rejectRelease: () => { rejectRelease = true; },
      failQuota: () => settlePendingAudioListen?.({ type: 'failed', error: { kind: 'unavailable', message: 'Cloud audio quota exhausted' } }),
      failSilentListen: () => settlePendingAudioListen?.({ type: 'failed', error: { kind: 'no_speech', message: 'no speech was recognized' } }),
      savedMode: (mode, ready) => {
        setVoice(current => ({ ...current, conversation: { ...current.conversation, mode } }));
        setVoiceRevision(current => current + 1);
        setRealtimeReady(ready);
      },
      holdClose: () => { heldClose = new Promise(resolve => { resumeClose = resolve; }); },
      releaseClose: () => { resumeClose?.(); heldClose = undefined; resumeClose = undefined; },
      realtimeCommands: () => [...realtimeCommands],
      confirmRealtimeStart: () => confirmRealtimeStart?.(),
      setModels: (next) => setModels(next === 'all' ? ALL_MODELS : next),
      modelRefreshCount: () => modelRefreshCount,
      setReady,
      setConnected,
      setTheme,
      openedSettings: () => [...openedSettings],
      permissionChanges: () => [...permissionChanges],
    };
    return () => { delete window.__composerDraftTest; };
  }, []);

  const bridge = bridgeFixture(sessionId, running, sessionId ? backgroundStatuses[sessionId] : undefined, sessionId ? cancellingSessions[sessionId] ?? false : false, models, connected, sessionLoading, planActive, setPlanActive, draftScope);
  // Match useBridge: switching voice settings keeps the session's callbacks.
  // Recreating these on every render would dispose the controller under test.
  const trackedSpeech = useMemo(() => ({
    sendTrackedPrompt: (text: string, _images: unknown, _names: unknown, _files: unknown, options?: { flowLeaseId?: string }) => {
      flowPrompts.push({ text, flowLeaseId: options?.flowLeaseId });
      return { token: { sessionId, clientTurnId: String(flowPrompts.length) }, queued: Promise.resolve() };
    },
    subscribeTrackedSpeech: () => () => {},
    cancelTrackedPrompt: async () => {},
  }), [sessionId]);
  if (flowNowFixture || flowRetryFixture || quotaFixture) {
    Object.assign(bridge.bootstrap.settings, { voice, voiceRevision });
    if (flowNowFixture) Object.assign(bridge.bootstrap.settings, { voiceFlowUseNow: true });
    Object.assign(bridge, trackedSpeech);
  }
  if (flowRetryFixture || quotaFixture) {
    bridge.audioSnapshot.realtimeReadiness = { supported: true, ready: realtimeReady };
    Object.assign(bridge, {
      audioRequest: async (command: NativeAudioCommand) => audioResponse(command),
      audioRealtimeState: { ...realtime, sessionId },
      audioRealtimeCommand: async (command: string, requestId?: string) => {
        if (command === 'start') {
          if (quotaFixture && dictationAccount?.session === 'B') {
            // Keep rendering A's terminal state while B is in preflight.
            confirmRealtimeStart = () => setRealtime({ requestId, phase: 'listening', detail: 'Listening on B' });
          } else {
            setRealtime({ requestId, phase: 'failed', detail: quotaFixture ? 'Cloud audio quota exhausted' : 'test connection closed' });
          }
        }
        if (audioLeases.size) throw new Error('The old Agent microphone is still retained');
        realtimeCommands.push(command);
        if (command === 'stop') await heldClose;
      },
    });
  }
  if (dictationAccount && sessionId) {
    const { session, pinned, generation = 1 } = dictationAccount;
    const config = audioConfigurationDefaults();
    if (quotaFixture && !dictationAccount.trial && !dictationAccount.standard) config.conversation.mode = 'realtime';
    config.recognition.source = dictationAccount.trial === 'speech' ? 'system' : 'provider';
    config.speech.source = dictationAccount.trial === 'speech' ? 'provider' : 'system';
    config.speech.cloud = { binding: 'follow_session', profileId: null, modelId: null };
    config.recognition.cloud = pinned
      ? { binding: 'explicit_profile', profileId: 'account.' + pinned, modelId: null }
      : { binding: 'follow_session', profileId: null, modelId: null };
    Object.assign(bridge.bootstrap.settings, { voice: config });
    Object.assign(bridge.bootstrap, { providerAccountSnapshot: {
      storeScope: 'test', configRevision: 1,
      health: dictationAccount.exhausted ? [{
        accountId: dictationAccount.exhausted, cooldownUntilMs: dictationAccount.cooldownUntilMs, status: 'quota_exhausted', identityGeneration: generation, healthRevision: 1,
      }] : [],
      accounts: ['A', 'B'].map(accountId => ({ accountId, identityGeneration: generation, displayName: 'Studio ' + accountId,
        enabled: true, executionBindingId: 'openai', credentialRef: { storeScope: 'test' } })),
    } });
    bridge.audioSnapshot.sessionContext = { sessionId, profileId: 'openai',
      accountScope: JSON.stringify({ account_id: session, identity_generation: generation, store_scope: 'test' }) };
    bridge.audioSnapshot.capabilities!.supported_operations.push('record');
    bridge.audioSnapshot.providerCapabilities = [{ kind: dictationAccount.trial ?? 'recognition', profileId: config.recognition.cloud.profileId ?? 'openai',
      providerId: 'openai', supported: true, readiness: 'ready', defaultModelId: 'm', modelIds: ['m'] }];
  }
  if (quotaFixture && dictationAccount?.trial) {
    return <Theme.Provider value={tokens(true)}><Voice bridge={bridge as unknown as ComponentProps<typeof Voice>['bridge']} /></Theme.Provider>;
  }
  return (
    <Theme.Provider value={tokens(theme === 'dark')}>
      {/*
        The shell around the composer is what makes composer overlays land or
        get cut: `.desktop-workspace-upper` clips at `overflow: hidden`, and it
        begins where the sidebar ends. Reproduced here so a picker that flies
        out further than that gap fails the way it fails in the app instead of
        merely hanging off an unclipped body.
      */}
      <div style={{ display: 'flex', width: '100vw', height: '100vh', overflow: 'hidden', background: tokens(theme === 'dark').windowBg }}>
        {openaiOAuthFixture && <FixtureAccountRail bridge={bridge} />}
        <aside data-testid="fixture-sidebar" style={{ width: sidebarWidth, flexShrink: 0, background: '#101014' }} />
        <div style={{ position: 'relative', flex: 1, minWidth: 0, minHeight: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column', justifyContent: 'flex-end' }}>
          <BetaComposer
            localAppSession={draftScope.app}
            bridge={{ ...bridge,
              draftAdoption, linkDraft, clearLinkDraft: () => setLinkDraft(null),
              noteDraftStored: (id: string, value: string | null) => {
                if (value === null) storedDrafts.delete(id); else storedDrafts.set(id, value);
              },
              fusionCatalogEvent: { type: 'fusion_catalog', catalog_json: JSON.stringify({
                scopes: (['user', 'project', 'local'] as const).map((scope) => ({ scope, admitted: fusionAdmission[scope], path: `/fixture/${scope}/settings.json`, revision: 'r1',
                  strategies: [{ id: 'shared', name: '代码审查', config: {} }], default_strategy_id: null, globals: {}, diagnostic: null })),
                effective_globals: {}, diagnostics: [], default_strategy: fusionDefault ? { scope: 'project', id: 'shared' } : null,
              }) },
              fusionAdmin: async () => undefined,
              updatePromptSuggestionContext: async (context: Record<string, unknown>) => { suggestionContexts.push(context); },
              promptSuggestionFeedback: async (sessionId: string, uuid: string, action: string) => { suggestionFeedback.push({ sessionId, uuid, action }); },
              conversation: { ...emptyConversation(), items: historyItems, sessionKey: sessionId, suggestionTurn: suggestion?.turn ?? 0,
                creditsExhausted: creditRecoveryFixture,
                promptSuggestionEnabled: suggestionState.enabled, promptSuggestionNotice: suggestionState.notice,
                promptSuggestion: suggestion?.text && suggestion?.sessionId === sessionId ? { type: 'prompt_suggestion', suggestion: suggestion.text, session_id: sessionId, uuid: `suggestion-${suggestion.turn}` } : undefined },
            } as never}
            ready={ready && !sessionLoading}
            onOpenSettings={() => undefined}
            onOpenSettingsPage={(page) => openedSettings.push(page)}
            onSetTheme={() => undefined}
            onOpenProviderSettings={() => undefined}
          />
        </div>
      </div>
    </Theme.Provider>
  );
}

declare global {
  interface Window {
    __composerDraftTest?: {
      setHistoryItems(items: import('../../src/renderer/model/runItem').RunItem[]): void;
      setSuggestion(text: string, turn: number, sessionId: string): void;
      setSuggestionState(enabled: boolean, notice: string | null): void;
      suggestionFeedback(): Array<{ sessionId: string; uuid: string; action: string }>;
      suggestionContexts(): Array<Record<string, unknown>>;
      switchSession(sessionId: string | null, pendingId?: string, scope?: DraftScope): void;
      storedDraft(id: string): string | undefined;
      offerLinkDraft(draft: { sessionId: string; requestId: string; text: string }): void;
      setSessionLoading(loading: boolean): void;
      setFusionDefault(enabled: boolean): void;
      setFusionScopeAdmitted(scope: 'user' | 'project' | 'local', admitted: boolean): void;
      setTheme(theme: 'dark' | 'light'): void;
      openedSettings(): string[];
      permissionChanges(): string[];
      setSidebarWidth(width: number): void;
      setRunning(running: boolean): void;
      setBackgroundStatus(sessionId: string, status: string | undefined): void;
      setCancelling(sessionId: string, cancelling: boolean): void;
      cancelCount(): number;
      slashCommands(): string[];
      sendPending(): boolean;
      lastSentPrompt(): string;
      resolveSend(): void;
      clearAudioRequests(): void;
      audioRequestTypes(): string[];
      audioOperationTypes(): AudioOperationDto['type'][];
      audioCancelCount(): number;
      audioFinishCount(): number;
      audioOwnerEvents(): Array<{ action: string; sessionId?: string; leaseId?: string }>;
      flowPrompts(): typeof flowPrompts;
      finishSpeech(): void;
      setDictationAccount(account: TestDictationAccount): void;
      holdDictation(): void;
      resolveDictation(transcript: boolean): void;
      rejectRelease(): void;
      failQuota(): void;
      failSilentListen(): void;
      savedMode(mode: 'agent' | 'realtime', ready: boolean): void;
      holdClose(): void;
      releaseClose(): void;
      realtimeCommands(): string[];
      confirmRealtimeStart(): void;
      setModels(models: string[] | 'all'): void;
      modelRefreshCount(): number;
      setReady(ready: boolean): void;
      setConnected(connected: boolean): void;
    };
  }
}

createRoot(document.getElementById('root')!).render(<Fixture />);
