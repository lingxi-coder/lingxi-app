import { useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { loadTeamsCatalog } from '../../src/teams/locale';
import { ChatTopbarTarget } from '../../../../packages/teams/ChatTopbar';
import { CHANNEL_DUTIES, DEFAULT_POSTING } from '../../../../packages/teams/channel-settings';
import { TeamsWorkspace } from '../../../../packages/teams/workspace';
import { TeamPane } from '../../src/chat/panes/TeamPane';
import { TeamsWorkspaceLayout } from '../../src/teams/TeamsWorkspaceView';
import type { ChatTarget } from '../../src/app/router';
import { FakeFriends } from '../support/fakeFriends';
import { FakeTeams, botCard, conversation, members, memoryStorage, message, team, uid } from '../support/fakeTeams';
import '../../src/theme.css';
import '../../src/chat/chat.css';

const teamId = 'team-aaaa' + (new URLSearchParams(window.location.search).get('fixture') ?? '');
const channel = 'general';
const fake = new FakeTeams();
const memberViewer = new URLSearchParams(window.location.search).get('viewer') === 'member';
const fallback = fake.messages;
fake.messages = async <T,>(command: import('../../../../packages/teams/messages').MessageCommand) => {
  if (command.action !== 'channelSettings') return fallback<T>(command);
  const { request } = command;
  if (request.op === 'directory') return { channels: [{ id: 'directory-room', title: 'Design directory',
    description: 'Review drafts', visibility: 'directory', admission: 'approval' }] } as T;
  if (request.op === 'myApplications') return { applications: [] } as T;
  if (request.op === 'applications') return { applications: [] } as T;
  if (request.op === 'get') {
    const row = fake.conversations.get(command.teamId)?.find(item => item.id === request.conversationId);
    if (!row) throw new Error('CHANNEL_UNAVAILABLE');
    return { channel: { id: row.id, title: row.title, description: row.description ?? '', visibility: row.visibility ?? 'invite',
      admission: row.admission ?? 'direct', posting: row.posting ?? DEFAULT_POSTING },
    invites: [], members: ['alice', 'bob'], grants: {}, assign: !memberViewer, duties: memberViewer ? [] : CHANNEL_DUTIES, delegate: false } as T;
  }
  return { ok: true } as T;
};

const friendFixture = new FakeFriends();
friendFixture.lookup({ uid: 'bob' });
const friends = friendFixture.api;
fake.teams = [team(teamId, { role: memberViewer ? 'member' : 'owner', name: 'Fieldwork Studio — a long team name for narrow panels' })];
fake.details.set(teamId, { team: fake.teams[0], members: members('alice', 'bob', 'carol'), invites: [] });
fake.bots = [botCard({ ...(memberViewer ? { maintainer: { uid: 'bob', generation: 1 } } : {}), examples: ['Draft a progress update'] })];
fake.conversations.set(teamId, [
  conversation(channel, { title: 'General project discussion and planning', participants: ['user:alice', 'user:bob', 'shared_bot:assistant-fixture'],
    lastSeq: 1, lastReadSeq: 1, personalConfirmed: true, manualUnreadRevision: 0, unreadCount: 0 }),
  conversation('design', { title: 'Design reviews' }),
  conversation('legacy', { title: 'Legacy channel', participants: [] }),
  conversation('fixture-bot', { kind: 'bot_dm', title: 'Fixture Bot', participants: ['user:alice', 'shared_bot:assistant-fixture'] }),
]);
fake.threads.set(channel, [message(1)]);
const send = () => {
  const thread = fake.threads.get(channel)!;
  const seq = thread.length + 1;
  thread.push(message(seq));
  const channels = fake.conversations.get(teamId)!;
  channels[0] = { ...channels[0], lastSeq: seq, lastChangeSeq: seq, unreadCount: seq - channels[0].lastReadSeq };
  for (const watch of fake.open(teamId)) fake.deliver(watch);
};
const workspace = new TeamsWorkspace(fake.api, uid, { storage: memoryStorage, environment: window, initialTeamId: teamId, initialConversationId: channel });
const selectBotDm = workspace.selectBotDm;
let failBotOpen = false;
workspace.selectBotDm = (...args) => failBotOpen ? Promise.reject(new Error('BOT_USE_REQUIRED')) : selectBotDm(...args);
Object.assign(window, { panelFixture: { send, failBotOpen: () => { failBotOpen = true; }, reads: () => fake.commands.filter(command => command.action === 'read') } });

function App() {
  const snapshot = useSyncExternalStore(workspace.subscribe, workspace.getSnapshot);
  const [topbar, setTopbar] = useState<HTMLDivElement | null>(null);
  const [drawer, setDrawer] = useState(false);
  const [conversationId, setConversationId] = useState(channel);
  const teams = { workspace, snapshot, signedIn: true };
  const follow = (target: ChatTarget) => {
    if (target.kind !== 'team') return;
    const url = new URL(window.location.href);
    url.searchParams.set('conversation', target.conversationId);
    window.history.replaceState(null, '', url);
    setConversationId(target.conversationId);
  };
  if (new URLSearchParams(window.location.search).get('host') !== 'chat') {
    return <ChatTopbarTarget.Provider value={topbar}>
      <main className="teams-web">
        <header className="teams-web-nav"><h1>Teams</h1><div className="teams-web-chat-slot" ref={setTopbar} /></header>
        <TeamsWorkspaceLayout teams={teams} friends={friends} locale="en" />
      </main>
    </ChatTopbarTarget.Provider>;
  }
  return <div className="chat-shell teams-web" data-drawer={drawer ? 'open' : undefined}>
    <aside className="chat-side">Conversation list</aside>
    <main className="chat-main">
      <button className="chat-drawer-toggle" type="button" aria-label="Open the conversation list" onClick={() => setDrawer(true)} />
      <TeamPane teams={teams} friends={friends} locale="en" teamId={teamId} conversationId={conversationId} covered={drawer} onFollow={follow} />
    </main>
  </div>;
}
void loadTeamsCatalog('en').then(() => createRoot(document.getElementById('root')!).render(<App />));
