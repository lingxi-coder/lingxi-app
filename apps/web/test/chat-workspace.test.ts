import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { createElement } from 'react';
import { matchesInboxCategory, type InboxCommand, type InboxItem } from '../../../packages/inbox/contracts';
import { memoryInbox } from './support/inboxMemory';
import { card, friendsFixture, pairTeamId } from './support/fakeFriends';
import { conversation, message } from './support/fakeTeams';
import { mount, scenario, withDom } from './support/workspacePage';
import { createChatInboxes } from '../src/chat/inboxes';
import { agentGroup, ChatSidebar } from '../src/chat/ChatSidebar';
import { destinationOf, isOpen, sectionOf } from '../src/chat/routeFromInbox';
import { loadTeamsCatalog } from '../src/teams/locale';
import { loadTeamsModule } from './support/loadTeamsModule';

const renderer = createRequire(import.meta.url)('react-test-renderer');
const textOf = (node: any): string => typeof node === 'string' ? node : (node?.children ?? []).map(textOf).join('');

const row = (kind: 'team' | 'assistant' | 'service', sourceId: string, conversationId: string, more: Partial<InboxItem> = {}): InboxItem => ({
  schemaVersion: 1, key: `${kind}:${sourceId}:${conversationId}`, ref: { kind, sourceId, conversationId, generation: 1 }, category: kind,
  title: 'Title', preview: '', lastActivityAt: 0, sourceCursor: 0, sourceRevision: 0, readThrough: 0, unreadCount: 0, mentionCount: 0, pendingActionCount: 0,
  state: 'idle', manualUnread: false, manualUnreadRevision: 0, stateRevision: 0, offline: false, pinOrder: null, notificationMode: 'all', archived: false, ...more,
});

test('inbox rows go to their section and open in the workspace or on their own page', () => {
  const channel = row('team', 'T1', 'C1', { conversationKind: 'channel' });
  const botDm = row('team', 'T1', 'B1', { conversationKind: 'bot_dm' });
  const friend = row('team', 'f_abc', 'friend_chat', { category: 'friend', peerUid: 'Bob' });
  const service = row('service', 's_abcdef', 'S1');
  const computer = row('assistant', 'src', 'sess', { remoteHostId: 'AbC_-xYz0123456789AAAA' });
  assert.deepEqual([channel, botDm, friend, service, computer].map(sectionOf), ['teams', 'bots', 'friends', 'bots', 'computers']);
  assert.deepEqual(destinationOf(channel), { kind: 'chat', target: { kind: 'team', teamId: 'T1', conversationId: 'C1' } });
  assert.deepEqual(destinationOf(botDm), { kind: 'chat', target: { kind: 'team', teamId: 'T1', conversationId: 'B1' } });
  assert.deepEqual(destinationOf(friend), { kind: 'chat', target: { kind: 'friend', uid: 'Bob' } });
  assert.deepEqual(destinationOf(service), { kind: 'page', href: '/services/s_abcdef?session=S1' });
  assert.equal(destinationOf(computer)?.kind, 'page');
  assert.equal(destinationOf(row('assistant', 'src', 'sess')), undefined, 'a computer row without a host cannot open');
  assert.ok(isOpen(channel, { kind: 'team', teamId: 'T1', conversationId: 'C1' }));
  assert.ok(!isOpen(channel, { kind: 'team', teamId: 'T1', conversationId: 'C2' }));
  assert.ok(isOpen(friend, { kind: 'friend', uid: 'Bob' }));
});

test('older rows without a conversation kind stay under Teams', () => {
  assert.equal(sectionOf(row('team', 'T1', 'C1')), 'teams');
});

