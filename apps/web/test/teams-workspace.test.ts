import assert from 'node:assert/strict';
import test from 'node:test';
import {
  TeamsWorkspace, compareConversations, conversationLabel, conversationParticipants, conversationPreview, markdownPlainText, pointerPreview, defaultConversationTitle, findBotDm, findDm, groupConversations, unreadCount,
  type TeamsSnapshot,
} from '../../../packages/teams/workspace';
import type { MessageCommand, TeamConversation } from '../../../packages/teams/messages';
import type { TeamRosterSnapshot } from '../../../packages/teams';
import { teamListCache } from '../../../packages/teams/team-list-cache';
import { FakeTeams, botCard, conversation, memoryStorage, members, message, settle, team, uid, until } from './support/fakeTeams';
import './support/teamsTestLocales';

// ── Pure helpers ──

const at = (minute: number) => `2026-11-02T10:${String(minute).padStart(2, '0')}:00.000Z`;
const last = (minute: number, more: Partial<NonNullable<TeamConversation['lastMessage']>> = {}) => ({ id: `m-${minute}`, seq: minute, at: at(minute), preview: 'Hi', author: { kind: 'user' as const, uid: 'bob' }, ...more });

test('unreadCount uses the recipient projection without inferring counts from message sequence numbers', () => {
  const row = conversation('chat', { lastSeq: 7, lastReadSeq: 4 });
  assert.equal(unreadCount(row), 0);
  assert.equal(unreadCount({ ...row, unreadCount: 1 }), 1);
});

test('groupConversations: kinds map to sections and each section is newest first', () => {
  const rows = [
    conversation('chan-old', { kind: 'channel', lastMessage: last(1) }), conversation('chan-new', { kind: 'channel', lastMessage: last(9) }),
    conversation('dm', { kind: 'dm', lastMessage: last(5) }), conversation('group', { kind: 'group', lastMessage: last(7) }),
    conversation('bot', { kind: 'bot_dm', lastMessage: last(3) }),
  ];
  const groups = groupConversations(rows, uid);
  assert.deepEqual(groups.channels.map(value => value.id), ['chan-new', 'chan-old']);
  assert.deepEqual(groups.direct.map(value => value.id), ['group']);
  assert.deepEqual(groups.botDirect.map(value => value.id), ['bot']);
});

test('groupConversations: rows without a time follow, by lastSeq then title', () => {
  const rows = [
    conversation('c', { title: 'Zulu', lastSeq: 4 }), conversation('a', { title: 'Alpha', lastSeq: 4 }), conversation('b', { title: 'Beta', lastSeq: 9 }),
    conversation('timed', { lastMessage: last(2), lastSeq: 1 }), conversation('null-time', { title: 'Null', lastMessage: { ...last(8), at: null }, lastSeq: 6 }),
  ];
  assert.deepEqual(groupConversations(rows, uid).channels.map(value => value.id), ['timed', 'b', 'null-time', 'a', 'c']);
  assert.equal(compareConversations(rows[3]!, rows[3]!), 0);
});

test('groupConversations: Bot DMs the viewer only reads as the Bot owner follow their own', () => {
  const key = botCard().sharedBotId;
  const rows = [
    conversation('others', { kind: 'bot_dm', participants: ['user:bob', `shared_bot:${key}`], lastMessage: last(9) }),
    conversation('mine', { kind: 'bot_dm', participants: ['user:alice', `shared_bot:${key}`], lastMessage: last(1) }),
  ];
  assert.deepEqual(groupConversations(rows, uid).botDirect.map(value => value.id), ['mine', 'others']);
});

test('conversationLabel: channels are titles; dm and group fall back to the other participants', () => {
  const people = members('alice', 'bob', 'carol');
  assert.equal(conversationLabel(conversation('x', { kind: 'channel', title: ' general ' }), people, uid), 'general');
  assert.equal(conversationLabel(conversation('x', { kind: 'channel', title: '' }), people, uid, { locale: 'zh-Hans' }), '频道');
  const dm = (title: string) => conversation('d', { kind: 'dm', title, participants: ['user:alice', 'user:bob'] });
  assert.equal(conversationLabel(dm('Project sync'), people, uid), 'Project sync');
  assert.equal(conversationLabel(dm(''), people, uid), 'Bob');
  assert.equal(conversationLabel(dm('Alice, Bob'), people, uid), 'Bob', 'a title made of the participants\' names is generated, not chosen');
  assert.equal(conversationLabel(dm('Bob, Alice'), people, uid), 'Bob');
  const group = (title: string) => conversation('g', { kind: 'group', title, participants: ['user:alice', 'user:bob', 'user:carol'] });
  assert.equal(conversationLabel(group('Alice, Bob, Carol'), people, uid), 'Bob, Carol');
  assert.equal(conversationLabel(group('Alice, Bob, Carol'), people, uid, { locale: 'zh-Hans' }), 'Bob、Carol');
  assert.equal(conversationLabel(group('Launch crew'), people, uid), 'Launch crew');
  assert.equal(conversationLabel(group('  '), people, uid), 'Bob, Carol');
  assert.equal(conversationLabel(dm(''), [], uid), 'Member', 'people the directory does not list');
  assert.equal(conversationLabel(conversation('solo', { kind: 'dm', title: '', participants: ['user:alice'] }), people, uid), 'Direct message');
  assert.equal(conversationLabel(conversation('solo', { kind: 'group', title: '', participants: [] }), people, uid, { locale: 'zh-Hans' }), '群聊');
});

test('conversationLabel: a Bot DM is the Bot\'s name, with the person for the Bot owner reading someone else\'s', () => {
  const card = botCard({ name: 'Scribe' }), people = members('alice', 'bob');
  const own = conversation('b', { kind: 'bot_dm', title: 'Stored title', participants: ['user:alice', `shared_bot:${card.sharedBotId}`] });
  assert.equal(conversationLabel(own, people, uid, { bots: [card] }), 'Scribe');
  assert.equal(conversationLabel(own, people, uid), 'Stored title', 'no card: the stored title');
  assert.equal(conversationLabel({ ...own, title: '' }, people, uid), 'Bot');
  const others = conversation('b2', { kind: 'bot_dm', title: 'Scribe', participants: ['user:bob', `shared_bot:${card.sharedBotId}`] });
  assert.equal(conversationLabel(others, people, uid, { bots: [card] }), 'Scribe · Bob');
  assert.equal(conversationLabel({ ...others, }, people, uid, { bots: [card] }), 'Scribe · Bob', 'the Bot is found in the participants too');
});

test('indexed conversation labels keep generated titles with duplicate names and missing-directory fallbacks', () => {
  const people = Object.assign(members('alice', 'bob', 'carol'), {
    find() { throw new Error('the indexed label must not scan the member directory'); },
  });
  const memberNames = new Map([['alice', 'Alice'], ['bob', 'Bob'], ['carol', 'Bob']]);
  const group = conversation('g', { kind: 'group', title: 'Bob、Alice、Bob', participants: ['user:alice', 'user:bob', 'user:carol'] });
  assert.equal(conversationLabel(group, people, uid, { locale: 'zh-Hans', memberNames }), 'Bob、Bob');
  assert.equal(conversationLabel({ ...group, title: 'Alice, Alice, Bob' }, people, uid, { memberNames }), 'Alice, Alice, Bob');
  const card = botCard({ name: 'Scribe' });
  const bots = Object.assign([card], { find() { throw new Error('the indexed label must not scan Bots'); } });
  const bot = conversation('bot', { kind: 'bot_dm', title: 'Stored', participants: ['user:unknown', `shared_bot:${card.sharedBotId}`] });
  assert.equal(conversationLabel(bot, people, uid, { bots, memberNames, botNames: new Map([[card.sharedBotId, 'Scribe']]) }), 'Scribe · Member');
  assert.equal(conversationLabel(bot, people, uid, { bots, memberNames, botNames: new Map() }), 'Stored · Member');
});

test('conversationParticipants lists other people, then Bots, then the viewer, with the local Bot id for avatars', () => {
  const card = botCard({ name: 'Scribe' }), people = members('alice', 'bob');
  const list = conversationParticipants(conversation('g', { kind: 'group', participants: ['user:alice', `shared_bot:${card.sharedBotId}`, 'user:bob', 'shared_bot:other-assistant'] }), people, [card], uid);
  assert.deepEqual(list.map(value => [value.kind, value.id, value.name, value.self]), [
    ['user', 'bob', 'Bob', false], ['bot', card.sharedBotId, 'Scribe', false], ['bot', 'other-assistant', 'Bot', false], ['user', 'alice', 'Alice', true],
  ]);
});

test('findBotDm finds only the viewer\'s own DM with that Bot', () => {
  const key = botCard().sharedBotId;
  const rows = [conversation('theirs', { kind: 'bot_dm', participants: ['user:bob', `shared_bot:${key}`] }), conversation('mine', { kind: 'bot_dm', participants: ['user:alice', `shared_bot:${key}`] }), conversation('group', { kind: 'group', participants: ['user:alice', `shared_bot:${key}`] })];
  assert.equal(findBotDm(rows, uid, key)?.id, 'mine');
  assert.equal(findBotDm(rows, uid, 'absent-shared-id'), undefined);
});

