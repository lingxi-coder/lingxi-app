import { PROVIDER_FORMS } from '../../../../packages/teams/data-providers';
import { defaultNativeAudioSnapshot } from '../../src/shared/nativeAudio';
import { DESKTOP_BRIDGE_GLOBAL } from '../../src/shared/desktopBridge';
import { BOT_REPLY_THRESHOLDS_DEFAULT, type BotUi } from '../../src/shared/bots';
import { fixtureConversationSpaces } from './conversation-spaces-mock';
import { createRoot } from 'react-dom/client';
import '../../src/renderer/global.css';
// Load the real lazy chunk before the restore fixture starts navigating.
// The signed-out screen can otherwise be replaced during its module fetch.
import '../../src/renderer/components/TeamsMain';
import { App } from '../../src/renderer/App';
import { fixtureAccountSnapshot } from './provider-accounts-mock';
import { CHANNEL_DUTIES, DEFAULT_POSTING } from '../../../../packages/teams/channel-settings';
import { FakeTeams, botCard, conversation, message, team } from '../../../web/test/support/fakeTeams';
import { card, FakeFriends, pairTeamId } from '../../../web/test/support/fakeFriends';
import type { InboxCommand, InboxItem } from '../../../../packages/inbox/contracts';

// A real renderer with a signed-in account, a Teams fixture, three personal Bots
// and a separately published SharedBot.
//   ?saved=teams|bots      the settings file says the window was last in that mode
//   ?drawerWidth=420       the settings file holds this width for the Teams details panel
//   ?theme=light|dark      the appearance (dark by default)
//   ?signedOut=1           there is no account
//   ?many=1                Beta has 249 unread messages, so that the rail counts past 99
// `window.deliverLink(route, params)` hands the window a link, as the main process does when one is opened.
const params = new URLSearchParams(location.search);
const collaborationRouting = params.get('collaborationRouting') === '1';
const projectPath = '/fixture/Project';
const MINUTE = 60_000;
const now = Date.now();
const ago = (minutes: number) => new Date(now - minutes * MINUTE).toISOString();