test('a Team or Friend route never mounts the previous conversation while selecting its target', () => {
  const { TeamPane } = loadTeamsModule<typeof import('../src/chat/panes/TeamPane')>(new URL('../src/chat/panes/TeamPane.tsx', import.meta.url).pathname);
  const { FriendPane } = loadTeamsModule<typeof import('../src/chat/panes/FriendPane')>(new URL('../src/chat/panes/FriendPane.tsx', import.meta.url).pathname);
  const requests: string[] = [];
  const teams = {
    workspace: { openConversation: (_team: string, id: string) => requests.push(id) },
    snapshot: { uid: 'alice', teams: [{ id: 'design' }], selectedTeamId: 'design', selectedConversationId: 'room-a',
      conversation: { id: 'room-a' }, conversations: [{ id: 'room-a' }, { id: 'room-b' }] },
  } as unknown as Parameters<typeof TeamPane>[0]['teams'];
  const friends = {
    workspace: { openChat: (uid: string) => requests.push(uid) },
    snapshot: { page: 'chat', chat: { uid: 'bob' } },
  } as unknown as Parameters<typeof FriendPane>[0]['friends'];
  let tree: ReturnType<typeof renderer.create>;
  renderer.act(() => {
    tree = renderer.create(createElement('div', null,
      createElement(TeamPane, { teams, teamId: 'design', conversationId: 'room-b', locale: 'en', onFollow() {} }),
      createElement(FriendPane, { friends, uid: 'dana', locale: 'en' }),
    ));
  });
  try {
    assert.deepEqual(requests, ['room-b', 'dana']);
    assert.equal(tree!.root.findAll((node: any) => node.type === 'div' && node.props.role === 'status').length, 2);
    assert.match(textOf(tree!.toJSON()), /Loading/);
  } finally { renderer.act(() => tree!.unmount()); }
});

test('Agent chats are grouped by local day', () => {
  const now = new Date(2026, 10, 18, 15).getTime();
  assert.equal(agentGroup(new Date(2026, 10, 18, 1).getTime(), now), 'today');
  assert.equal(agentGroup(new Date(2026, 10, 17, 23).getTime(), now), 'yesterday');
  assert.equal(agentGroup(new Date(2026, 10, 13).getTime(), now), 'week');
  assert.equal(agentGroup(new Date(2026, 9, 1).getTime(), now), 'earlier');
});

test('the sidebar lists each section, marks the open chat and unread, and opens rows', async () => {
  await loadTeamsCatalog('en');
  const opened: unknown[] = [];
  const at = new Date('2026-11-28T18:05:00Z');
  const rows = [
    row('team', 'T1', 'C1', { title: 'General', conversationKind: 'channel', unreadCount: 3, preview: 'Standup at nine', lastActivityAt: at.getTime() }),
    row('team', 'f_x', 'friend_chat', { title: 'Bob', category: 'friend', peerUid: 'Bob', previewRecalled: true, manualUnread: true }),
    row('team', 'T1', 'C2', { title: 'Releases', unreadCount: 100 }),
  ];
  let tree: any;
  renderer.act(() => { tree = renderer.create(createElement(ChatSidebar, {
    locale: 'en', theme: 'light', target: { kind: 'team', teamId: 'T1', conversationId: 'C1' }, rows, account: 'me@example.invalid',
    messageBadge: 137,
    agentChats: [{ id: 'a1', title: 'Trip plan', updatedAt: Date.now() }],
    onNewChat() {}, onOpenAgent: (id: string) => opened.push(id), onOpenRow: (d: unknown) => opened.push(d), onMoreRows: () => opened.push('more'), onOpen() {}, onLocaleChange() {}, onThemeToggle() {}, onSignOut() {},
  })); });
  const text = textOf(tree.toJSON());
  for (const part of ['Agent', 'Teams', 'Friends', 'General', 'Bob', 'Trip plan', 'Today']) assert.ok(text.includes(part), part);
  const current = tree.root.findAll((n: any) => n.type === 'button' && n.props['aria-current'] === 'page');
  assert.equal(current.length, 1);
  assert.ok(textOf(current[0]).includes('General'));
  assert.ok(textOf(current[0]).includes('Standup at nine'));
  assert.equal(current[0].findByType('time').props.dateTime, at.toISOString());
  assert.equal(tree.root.findAll((n: any) => n.props['aria-label'] === '3 unread').length, 1);
  assert.equal(tree.root.findAll((n: any) => n.props['aria-label'] === '99+ unread').length, 1);
  const privateChats = tree.root.findByProps({ 'aria-label': 'Private chats, 137 unread' });
  assert.equal(textOf(privateChats), 'Private chats137');
  assert.equal(privateChats.findByProps({ 'aria-hidden': 'true' }).children[0], '137');
  const bob = tree.root.findAll((n: any) => n.type === 'button' && textOf(n).includes('Bob'))[0];
  assert.ok(textOf(bob).includes('Message recalled'));
  assert.equal(textOf(bob.findByProps({ 'aria-label': 'Unread' })), '');
  const more = tree.root.findAll((n: any) => n.type === 'button' && textOf(n) === 'Show more conversations')[0];
  renderer.act(() => { bob.props.onClick(); more.props.onClick(); });
  assert.deepEqual(opened, [{ kind: 'chat', target: { kind: 'friend', uid: 'Bob' } }, 'more']);
});

