import { defaultNativeAudioSnapshot } from '../../src/shared/nativeAudio';
import { DESKTOP_BRIDGE_GLOBAL } from '../../src/shared/desktopBridge';
import { BOT_MANAGED_SETTINGS_ERROR, BOT_REPLY_THRESHOLDS_DEFAULT, type BotTaskUi, type BotUi } from '../../src/shared/bots';
import type { BotMarketRequest } from '../../src/shared/botMarket';
import { setLanguagePreference } from '../../src/renderer/i18n/useI18n';
import { createRoot } from 'react-dom/client';
import { App } from '../../src/renderer/App';
import { fixtureAccountSnapshot } from './provider-accounts-mock';
import { fixtureConversationSpaces } from './conversation-spaces-mock';
import { computerHost, computerSettingsFixture } from './computer-settings-host';
import type { DesktopCommand, DesktopView } from '../../src/shared/botDesktop';
import '../../src/renderer/global.css';

// The whole window with two Bots on a stand-in host, to drive the Bots mode of the sidebar in a real renderer.
//   ?saved=bots   the settings file says the window was last in Bots mode
//   ?bots=off     Bots cannot be used on this computer
const params = new URLSearchParams(location.search);
const botsOn = params.get('bots') !== 'off';
const projectPath = '/fixture/Project';
const botPath = (botId: string) => `/fixture/bots/${botId}/workspace`;
const MINUTE = 60_000;
const now = Date.now();

const chat = (uuid: string, title: string, minutesAgo: number) => ({
  uuid, title, modified_rfc3339: new Date(now - minutesAgo * MINUTE).toISOString(), message_count: 3, mode: 'code', path: `/fixture/transcripts/${uuid}.jsonl`,
});
const botDefaults = {
  workspaces: [],
  sandbox: { enabled: true, allowedDomains: [] },
  scope: { localApps: [], datasets: [] },
  autoReply: { policy: '', keywords: [], cooldownSec: 0, thresholds: BOT_REPLY_THRESHOLDS_DEFAULT, approval: 'never' },
} satisfies Pick<BotUi, 'workspaces' | 'sandbox' | 'scope' | 'autoReply'>;
const bots: BotUi[] = [
  { ...botDefaults, botId: 'alpha', name: 'Alpha', description: 'Writes things down', createdAt: now - 900 * MINUTE, updatedAt: now, revision: 1, lastActivityAt: now - 30 * MINUTE },
  { ...botDefaults, botId: 'beta', name: 'Beta', description: 'Reviews changes', createdAt: now - 800 * MINUTE, updatedAt: now, revision: 1, lastActivityAt: now - 3 * MINUTE },
];
const chats: Record<string, ReturnType<typeof chat>[]> = {
  alpha: [chat('a-1', 'Plan the launch', 30), chat('a-2', 'Weekly notes', 60), chat('a-3', 'Draft the post', 90), chat('a-4', 'Fix the intro', 120), chat('a-5', 'Release checklist', 150), chat('a-6', 'Old ideas', 600), chat('a-7', 'Oldest thing', 700)],
  beta: [chat('b-1', 'Review the diff', 3)],
};

const completedTasks = Array.from({ length: 16 }, (_, index): BotTaskUi => ({
  taskId: `task-${index}`, direction: 'received', peer: { botId: 'beta', name: 'Beta' },
  state: 'completed', summary: 'Review the weekly notes', artifacts: [],
  createdAt: now, updatedAt: now, deadlineAt: now,
  receiver: { botId: 'alpha', sessionId: `task-session-${index}` }, turns: 1,
}));