// ---- Teams ----
const fake = new FakeTeams();
if (params.has('loading')) {
  const list = fake.list;
  const deliver = fake.deliver.bind(fake);
  const teams = new Promise<void>(resolve => Object.assign(window, { finishTeams: resolve }));
  const conversations = new Promise<void>(resolve => Object.assign(window, { finishConversations: resolve }));
  fake.list = () => teams.then(list);
  fake.deliver = (watch, cached) => { void conversations.then(() => { if (watch.open) deliver(watch, cached); }); };
}
const teamBotUi = params.get('teamBotUi') === '1';
const botPanel = params.has('botPanel');
const ownerBot = botCard({ ...(botPanel ? {
  name: 'Quartz', description: 'Summarizes project updates and open questions.',
  capabilities: { durableWait: true, writeOperations: false }, examples: ['Summarize the open questions'],
  dailyRemaining: 8, quotaResetsAt: Date.UTC(2026, 11, 18),
  scope: { localApps: [{ id: 'calendar', name: 'Calendar' }], datasets: [{ dataset: 'notes', write: false }] },
} : {}), autoReply: { daily: 7 }, ...(teamBotUi ? {
  maintainer: { uid: 'alice', generation: 1 }, availability: 'ready', computer: { name: 'Studio Mac', platform: 'darwin' },
} : {}) });
const sharedBotIdentity = `shared_bot:${ownerBot.sharedBotId}`;
fake.teams = [team('team-aaaa', { name: 'Acme', role: 'owner', memberCount: 3 }), team('team-bbbb', { name: 'Beta', generation: 2, memberCount: 2 })];
if (params.has('profileDelay')) {
  fake.teams[0]!.name = 'LingXi assistant validation workspace';
  const detail = fake.detail;
  const photo = new Promise<string>(resolve => Object.assign(window, { finishProfile: resolve }));
  fake.detail = async id => ({ ...await detail(id), profile: { description: '', avatar: await photo, version: 1 } });
}
fake.bots = [ownerBot];
if (teamBotUi) fake.bots.push(
  botCard({ sharedBotId: 'review-bot', name: 'Design review', description: 'Collects feedback and tracks outstanding reviews.',
    maintainer: { uid: 'bob', generation: 1 }, ready: false, permitted: false, availability: 'offline',
    computer: { name: 'Design Mac mini', platform: 'darwin' } }),
  botCard({ sharedBotId: 'research-bot', name: 'Research weekly', description: 'Summarizes recent research and open questions.',
    maintainer: { uid: 'bob', generation: 1 }, state: 'paused', ready: false, permitted: false, availability: 'paused' }),
);
const lastMessage = (id: string, seq: number, minutes: number, preview: string, uid: string) => ({ id, seq, at: ago(minutes), preview, author: { kind: 'user' as const, uid } });
fake.conversations.set('team-aaaa', [
  conversation('chan-general', { title: 'general', participants: ['user:alice', 'user:bob', sharedBotIdentity], lastSeq: 7, lastReadSeq: 3, unreadCount: 4, lastMessage: lastMessage('message-7', 7, 20, 'Ship it', 'bob') }),
  conversation('chan-design', { title: 'design', participants: ['user:alice', 'user:bob'], lastSeq: 2, lastReadSeq: 2, lastMessage: lastMessage('d-2', 2, 300, 'Mockups are in the folder', 'bob') }),
  conversation('lunch-group', { kind: 'group', title: 'Lunch group', participants: ['user:alice', 'user:bob'], lastSeq: 1, lastReadSeq: 1, lastMessage: lastMessage('dm-1', 1, 10, 'Lunch?', 'alice') }),
  conversation('bot-chat', { kind: 'bot_dm', title: ownerBot.name, participants: ['user:alice', sharedBotIdentity], lastSeq: 2, lastReadSeq: 2,
    lastMessage: { id: 'b-2', seq: 2, at: ago(90), preview: botPanel ? 'Two design reviews are still open.' : 'Done: the summary is ready', author: { kind: 'shared_bot', sharedBotId: ownerBot.sharedBotId, displayName: ownerBot.name } } }),
]);
if (collaborationRouting) fake.conversations.get('team-aaaa')!.push(conversation('older-team-chat', { title: 'Earlier planning' }));
if (params.get('groupDm') === '1') {
  const channels = fake.conversations.get('team-aaaa')!;
  const general = channels.find(channel => channel.id === 'chan-general')!;
  general.channelMemberGenerations = { 'user:alice': 1, 'user:bob': 1 };
  channels.push(conversation('dm-group', {
    kind: 'group', title: 'Design review', participants: ['user:alice', 'user:bob', 'user:owner', 'user:carol'],
  }));
}
if (params.get('channelAdmin') === '1') {
  const summary = fake.teams[0]!;
  summary.role = 'member';
  fake.details.set(summary.id, { team: summary, invites: [], members: [
    { uid: 'alice', displayName: 'Alice', role: 'member', generation: summary.generation },
    { uid: 'bob', displayName: 'Bob', role: 'owner', generation: 1 },
  ] });
  const channel = fake.conversations.get(summary.id)?.find(item => item.id === 'chan-general');
  if (channel) channel.channelGrants = { 'user:alice': { generation: summary.generation, duties: ['managePosting'], delegate: false } };
}
const many = params.get('many') === '1';
fake.conversations.set('team-bbbb', [conversation('chan-b', { title: 'announcements', lastSeq: many ? 250 : 4, lastReadSeq: 1, unreadCount: many ? 249 : 3, lastMessage: lastMessage('m-b', many ? 250 : 4, 700, 'Welcome to Beta', 'bob') })]);
fake.threads.set('chan-general', [
  message(1, { text: 'Morning', createdAt: ago(62) }),
  message(2, { text: 'Standup in five', createdAt: ago(61) }),
  message(3, { text: 'Notes are in the doc', createdAt: ago(60) }),
  message(4, { text: 'Thanks, reading them now', author: { kind: 'user', uid: 'alice' }, createdAt: ago(41) }),
  message(5, { text: 'Anytime', replyTo: 'message-4', createdAt: ago(40) }),
  message(6, { text: 'Summary: three items are open and one is blocked.', author: { kind: 'shared_bot', sharedBotId: ownerBot.sharedBotId, displayName: ownerBot.name }, createdAt: ago(25) }),
  message(7, { text: 'Ship it', createdAt: ago(20) }),
]);
if (params.get('emptyConversations') === '1') fake.conversations.clear();
fake.threads.set('lunch-group', [message(1, { id: 'dm-1', text: 'Lunch?', author: { kind: 'user', uid: 'alice' }, createdAt: ago(10) })]);