test('conversationPreview follows the lastMessage rules', () => {
  const row = (lastMessage?: TeamConversation['lastMessage'], kind: TeamConversation['kind'] = 'dm') => conversation('p', { kind, ...(lastMessage ? { lastMessage } : {}) });
  assert.equal(conversationPreview(row(), uid, 'en'), 'No messages yet');
  assert.equal(conversationPreview(row(), uid, 'zh-Hans'), '暂无消息');
  assert.equal(conversationPreview(row(last(1)), uid, 'en'), 'Hi');
  assert.equal(conversationPreview(row(last(1, { author: { kind: 'user', uid: 'alice' } })), uid, 'en'), 'You: Hi');
  assert.equal(conversationPreview(row(last(1, { author: { kind: 'user', uid: 'alice' } })), uid, 'zh-Hans'), '你：Hi');
  assert.equal(conversationPreview(row(last(1, { preview: '', recalled: true })), uid, 'en'), 'Message recalled');
  assert.equal(conversationPreview(row(last(1, { preview: '', recalled: true })), uid, 'zh-Hans'), '消息已撤回');
  assert.equal(conversationPreview(row(last(1, { preview: '', recalled: true, author: { kind: 'user', uid: 'alice' } })), uid, 'en'), 'You: Message recalled');
  assert.equal(conversationPreview(row(last(1, { preview: '' })), uid, 'en'), '[Non-text message]');
  assert.equal(conversationPreview(row(last(1, { preview: '' })), uid, 'zh-Hans'), '[非文本消息]');
  assert.equal(conversationPreview(row(last(1), 'group'), uid, 'en', () => 'Bob'), 'Bob: Hi', 'groups name the sender');
  assert.equal(conversationPreview(row(last(1), 'channel'), uid, 'en', () => 'Bob'), 'Bob: Hi', 'so do channels');
  assert.equal(conversationPreview(row(last(1), 'bot_dm'), uid, 'en', () => 'Bob'), 'Hi', 'a Bot dm does not');
  assert.equal(conversationPreview(row(last(1), 'dm'), uid, 'en', () => 'Bob'), 'Hi', 'a dm does not');
});

test('markdownPlainText flattens Markdown to one plain line', () => {
  const vectors: [string, string][] = [
    ['# QA Follow-Up Check\n\n**Goal: close the open items.**\n\n- Scope: defects', 'QA Follow-Up Check Goal: close the open items. Scope: defects'],
    ['**G', 'G'],
    ['- [ ] Confirm the list\n- [x] Done', 'Confirm the list Done'],
    ['| Item | Owner |\n|---|---|\n| Confirm scope | QA 2 |', 'Item Owner Confirm scope QA 2'],
    ['See [the doc](https://example.com/a) and `code`', 'See the doc and code'],
    ['```ts\nconst a = 1;\n```', 'const a = 1;'],
    ['2 * 3 * 4 and snake_case_name', '2 * 3 * 4 and snake_case_name'],
    ['1. first\n2. second', 'first second'],
    ['> quoted _text_', 'quoted text'],
    ['![chart](https://x/y.png)', 'chart'],
    ['---', ''],
    ['', ''],
  ];
  for (const [input, expected] of vectors) assert.equal(markdownPlainText(input), expected, JSON.stringify(input));
});

test('only a shared Bot message preview is flattened; a person\'s and a recalled message stay as stored', () => {
  const bot = { kind: 'shared_bot' as const, sharedBotId: 'bot-aaaaaaaa', displayName: 'Fixture Bot' };
  const markdown = '# QA Follow-Up Check **Goal**';
  assert.equal(pointerPreview(last(1, { preview: markdown, author: bot }), uid, 'en', () => 'Fixture Bot'), 'Fixture Bot: QA Follow-Up Check Goal');
  assert.equal(pointerPreview(last(1, { preview: markdown }), uid, 'en', () => 'Bob'), `Bob: ${markdown}`);
  assert.equal(pointerPreview(last(1, { preview: '2 * 3 * 4 # keep' }), uid, 'en'), '2 * 3 * 4 # keep');
  assert.equal(pointerPreview(last(1, { preview: '**G…', author: bot }), uid, 'en'), 'G…');
  assert.equal(pointerPreview(last(1, { preview: '---', author: bot }), uid, 'zh-Hans'), '[非文本消息]', 'a preview with no text left falls back like an empty one');
  assert.equal(pointerPreview(last(1, { preview: '# gone', recalled: true, author: bot }), uid, 'en'), 'Message recalled');
  const row = conversation('p', { kind: 'bot_dm', lastMessage: last(1, { preview: '**Done**', author: bot }) });
  assert.equal(conversationPreview(row, uid, 'en'), 'Done');
});

// ── Workspace ──

function workspaceFixture(setup: (fake: FakeTeams) => void = () => {}, options: ConstructorParameters<typeof TeamsWorkspace>[2] = {}) {
  const fake = new FakeTeams();
  fake.teams = [team('team-aaaa'), team('team-bbbb', { generation: 2 })];
  fake.conversations.set('team-aaaa', [conversation('chan-a', { lastSeq: 5, lastReadSeq: 2, unreadCount: 3, lastMessage: last(5) }), conversation('dm-a', { kind: 'dm', lastSeq: 1, lastReadSeq: 1 })]);
  fake.conversations.set('team-bbbb', [conversation('chan-b', { lastSeq: 4, lastReadSeq: 2, unreadCount: 2, lastMessage: last(4) })]);
  fake.threads.set('chan-a', [message(1), message(2), message(3), message(4), message(5)]);
  fake.bots = [botCard()];
  setup(fake);
  const storage = memoryStorage();
  const workspace = new TeamsWorkspace(fake.api, uid, { storage: () => storage, environment: new EventTarget(), refreshDelay: 5, ...options });
  return { fake, workspace, storage, snapshot: (): TeamsSnapshot => workspace.getSnapshot() };
}

test('the first team opens with its detail, controller, conversations and Bot cards', async context => {
  const { workspace, snapshot } = workspaceFixture(); context.after(() => workspace.close());
  assert.equal(snapshot().loading, true);
  await until(() => snapshot().conversations.length === 2 && snapshot().bots.length === 1, 'the first team to load');
  const current = snapshot();
  assert.equal(current.loading, false); assert.equal(current.selectedTeamId, 'team-aaaa'); assert.equal(current.team?.name, 'Team team-aaaa');
  assert.equal(current.detail?.team.id, 'team-aaaa'); assert.deepEqual(current.teams.map(value => value.id), ['team-aaaa', 'team-bbbb']);
  assert.ok(current.messaging); assert.equal(current.selectedConversationId, ''); assert.equal(current.botsUnverified, false);
  assert.deepEqual(current.directory.map(value => value.uid), ['alice', 'bob', 'owner']);
});

function previewStorage() {
  const records = new Map<string, string>();
  return { records, getItem: (key: string) => records.get(key) ?? null,
    setItem: (key: string, value: string) => { records.set(key, value); }, removeItem: (key: string) => { records.delete(key); } };
}

test('a warm switcher starts the scoped Firestore watch without restoring team permissions', async context => {
  const storage = previewStorage();
  const cache = teamListCache('local', uid, storage);
  const first = workspaceFixture(undefined, { listCache: cache });
  await until(() => !!first.snapshot().detail);
  first.workspace.selectTeam('team-bbbb');
  first.workspace.close();
  const raw = [...storage.records.values()][0]!;
  assert.doesNotMatch(raw, /role|duties|members|messages|invite|conversations/);
  let finish!: () => void;
  const second = workspaceFixture(fake => {
    fake.list = () => new Promise(resolve => { finish = () => resolve({ teams: fake.teams }); });
  }, { listCache: cache });
  context.after(() => second.workspace.close());
  assert.equal(second.snapshot().teamPreview?.selectedTeamId, 'team-bbbb');
  assert.deepEqual(second.snapshot().teams, []);
  assert.equal(second.snapshot().team, undefined);
  assert.deepEqual(second.snapshot().messaging?.scope, { teamId: 'team-bbbb', generation: 2 });
  assert.deepEqual(second.fake.detailCalls, []);
  second.workspace.selectTeam('team-aaaa');
  assert.equal(second.snapshot().teamPreview?.selectedTeamId, 'team-aaaa');
  assert.equal(second.fake.watches[0]?.open, false);
  assert.equal(second.fake.watches.at(-1)?.scope.teamId, 'team-aaaa');
  finish();
  await until(() => !!second.snapshot().detail);
  assert.equal(second.snapshot().selectedTeamId, 'team-aaaa');
  assert.equal(second.snapshot().teamPreview, undefined);
  assert.deepEqual(second.fake.detailCalls, ['team-aaaa']);
});