const calls: unknown[][] = [];
let exportAttempt = 0;
(window as any).fixtureCalls = calls;
const settings: any = {
  version: 1, projects: [projectPath], activeProject: projectPath, activeSession: { projectPath, sessionId: 'project-session' },
  pinnedSessions: [], archivedSessions: [], theme: params.get('theme') === 'light' ? 'light' : 'dark',
  ...(params.get('saved') === 'bots' ? { sidebar: { organization: 'project', chatSort: 'updated', manualSessionOrder: {}, mode: 'bots' } } : {}),
};
let activeSession: { projectPath: string; sessionId: string; mode: 'code'; projectId: string | null } = { projectPath, sessionId: 'project-session', mode: 'code', projectId: projectPath };
const botRuntimes: Array<{ sessionId: string; projectPath: string; botId: string }> = [];
let revision = 1;
let fresh = 0;

const runtime = (session: { projectPath: string; sessionId: string }, botId?: string) => ({
  ...session, ...(botId ? { botId } : {}), connection: { status: 'connected' }, turnActive: false, pendingInteractions: 0, pendingAskUserQuestions: 0,
});

const audioSnapshot = { ...defaultNativeAudioSnapshot(), localeTag: 'en-US',
  voices: [{ source: 'system', id: 'system:fixture', familyId: 'system', label: 'Fixture', languageTag: 'en' }] };