if (botPanel) fake.threads.set('bot-chat', [
  message(1, { id: 'b-1', text: 'What is left for today?', author: { kind: 'user', uid: 'alice' }, createdAt: ago(92) }),
  message(2, { id: 'b-2', text: 'Two design reviews are still open.', author: { kind: 'shared_bot', sharedBotId: ownerBot.sharedBotId, displayName: ownerBot.name }, createdAt: ago(90) }),
]);
const calls: unknown[][] = [];
const friends = new FakeFriends();
friends.cards = [card('bob', { handle: 'bob_design' }), card('dana')];
friends.searchHandles({ uid: 'casey', handle: 'casey_design' });
fake.conversations.set(pairTeamId('bob'), [conversation('friend_chat', {
  kind: 'dm', title: '', participants: ['user:alice', 'user:bob'], lastSeq: 1, lastReadSeq: 1,
})]);
fake.threads.set('friend_chat', [message(1, { text: 'Are we still on for the design review?', createdAt: ago(15) })]);
if (collaborationRouting) { friends.cards.push(card('casey', { state: 'incoming' })); friends.lookup({ uid: 'morgan' }); }
(window as any).fixtureCalls = calls;
(window as any).fixtureWatchedTeams = () => [...new Set(fake.watches.filter(watch => watch.open).map(watch => watch.scope.teamId))];
(window as any).failTeams = () => {
  for (const watch of fake.open('team-aaaa')) fake.emit(watch, { kind: 'error', error: 'SERVICE_UNAVAILABLE' });
};
(window as any).cacheOnlyTeams = () => {
  for (const watch of fake.open('team-aaaa')) fake.deliver(watch, true);
};
// Like the service: a message that is sent joins its thread, and every open watch of the conversation is told.
const baseMessages = fake.messages;
if (params.has('pictures')) {
  const channel = fake.conversations.get('team-aaaa')![0]!;
  channel.title = 'Morning Meeting';
  channel.description = 'Daily check-in, priorities and blockers.';
  Object.assign(window, { preparePicture(byteLength: number, sha256: string, post: boolean, text: string) {
    const picture = { attachmentId: 'file-picture', name: 'appcion.png', mime: 'image/png' as const, byteLength, sha256 };
    fake.threads.set(channel.id, [message(7, { text, attachments: [picture], createdAt: ago(1), channelPost: post || undefined })]);
  } });
}
fake.messages = async <T,>(command: any): Promise<T> => {
  if (botPanel && command.action === 'listHeldReplies') return { replies: [] } as T;
  if (botPanel && command.action === 'listChatSchedules') return { schedules: [], nextCursor: null } as T;
  if (botPanel && command.action === 'listTasks') return { tasks: [{ taskId: 'bot-test', conversationId: 'bot-chat',
    sharedBotId: ownerBot.sharedBotId, requester: { uid: 'alice', generation: 1 }, state: 'completed', replyId: 'b-2', createdAt: 1, deadline: 2 }] } as T;
  if (params.has('pictures') && command.action === 'readAttachmentParts') {
    const data = await new Promise<string>(resolve => Object.assign(window, { finishPicture: resolve }));
    Reflect.deleteProperty(window, 'finishPicture');
    return { attachmentId: command.payload.attachmentId, index: 0, parts: 1, data: [data] } as T;
  }
  if (command.action === 'deleteSharedBot') {
    calls.push(['messages', command]);
    fake.bots = fake.bots.filter(bot => bot.sharedBotId !== command.payload.sharedBotId);
    return { sharedBotId: command.payload.sharedBotId, revision: command.payload.expectedRevision + 1 } as T;
  }
  if (command.action === 'channelSettings') {
    calls.push(['messages', command]);
    const request = command.request;
    const channel = fake.conversations.get(command.teamId)?.find(item => item.id === request.conversationId);
    if (request.op === 'directory' && command.teamId === 'team-aaaa' && params.get('groupDm') === '1') {
      return { channels: [{ id: 'chan-general', title: 'general', visibility: 'directory', admission: 'direct', channelGeneration: 1, joined: true }] } as T;
    }
    if (request.op === 'directory' || request.op === 'list') return { channels: [] } as T;
    if (request.op === 'myApplications' || request.op === 'applications') return { applications: [] } as T;
    if (channel && request.op === 'preview') return { channel: {
      id: channel.id, title: channel.title, visibility: 'invite', admission: 'direct', channelGeneration: 1,
    }, joined: true } as T;
    if (channel && request.op === 'get') {
      return { channel: { id: channel.id, title: channel.title, description: channel.description ?? '', visibility: channel.visibility ?? 'invite',
        admission: channel.admission ?? 'direct', posting: channel.posting ?? DEFAULT_POSTING }, members: ['alice', 'bob'],
        grants: Object.fromEntries(Object.entries(channel.channelGrants ?? {}).map(([key, grant]) => [key.slice(5), grant])),
        duties: params.get('channelAdmin') === '1' ? channel.channelGrants?.['user:alice']?.duties ?? [] : CHANNEL_DUTIES,
        delegate: channel.channelGrants?.['user:alice']?.delegate ?? false, invites: [], assign: params.get('channelAdmin') !== '1' } as T;
    }
    if (channel && request.op === 'duties') {
      const grants = { ...channel.channelGrants };
      if (request.duties.length || request.delegate)
        grants[`user:${request.uid}`] = { generation: request.memberGeneration, duties: request.duties, delegate: request.delegate };
      else delete grants[`user:${request.uid}`];
      channel.channelGrants = grants;
      return { ok: true } as T;
    }
  }
  if (command.action === 'mutate') {
    calls.push(['messages', command]);
    if (command.operation === 'create') {
      const thread = fake.threads.get(command.conversationId) ?? [];
      const seq = (thread.at(-1)?.seq ?? 0) + 1;
      thread.push(message(seq, { id: command.messageId, text: command.text, author: { kind: 'user', uid: 'alice' }, createdAt: new Date().toISOString(), changeId: command.changeId }));
      fake.threads.set(command.conversationId, thread);
      const row = fake.conversations.get(command.teamId)?.find(item => item.id === command.conversationId);
      if (row) { row.lastSeq = seq; row.lastReadSeq = seq; row.unreadCount = 0; }
      for (const watch of fake.open(command.teamId, command.conversationId)) fake.deliver(watch);
    }
    return {} as T;
  }
  return baseMessages(command) as Promise<T>;
};
const baseExecute = fake.execute;
fake.execute = async command => {
  calls.push(['execute', command]);
  if (command.action === 'updateProfile') {
    const detail = await fake.detail(command.teamId);
    const { name, ...profile } = command.changes;
    if (name !== undefined) {
      detail.team.name = name;
      fake.teams = fake.teams.map(team => team.id === command.teamId ? { ...team, name } : team);
    }
    fake.details.set(command.teamId, { ...detail, profile: { description: '', avatar: null, ...detail.profile, ...profile, version: command.version + 1 } });
    return { ok: true };
  }
  return baseExecute(command);
};