test('cached rows and selected messages are usable while HTTP is pending, then refresh in place', async context => {
  const cache = teamListCache('demo', uid, previewStorage());
  cache.save([team('team-aaaa')], 'team-aaaa');
  let finish!: () => void;
  const { workspace, snapshot, fake } = workspaceFixture(value => {
    value.list = () => new Promise(resolve => { finish = () => resolve({ teams: value.teams }); });
    const deliver = value.deliver.bind(value);
    value.deliver = watch => deliver(watch, true);
  }, { listCache: cache });
  context.after(() => workspace.close());
  await until(() => snapshot().conversations.length === 2);
  assert.equal(snapshot().loading, true);
  assert.equal(snapshot().team, undefined);
  workspace.selectConversation('chan-a');
  await until(() => snapshot().messages.length === 5);
  const model = snapshot().messaging;
  const active = fake.watches.at(-1)!;
  finish();
  await until(() => !!snapshot().detail);
  assert.equal(snapshot().messaging, model);
  assert.equal(active.open, true);
  assert.equal(snapshot().selectedConversationId, 'chan-a');
  fake.invalidate();
  assert.equal(snapshot().directoryDuringRefresh, true);
  assert.equal(snapshot().detail, null);
  active.next({ ...active.scope, uid, kind: 'directory', conversations: [], fromCache: false });
  assert.equal(snapshot().directoryDuringRefresh, false);
  assert.equal(snapshot().conversations.length, 0);
});

test('a different membership generation replaces the preview listener and rejects late cache results', async context => {
  const cache = teamListCache('demo', uid, previewStorage());
  cache.save([team('team-aaaa', { generation: 7 })], 'team-aaaa');
  const { workspace, snapshot, fake } = workspaceFixture(undefined, {
    listCache: cache, initialTeamId: 'team-aaaa', initialTeamGeneration: 7, initialConversationId: 'chan-a',
  });
  context.after(() => workspace.close());
  assert.equal(snapshot().selectedConversationId, 'chan-a');
  const old = fake.watches[0]!;
  await until(() => !!snapshot().detail);
  assert.equal(old.open, false);
  assert.equal(snapshot().messaging?.scope.generation, 1);
  assert.equal(snapshot().selectedConversationId, '', 'the previous membership cannot choose a chat in the new one');
  old.next({ ...old.scope, uid, kind: 'directory', conversations: [conversation('obsolete')], fromCache: true });
  assert.equal(snapshot().conversations.some(row => row.id === 'obsolete'), false);
});

test('expiry, corrupt storage, account changes and unavailable storage cannot restore private names', () => {
  const storage = previewStorage();
  const cache = teamListCache('one', uid, storage);
  cache.save([team('team-aaaa')], 'team-aaaa');
  const [key, raw] = [...storage.records][0]!;
  assert.equal(teamListCache('two', uid, storage).read(), undefined);
  assert.ok(cache.read()?.teams.length);
  storage.setItem(key, JSON.stringify({ ...JSON.parse(raw), savedAt: Date.now() - 301_000 }));
  assert.deepEqual(cache.read(), { selectedTeamId: 'team-aaaa', teams: [] });
  storage.setItem(key, '{');
  assert.equal(cache.read(), undefined);
  storage.setItem(key, raw);
  assert.equal(teamListCache('one', 'another', storage).read(), undefined);
  assert.equal(cache.read(), undefined);
  const unavailable = () => { throw new Error('storage denied'); };
  const blocked = teamListCache('one', uid, { getItem: unavailable, setItem: unavailable, removeItem: unavailable });
  blocked.save([team('team-aaaa')], 'team-aaaa');
  assert.equal(blocked.read(), undefined);
});

test('a slow or failed list cannot keep an expired preview visible', async context => {
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  const cache = teamListCache('demo', uid, previewStorage());
  cache.save([team('team-aaaa')], 'team-aaaa');
  context.mock.timers.tick(299_900);
  const { workspace, snapshot } = workspaceFixture(fake => { fake.list = () => new Promise(() => {}); }, { listCache: cache });
  context.after(() => workspace.close());
  assert.equal(snapshot().teamPreview?.selectedTeamId, 'team-aaaa');
  context.mock.timers.tick(101);
  assert.equal(snapshot().teamPreview, undefined);
  assert.equal(snapshot().loading, true);
});

test('a removed team cannot be revived by a stale selection or a failed leave refetch', async context => {
  const cache = teamListCache('demo', uid, previewStorage());
  cache.save([team('team-aaaa'), team('team-gone')], 'team-gone');
  const { fake, workspace, snapshot } = workspaceFixture(undefined, { listCache: cache });
  context.after(() => workspace.close());
  assert.equal(snapshot().teamPreview?.selectedTeamId, 'team-gone');
  await until(() => !!snapshot().detail);
  assert.equal(snapshot().selectedTeamId, 'team-aaaa');
  assert.equal(cache.read()?.teams.some(row => row.id === 'team-gone'), false);
  assert.deepEqual(fake.detailCalls, ['team-aaaa']);
  let fail!: () => void;
  fake.list = () => new Promise((_resolve, reject) => { fail = () => reject(new Error('SERVICE_UNAVAILABLE')); });
  const leaving = workspace.execute({ action: 'leave', teamId: 'team-aaaa', generation: 1 });
  await until(() => !!fail);
  assert.equal(cache.read(), undefined);
  assert.equal(snapshot().teams.some(row => row.id === 'team-aaaa'), false);
  assert.equal(snapshot().team, undefined);
  fail(); await leaving;
  assert.equal(snapshot().team, undefined);
  assert.equal(cache.read(), undefined);
});

test('initialTeamId picks the team to open when it is listed', async context => {
  const { workspace, snapshot } = workspaceFixture(() => {}, { initialTeamId: 'team-bbbb' }); context.after(() => workspace.close());
  await until(() => snapshot().selectedTeamId === 'team-bbbb' && !!snapshot().messaging, 'team B');
  assert.equal(snapshot().team?.generation, 2);
});

test('openConversation before the list arrives opens that team and conversation', async context => {
  const { workspace, snapshot } = workspaceFixture(); context.after(() => workspace.close());
  workspace.openConversation('team-bbbb', 'chan-b');
  await until(() => snapshot().selectedTeamId === 'team-bbbb' && snapshot().selectedConversationId === 'chan-b', 'team B, chan-b');
});

test('openConversation after the list moves to another team and conversation, and within the open team', async context => {
  const { workspace, snapshot } = workspaceFixture(); context.after(() => workspace.close());
  await until(() => snapshot().conversations.length === 2, 'team A');
  workspace.openConversation('team-aaaa', 'dm-a');
  await until(() => snapshot().selectedConversationId === 'dm-a', 'dm-a in the open team');
  workspace.openConversation('team-bbbb', 'chan-b');
  await until(() => snapshot().selectedTeamId === 'team-bbbb' && snapshot().selectedConversationId === 'chan-b', 'team B, chan-b');
});

test('openConversation of a team the viewer is not in leaves that team missing from the list', async context => {
  const { workspace, snapshot } = workspaceFixture(); context.after(() => workspace.close());
  workspace.openConversation('team-zzzz', 'chan-z');
  await until(() => !snapshot().loading, 'the list');
  assert.ok(!snapshot().teams.some(value => value.id === 'team-zzzz'));
  assert.notEqual(snapshot().selectedTeamId, 'team-zzzz', 'the chat pane reads this as no access');
});

test('clicking the active channel keeps its subscription and message rows', async context => {
  const { fake, workspace, snapshot } = workspaceFixture();
  context.after(() => workspace.close());
  await until(() => snapshot().conversations.length === 2);
  workspace.selectConversation('chan-a');
  await until(() => snapshot().messages.length === 5);
  const rows = snapshot().messages;
  const watch = fake.open('team-aaaa', 'chan-a')[0];
  workspace.selectConversation('chan-a');
  assert.equal(snapshot().messages, rows);
  assert.equal(fake.open('team-aaaa', 'chan-a')[0], watch);
});

test('switching teams closes the previous controller and leaves no listeners on the inactive team', async context => {
  const { fake, workspace, snapshot } = workspaceFixture(); context.after(() => workspace.close());
  await until(() => snapshot().conversations.length === 2, 'team A');
  workspace.selectConversation('chan-a'); await until(() => snapshot().messages.length === 5, 'the open thread');
  const first = snapshot().messaging!;
  assert.equal(fake.open('team-aaaa', 'chan-a').length, 1);
  workspace.selectTeam('team-bbbb');
  await until(() => snapshot().conversations.some(value => value.id === 'chan-b'), 'team B');
  assert.notEqual(snapshot().messaging, first);
  await assert.rejects(first.queue('create', 'late'), /INVALID_INPUT/, 'the previous controller is closed');
  assert.equal(fake.open('team-aaaa', 'chan-a').length, 0, 'its message listener is released');
  assert.equal(fake.open('team-bbbb').length, 1, 'team B has one listener: its controller');
  assert.equal(fake.open('team-aaaa', '').length,0);
  assert.equal(snapshot().selectedTeamId, 'team-bbbb'); assert.equal(snapshot().team?.generation, 2);
  assert.equal(snapshot().detail?.team.id, 'team-bbbb');
  // Back to A: the conversation that was open is open again, and B is counted by a listener.
  workspace.selectTeam('team-aaaa');
  await until(() => snapshot().selectedConversationId === 'chan-a' && snapshot().messages.length === 5, 'the remembered conversation');
  assert.equal(fake.open('team-aaaa', '').length, 0, 'the selected team does not also keep an unread listener');
  assert.equal(fake.open('team-bbbb', '').length,0);
});