let finishPreview: (() => void) | undefined;
const allowedBots = new Set<string>();
let deviceRevision = 0;
let computerEnabled = true;
const deviceWatchers = new Set<() => void>();
const currentDevices = (bot: string): DesktopView => ({
  targets: [{ id: 'local', name: '', allowed: allowedBots.has(bot), status: computerEnabled ? 'ready' : 'disabled' }],
  remote: 'off', revision: deviceRevision,
});
function publishDevices() {
  ++deviceRevision;
  for (const emit of deviceWatchers) emit();
}
computerHost.computerSettings.onChanged(snapshot => {
  computerEnabled = snapshot.enabled;
  if (!computerEnabled) allowedBots.clear();
  publishDevices();
});
Object.assign(window, { computerSettingsFixture });
(window as any)[DESKTOP_BRIDGE_GLOBAL] = {
  ...computerHost,
  openSystemSettings: async (pane: string) => { calls.push(['systemSettings', pane]); },
  audio: {
    request: async ({ type }: { type: string }) => {
      if (type !== 'get_snapshot') throw new Error('No permissions or devices in this fixture');
      return { type: 'snapshot', snapshot: audioSnapshot };
    },
    onRealtimeState: () => () => {}, onEvent: () => () => {},
    execute: async (operation: { type: string }, _: unknown, configuration: { rate: number }, owner: string) => {
      if (operation.type !== 'speak' || owner !== 'settings') throw new Error('Unexpected operation');
      calls.push(['sample', configuration.rate]);
      return new Promise(resolve => { finishPreview = () => resolve({ result: { type: 'owner_ended' }, snapshot: audioSnapshot }); });
    },
    cancel: async (owner: string) => { if (owner === 'settings') finishPreview?.(); },
  },
  platform: 'darwin', isElectron: true,
  onApplicationMenu: (listener: (action: string) => void) => {
    (window as any).applicationMenuAction = listener;
    return () => { delete (window as any).applicationMenuAction; };
  },
  onEvent: () => () => {}, onConnectionStateChanged: () => () => {}, onPermission: () => () => {}, onComputerAccess: () => () => {},
  command: async () => {}, listProjectSessions: async () => ({ projectPath, sessions: [] }),
  bootstrap: async () => ({
    revision: ++revision, settings: structuredClone(settings), activeSession, workspace: { path: projectPath, trusted: true }, connection: { status: 'connected' },
    conversationSpaces: fixtureConversationSpaces({ mode: 'code', projects: [projectPath], selectedProject: projectPath, activeSession: activeSession.projectId === null ? undefined : activeSession }),
    runtimes: [runtime({ projectPath, sessionId: 'project-session' }), ...botRuntimes.map((entry) => runtime(entry, entry.botId))],
    projectCatalogs: { [projectPath]: { sessions: [] } }, diagnostics: [], providerAccountSnapshot: fixtureAccountSnapshot(['openai']),
  }),
  openSession: async (path: string, sessionId: string) => {
    if (path !== projectPath || sessionId !== 'project-session') throw new Error('Unknown project session');
    activeSession = { projectPath, sessionId, mode: 'code', projectId: projectPath };
    settings.activeSession = activeSession;
    return (window as any)[DESKTOP_BRIDGE_GLOBAL].bootstrap();
  },
  updateSettings: async (patch: any) => {
    calls.push(['updateSettings', patch]);
    // Like the host: the sidebar keys left out of an update keep what they were, and a first update starts from the defaults.
    if (patch.sidebar) settings.sidebar = { organization: 'project', chatSort: 'updated', manualSessionOrder: {}, mode: 'home', ...settings.sidebar, ...patch.sidebar };
    return structuredClone(settings);
  },
  scheduled: { scopes: async () => [], context: async () => ({ models: [], currentModel: '', sessions: [] }), manage: async () => [] },
  bots: {
    availability: async () => botsOn ? { available: true, sandbox: { available: true } } : { available: false, reason: 'Fixture: Bots are off.' },
    list: async () => botsOn ? structuredClone(bots) : [],
    get: async (botId: string) => structuredClone(bots.find((bot) => bot.botId === botId)),
    update: async (botId: string, expected: number, patch: Partial<BotUi>) => {
      const bot = bots.find(entry => entry.botId === botId)!;
      if (expected !== bot.revision) throw new Error('stale fixture revision');
      calls.push(['updateBot', botId, expected, patch]);
      Object.assign(bot, patch, { revision: expected + 1 });
      return structuredClone(bot);
    },
    delete: async (botId: string) => { calls.push(['delete', botId]); bots.splice(bots.findIndex((bot) => bot.botId === botId), 1); },
    listSessions: async (botId: string) => { calls.push(['listSessions', botId]); return { sessions: structuredClone(chats[botId] ?? []) }; },
    openSession: async (botId: string, sessionId?: string, transcriptPath?: string) => {
      calls.push(['openSession', botId, sessionId ?? null, ...(transcriptPath === undefined ? [] : [transcriptPath])]);
      if (sessionId === 'a-5') throw new Error(`${BOT_MANAGED_SETTINGS_ERROR} /private/test-bot/permissions.json is unreadable. Unsupported denyWrite rules.`);
      const id = sessionId ?? `fresh-${++fresh}`;
      activeSession = { projectPath: botPath(botId), sessionId: id, mode: 'code', projectId: null };
      settings.activeSession = activeSession;
      if (!botRuntimes.some((entry) => entry.sessionId === id)) botRuntimes.push({ sessionId: id, projectPath: botPath(botId), botId });
      return { botId, projectPath: botPath(botId), sessionId: id };
    },
    onSessionShown: () => () => {}, onPromptSent: () => () => {},
    persona: { get: async () => '', set: async () => {} },
    desktop: async ({ bot, action }: DesktopCommand): Promise<DesktopView> => {
      if (action === 'grant' && computerEnabled) allowedBots.add(bot);
      if (action === 'revoke') allowedBots.delete(bot);
      publishDevices();
      return currentDevices(bot);
    },
    watchDesktop: (bot: string, _directory: boolean, next: (view: DesktopView) => void) => {
      const emit = () => next(currentDevices(bot));
      deviceWatchers.add(emit);
      emit();
      return () => deviceWatchers.delete(emit);
    },
    memory: { list: async () => [{ name: 'notes.md', description: 'Keep the weekly outline concise', modifiedAt: now - 10 * MINUTE }], read: async () => 'Keep the weekly outline concise.', write: async () => {}, delete: async () => {} },
    skills: {
      catalog: async () => ({ sessions: 2, incomplete: false, entries: [
        { id: 'bundled/document-authoring', name: 'document-authoring', description: 'Create and edit documents in the workspace.', source: 'bundled', chat: true, code: true, loaded: 2 },
        { id: 'bundled/local-app', name: 'local-app', description: 'Build and launch local apps.', source: 'bundled', chat: false, code: true, loaded: 1 },
        { id: 'user/weekly-notes', name: 'weekly-notes', description: 'Write a summary of this week.', source: 'user', chat: true, code: true, loaded: 0 },
      ] }),
      list: async () => [{ name: 'weekly-notes' }, { name: 'meeting-summary' }, { name: 'project-handbook' }],
      delete: async () => {}, importFromUser: async (_id: string, name: string) => ({ name }),
      create: async (_id: string, skill: { name: string; description: string }) => skill,
      inventory: async () => ({ reserved: ['release-notes'], pluginsUnavailable: false, skills: [{ name: 'daily-agenda', description: 'Prepare an agenda for the day.' }] }),
      listImportable: async () => [{ name: 'daily-agenda', description: 'Prepare an agenda for the day.' }],
    },
    market: async (request: BotMarketRequest) => {
      calls.push(['market', request]);
      if (request.action === 'export') {
        exportAttempt++;
        if (exportAttempt === 1) return null;
        if (exportAttempt === 2) throw new Error('Export failed');
        return { exported: true };
      }
      if (request.action === 'prepare') return {
        id: 'fixture-preview', digest: 'fixture-digest',
        manifest: { name: 'Alpha', version: request.selection.version, license: request.selection.license },
        files: [{ path: 'ROLE.md', text: 'Write clear weekly notes.' }],
      };
    },
    tasks: { list: async (botId: string) => ({ tasks: botId === 'alpha' ? completedTasks : [], truncated: false, active: { received: 0, sent: 0 } }), cancel: async () => {}, onChanged: () => () => {} },
    workspaceRequests: { list: async () => [], decide: async () => { throw new Error('Fixture: no request to answer.'); }, onChanged: () => () => {} },
    loginItem: { status: async () => ({ available: false, enabled: false, needsApproval: false }), set: async () => ({ available: false, enabled: false, needsApproval: false }), openSettings: async () => {} },
  },
};
// Install account-scoped readers only while exercising the settings dialog.
(window as any).settingsLanguage = setLanguagePreference;
(window as any).fixtureScope = () => {
  const host = (window as any)[DESKTOP_BRIDGE_GLOBAL];
  const uid = 'owner', teamId = 'team0001', sharedBotId = 'published01';
  host.account = { onChanged: () => () => {}, request: async () => ({ user: { uid } }) };
  host.localApps = { onChanged: () => () => {}, list: async () => [{ id: 'fixture-notes', name: 'Notes' }] };
  host.teams = {
    onChanged: () => () => {}, onMessagesChanged: () => () => {},
    list: async () => ({ teams: [{ id: teamId, generation: 2 }] }),
    triageTargets: async () => [{ teamId, teamName: 'Design', sharedBotId }],
    triageLog: async () => ({ items: [] }),
    messages: async () => ({ bots: [{ sharedBotId, instanceId: 'alpha', state: 'published',
      maintainer: { uid, generation: 2 }, scope: { localApps: [], datasets: [{ dataset: 'briefs', write: false, reportReview: false }] } }] }),
    watchMessages: (_uid: string, scope: object, conversationId: string, next: (snapshot: unknown) => void) => {
      calls.push(['directory', conversationId]);
      next({ ...scope, uid, fromCache: false, kind: 'directory',
        conversations: [{ id: 'channel01', title: 'weekly', kind: 'channel', participants: ['user:owner', 'shared_bot:' + sharedBotId] }] });
      return () => calls.push(['closeDirectory']);
    },
    datasets: async (_uid: string, { dataset, command }: { dataset: string; command: { action: string } }) => {
      if (command.action === 'discover') return { cursor: null, resources: [{ reference: { kind: 'dataset', dataset: 'briefs' }, via: null, access: 'edit' }] };
      if (command.action === 'describe') return { reference: { kind: 'dataset', dataset }, schema: { title: 'Weekly briefs' } };
      throw new Error('Unexpected dataset action');
    },
  };
};
createRoot(document.getElementById('root')!).render(<App />);