const desktopTeams = {
  async teamVoice(_uid: string, request: { action: string }) {
    if (request.action !== 'capabilities') throw Error('Room admission is disabled in this fixture');
    return { rooms: false };
  },
  inviteProjectId: 'demo-team-loading',
  localBots: async () => teamBotUi ? [{ instanceId: 'local-trip', name: 'Trip planner', description: '', model: 'Test model' }] : [],
  selectSharedFiles: async () => [],
  publishLocalBot: async (_uid: string, input: import('../../../../packages/teams/execution').PublishLocalBotInput) => {
    if (!teamBotUi) throw new Error('unexpected publication');
    calls.push(['publishLocalBot', input]);
    fake.bots.push(botCard({ name: 'Trip planner', sharedBotId: input.sharedBotId, instanceId: input.instanceId,
      maintainer: { uid: 'alice', generation: 1 }, usePolicy: input.usePolicy }));
    return { sharedBotId: input.sharedBotId, revision: 1 };
  },
  openBotMarket: async () => { throw new Error('unexpected marketplace navigation'); },
  hostStatus: async () => ({
    bots: teamBotUi ? [{ teamId: 'team-aaaa', sharedBotId: ownerBot.sharedBotId, state: 'ready', running: 0 }] : [],
    openAtLogin: { available: false, enabled: false, needsApproval: false },
    keepAwake: false, onBattery: false, decisionConfigured: false, isolationAvailable: true,
  }),
  list: async () => {
    return fake.api.list();
  },
  detail: async (_uid: string, teamId: string) => fake.api.detail(teamId),
  execute: async (_uid: string, command: any) => fake.api.execute(command),
  messages: async (_uid: string, command: any) => fake.api.messages(command),
  dataProviders: async (_uid: string, command: { action: string }) => {
    if (command.action === 'list') return { providers: [] };
    if (command.action === 'forms') return { available: true, forms: PROVIDER_FORMS };
    throw new Error('Unexpected connection operation in settings fixture');
  },
  datasets: async (_uid: string, request: unknown) => {
    calls.push(['datasets', request]);
    if ((request as any).command?.action === 'listProviders') return { providers: [] };
    return { resources: [], cursor: null, audience: {}, audienceDigest: '' };
  },
  data: async () => ({ datasets: [], sources: [] }),
  onChanged: (callback: any) => fake.api.onChanged(callback),
  onMessagesChanged: (callback: any) => fake.api.onMessagesChanged(callback),
  watchMessages: (_uid: string, scope: any, conversationId: string, next: any) => fake.api.watchMessages(scope, conversationId, snapshot => {
    if (collaborationRouting && snapshot.kind === 'directory' && conversationId !== 'older-team-chat') {
      next({ ...snapshot, conversations: snapshot.conversations.filter(row => row.id !== 'older-team-chat') });
    } else next(snapshot);
  }),
};