test('opening and switching Teams only load the selected detail and release inactive roster watches', async context => {
  const leases: Array<{ id: string; open: boolean; emit(snapshot: TeamRosterSnapshot): void }> = [];
  const { fake, workspace, snapshot } = workspaceFixture(value => {
    value.teams.push(team('team-cccc', { generation: 3 }));
    for (const summary of value.teams) value.details.set(summary.id, {
      team: summary, members: members('alice', 'bob'), invites: [], rosterRevision: '',
    });
    value.api.watchTeamRoster = (scope, emit) => {
      const lease = { id: scope.teamId, open: true, emit };
      leases.push(lease);
      return () => { lease.open = false; };
    };
  });
  context.after(() => workspace.close());
  await until(() => snapshot().detail?.team.id === 'team-aaaa');
  assert.equal(fake.listCalls, 1);
  assert.deepEqual(fake.detailCalls, ['team-aaaa']);

  workspace.selectTeam('team-bbbb');
  await until(() => snapshot().detail?.team.id === 'team-bbbb');
  workspace.selectTeam('team-cccc');
  await until(() => snapshot().detail?.team.id === 'team-cccc');
  assert.deepEqual(leases.filter(lease => lease.open).map(lease => lease.id), ['team-cccc']);
  const current = fake.details.get('team-cccc')!;
  fake.details.set('team-cccc', { ...current, team: { ...current.team, memberCount: 3 }, rosterRevision: '2:0' });
  leases[0]!.emit({ invalidated: true });
  leases[1]!.emit({ revision: '1:0' });
  leases[2]!.emit({ revision: '' });
  leases[2]!.emit({ revision: '2:0' });
  await until(() => snapshot().detail?.rosterRevision === '2:0');
  assert.equal(fake.listCalls, 1);
  assert.deepEqual(fake.detailCalls, ['team-aaaa', 'team-bbbb', 'team-cccc', 'team-cccc']);
  assert.equal(snapshot().teams.find(row => row.id === 'team-cccc')!.memberCount, 3);

  workspace.close();
  assert.equal(leases.some(lease => lease.open), false);
});

test('a roster refresh cannot apply a different membership generation before the Team index', async context => {
  let notify: ((snapshot: TeamRosterSnapshot) => void) | undefined;
  const { fake, workspace, snapshot } = workspaceFixture(value => {
    value.api.watchTeamRoster = (_scope, next) => {
      notify = next;
      return () => {};
    };
  });
  context.after(() => workspace.close());
  await until(() => snapshot().detail?.team.generation === 1 && !!notify);
  const original = snapshot().authority;
  const updated = team('team-aaaa', { role: 'member', generation: 4 });
  fake.teams[0] = updated;
  fake.details.set(updated.id, { team: updated, members: members('alice'), invites: [], rosterRevision: '4:0' });
  let resolveIndex: (() => void) | undefined;
  fake.list = () => new Promise(resolve => { resolveIndex = () => resolve({ teams: [...fake.teams] }); });
  notify!({ revision: '4:0' });
  await until(() => !!resolveIndex);
  assert.equal(snapshot().detail, null);
  assert.ok(snapshot().authority > original);
  resolveIndex!();
  await until(() => snapshot().detail?.team.generation === 4);
  assert.equal(snapshot().team?.role, 'member');
});

test('explicit directory watching respects projected counters and membership fencing', async context => {
  const { fake, workspace, snapshot } = workspaceFixture(()=>{}, {maxWatchedTeams:1}); context.after(() => workspace.close());
  await until(() => snapshot().unreadByTeam['team-aaaa'] === 3 && snapshot().unreadByTeam['team-bbbb'] === 2, 'both counts');
  assert.equal(snapshot().totalUnread, 5);
  const [light] = fake.open('team-bbbb');
  assert.equal(light!.conversationId, '', 'no message query for a team that is not open');
  fake.emit(light!, { kind: 'read', conversationId: 'chan-b', lastReadSeq: 4 });
  assert.equal(snapshot().unreadByTeam['team-bbbb'], 2, 'a cursor alone does not clear a recipient count');
  fake.emit(light!, { kind: 'read', conversationId: 'chan-b', lastReadSeq: 4,
    unreadCount: 0, unreadSourceCursor: 4, unreadSourceRevision: 4, unreadStateRevision: 2 });
  assert.equal(snapshot().unreadByTeam['team-bbbb'], 0); assert.equal(snapshot().totalUnread, 3);
  fake.emit(light!, { kind: 'read', conversationId: 'chan-b', lastReadSeq: 1, fromCache: true });
  assert.equal(snapshot().unreadByTeam['team-bbbb'], 0, 'read marks never step back');
  fake.emit(light!, { kind: 'read', conversationId: 'unknown', lastReadSeq: 9 });
  fake.conversations.set('team-bbbb', [
    conversation('chan-b', { lastSeq: 9, lastReadSeq: 4, unreadCount: 5, unreadSourceCursor: 9,
      unreadSourceRevision: 9, unreadStateRevision: 2 }),
    conversation('other', { lastSeq: 3, lastReadSeq: 0, unreadCount: 3 }),
  ]);
  fake.deliver(light!);
  assert.equal(snapshot().unreadByTeam['team-bbbb'], 8, 'a directory refresh keeps the higher read cursor');
  // Snapshots of another account or generation are ignored.
  light!.next({ uid: 'mallory', ...light!.scope, kind: 'directory', fromCache: false, conversations: [] });
  light!.next({ uid, teamId: 'team-bbbb', generation: 99, kind: 'directory', fromCache: false, conversations: [] });
  assert.equal(snapshot().unreadByTeam['team-bbbb'], 8);
  const projection = { kind: 'read' as const, conversationId: 'chan-b', lastReadSeq: 4, unreadCount: 1, unreadSourceRevision: 9, unreadStateRevision: 3 };
  fake.emit(light!, projection);
  assert.equal(snapshot().unreadByTeam['team-bbbb'], 4, 'the projected incoming count excludes the viewer’s own messages');
  fake.emit(light!, { ...projection, unreadCount: 5, unreadSourceRevision: 8, fromCache: true });
  assert.equal(snapshot().unreadByTeam['team-bbbb'], 4);
  // A listener error stops that team's count; the next refresh starts it again.
  fake.emit(light!, { kind: 'error', error: 'MEMBERSHIP_REQUIRED' });
  assert.equal(light!.open, false); assert.equal('team-bbbb' in snapshot().unreadByTeam, false);
  await workspace.refresh();
  await until(() => fake.open('team-bbbb').length === 1 && 'team-bbbb' in snapshot().unreadByTeam, 'the restarted listener');
});

test('an inactive team changing membership generation drops its previous count while its new listener loads', async context => {
  const { fake, workspace, snapshot } = workspaceFixture(() => {}, { maxWatchedTeams: 1 });
  context.after(() => workspace.close());
  await until(() => snapshot().unreadByTeam['team-bbbb'] === 2);
  const originalWatch = fake.api.watchMessages;
  fake.api.watchMessages = (scope, ...args) => scope.teamId === 'team-bbbb' && scope.generation === 3
    ? () => {} : originalWatch(scope, ...args);
  fake.teams = fake.teams.map(value => value.id === 'team-bbbb' ? { ...value, generation: 3 } : value);
  await workspace.refresh();
  assert.equal(snapshot().unreadByTeam['team-bbbb'], undefined);
});

test('unread: at most maxWatchedTeams other teams get a listener', async context => {
  const { fake, workspace, snapshot } = workspaceFixture(value => { value.teams = ['team-aaaa', 'team-bbbb', 'team-cccc', 'team-dddd'].map(id => team(id)); }, { maxWatchedTeams: 2 });
  context.after(() => workspace.close());
  await until(() => !snapshot().loading && !!snapshot().messaging, 'load'); await settle();
  assert.deepEqual(['team-bbbb', 'team-cccc', 'team-dddd'].map(id => fake.open(id).length), [1, 1, 0]);
});

test('execute runs one command at a time and refetches afterwards', async context => {
  let release!: (value: { teamId?: string }) => void;
  const { fake, workspace, snapshot } = workspaceFixture(value => { value.execute = command => { value.teamCommands.push(command); return new Promise(resolve => { release = resolve; }); }; });
  context.after(() => workspace.close());
  await until(() => !!snapshot().messaging, 'load');
  const listed = fake.listCalls;
  const first = workspace.execute({ action: 'create', teamId: 'team-cccc', name: 'Third' });
  assert.equal(snapshot().busy, true);
  assert.equal(await workspace.execute({ action: 'create', teamId: 'team-dddd', name: 'Fourth' }), false);
  assert.deepEqual(fake.teamCommands.map(value => value.action), ['create']);
  fake.teams.push(team('team-cccc', { generation: 3 }));
  release({ teamId: 'team-cccc' });
  assert.equal(await first, true);
  assert.equal(snapshot().busy, false); assert.ok(fake.listCalls > listed);
  assert.equal(snapshot().selectedTeamId, 'team-cccc', 'the created team opens');
  assert.equal(snapshot().team?.generation, 3);
});