test('navigation pages through every chat section while private chats keep an independent query', async context => {
  const rows = [
    row('team', 'T1', 'C1', { conversationKind: 'channel' }),
    row('team', 'T1', 'B1', { conversationKind: 'bot_dm' }),
    row('team', 'f_abc', 'friend_chat', { category: 'friend', peerUid: 'Bob', conversationKind: 'dm' }),
    row('service', 's_abcdef', 'S1'),
    row('assistant', 'src', 'sess', { remoteHostId: 'AbC_-xYz0123456789AAAA' }),
  ];
  const request = async <T,>(command: InboxCommand) => {
    if (command.action !== 'list') throw new Error('Unexpected command');
    const matching = rows.filter(item => matchesInboxCategory(item, command.category));
    if (matching.length <= 2 || command.after) return { items: matching.slice(command.after ? 2 : 0) } as T;
    return { items: matching.slice(0, 2), next: { key: matching[1]!.key, lastActivityAt: 1 } } as T;
  };
  const { inbox, navigation } = createChatInboxes('alice', request, () => () => {}, memoryInbox().storage);
  context.after(() => { inbox.close(); navigation.close(); });
  await Promise.all([inbox.start(), navigation.start()]);
  assert.equal(navigation.getSnapshot().hasMore, true);
  assert.equal(inbox.getSnapshot().hasMore, false);
  await navigation.more();
  assert.deepEqual(navigation.getSnapshot().items.map(sectionOf).sort(), ['bots', 'bots', 'computers', 'friends', 'teams']);
  assert.deepEqual(inbox.getSnapshot().items.map(sectionOf), ['friends']);
});

scenario('a pair Bot in navigation opens its own transcript and Back follows the human friend', async context => {
  withDom(context);
  const { FriendPane } = loadTeamsModule<typeof import('../src/chat/panes/FriendPane')>(new URL('../src/chat/panes/FriendPane.tsx', import.meta.url).pathname);
  const id = pairTeamId('bob');
  const bot = row('team', id, 'bot-chat-1', { category: 'friend', conversationKind: 'bot_dm', peerUid: 'bob' });
  assert.deepEqual(destinationOf(bot), { kind: 'chat', target: { kind: 'team', teamId: id, conversationId: 'bot-chat-1' } });
  const { workspace, snapshot } = friendsFixture((friends, teams) => {
    friends.cards = [card('bob')];
    teams.conversations.set(id, [
      conversation('friend_chat', { kind: 'dm', lastSeq: 1 }),
      conversation('bot-chat-1', { kind: 'bot_dm', participants: ['user:alice', 'shared_bot:bot-0011'], lastSeq: 1 }),
    ]);
    teams.threads.set('friend_chat', [message(1, { text: 'Person transcript' })]);
    teams.threads.set('bot-chat-1', [message(1, { text: 'Bot transcript' })]);
  });
  context.after(() => workspace.close());
  const followed: unknown[] = [];
  const onFollow = (value: unknown) => followed.push(value);
  const page = await mount(workspace, state => createElement(FriendPane, {
    friends: { workspace, snapshot: state, signedIn: true }, pairTeamId: id, conversationId: 'bot-chat-1', locale: 'en', onFollow,
  }));
  context.after(() => page.unmount());
  assert.match(page.text(), /Bot transcript/);
  assert.doesNotMatch(page.text(), /Person transcript/);
  assert.deepEqual(followed, []);
  await page.during(() => snapshot().chat!.workspace!.selectConversation('friend_chat'));
  assert.deepEqual(followed, [{ kind: 'friend', uid: 'bob' }]);
});