// ---- Bots ----
const botPath = (botId: string) => `/fixture/bots/${botId}/workspace`;
const chat = (uuid: string, title: string, minutesAgo: number) => ({
  uuid, title, modified_rfc3339: ago(minutesAgo), message_count: 3, mode: 'code', path: `/fixture/transcripts/${uuid}.jsonl`,
});
const bots = [
  { botId: 'alpha', name: 'Alpha', description: 'Writes things down', createdAt: now - 900 * MINUTE, updatedAt: now, revision: 1, workspaces: [], lastActivityAt: now - 30 * MINUTE },
  { botId: 'beta', name: 'Beta', description: 'Reviews changes', createdAt: now - 800 * MINUTE, updatedAt: now, revision: 1, workspaces: [], lastActivityAt: now - 3 * MINUTE },
  // A personal Bot keeps its local identity after being published as a SharedBot.
  { botId: ownerBot.instanceId, name: ownerBot.name, description: ownerBot.description, createdAt: now - 700 * MINUTE, updatedAt: now, revision: 1, workspaces: [], lastActivityAt: now - 10 * MINUTE },
].map((bot): BotUi => ({
  ...bot,
  sandbox: { enabled: true, allowedDomains: [] },
  scope: { localApps: [], datasets: [] },
  autoReply: { policy: '', keywords: [], cooldownSec: 0, thresholds: BOT_REPLY_THRESHOLDS_DEFAULT, approval: 'never' },
}));
const chats: Record<string, ReturnType<typeof chat>[]> = {
  alpha: [chat('a-1', 'Plan the launch', 30), chat('a-2', 'Weekly notes', 60), chat('a-3', 'Draft the post', 90)],
  beta: [chat('b-1', 'Review the diff', 3)],
  [ownerBot.instanceId]: [chat('f-1', 'Summarize the backlog', 10)],
};