test('execute: an invite shows its link; a failure keeps its code', async context => {
  const code = 'A'.repeat(32);
  const { fake, workspace, snapshot } = workspaceFixture(value => { value.execute = async command => { value.teamCommands.push(command); if (command.action === 'join') throw new Error('INVITE_UNAVAILABLE'); return { code }; }; });
  context.after(() => workspace.close());
  await until(() => !!snapshot().messaging, 'load');
  assert.equal(await workspace.execute({ action: 'invite', name: 'Fixture invitation', teamId: 'team-aaaa', requestId: 'request-1', role: 'member', maxUses: 1, ttlSeconds: 3600 }), true);
  assert.equal(snapshot().inviteLink, `https://lingxios.net/open/team/join?code=${code}`);
  assert.equal(await workspace.execute({ action: 'join', code, requestId: 'request-2' }), false);
  assert.equal(snapshot().error, 'INVITE_UNAVAILABLE'); assert.equal(snapshot().busy, false);
  assert.equal(fake.teamCommands.length, 2);
});

test('execute: a result that arrives after an invalidation is not applied', async context => {
  let release!: (value: { code?: string; teamId?: string }) => void;
  const { fake, workspace, snapshot } = workspaceFixture(value => { value.execute = () => new Promise(resolve => { release = resolve; }); });
  context.after(() => workspace.close());
  await until(() => !!snapshot().messaging, 'load');
  const pending = workspace.execute({ action: 'invite', name: 'Fixture invitation', teamId: 'team-aaaa', requestId: 'request-1', role: 'member', maxUses: 1, ttlSeconds: 3600 });
  fake.invalidate();
  release({ code: 'B'.repeat(32) });
  assert.equal(await pending, false);
  assert.equal(snapshot().inviteLink, '', 'a link for the old view is never shown');
  const created = workspace.execute({ action: 'create', teamId: 'team-cccc', name: 'Third' });
  fake.invalidate(); fake.teams.push(team('team-cccc')); release({ teamId: 'team-cccc' });
  assert.equal(await created, false); assert.equal(snapshot().selectedTeamId, 'team-aaaa', 'the new team is not selected on a stale authority');
});

test('join: fresh same-account membership reconciles a success invalidated during dispatch', async context => {
  const target = team('team-joined', { generation: 7 });
  const { fake, workspace, snapshot } = workspaceFixture(); context.after(() => workspace.close());
  await until(() => !!snapshot().detail, 'initial detail');
  fake.execute = async () => { fake.invalidate(); return { teamId: target.id, generation: 7, alreadyMember: false }; };
  fake.details.set(target.id, { team: target, members: [{ uid, displayName: 'Alice', role: 'member', generation: 7 }], invites: [] });
  fake.teams.push(target);
  assert.equal(await workspace.execute({ action: 'join', code: 'A'.repeat(32), requestId: 'join-race' }), true);
  assert.equal(snapshot().selectedTeamId, target.id); assert.equal(snapshot().detail?.team.generation, 7);
  assert.equal(snapshot().busy, false); assert.equal(snapshot().error, '');
});

test('join: invalidated success confirms verified self/detail while the remaining team list stays loading', async context => {
  const { fake, workspace, snapshot } = workspaceFixture(); context.after(() => workspace.close());
  await until(() => !!snapshot().detail, 'initial detail');
  fake.execute = async () => { fake.invalidate(); return { teamId: 'team-aaaa', generation: 1, alreadyMember: true }; };
  fake.list = () => new Promise(() => {});
  assert.equal(await workspace.execute({ action: 'join', code: 'A'.repeat(32), requestId: 'join-list-pending' }), true);
  assert.equal(snapshot().detail?.team.id, 'team-aaaa'); assert.equal(snapshot().busy, false);
  assert.equal(snapshot().detail?.members.find(member => member.uid === uid)?.generation, 1);
  assert.equal(snapshot().loading, true, 'the outstanding list has not completed');
  assert.deepEqual(snapshot().teams.map(value => value.id), ['team-aaaa'], 'only the verified Team is reconciled');
});

for (const invalid of ['revoked', 'unavailable', 'account-changed', 'wrong-team', 'missing-self', 'team-generation', 'self-generation'] as const) {
  test(`join: fresh membership proof rejects ${invalid} after an invalidated success`, async context => {
    const target = team('team-joined', { generation: 7 });
    const { fake, workspace, snapshot } = workspaceFixture(); context.after(() => workspace.close());
    await until(() => !!snapshot().detail, 'initial detail');
    fake.execute = async () => { fake.invalidate(); return { teamId: target.id, generation: 7 }; };
    const detail = fake.detail;
    fake.detail = async id => {
      if (id !== target.id) return detail(id);
      if (invalid === 'revoked') throw new Error('MEMBERSHIP_REQUIRED');
      if (invalid === 'unavailable') throw new Error('SERVICE_UNAVAILABLE');
      if (invalid === 'account-changed') throw new Error('INVALID_SESSION');
      return { team: { ...target, ...(invalid === 'wrong-team' ? { id: 'team-other' } : {}), ...(invalid === 'team-generation' ? { generation: 8 } : {}) },
        members: [{ uid: invalid === 'missing-self' ? 'other-account' : uid, displayName: 'Alice', role: 'member', generation: invalid === 'self-generation' ? 8 : 7 }], invites: [] };
    };
    assert.equal(await workspace.execute({ action: 'join', code: 'A'.repeat(32), requestId: 'join-rejected' }), false);
    assert.notEqual(snapshot().selectedTeamId, target.id);
  });
}

for (const interruption of ['invalidation', 'close'] as const) {
  test(`join: ${interruption} while current membership proof is pending ${interruption === 'close' ? 'rejects the old response' : 'still confirms the verified join'}`, async context => {
    const target = team('team-joined', { generation: 7 });
    const { fake, workspace, snapshot } = workspaceFixture(); context.after(() => workspace.close());
    await until(() => !!snapshot().detail, 'initial detail');
    fake.execute = async () => { fake.invalidate(); return { teamId: target.id, generation: 7 }; };
    let release: ((detail: Awaited<ReturnType<typeof fake.detail>>) => void) | undefined;
    const detail = fake.detail;
    fake.detail = id => id === target.id ? new Promise(resolve => { release = resolve; }) : detail(id);
    const pending = workspace.execute({ action: 'join', code: 'A'.repeat(32), requestId: 'join-interrupted' });
    await until(() => !!release, 'membership proof pending');
    if (interruption === 'close') workspace.close(); else fake.invalidate();
    release!({ team: target, members: [{ uid, displayName: 'Alice', role: 'member', generation: 7 }], invites: [] });
    // The proof is account-scoped HTTP: a cache invalidation cannot make a server-successful join fail; only close does.
    if (interruption === 'close') { assert.equal(await pending, false); assert.notEqual(snapshot().selectedTeamId, target.id); }
    else { assert.equal(await pending, true); assert.equal(snapshot().selectedTeamId, target.id); }
  });
}

