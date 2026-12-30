import { createRoot } from 'react-dom/client';
import { App } from '../../src/renderer/App';
import { LANGUAGE_STORAGE_KEY } from '../../src/renderer/i18n/locale';
import type { ComposerDraftContent } from '../../src/shared/composerDraft';
import type { ConversationSpace, OwnedConversation } from '../../src/shared/conversationSpaces';
import { DESKTOP_BRIDGE_GLOBAL } from '../../src/shared/desktopBridge';
import { fixtureAccountSnapshot } from './provider-accounts-mock';
import '../../src/renderer/global.css';

localStorage.setItem(LANGUAGE_STORAGE_KEY, 'en');

// The backend and its single existing transcript are synthetic. Unsent owners,
// selection, handoff backlinks and content all come back from the real store.
const store = (window as any).fixtureDrafts;
const initial = await store.index();
let failFirstRead = initial.failFirstRead;
const globalWorkspaces = { chat: '/fixture/global-chat', code: '/fixture/global-code' };
const chat: OwnedConversation = {
  mode: 'chat', sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', projectId: null, projectPath: globalWorkspaces.chat,
};
const drafts: OwnedConversation[] = [...initial.drafts];
if (!drafts.length) drafts.push({
  mode: 'code', sessionId: crypto.randomUUID(), projectId: '/fixture/project', projectPath: '/fixture/project',
});
const selected = { chat, code: drafts.find(owner => owner.sessionId === initial.selected) ?? drafts[0] };
let active = chat;
let revision = 1;
let account = { busy: false, user: { uid: initial.uid } };
const listeners = new Set<(state: typeof account) => void>();
async function accountChanged() {
  const next = await store.index();
  account = { busy: false, user: { uid: next.uid } };
  drafts.splice(0, drafts.length, ...next.drafts);
  selected.code = drafts.find(owner => owner.sessionId === next.selected) ?? drafts[0];
  revision++;
  for (const listener of listeners) listener(account);
}
const result = { sent: [] as { sessionId: string; text: string }[], errors: [] as string[] };
let acknowledge: (() => void) | undefined;
let delayed: Promise<void> | undefined;
function deferSend() {
  delayed = new Promise<void>(resolve => { acknowledge = resolve; });
}
window.addEventListener('error', event => result.errors.push(event.message));
window.addEventListener('unhandledrejection', event => result.errors.push(String(event.reason)));
Object.assign(window, { restartFixture: { active: () => active, result, accountChanged, deferSend, accept: () => acknowledge?.() } });

function catalog(projectPath: string) {
  return { sessions: projectPath === chat.projectPath ? [{
    uuid: chat.sessionId, mode: chat.mode, title: 'Existing Chat', message_count: 4,
    modified_rfc3339: '2026-10-21T00:00:00Z', path: projectPath + '/' + chat.sessionId + '.jsonl',
  }] : [] };
}

async function snapshot() {
  const { composer } = await store.index();
  return structuredClone({
    revision, activeSession: active,
    settings: { version: 1, projects: ['/fixture/project'], activeProject: active.projectId, activeSession: active,
      pinnedSessions: [], archivedSessions: [], theme: 'light' },
    workspace: { path: active.projectPath, trusted: true }, connection: { status: 'connected' },
    conversationSpaces: {
      activeMode: active.mode, globalWorkspaces, projects: { '/fixture/project': ['code'] },
      sessions: [chat, ...drafts], drafts, composer,
      navigation: {
        chat: { projectId: chat.projectId, session: chat },
        code: { projectId: selected.code.projectId, session: selected.code },
      },
    },
    runtimes: [chat, ...drafts].map(owner => ({ ...owner, connection: { status: 'connected' }, turnActive: false,
      pendingInteractions: 0, pendingAskUserQuestions: 0 })),
    projectCatalogs: Object.fromEntries(['/fixture/project', ...Object.values(globalWorkspaces)].map(path => [path, catalog(path)])),
    providerAccountSnapshot: fixtureAccountSnapshot(['openai']), diagnostics: [],
  });
}

async function select(owner: OwnedConversation) {
  if (owner.mode === 'code') await store.select(owner.sessionId);
  selected[owner.mode] = active = owner;
  revision++;
  return snapshot();
}

(window as any)[DESKTOP_BRIDGE_GLOBAL] = {
  platform: 'darwin', isElectron: true,
  onEvent: () => () => {}, onConnectionStateChanged: () => () => {},
  onPermission: () => () => {}, onComputerAccess: () => () => {},
  bootstrap: snapshot, settings: async () => (await snapshot()).settings,
  account: {
    request: async () => account,
    onChanged: (listener: (state: typeof account) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
  },
  command: async () => {},
  sendPrompt: async (sessionId: string, text: string) => {
    result.sent.push({ sessionId, text });
    await delayed;
  },
  readComposerDraft: async (scope: string, id: string) => {
    if (failFirstRead) {
      failFirstRead = false;
      throw new Error('Transient read failure');
    }
    return store.read(scope, id);
  },
  saveComposerDraft: async (scope: string, id: string, content: ComposerDraftContent | null) => {
    const owner = [chat, ...drafts].find(entry => entry.sessionId === id);
    if (!owner) throw new Error('Unknown draft owner');
    await store.save(scope, owner, content);
  },
  listProjectSessions: async (projectPath: string) => ({ projectPath, ...catalog(projectPath) }),
  switchConversationSpace: (mode: ConversationSpace) => select(selected[mode]),
  openSession: async (path: string, id: string, _selection?: unknown, linkedMode?: ConversationSpace) => {
    const owner = [chat, ...drafts].find(s => s.sessionId === id && s.projectPath === path && s.mode === (linkedMode ?? active.mode));
    if (!owner) throw new Error('Unknown conversation');
    return select(owner);
  },
  prepareSessionHandoff: async (sourceId: string, target: ConversationSpace, requestId: string) => {
    if (sourceId !== chat.sessionId || target !== 'code') throw new Error('Unexpected handoff');
    const draft: OwnedConversation = {
      sessionId: crypto.randomUUID(), mode: target, projectId: null, projectPath: globalWorkspaces.code,
      handoff: { requestId, sourceMode: 'chat', sourceProjectPath: chat.projectPath, sourceSessionId: sourceId, cutoff: '4' },
    };
    drafts.push(draft);
    // The host persists a generated summary before publishing the new owner.
    const summary = 'Handoff summary';
    await store.save(initial.composer.scope, draft, { parts: [{ kind: 'text', text: summary }], images: [] });
    return { snapshot: await select(draft), summary, requestId };
  },
};

createRoot(document.getElementById('root')!).render(<App />);