// ---- The window ----
const saved = params.get('saved');
const drawerWidth = Number(params.get('drawerWidth'));
const settings: any = {
  version: 1, projects: [projectPath], activeProject: projectPath, activeSession: { projectPath, sessionId: 'project-session' },
  pinnedSessions: [], archivedSessions: [], theme: params.get('theme') === 'light' ? 'light' : 'dark',
  ...(saved || drawerWidth ? { sidebar: { organization: 'project', chatSort: 'updated', manualSessionOrder: {}, mode: saved || 'home', ...(drawerWidth ? { teamsDrawerWidth: drawerWidth } : {}) } } : {}),
};
let activeSession: { projectPath: string; sessionId: string; mode: 'code'; projectId: string | null } = { projectPath, sessionId: 'project-session', mode: 'code', projectId: projectPath };
const botRuntimes: Array<{ sessionId: string; projectPath: string; botId: string }> = [];
const fixtureAudio = {
  ...defaultNativeAudioSnapshot(), localeTag: 'en-US', recognizerAvailable: true,
  permissions: { speech: 'authorized', microphone: 'granted' },
  capabilities: { supported_operations: ['listen', 'record'], readiness: [] },
};
let microphone = params.get('microphone') ?? 'granted';
let speechPending = microphone !== 'granted';
(window as any).grantMicrophone = () => { microphone = 'granted'; };
let finishAudio: (text: string) => void = () => {};
let revision = 1;
let fresh = 0;
const runtime = (session: { projectPath: string; sessionId: string }, botId?: string) => ({
  ...session, ...(botId ? { botId } : {}), connection: { status: 'connected' }, turnActive: false, pendingInteractions: 0, pendingAskUserQuestions: 0,
});
const accountState = {
  user: params.get('signedOut') === '1' ? null : { uid: 'alice', email: 'alice@example.com', displayName: 'Alice', emailVerified: true },
  busy: false, persistence: 'session', error: null,
};
const pendingLinks: Array<{ id: string; target: { route: string; params: Record<string, string> } }> = [];
const linkListeners = new Set<() => void>();
let inboxRow: InboxItem = {
  schemaVersion: 1, key: 'team:team-aaaa:chan-general', ref: { kind: 'team', sourceId: 'team-aaaa', conversationId: 'chan-general', generation: 1 },
  category: 'team', conversationKind: 'channel', title: 'Inbox general', preview: 'A message', lastActivityAt: now,
  sourceCursor: 1, sourceRevision: 1, readThrough: 1, unreadCount: 0, mentionCount: 0, pendingActionCount: 0, state: 'idle',
  manualUnread: false, manualUnreadRevision: 0, stateRevision: 1, offline: false, pinOrder: null, notificationMode: 'all', archived: false,
};
const staleInboxRow: InboxItem = { ...inboxRow, key: 'team:team-retired:chan-general',
  ref: { ...inboxRow.ref, sourceId: 'team-retired' }, title: 'Retired Team', lastActivityAt: now - 1000 };
let links = 0;
(window as any).deliverLink = (route: string, linkParams: Record<string, string>) => {
  pendingLinks.push({ id: `link-${++links}`, target: { route, params: linkParams } });
  for (const listener of [...linkListeners]) listener();
};