for (const generation of [undefined, 0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
  test(`join: a success without a valid returned membership generation (${generation}) is rejected`, async context => {
    const { fake, workspace, snapshot } = workspaceFixture(); context.after(() => workspace.close());
    await until(() => !!snapshot().detail, 'initial detail');
    fake.execute = async () => ({ teamId: 'team-joined', generation });
    assert.equal(await workspace.execute({ action: 'join', code: 'A'.repeat(32), requestId: 'join-no-generation' }), false);
    assert.equal(snapshot().error, 'STALE_MEMBERSHIP'); assert.notEqual(snapshot().selectedTeamId, 'team-joined');
  });
}

test('execute: leaving or deleting drops the selection at once, even after an invalidation, and opens the next team', async context => {
  let release!: (value: object) => void;
  const { fake, workspace, snapshot } = workspaceFixture(value => { value.execute = () => new Promise(resolve => { release = resolve; }); });
  context.after(() => workspace.close());
  await until(() => !!snapshot().messaging, 'load');
  const first = snapshot().messaging!;
  const leaving = workspace.execute({ action: 'leave', teamId: 'team-aaaa', generation: 1 });
  fake.invalidate();
  fake.teams = fake.teams.filter(value => value.id !== 'team-aaaa');
  release({});
  assert.equal(await leaving, false, 'the invalidated view ignores the result');
  assert.equal(snapshot().inviteLink, '');
  await until(() => snapshot().selectedTeamId === 'team-bbbb' && snapshot().detail?.team.id === 'team-bbbb', 'the next team');
  await assert.rejects(first.queue('create', 'late'), /INVALID_INPUT/);
  assert.equal(fake.open('team-aaaa').length, 0);
});

test('an older refresh that finishes last never overwrites a newer one', async context => {
  const gates: ((teams: ReturnType<typeof team>[]) => void)[] = [];
  const { fake, workspace, snapshot } = workspaceFixture(value => { value.list = () => new Promise(resolve => { gates.push(teams => resolve({ teams })); }); });
  context.after(() => workspace.close());
  await until(() => gates.length === 1, 'the first list request');
  void workspace.refresh(); await until(() => gates.length === 2, 'the second list request');
  gates[1]!([team('team-aaaa'), team('team-bbbb')]);
  await until(() => snapshot().teams.length === 2, 'the newer result');
  gates[0]!([team('team-aaaa')]);
  await settle();
  assert.deepEqual(snapshot().teams.map(value => value.id), ['team-aaaa', 'team-bbbb']);
  assert.ok(fake.open('team-aaaa').length > 0);
});

test('an invalidating change hides teams and detail at once, then refetches', async context => {
  const { fake, workspace, snapshot } = workspaceFixture(); context.after(() => workspace.close());
  await until(() => snapshot().unreadByTeam['team-aaaa'] === 3 && !!snapshot().detail, 'load');
  const before = snapshot();
  fake.invalidate();
  const during = snapshot();
  assert.deepEqual(during.teams, []); assert.equal(during.detail, null); assert.equal(during.loading, true); assert.equal(during.inviteLink, '');
  assert.ok(during.authority > before.authority);
  assert.equal(during.selectedTeamId, 'team-aaaa', 'the selection is kept');
  assert.equal(during.team?.id, 'team-aaaa', 'the open conversations stay');
  assert.equal(during.messaging, before.messaging, 'their controller is untouched');
  assert.equal('team-bbbb' in during.unreadByTeam, false, 'other teams\' unread is hidden too');
  assert.equal(fake.open('team-bbbb').length, 0);
  await until(() => snapshot().teams.length === 2 && snapshot().detail !== null && !snapshot().loading, 'the refetch');
  assert.equal(snapshot().messaging, before.messaging, 'refetching the same generation keeps the controller');
  assert.equal(fake.open('team-bbbb').length,0);
  // A change that is not an invalidation refetches without hiding anything.
  const listed = fake.listCalls;
  fake.invalidate(false);
  assert.equal(snapshot().teams.length, 2);
  await until(() => fake.listCalls > listed, 'a plain refetch');
});

test('a connectivity failure keeps what is shown; a verdict hides it', async context => {
  const { fake, workspace, snapshot } = workspaceFixture(); context.after(() => workspace.close());
  await until(() => !!snapshot().messaging && snapshot().detail !== null, 'load');
  fake.list = async () => { throw new TypeError('Failed to fetch'); };
  await workspace.refresh();
  assert.equal(snapshot().teams.length, 2); assert.ok(snapshot().detail); assert.equal(snapshot().error, 'Failed to fetch');
  fake.list = async () => { throw new Error('SERVICE_UNAVAILABLE'); };
  await workspace.refresh();
  assert.equal(snapshot().teams.length, 2); assert.equal(snapshot().error, 'SERVICE_UNAVAILABLE');
  fake.list = async () => { throw new Error('SIGN_IN_REQUIRED'); };
  await workspace.refresh();
  assert.deepEqual(snapshot().teams, []); assert.equal(snapshot().detail, null); assert.equal(snapshot().error, 'SIGN_IN_REQUIRED');
  assert.equal(snapshot().team, undefined); assert.equal(snapshot().messaging, undefined);
  assert.equal(snapshot().loading, false);
});

test('the selection follows the list: a team that disappears hands over to the next one', async context => {
  const { fake, workspace, snapshot } = workspaceFixture(); context.after(() => workspace.close());
  await until(() => !!snapshot().messaging && snapshot().detail !== null, 'load');
  const first = snapshot().messaging!;
  fake.teams = [team('team-bbbb', { generation: 2 })];
  await workspace.refresh();
  await until(() => snapshot().selectedTeamId === 'team-bbbb' && snapshot().detail?.team.id === 'team-bbbb', 'team B');
  assert.notEqual(snapshot().messaging, first);
  fake.teams = [];
  await workspace.refresh();
  assert.equal(snapshot().selectedTeamId, ''); assert.equal(snapshot().messaging, undefined); assert.equal(snapshot().team, undefined);
  assert.equal(fake.openWatches, 0, 'nothing keeps listening');
  fake.teams = [team('team-aaaa')];
  await workspace.refresh();
  await until(() => snapshot().selectedTeamId === 'team-aaaa' && !!snapshot().messaging, 'a team again');
});

test('a new membership generation replaces the controller; the same generation keeps it', async context => {
  const { fake, workspace, snapshot } = workspaceFixture(); context.after(() => workspace.close());
  await until(() => !!snapshot().messaging, 'load');
  const first = snapshot().messaging!;
  await workspace.refresh(); assert.equal(snapshot().messaging, first);
  fake.teams = [team('team-aaaa', { generation: 5 }), team('team-bbbb', { generation: 2 })];
  await workspace.refresh();
  assert.notEqual(snapshot().messaging, first); assert.equal(snapshot().messaging!.scope.generation, 5);
  await assert.rejects(first.queue('create', 'late'), /INVALID_INPUT/);
});

test('close releases every listener and the workspace stops reacting', async context => {
  const { fake, workspace, snapshot } = workspaceFixture(); context.after(() => workspace.close());
  await until(() => snapshot().unreadByTeam['team-aaaa'] === 3 && !!snapshot().messaging, 'load');
  workspace.selectConversation('chan-a'); await settle();
  assert.equal(fake.openWatches,1); assert.ok(fake.changed.size >= 1); assert.ok(fake.signals.size >= 2);
  let notified = 0; workspace.subscribe(() => { notified++; });
  const listed = fake.listCalls;
  workspace.close();
  assert.equal(fake.openWatches, 0); assert.equal(fake.changed.size, 0); assert.equal(fake.signals.size, 0);
  fake.invalidate(); fake.signal({ bots: true }); await settle(); await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(notified, 0); assert.equal(fake.listCalls, listed);
  assert.equal(await workspace.execute({ action: 'create', teamId: 'team-cccc', name: 'x' }), false);
  assert.equal(await workspace.markRead('chan-a'), false);
  workspace.close();
});

test('closing while a command is in flight ignores its result', async context => {
  let release!: (value: object) => void;
  const { workspace, snapshot } = workspaceFixture(value => { value.execute = () => new Promise(resolve => { release = resolve; }); });
  await until(() => !!snapshot().messaging, 'load');
  const pending = workspace.execute({ action: 'create', teamId: 'team-cccc', name: 'x' });
  workspace.close(); release({ teamId: 'team-cccc' });
  assert.equal(await pending, false);
  context.after(() => workspace.close());
});

test('online refetches teams and conversations; focus only the conversations unless there is an error', async context => {
  const environment = new EventTarget();
  const { fake, workspace, snapshot } = workspaceFixture(() => {}, { environment }); context.after(() => workspace.close());
  await until(() => !!snapshot().messaging && snapshot().detail !== null, 'load'); await settle();
  let listed = fake.listCalls;
  environment.dispatchEvent(new Event('focus')); await settle(); assert.equal(fake.listCalls, listed);
  environment.dispatchEvent(new Event('online')); await until(() => fake.listCalls > listed, 'an online refetch');
  fake.list = async () => { throw new Error('SERVICE_UNAVAILABLE'); }; await workspace.refresh();
  fake.list = async () => { fake.listCalls++; return { teams: structuredClone(fake.teams) }; };
  listed = fake.listCalls;
  environment.dispatchEvent(new Event('focus')); await until(() => fake.listCalls > listed, 'a focus retry after an error');
  await until(() => snapshot().error === '', 'the error to clear');
});

test('Bot cards load with the team, reload on a Bot signal, and an unverifiable list is reported', async context => {
  const { fake, workspace, snapshot } = workspaceFixture(); context.after(() => workspace.close());
  await until(() => snapshot().bots.length === 1, 'the Bot list');
  const listed = fake.commands.find(value => value.action === 'listSharedBots')!; assert.equal(listed.action, 'listSharedBots'); assert.equal('schemaVersion' in listed && listed.schemaVersion, 1);
  const loaded = () => fake.commands.filter(value => value.action === 'listSharedBots').length, before = loaded();
  fake.signal({ conversationId: 'chan-a' }); await settle(); assert.equal(loaded(), before, 'a conversation signal does not reload Bots');
  fake.bots = [botCard(), botCard({ sharedBotId: 'owner:x:y', name: 'Second' })];
  fake.signal({ bots: true }); await until(() => snapshot().bots.length === 2, 'two Bots');
  fake.messages = async () => { throw new Error('SERVICE_UNAVAILABLE'); };
  fake.signal(); await until(() => snapshot().botsUnverified, 'the warning');
  assert.deepEqual(snapshot().bots, []);
  // Switching teams starts from no cards rather than the previous team's.
  workspace.selectTeam('team-bbbb'); assert.deepEqual(snapshot().bots, []); assert.equal(snapshot().botsUnverified, false);
});

test('createConversation puts the viewer first, trims the title and requires usable Bots', async context => {
  const { fake, workspace, snapshot } = workspaceFixture(value => { value.bots = [botCard(), botCard({ sharedBotId: 'owner:x:y', name: 'Off', permitted: false })]; });
  context.after(() => workspace.close());
  const messages = fake.messages;
  fake.messages = async <T>(command: MessageCommand) => {
    const result = await messages<T>(command);
    if (command.action === 'createConversation') {
      const { conversationId, kind, title, participantUids } = command.payload;
      const rows = fake.conversations.get(command.teamId) ?? [];
      const participants = participantUids.map(uid => `user:${uid}`);
      fake.conversations.set(command.teamId, [...rows, conversation(conversationId, { kind, title, participants })]);
    }
    return result;
  };
  await until(() => snapshot().bots.length === 2 && snapshot().offline === false, 'load');
  assert.equal(await workspace.createConversation('group', '  Crew  ', ['bob'], ['owner:x:y']), false);
  assert.equal(snapshot().actionError, 'BOT_USE_REQUIRED'); assert.equal(fake.commands.some(value => value.action === 'create'), false);
  assert.equal(await workspace.createConversation('group', '  Crew  ', ['bob'], [botCard().sharedBotId]), true);
  assert.equal(snapshot().actionError, '');
  const sent = await until(() => fake.commands.some(value => value.action === 'createConversation'), 'the create command').then(() => fake.commands.find(value => value.action === 'createConversation')!);
  assert.equal(sent.action, 'createConversation'); if (sent.action !== 'createConversation') return;
  assert.deepEqual({ ...sent.payload, conversationId: '' }, { conversationId: '', kind: 'group', title: 'Crew', participantUids: ['alice', 'bob'], sharedBotIds: [botCard().sharedBotId] });
  assert.equal(snapshot().messaging!.selected, sent.payload.conversationId, 'the new conversation is selected');
});

test('run keeps one messaging action at a time and records a failure as a code', async context => {
  const { workspace, snapshot } = workspaceFixture(); context.after(() => workspace.close());
  await until(() => !!snapshot().messaging, 'load');
  let finish!: () => void;
  const slow = workspace.run(() => new Promise<void>(resolve => { finish = resolve; }));
  assert.equal(snapshot().messageBusy, true);
  assert.equal(await workspace.run(async () => { throw new Error('never runs'); }), false);
  finish(); assert.equal(await slow, true); assert.equal(snapshot().messageBusy, false);
  assert.equal(await workspace.run(async () => { throw new Error('INVALID_INPUT'); }), false); assert.equal(snapshot().actionError, 'INVALID_INPUT');
  assert.equal(await workspace.run(async () => { throw 'plain'; }), false); assert.equal(snapshot().actionError, 'UNKNOWN');
  await workspace.attempt(async () => undefined); assert.equal(snapshot().actionError, '', 'the next action clears the last failure');
});

test('openBotDm opens the viewer\'s existing DM and only creates one when there is none or a fresh one is asked for', async context => {
  const card = botCard();
  const { fake, workspace, snapshot } = workspaceFixture(value => {
    value.bots = [card]; value.conversations.set('team-aaaa', [conversation('bot-chat', { kind: 'bot_dm', participants: ['user:alice', `shared_bot:${card.sharedBotId}`] }), conversation('their-chat', { kind: 'bot_dm', participants: ['user:bob', `shared_bot:${card.sharedBotId}`] })]);
  });
  context.after(() => workspace.close());
  await until(() => snapshot().conversations.length === 2 && snapshot().bots.length === 1, 'load');
  assert.equal(await workspace.openBotDm(card), true);
  assert.equal(snapshot().selectedConversationId, 'bot-chat');
  assert.equal(fake.commands.some(value => value.action === 'createConversation'), false);
  assert.equal(await workspace.openBotDm(card, true), true);
  await until(() => fake.commands.some(value => value.action === 'createConversation'), 'a fresh DM');
  const created = fake.commands.find(value => value.action === 'createConversation')!;
  assert.equal(created.action === 'createConversation' && created.payload.kind, 'bot_dm'); assert.deepEqual(created.action === 'createConversation' && created.payload.participantUids, ['alice']);
  assert.equal(await workspace.openBotDm({ ...card, permitted: false }), false); assert.equal(snapshot().actionError, 'BOT_USE_REQUIRED');
  await assert.rejects(workspace.startBotDm({ ...card, state: 'paused' }), /BOT_USE_REQUIRED/);
});

test('markRead: the open conversation goes through the controller, any other with the same read command up to lastSeq', async context => {
  const { fake, workspace, snapshot } = workspaceFixture(); context.after(() => workspace.close());
  await until(() => snapshot().conversations.length === 2, 'load');
  workspace.selectConversation('chan-a'); await until(() => snapshot().messages.length === 5 && !snapshot().offline, 'the thread online');
  const reads = () => fake.commands.filter(value => value.action === 'read');
  assert.equal(await workspace.markRead(), true);
  assert.deepEqual(reads().map(value => value.action === 'read' && [value.conversationId, value.lastReadSeq]), [['chan-a', 5]]);
  assert.equal(await workspace.markRead('dm-a'), true, 'nothing unread: nothing sent');
  assert.equal(reads().length, 1);
  fake.conversations.set('team-aaaa', [conversation('chan-a', { lastSeq: 5, lastReadSeq: 5 }), conversation('dm-a', { kind: 'dm', lastSeq: 8, lastReadSeq: 3 })]);
  fake.deliver(fake.open('team-aaaa', 'chan-a')[0]!);
  await until(() => snapshot().conversations.find(value => value.id === 'dm-a')?.lastSeq === 8, 'the new directory');
  assert.equal(await workspace.markRead('dm-a'), true);
  assert.deepEqual(reads().at(-1), { action: 'read', teamId: 'team-aaaa', generation: 1, conversationId: 'dm-a', lastReadSeq: 8 });
  assert.equal(snapshot().conversations.find(row => row.id === 'dm-a')?.lastReadSeq, 8, 'the closed row also applies the acknowledged cursor');
  fake.messages = async () => { throw new Error('STALE_MEMBERSHIP'); };
  fake.conversations.set('team-aaaa', [conversation('chan-a', { lastSeq: 5, lastReadSeq: 5 }), conversation('dm-a', { kind: 'dm', lastSeq: 9, lastReadSeq: 3 })]);
  fake.deliver(fake.open('team-aaaa', 'chan-a')[0]!);
  await until(() => snapshot().conversations.find(value => value.id === 'dm-a')?.lastSeq === 9, 'the next directory');
  assert.equal(await workspace.markRead('dm-a'), false); assert.equal(snapshot().actionError, 'STALE_MEMBERSHIP');
});

test('explicit reads use the visible personal revisions for a closed DM and a channel whose history is still loading', async context => {
  const calls: unknown[][] = [];
  const { workspace, snapshot } = workspaceFixture(fake => {
    const read = { lastSeq: 7, lastReadSeq: 7, unreadCount: 0, manualUnread: true, manualUnreadRevision: 4,
      pendingActionRevision: 5, failureRevision: 6 };
    fake.conversations.set('team-aaaa', [conversation('chan-a', read), conversation('dm-a', { kind: 'dm', ...read })]);
    fake.api.readVisible = async (...args) => { calls.push(args); };
  });
  context.after(() => workspace.close());
  await until(() => snapshot().conversations.length === 2);
  assert.equal(await workspace.markRead('dm-a'), true);
  workspace.selectConversation('chan-a');
  assert.deepEqual(snapshot().messages, []);
  assert.equal(await workspace.markRead(), true);
  const team = { teamId: 'team-aaaa', generation: 1 };
  assert.deepEqual(calls, [[team, 'dm-a', 7, 4, 5, 6], [team, 'chan-a', 7, 4, 5, 6]]);
});

test('drafts are kept per team and conversation until they are emptied', async context => {
  const { workspace, snapshot } = workspaceFixture(); context.after(() => workspace.close());
  await until(() => !!snapshot().messaging, 'load');
  workspace.setDraft('chan-a', 'half a thought'); workspace.setDraft('dm-a', 'other');
  assert.equal(workspace.draft('chan-a'), 'half a thought'); assert.equal(workspace.draft('dm-a'), 'other'); assert.equal(workspace.draft('none'), '');
  workspace.selectTeam('team-bbbb'); assert.equal(workspace.draft('chan-a'), '', 'another team has its own');
  workspace.selectTeam('team-aaaa'); assert.equal(workspace.draft('chan-a'), 'half a thought');
  workspace.setDraft('chan-a', ''); assert.equal(workspace.draft('chan-a'), '');
});

test('draft storage reads only the structured record and writes text and ranges together', async context => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const values = new Map<string, string>();
  const writes: string[] = [];
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { writes.push(key); values.set(key, value); },
    removeItem: (key: string) => values.delete(key),
  } });
  context.after(() => { if (previous) Object.defineProperty(globalThis, 'localStorage', previous); else Reflect.deleteProperty(globalThis, 'localStorage'); });
  const key = `${uid}:team-aaaa:1:draft-migration`, id = 'draft-migration';
  const mentions = [{ userId: 'bob', offset: 0, length: 10 }];
  values.set('lingxi.teamStructuredDraft.v1.' + key, JSON.stringify({ text: '@Mary Jane', entities: mentions }));
  const { workspace, snapshot } = workspaceFixture(); context.after(() => workspace.close());
  await until(() => !!snapshot().messaging, 'load');
  assert.deepEqual(workspace.draftMentions(id), mentions);
  writes.length = 0;
  workspace.setDraft(id, '@Mary Jane, hi');
  assert.deepEqual(writes, ['lingxi.teamStructuredDraft.v1.' + key]);
  assert.deepEqual(JSON.parse(values.get(writes[0]!)!), { text: '@Mary Jane, hi', entities: mentions });
  workspace.setDraft(id, '');
  assert.equal(workspace.draft(id), '');
  assert.equal([...values.keys()].some(key => key.endsWith(':draft-migration')), false);
});

