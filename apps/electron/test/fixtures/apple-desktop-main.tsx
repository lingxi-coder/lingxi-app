import { fixtureConversationSpaces } from './conversation-spaces-mock';
import { fixtureAccountSnapshot } from './provider-accounts-mock';
import { createRoot } from 'react-dom/client';
import '../../src/renderer/global.css';
import '../../../../packages/chat-ui/session-thumbnail.css';
import { App } from '../../src/renderer/App';

// Real renderer, entirely synthetic bridge. No preload, credentials, or engine.
const projectPath = '/fixture/LingXi-Next';
const theme = new URLSearchParams(location.search).get('theme') === 'dark' ? 'dark' : 'light';
const projects = [projectPath, '/fixture/Design-System'];
const activeSession = { mode: 'code', projectId: projectPath, projectPath, sessionId: 'draft' };
const sessions = ['Refine desktop experience', 'Review workspace changes', 'Improve session navigation'].map((title, index) => ({
  uuid: `session-${index}`, title, message_count: 4, modified_rfc3339: '2026-09-15T12:00:00Z', mode: 'code', path: '',
}));
const snapshot = {
  revision: 1,
  conversationSpaces: fixtureConversationSpaces({
    mode: 'code', projects, selectedProject: projectPath, activeSession,
    sessions: sessions.map(({ uuid }) => ({ projectPath, sessionId: uuid })),
  }),
  settings: { version: 1, projects, activeProject: projectPath, activeSession, pinnedSessions: [{ projectPath, sessionId: 'session-0' }], archivedSessions: [], theme },
  activeSession, workspace: { path: projectPath, trusted: true }, connection: { status: 'connected' },
  runtimes: [{ ...activeSession, connection: { status: 'connected' }, turnActive: false, pendingInteractions: 0, pendingAskUserQuestions: 0 }],
  projectCatalogs: { [projectPath]: { sessions }, '/fixture/Design-System': { sessions: [] } },
  providerAccountSnapshot: fixtureAccountSnapshot(['openai']), diagnostics: [], versions: { app: '0.1.0', electron: '43.1.1' },
};
(window as any).lingxi = {
  platform: 'darwin', isElectron: true,
  onApplicationMenu: (listener: (action: string) => void) => {
    (window as any).applicationMenuAction = listener;
    return () => { delete (window as any).applicationMenuAction; };
  },
  onEvent: () => () => {}, onConnectionStateChanged: () => () => {},
  onPermission: () => () => {}, onComputerAccess: () => () => {},
  bootstrap: async () => snapshot, command: async () => {},
  scheduled: {
    scopes: async () => [{ id: 'global', label: 'No project' }],
    context: async () => ({ models: [], currentModel: '', sessions: [] }),
    manage: async () => [],
  },
  prepareSessionMetadata: async (_project: string, id: string, selection: { scope: string; transcriptPath: string }) =>
    ({ ...selection, sourceToken: `fixture-${id}` }),
  releaseSessionMetadata: async () => {},
  preflightSessionArchive: async () => [],
  listProjectSessions: async (path: string) => ({ projectPath: path, sessions: path === projectPath ? sessions : [] }),
};
createRoot(document.getElementById('root')!).render(<App />);