(window as any)[DESKTOP_BRIDGE_GLOBAL] = {
  platform: 'darwin', isElectron: true,
  audio: {
    onEvent: () => () => {}, onRealtimeState: () => () => {},
    request: async () => ({ type: 'snapshot', snapshot: !speechPending ? fixtureAudio : {
      ...fixtureAudio, permissions: { microphone, speech: 'not_determined' }, recognizerAvailable: false,
      capabilities: { ...fixtureAudio.capabilities, readiness: [{ operation: 'listen', state: microphone === 'denied' ? 'unavailable' : 'needs_permission' }] },
    } }),
    retainFlow: async (_session: string, _lease: string, retain: boolean) => { calls.push(['retain', retain]); },
    execute: async (operation: { type: string }) => {
      calls.push(['audio', operation.type]);
      microphone = 'granted';
      speechPending = false;
      return new Promise(resolve => {
        finishAudio = text => resolve({ snapshot: fixtureAudio, result: { type: 'transcript', text } });
      });
    },
    finishListen: async () => finishAudio('dictated'),
    cancel: async () => finishAudio('late cancelled transcript'),
  },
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
  updateSettings: async (patch: any) => {
    calls.push(['updateSettings', patch]);
    // Like the host: the sidebar keys left out of an update keep what they were, and a first update starts from the defaults.
    if (patch.sidebar) settings.sidebar = { organization: 'project', chatSort: 'updated', manualSessionOrder: {}, mode: 'home', ...settings.sidebar, ...patch.sidebar };
    return structuredClone(settings);
  },
  deepLinks: {
    copySessionLink: async () => {},
    next: async () => pendingLinks.shift() ?? null,
    acknowledge: async (id: string, error?: string) => { calls.push(['acknowledge', id, error ?? null]); },
    onAvailable: (callback: () => void) => { linkListeners.add(callback); return () => { linkListeners.delete(callback); }; },
  },
  account: { request: async () => structuredClone(accountState), onChanged: () => () => {} },
  teams: desktopTeams,
  ...(params.get('inbox') === '1' ? { inbox: {
    request: async (_uid: string, command: InboxCommand) => {
      if (command.action === 'get' && command.key === inboxRow.key) return { item: inboxRow };
      if (command.action === 'preferences' && command.key === inboxRow.key) {
        calls.push(['inbox', command]);
        inboxRow = { ...inboxRow, ...command.patch, preferencesRevision: (inboxRow.preferencesRevision ?? 0) + 1 };
        return { item: inboxRow };
      }
      return { items: collaborationRouting && command.action === 'list' && command.category !== 'assistant' ? [inboxRow, staleInboxRow] : [], count: 0, next: null };
    },
    watch: () => () => {}, watchNotifications: () => () => {}, setVisible: async () => {}, onNotification: () => () => {},
    localNotificationPage: async () => ({ items: [], next: null }), pendingNotificationActivations: async () => [],
    watchNotificationPresentations: () => () => {}, pendingNotificationPresentation: async () => null,
    acknowledgeNotificationActivation: async () => {}, acknowledgeNotificationPresentation: async () => true,
    summarySync: async () => false, setSummarySync: async () => false, localRef: async () => null,
    conversationSummarySync: async () => false, setConversationSummarySync: async () => false,
  } } : {}),
  ...(params.get('friends') === '1' ? { friends: {
    profile: friends.api.profile,
    execute: (_uid: string, command: Parameters<typeof friends.api.execute>[0]) => {
      calls.push(['friends', command]);
      return friends.api.execute(command);
    },
    watchCards: (_uid: string, ...args: Parameters<typeof friends.api.watchCards>) => friends.api.watchCards(...args),
    watchBlocks: (_uid: string, ...args: Parameters<typeof friends.api.watchBlocks>) => friends.api.watchBlocks(...args),
    watchOffers: (_uid: string, ...args: Parameters<typeof friends.api.watchOffers>) => friends.api.watchOffers(...args),
    readProfile: (_uid: string, other: string) => friends.api.readProfile(other),
  } } : {}),
  scheduled: { scopes: async () => [], context: async () => ({ models: [], currentModel: '', sessions: [] }), manage: async () => [] },
  bots: {
    availability: async () => ({ available: true }),
    list: async () => structuredClone(bots),
    get: async (botId: string) => structuredClone(bots.find((bot) => bot.botId === botId)),
    delete: async () => {},
    listSessions: async (botId: string) => ({ sessions: structuredClone(chats[botId] ?? []) }),
    openSession: async (botId: string, sessionId?: string) => {
      const id = sessionId ?? `fresh-${++fresh}`;
      activeSession = { projectPath: botPath(botId), sessionId: id, mode: 'code', projectId: null };
      settings.activeSession = activeSession;
      if (!botRuntimes.some((entry) => entry.sessionId === id)) botRuntimes.push({ sessionId: id, projectPath: botPath(botId), botId });
      return { botId, projectPath: botPath(botId), sessionId: id };
    },
    onSessionShown: () => () => {}, onPromptSent: () => () => {},
    persona: { get: async () => '', set: async () => {} },
    memory: { list: async () => [], read: async () => '', write: async () => {}, delete: async () => {} },
    skills: { list: async () => [], delete: async () => {}, importFromUser: async () => ({ name: '', active: { received: 0, sent: 0 } }), inventory: async () => ({ skills: [], pluginsUnavailable: false }) },
    tasks: { list: async () => ({ tasks: [], truncated: false, active: { received: 0, sent: 0 } }), cancel: async () => {}, onChanged: () => () => {} },
    workspaceRequests: { list: async () => [], decide: async () => { throw new Error('Fixture: no request to answer.'); }, onChanged: () => () => {} },
    loginItem: { status: async () => ({ available: false, enabled: false, needsApproval: false }), set: async () => ({ available: false, enabled: false, needsApproval: false }), openSettings: async () => {} },
  },
};
createRoot(document.getElementById('root')!).render(<App />);
