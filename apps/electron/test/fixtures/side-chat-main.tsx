import { fixtureConversationSpaces } from './conversation-spaces-mock';
import { fixtureAccountSnapshot } from './provider-accounts-mock';
import { createRoot } from 'react-dom/client';
import { App } from '../../src/renderer/App';
import { audioConfigurationDefaults } from '../../src/shared/generatedAudioConfiguration';
import { defaultNativeAudioSnapshot } from '../../src/shared/nativeAudio';
import type { VoiceOverlayAction, VoiceOverlayView } from '../../src/shared/voiceOverlay';
import '../../src/renderer/global.css';
const projectPath = '/fixture/LingXi';
const activeSession = { mode: 'code' as const, projectId: projectPath, projectPath, sessionId: 'parent' };
const connectionCallbacks = new Set<(envelope: any) => void>();
const shownCallbacks = new Set<(snapshot: unknown) => void>();
let foregroundActive = false;
const records = new Map<string, string[]>();
const planning = new Set<string>();
const restoredId = new URLSearchParams(location.search).get('restored');
if (restoredId) records.set(restoredId, [
  JSON.stringify({ type: 'message_complete', message: { role: 'user', blocks: [{ type: 'text', text: 'Recovered child prompt' }] } }),
  JSON.stringify({ type: 'text_delta', text: 'Recovered child reply' }),
  JSON.stringify({ type: 'turn_ended', outcome: { type: 'completed' } }),
]);
if (restoredId && new URLSearchParams(location.search).has('long')) {
  const events = records.get(restoredId)!;
  for (let i = 0; i < 35; i++) {
    events.push(JSON.stringify({ type: 'message_complete', message: { role: 'user', blocks: [{ type: 'text', text: 'Question ' + i }] } }),
      JSON.stringify({ type: 'text_delta', text: 'Answer ' + i }),
      JSON.stringify({ type: 'turn_ended', outcome: { type: 'end_turn' } }));
  }
  events.push(JSON.stringify({ type: 'compaction_status', phase: 'preparing' }),
    JSON.stringify({ type: 'turn_ended', outcome: { type: 'cancelled' } }));
}
const callbacks = new Set<(envelope: any) => void>();
const parentQueue = new Map<number, string>();
const incorporated = new Set<(receipt: { sessionId: string; turnId: number }) => void>();
const state = { creationInputs: [] as (string | undefined)[], parentPrompts: [] as string[], sequence: 0, creates: 0, submits: 0, promptSubmits: 0, commands: [] as {sideId: string; type: string}[], holdNextTurn: false, busyOnce: false, rejectNext: false, delayAck: false, failCleanup: false };
const emit = (event: any) => {
  if (event.type === 'turn_started') {
    foregroundActive = true;
    parentQueue.delete(event.turn_id);
  }
  if (event.type === 'turn_ended') foregroundActive = false;
  const envelope = { sessionId: 'parent', sequence: ++state.sequence, event };
  callbacks.forEach(callback => callback(envelope));
};
const models = { type: 'model_list', models: ['openai/gpt-6.1-sol', 'openai/gpt-6-sol'], current: 'openai/gpt-6.1-sol' };
const controls = { type: 'conversation_controls_changed', controls: { qualified_model: 'openai/gpt-6.1-sol', permission: { requested: 'default', effective: 'default', options: [] }, reasoning: { requested: { type: 'level', id: 'xhigh' }, effective: { type: 'level', id: 'xhigh' }, spec: { options: [{ selection: { type: 'level', id: 'high' }, persistable: true }, { selection: { type: 'level', id: 'xhigh' }, persistable: true }], provider_default: { type: 'level', id: 'high' }, forced_reasoning: false, editable: true } } } };
const inner = (side_id: string, event: any) => { records.get(side_id)?.push(JSON.stringify(event)); emit({ type: 'side_chat_event', side_id, event_json: JSON.stringify(event) }); };
const connection = (status: string) => connectionCallbacks.forEach(callback => callback({ sessionId: 'parent', event: { status } }));
const refresh = (turnActive: boolean) => {
  snapshot.revision++;
  snapshot.runtimes[0]!.turnActive = turnActive;
  shownCallbacks.forEach(callback => callback(structuredClone(snapshot)));
};
(window as any).sideFixture = { state, emit, inner, parentQueue, refresh, reconnect: () => connection('connected'),
  incorporate: (turnId: number) => {
    parentQueue.delete(turnId);
    incorporated.forEach(callback => callback({ sessionId: 'parent', turnId }));
  },
  disconnect: () => { parentQueue.clear(); connection('disconnected'); } };