test('selecting the open team or an unknown team changes nothing', async context => {
  const { fake, workspace, snapshot } = workspaceFixture(); context.after(() => workspace.close());
  await until(() => !!snapshot().messaging && snapshot().detail !== null, 'load');
  const before = snapshot(), calls = fake.listCalls;
  workspace.selectTeam('team-aaaa'); workspace.selectTeam('nope'); await settle();
  assert.equal(snapshot().messaging, before.messaging); assert.equal(fake.listCalls, calls);
});

test('subscribe notifies on change and stops after unsubscribe; snapshots keep their identity between changes', async context => {
  const { workspace, snapshot } = workspaceFixture(); context.after(() => workspace.close());
  await until(() => !!snapshot().messaging, 'load'); await settle();
  assert.equal(workspace.getSnapshot(), workspace.getSnapshot());
  let seen = 0; const stop = workspace.subscribe(() => { seen++; });
  workspace.selectConversation('chan-a'); await until(() => seen > 0, 'a notification');
  stop(); const frozen = seen; workspace.selectConversation('dm-a'); await settle();
  assert.equal(seen, frozen);
});

// ── Direct messages, load errors, Bot list state ──

test('findDm finds the viewer\'s own two-person dm with someone, and nothing else', () => {
  const rows = [
    conversation('group', { kind: 'group', participants: ['user:alice', 'user:bob', 'user:cy'] }),
    conversation('theirs', { kind: 'dm', participants: ['user:bob', 'user:cy'] }),
    conversation('mine', { kind: 'dm', participants: ['user:alice', 'user:bob'] }),
    conversation('bot', { kind: 'bot_dm', participants: ['user:alice', 'user:bob', 'bot:x'] }),
    conversation('crowd', { kind: 'dm', participants: ['user:alice', 'user:bob', 'user:cy'] }),
  ];
  assert.equal(findDm(rows, 'alice', 'bob')?.id, 'mine');
  assert.equal(findDm(rows, 'alice', 'cy'), undefined, 'neither a group nor someone else\'s dm is the viewer\'s dm');
  assert.equal(findDm(rows, 'bob', 'cy')?.id, 'theirs');
  assert.equal(findDm([], 'alice', 'bob'), undefined);
});

