import { createRoot } from 'react-dom/client';
import type { ClientEvent } from '@lingxi/bridge-client';
import { App } from '../../src/renderer/App';
import { LANGUAGE_STORAGE_KEY } from '../../src/renderer/i18n/locale';
import type { ConversationSpace, OwnedConversation } from '../../src/shared/conversationSpaces';
import { DESKTOP_BRIDGE_GLOBAL } from '../../src/shared/desktopBridge';
import { fixtureAccountSnapshot } from './provider-accounts-mock';
import '../../src/renderer/global.css';

localStorage.setItem(LANGUAGE_STORAGE_KEY, 'en');

// Exercise the production App, sidebar, navigation hook and composer. Only the host is synthetic.
const projects = { chat: '/fixture/research', code: '/fixture/notes' };
const globalWorkspaces = { chat: '/fixture/global-chat', code: '/fixture/global-code' };
const originals: Record<ConversationSpace, OwnedConversation> = {
  chat: { mode: 'chat', sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', projectPath: projects.chat, projectId: projects.chat },
  code: { mode: 'code', sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', projectPath: projects.code, projectId: projects.code },
};
const selected = { ...originals };
const sessions = Object.values(originals);
const messages = ['First question', 'Checking…', 'First answer', 'Next question', 'Next answer'].map((text, i) => ({
  role: i === 0 || i === 3 ? 'user' as const : 'assistant' as const,
  transcript_uuid: crypto.randomUUID(), blocks: [{ type: 'text' as const, text }],
}));
type Envelope = { sessionId: string; sequence: number; event: ClientEvent };
const listeners = new Set<(event: Envelope) => void>();
function resumed(owner: OwnedConversation, history: typeof messages): Envelope {
  return { sessionId: owner.sessionId, sequence: 1,
    event: { type: 'session_resumed', mode: owner.mode, session_id: owner.sessionId, messages: history } };
}
let active = originals.chat;
let revision = 1;
const result = { handoffs: [] as { source: ConversationSpace; target: ConversationSpace; projectId: string | null }[], sent: 0, errors: [] as string[] };
window.addEventListener('error', event => result.errors.push(event.message));
window.addEventListener('unhandledrejection', event => result.errors.push(String(event.reason)));
Object.assign(window, { handoffFixture: { active: () => active, originals, result } });

function catalog(projectPath: string) {
  return { sessions: sessions.filter(s => s.projectPath === projectPath && !s.handoff).map(s => ({
    uuid: s.sessionId, mode: s.mode, title: s.mode + ' topic', message_count: 4,
    modified_rfc3339: '2026-10-21T00:00:00Z', path: projectPath + '/' + s.sessionId + '.jsonl',
  })) };
}

function snapshot() {
  return structuredClone({
    revision, activeSession: active,
    settings: { version: 1, projects: Object.values(projects), activeProject: active.projectId, activeSession: active,
      pinnedSessions: [], archivedSessions: [], theme: 'light' },
    workspace: { path: active.projectPath, trusted: true }, connection: { status: 'connected' },
    conversationSpaces: {
      activeMode: active.mode, globalWorkspaces, projects: { [projects.chat]: ['chat'], [projects.code]: ['code'] },
      sessions, drafts: sessions.filter(s => s.handoff),
      navigation: {
        chat: { projectId: selected.chat.projectId, session: selected.chat },
        code: { projectId: selected.code.projectId, session: selected.code },
      },
    },
    runtimes: sessions.map(ref => ({ ...ref, connection: { status: 'connected' }, turnActive: false,
      pendingInteractions: 0, pendingAskUserQuestions: 0 })),
    projectCatalogs: Object.fromEntries([...Object.values(projects), ...Object.values(globalWorkspaces)].map(path => [path, catalog(path)])),
    providerAccountSnapshot: fixtureAccountSnapshot(['openai']), diagnostics: [],
  });
}

function select(owner: OwnedConversation) {
  selected[owner.mode] = active = owner;
  revision++;
  return snapshot();
}

(window as any)[DESKTOP_BRIDGE_GLOBAL] = {
  platform: 'darwin', isElectron: true,
  onEvent: (listener: (event: Envelope) => void) => {
    listeners.add(listener);
    listener(resumed(originals.chat, messages));
    return () => listeners.delete(listener);
  },
  onConnectionStateChanged: () => () => {},
  onPermission: () => () => {}, onComputerAccess: () => () => {},
  bootstrap: async () => snapshot(), settings: async () => snapshot().settings,
  command: async () => {}, sendPrompt: async () => { result.sent++; },
  listProjectSessions: async (projectPath: string) => ({ projectPath, ...catalog(projectPath) }),
  switchConversationSpace: async (mode: ConversationSpace) => select(selected[mode]),
  branchSession: async (sourceId: string, uuid: string) => {
    if (sourceId !== originals.chat.sessionId || uuid !== messages[2]!.transcript_uuid) throw new Error('Wrong branch point');
    const branch = { ...originals.chat, sessionId: crypto.randomUUID() };
    sessions.push(branch);
    for (const listener of listeners) listener(resumed(branch, messages.slice(0, 3)));
    return select(branch);
  },
  openSession: async (path: string, id: string, _selection?: unknown, linkedMode?: ConversationSpace) => {
    const owner = sessions.find(s => s.sessionId === id && s.projectPath === path && s.mode === (linkedMode ?? active.mode));
    if (!owner) throw new Error('Unknown conversation');
    return select(owner);
  },
  prepareSessionHandoff: async (
    sourceId: string, target: ConversationSpace, requestId: string, retry = false, projectId: string | null = null,
  ) => {
    if (retry || active.sessionId !== sourceId || active.mode === target || (projectId !== null && projects[target] !== projectId)) {
      throw new Error('Invalid handoff');
    }
    result.handoffs.push({ source: active.mode, target, projectId });
    const draft: OwnedConversation = {
      sessionId: crypto.randomUUID(), mode: target, projectId, projectPath: projectId ?? globalWorkspaces[target],
      handoff: { requestId, sourceMode: active.mode, sourceProjectPath: active.projectPath, sourceSessionId: sourceId, cutoff: '4' },
    };
    sessions.push(draft);
    return { snapshot: select(draft), summary: 'Summary for ' + target, requestId };
  },
};
createRoot(document.getElementById('root')!).render(<App />);