const snapshot = {
  revision: 1,
  conversationSpaces: fixtureConversationSpaces({ mode: 'code', projects: [projectPath], selectedProject: projectPath, activeSession }),
  settings: { version: 1, projects: [projectPath], activeProject: projectPath, activeSession, pinnedSessions: [], archivedSessions: [], theme: new URLSearchParams(location.search).get('theme') ?? 'light' },
  activeSession, workspace: { path: projectPath, trusted: true }, connection: { status: 'connected' },
  runtimes: [{ ...activeSession, connection: { status: 'connected' }, turnActive: true, pendingInteractions: 0, pendingAskUserQuestions: 0 }],
  projectCatalogs: { [projectPath]: { sessions: [] } }, providerAccountSnapshot: fixtureAccountSnapshot(['openai'], models.models), diagnostics: [], versions: { app: '0.1.0', electron: '43.1.1' },
};
// Seed the first turn after the bridge has subscribed and applied bootstrap.
// A fixed delay after createRoot can expire before the first React effect.
let initialTurnScheduled = false;
(window as any).lingxi = {
  platform: 'darwin', isElectron: true,
  onEvent: (callback: any) => { callbacks.add(callback); return () => callbacks.delete(callback); }, onConnectionStateChanged: (callback: any) => { connectionCallbacks.add(callback); return () => connectionCallbacks.delete(callback); }, onPermission: () => () => {}, onComputerAccess: () => () => {},
  bootstrap: async () => {
    if (!initialTurnScheduled && callbacks.size) {
      initialTurnScheduled = true;
      setTimeout(() => {
        emit({ type: 'session_started', session_id: 'parent' });
        emit(models);
        emit({ type: 'turn_started', turn_id: 1 });
        emit({ type: 'text_delta', text: 'The main task is running. This timeline must stay independent of Side Chat.' });
      }, 0);
    }
    return snapshot;
  },
  onPromptIncorporated: (callback: any) => { incorporated.add(callback); return () => incorporated.delete(callback); },
  onConversationShown: (callback: (snapshot: unknown) => void) => { shownCallbacks.add(callback); return () => shownCallbacks.delete(callback); },
  sendPrompt: async (_session: string, text: string, _images: unknown, turnId: number) => {
    state.parentPrompts.push(text);
    parentQueue.set(turnId, text);
  },
  withdrawPendingPrompt: async (session: string, turnId: number) => session === 'parent' && parentQueue.delete(turnId)
    ? { foregroundActive } : null,
  listProjectSessions: async () => ({ projectPath, sessions: [] }),
  command: async (_session: string, command: any) => {
    if (command.type === 'side_chat_create') {
      state.creates++;
      state.creationInputs.push(command.initial_input);
      if (state.rejectNext) { state.rejectNext = false; emit({ type: 'side_chat_error', request_id: command.request_id, message: 'Creation refused' }); return; }
      const id = `side-${state.creates}`;
      setTimeout(() => {
        emit({ type: 'side_chat_created', request_id: command.request_id, side_id: id });
        records.set(id, []);
        if (command.initial_input) records.get(id)!.push(JSON.stringify({ type: 'message_complete', message: { role: 'user', blocks: [{ type: 'text', text: command.initial_input }] } }));
        if (command.initial_input) {
          inner(id, { type: 'turn_started', turn_id: 1 });
          inner(id, { type: 'text_delta', text: 'A Side Chat keeps the parent context while its conversation stays independent.\n\nYou can ask questions here, approve tools, and keep the main task running.' });
          inner(id, { type: 'turn_ended', turn_id: 1, outcome: { type: 'completed' } });
        }
      }, state.delayAck ? 400 : 0);
    }
    if (command.type === 'side_chat_submit') {
      state.submits++;
      const input = JSON.parse(command.command_json);
      state.commands.push({ sideId: command.side_id, type: input.type });
      if (input.type === 'send_prompt' && state.busyOnce) {
        state.busyOnce = false;
        emit({ type: 'side_chat_error', request_id: command.request_id, side_id: command.side_id, message: 'side chat is busy' });
        return;
      }
      if (input.type === 'send_prompt') state.promptSubmits++;
      const hold = input.type === 'send_prompt' && state.holdNextTurn;
      if (hold) state.holdNextTurn = false;
      if (state.rejectNext || input.raw?.startsWith('/side')) { state.rejectNext = false; emit({ type: 'side_chat_error', request_id: command.request_id, side_id: command.side_id, message: 'This command is not allowed in Side Chat' }); return; }
      setTimeout(() => {
        emit({ type: 'side_chat_submitted', request_id: command.request_id, side_id: command.side_id });
        if (input.type === 'run_slash_command' && input.raw.startsWith('/review-doc ')) {
          inner(command.side_id, { type: 'turn_started', turn_id: input.turn_id });
          inner(command.side_id, { type: 'text_delta', text: 'Skill completed.' });
          inner(command.side_id, { type: 'turn_ended', turn_id: input.turn_id, outcome: { type: 'completed' } });
        }
        if (input.type === 'list_models') inner(command.side_id, models);
        if (input.type === 'set_model') {
          controls.controls.qualified_model = input.model;
          inner(command.side_id, { type: 'model_changed', model: input.model });
        }
        if (input.type === 'set_permission_mode') {
          controls.controls.permission = { requested: input.mode, effective: input.mode, options: [] };
          inner(command.side_id, { type: 'permission_mode_changed', mode: input.mode });
        }
        if (input.type === 'set_plan_mode') {
          if (input.enabled) planning.add(command.side_id);
          else planning.delete(command.side_id);
        }
        if (['get_conversation_controls', 'set_model', 'set_plan_mode'].includes(input.type)) {
          inner(command.side_id, { ...controls, controls: { ...controls.controls, plan_active: planning.has(command.side_id) } });
        }
        if (input.type === 'refresh_listings') inner(command.side_id, { type: 'slash_command_catalog', commands: [{ name: 'review-doc', source: 'project', description: 'Review' }, { name: 'help', source: 'builtin', description: 'Help' }] });
        if (input.type === 'cancel') inner(command.side_id, { type: 'turn_ended', turn_id: 1, outcome: { type: 'completed' } });
        if (input.type === 'send_prompt') {
          records.get(command.side_id)?.push(JSON.stringify({ type: 'message_complete', message: { role: 'user', blocks: [{ type: 'text', text: input.text }] } }));
          inner(command.side_id, { type: 'turn_started', turn_id: 2 });
          inner(command.side_id, { type: 'text_delta', text: 'This reply belongs only to the Side Chat.' });
          if (!hold) inner(command.side_id, { type: 'turn_ended', turn_id: 2, outcome: { type: 'completed' } });
        }
      }, state.delayAck ? 400 : 0);
    }
    if (command.type === 'side_chat_list') emit({ type: 'side_chat_list', side_ids: [...records.keys()] });
    if (command.type === 'side_chat_get') emit({ type: 'side_chat_snapshot', side_id: command.side_id, events_json: records.get(command.side_id) ?? [] });
    if (command.type === 'side_chat_end') emit(state.failCleanup ? { type: 'side_chat_error', side_id: command.side_id, message: 'Cleanup is still pending' } : { type: 'side_chat_ended', side_id: command.side_id });
  },
};
if (new URLSearchParams(location.search).has('offline-flow')) {
  const voice = audioConfigurationDefaults();
  const single = new URLSearchParams(location.search).has('single');
  voice.language = 'zh-CN';
  voice.recognition.source = single ? 'system' : 'offline';
  voice.recognition.offlineModelId = 'sherpa.zipformer-zh-14m-mobile';
  voice.conversation.mode = 'agent';
  Object.assign(snapshot.settings, { voice, voiceRevision: 4 });
  const audio = defaultNativeAudioSnapshot();
  audio.permissions.microphone = 'granted';
  audio.permissions.speech = 'authorized';
  audio.recognizerAvailable = true;
  audio.models = [{ modelId: voice.recognition.offlineModelId, state: { type: 'ready' } }];
  audio.voices = [{ id: 'system:fixture', label: 'Fixture', languageTag: 'zh-CN', source: 'system', familyId: 'fixture', isDefault: true }];
  audio.capabilities!.supported_operations = ['listen', 'speak'];
  const listeners = new Set<(event: unknown) => void>();
  let release: (() => void) | undefined;
  const mic = {
    listens: 0, speaks: 0, releases: 0, agentCancels: 0, flowStreamID: '', delayRetain: false,
    overlay: null as VoiceOverlayView | null,
    press: undefined as ((action: VoiceOverlayAction) => void) | undefined,
    retained: undefined as (() => void) | undefined,
    say(text: string, sequence: number, isFinal: boolean) {
      listeners.forEach(listener => listener({ type: 'recognition_state', snapshot: audio,
        progress: { owner: { kind: 'ui', id: 'fixture' }, text, sequence, isFinal, flowStreamID: mic.flowStreamID } }));
    },
    switchChat() {
      const other = { ...activeSession, sessionId: 'other' };
      const next = {
        ...snapshot, revision: ++snapshot.revision, activeSession: other, settings: { ...snapshot.settings, activeSession: other },
        conversationSpaces: fixtureConversationSpaces({ mode: 'code', projects: [projectPath], selectedProject: projectPath,
          activeSession: other, sessions: [activeSession, other] }),
        runtimes: [...snapshot.runtimes, { ...snapshot.runtimes[0], ...other, turnActive: false }],
      };
      shownCallbacks.forEach(callback => callback(structuredClone(next)));
    },
  };
  (window as any).sideFixture.mic = mic;
  (window as any).lingxi.voiceOverlay = {
    update(view: VoiceOverlayView | null) { mic.overlay = view; },
    onAction(press: (action: VoiceOverlayAction) => void) {
      mic.press = press;
      return () => { mic.press = undefined; };
    },
  };
  (window as any).lingxi.cancel = async () => { mic.agentCancels++; };
  (window as any).lingxi.audio = {
    request: async () => ({ type: 'snapshot', snapshot: audio }),
    onRealtimeState: () => () => {},
    onEvent: (cb: any) => { listeners.add(cb); return () => listeners.delete(cb); },
    retainFlow: async (_session: string, _lease: string, retain: boolean) => {
      if (!retain) mic.releases++;
      else if (mic.delayRetain) await new Promise<void>(resolve => { mic.retained = resolve; });
    },
    cancel: async () => release?.(),
    finishListen: async () => release?.(),
    execute: async (op: any, revision: number, _override: unknown, lease: any) => {
      if (op.type === 'speak') {
        mic.speaks++;
        await new Promise<void>(resolve => { release = resolve; });
        return { snapshot: audio, result: { type: 'playback_completed', duration_ms: 100 } };
      }
      if (op.type !== 'listen' || !lease?.sessionId || !!lease.flowStreamID === single || revision !== 4) throw new Error('Unexpected Flow operation');
      mic.listens++;
      if (single) return { snapshot: audio, result: { type: 'transcript', text: '单轮录音' } };
      mic.flowStreamID = lease.flowStreamID;
      await new Promise<void>(resolve => { release = resolve; });
      // A finish racing cancellation may still deliver a successful aggregate.
      return { snapshot: audio, result: { type: 'transcript', text: '第一句' } };
    },
  };
}
createRoot(document.getElementById('root')!).render(<App />);