test('defaultConversationTitle lists everyone with the creator first, and stops before it passes the limit', () => {
  const people = members('alice', 'bob', 'owner');
  assert.equal(defaultConversationTitle(['bob', 'owner'], people, 'alice'), 'Alice, Bob, Owner');
  assert.equal(defaultConversationTitle(['owner', 'alice', 'bob'], people, 'alice'), 'Alice, Owner, Bob', 'the creator is not listed twice');
  assert.equal(defaultConversationTitle(['bob', 'owner'], people, 'alice', 12), 'Alice, Bob', 'a name that does not fit is left out whole');
  assert.equal(defaultConversationTitle(['bob'], people, 'alice', 3), 'Ali', 'the first name is cut when it alone is too long');
  assert.equal(defaultConversationTitle(['stranger'], people, 'alice'), 'Alice, Member', 'people the directory does not list');
  // conversationLabel recognizes the generated title and shows only the others.
  const dm = conversation('d', { kind: 'group', title: 'Alice, Bob, Owner', participants: ['user:alice', 'user:bob', 'user:owner'] });
  assert.equal(conversationLabel(dm, people, 'alice'), 'Bob, Owner');
  assert.equal(conversationLabel({ ...dm, title: 'Launch crew' }, people, 'alice'), 'Launch crew', 'a name someone chose is kept');
});

test('loadError: a failed refetch is reported and the next good one clears it, without discarding what is shown', async context => {
  const { fake, workspace, snapshot } = workspaceFixture(); context.after(() => workspace.close());
  await until(() => !!snapshot().detail && snapshot().conversations.length === 2, 'loaded');
  assert.equal(snapshot().loadError, ''); assert.equal(snapshot().error, '');
  const detail = fake.detail;
  fake.detail = async () => { throw new Error('SERVICE_UNAVAILABLE'); };
  await workspace.refresh();
  assert.equal(snapshot().loadError, 'SERVICE_UNAVAILABLE'); assert.equal(snapshot().error, 'SERVICE_UNAVAILABLE');
  assert.deepEqual(snapshot().teams.map(value => value.id), ['team-aaaa', 'team-bbbb'], 'the team list is kept'); assert.equal(snapshot().conversations.length, 2, 'and so are the conversations');
  fake.detail = detail;
  await workspace.refresh();
  assert.equal(snapshot().loadError, ''); assert.equal(snapshot().error, ''); assert.equal(snapshot().detail?.team.id, 'team-aaaa');
  // The team list itself failing is reported the same way.
  fake.list = async () => { throw new Error('SERVICE_UNAVAILABLE'); };
  await workspace.refresh();
  assert.equal(snapshot().loadError, 'SERVICE_UNAVAILABLE'); assert.equal(snapshot().teams.length, 2);
});

test('botsLoaded: true once the Bot list has been fetched, kept when a later fetch fails, reset for another team', async context => {
  const { fake, workspace, snapshot } = workspaceFixture(); context.after(() => workspace.close());
  assert.equal(snapshot().botsLoaded, false);
  await until(() => snapshot().botsLoaded, 'the first Bot list');
  assert.equal(snapshot().bots.length, 1); assert.equal(snapshot().botsUnverified, false);
  const messages = fake.messages;
  fake.messages = async () => { throw new Error('SERVICE_UNAVAILABLE'); };
  await workspace.refreshBots();
  assert.equal(snapshot().botsUnverified, true); assert.equal(snapshot().botsLoaded, true, 'the list was known once; availability is what is unverified'); assert.equal(snapshot().bots.length, 0);
  fake.messages = messages;
  await workspace.refreshBots();
  assert.equal(snapshot().botsUnverified, false); assert.equal(snapshot().bots.length, 1);
  fake.messages = () => new Promise(() => {});
  workspace.selectTeam('team-bbbb');
  assert.equal(snapshot().botsLoaded, false, 'another team\'s Bots are not known yet'); assert.equal(snapshot().bots.length, 0);
});

test('session loss locks delivery and reauthentication resumes the exact team journal', async context => {
  const fake = new FakeTeams();
  const storage = memoryStorage();
  fake.teams = [team('team-aaaa')];
  fake.conversations.set('team-aaaa', [conversation('chan-a'), conversation('chan-b')]);
  const workspace = new TeamsWorkspace(fake.api, uid, { storage: () => storage, environment: new EventTarget() });
  context.after(() => workspace.close());
  await until(() => workspace.getSnapshot().conversations.length === 2);
  const original = workspace.getSnapshot().messaging!;
  original.setDeliveryEnabled(false);
  workspace.selectConversation('chan-a');
  await original.queue('create', 'Draft A');
  workspace.selectConversation('chan-b');
  await original.queue('create', 'Draft B');
  const before = original.state.outbox.map(row => row.command);
  fake.emit(fake.open('team-aaaa', 'chan-b')[0]!, { kind: 'error', error: 'INVALID_SESSION' });
  assert.equal(original.isClosed, true);
  assert.equal(original.state.outbox.length, 0);
  assert.deepEqual([...storage.records.values()][0]!.outbox.map(row => row.command), before);
  workspace.reconnect();
  await until(() => fake.commands.filter(row => row.action === 'mutate').length === 2);
  assert.deepEqual(fake.commands.filter(row => row.action === 'mutate'), before);
  assert.notEqual(workspace.getSnapshot().messaging, original);
});

test('successful empty drafts are cached, failed reads retry and other workspace writes invalidate', async context => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const data = new Map<string, string>();
  let reads = 0;
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem(key: string) {
      if (key.endsWith(':empty-test') && ++reads === 1) throw new Error('storage unavailable');
      return data.get(key) ?? null;
    },
    setItem(key: string, value: string) { data.set(key, value); },
    removeItem(key: string) { data.delete(key); },
  } });
  context.after(() => { if (previous) Object.defineProperty(globalThis, 'localStorage', previous); else Reflect.deleteProperty(globalThis, 'localStorage'); });
  const a = workspaceFixture(), b = workspaceFixture();
  context.after(() => { a.workspace.close(); b.workspace.close(); });
  await until(() => !!a.snapshot().messaging && !!b.snapshot().messaging);
  for (let i = 0; i < 100; i++) assert.equal(a.workspace.draft('empty-test'), '');
  assert.equal(reads, 2);
  b.workspace.setDraft('empty-test', 'other workspace');
  assert.equal(a.workspace.draft('empty-test'), 'other workspace');
  b.workspace.setDraft('empty-test', '');
  assert.equal(a.workspace.draft('empty-test'), '');
  const before = reads;
  assert.equal(a.workspace.draft('empty-test'), '');
  assert.equal(reads, before);
});
