import assert from 'node:assert/strict';
import test from 'node:test';
import { Timestamp } from 'firebase/firestore';
import { firestoreMessage, firestoreLastMessage, watchFirestoreMessages, watchFirestoreTeamRoster } from '../../../packages/teams/firestore.js';
import { emptyProjection, mergeConversation, mergeDirectory, type MessageSnapshot, type TeamConversation } from '../../../packages/teams/messages.js';

type Last = NonNullable<TeamConversation['lastMessage']>;
const scope = { teamId: 'test-team', generation: 1 }, uid = 'alice';
const base: TeamConversation = { id: 'test-chat', kind: 'group', title: 'Fixture', participants: ['user:alice', 'user:bob'], lastSeq: 2, lastChangeSeq: 2, lastReadSeq: 0 };
const at = '2026-11-02T10:00:00.000Z';
const last = (seq: number, more: Partial<Last> = {}): Last => ({ id: `message-${seq}`, seq, at, preview: `Body ${seq}`, author: { kind: 'user', uid: 'bob' }, ...more });
const withLast = (value: Last | undefined, more: Partial<TeamConversation> = {}): TeamConversation => ({ ...base, ...more, ...(value ? { lastMessage: value } : {}) });

test('conversation merge: rows without a lastMessage stay exactly as they were', () => {
  const merged = mergeConversation(undefined, base);
  assert.deepEqual(merged, base); assert.ok(!('lastMessage' in merged));
  assert.equal(mergeConversation(base, { ...base }), base);
});

test('conversation merge: the higher seq wins and an edit or recall at the same seq replaces the preview', () => {
  const old = withLast(last(2));
  assert.deepEqual(mergeConversation(undefined, old).lastMessage, last(2));
  assert.equal(mergeConversation(old, withLast(last(3), { lastSeq: 3 })).lastMessage!.id, 'message-3'); // a newer message
  assert.equal(mergeConversation(old, withLast(last(1))).lastMessage!.id, 'message-2'); // a stale cache snapshot never steps back
  const edited = mergeConversation(old, withLast(last(2, { preview: 'Edited body' })));
  assert.equal(edited.lastMessage!.preview, 'Edited body'); assert.notEqual(edited, old);
  const recalled = mergeConversation(edited, withLast(last(2, { preview: '', recalled: true })));
  assert.equal(recalled.lastMessage!.preview, ''); assert.equal(recalled.lastMessage!.recalled, true);
  assert.equal(mergeConversation(old, withLast(undefined)).lastMessage, old.lastMessage); // a dropped or missing pointer keeps the last good one
  assert.equal(mergeConversation(old, withLast(undefined)), old);
});

test('conversation merge: an identical pointer keeps the row identity, any visible difference does not', () => {
  const old = withLast(last(2));
  assert.equal(mergeConversation(old, withLast(last(2))), old); // a fresh but equal object from the next snapshot
  for (const change of [{ preview: 'Other' }, { recalled: true as const }, { at: '2026-11-02T10:00:01.000Z' }, { id: 'message-9' }, { author: { kind: 'shared_bot' as const, displayName: 'Helper', sharedBotId: 'assistant-fixture' } },
    { author: { kind: 'user' as const, uid: 'carol' } }, { author: { kind: 'user' as const, uid: 'bob', displayName: 'Robert' } }]) {
    const next = mergeConversation(old, withLast(last(2, change)));
    assert.notEqual(next, old, JSON.stringify(change));
  }
});

test('a directory listener handoff cannot restore text from before an edit or recall', () => {
  const original = withLast(last(2));
  const updated = withLast(last(2, { preview: 'Corrected' }), { lastChangeSeq: 4 });
  const recalled = withLast(last(2, { preview: '', recalled: true }), { lastChangeSeq: 5 });
  assert.equal(mergeConversation(updated, original), updated);
  assert.equal(mergeConversation(recalled, updated), recalled);
  assert.equal(mergeConversation(recalled, { ...updated, lastChangeSeq: 5 }), recalled);
  assert.equal(mergeConversation(recalled, withLast(last(3), { lastSeq: 3, lastChangeSeq: 6 })).lastMessage?.id, 'message-3');
});

test('directory merge: unchanged snapshots reuse the projection and a preview change replaces only that row', () => {
  const other: TeamConversation = { ...base, id: 'other-chat', lastMessage: last(1) };
  let state = mergeDirectory(emptyProjection(uid, scope), [withLast(last(2)), other], true);
  assert.equal(mergeDirectory(state, [withLast(last(2)), { ...other, lastMessage: last(1) }], true), state);
  const next = mergeDirectory(state, [withLast(last(2, { preview: 'Edited body' })), { ...other, lastMessage: last(1) }], true);
  assert.notEqual(next, state);
  assert.equal(next.conversations.find(value => value.id === 'test-chat')!.lastMessage!.preview, 'Edited body');
  assert.equal(next.conversations.find(value => value.id === 'other-chat'), state.conversations.find(value => value.id === 'other-chat'));
  state = next;
  assert.equal(mergeDirectory(state, [withLast(last(2, { preview: 'Edited body' })), { ...other, lastMessage: last(1) }], true), state);
});

test('Firestore pointer: timestamps become ISO strings and every field of the full shape is kept', () => {
  const value = { id: 'message-5', seq: 5, at: Timestamp.fromDate(new Date(at)), preview: 'Hello there', author: { kind: 'shared_bot', displayName: 'Helper', sharedBotId: 'assistant-fixture' } };
  assert.deepEqual(firestoreLastMessage(value), { id: 'message-5', seq: 5, at, preview: 'Hello there', author: { kind: 'shared_bot', displayName: 'Helper', sharedBotId: 'assistant-fixture' } });
  assert.deepEqual(firestoreLastMessage({ ...value, author: { kind: 'user', uid: 'bob' }, preview: '', recalled: true }),
    { id: 'message-5', seq: 5, at, preview: '', recalled: true, author: { kind: 'user', uid: 'bob' } });
  assert.equal(firestoreLastMessage({ ...value, at: null })!.at, null, 'a write made on this device that the server has not stamped yet');
});

test('Firestore pointer: null is a conversation with no message yet, and anything but the whole pointer is a data error', () => {
  const stamp = Timestamp.fromDate(new Date(at)), whole = { id: 'message-2', seq: 2, at: stamp, preview: 'Hi', author: { kind: 'user', uid: 'bob' } };
  assert.equal(firestoreLastMessage(null), undefined);
  assert.ok(firestoreLastMessage(whole));
  const { author: _author, ...withoutAuthor } = whole, { preview: _preview, ...withoutPreview } = whole, { at: _at, ...withoutTime } = whole;
  for (const value of [
    undefined, 0, 'message-2', [], {}, { id: 'message-2' }, { seq: 2 },
    { id: 'message-2', seq: 2, at: stamp }, // written before previews existed
    withoutAuthor, withoutPreview, withoutTime,
    { ...whole, id: '' }, { ...whole, id: 7 }, { ...whole, seq: '2' }, { ...whole, seq: 2.5 }, { ...whole, seq: Number.NaN }, { ...whole, at: '2026-11-02' },
    { ...whole, preview: 7 }, { ...whole, preview: null }, { ...whole, recalled: false }, { ...whole, recalled: 'yes' },
    ...[null, 'bob', [], {}, { kind: 'user' }, { kind: 'user', uid: '' }, { kind: 'user', uid: 5 }, { uid: 'bob' }, { kind: 'robot', uid: 'bob' }, { kind: 'shared_bot', uid: 'owner' }, { kind: 'shared_bot', displayName: 'Helper', sharedBotId: '' }]
      .map(author => ({ ...whole, author })),
  ]) assert.throws(() => firestoreLastMessage(value), { message: 'INVALID_DATA' }, JSON.stringify(value));
});

type Listener = { path: string; next(snapshot: unknown): void; fail(error: { code: string }): void };
test('roster reattaches its terminal listener and waits for server confirmation', context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const watches: Array<Pick<Listener, 'next' | 'fail'>> = [];
  let stops = 0;
  const sdk = { doc: () => ({}), onSnapshot(_ref: unknown, _opt: unknown, next: Listener['next'], fail: Listener['fail']) {
    watches.push({ next, fail });
    return () => { stops++; };
  } } as unknown as typeof import('firebase/firestore');
  const updates: import('../../../packages/teams').TeamRosterSnapshot[] = [];
  const stop = watchFirestoreTeamRoster(sdk, {} as never, scope.teamId, value => updates.push(value));
  context.after(stop);
  const value = (seconds: number, fromCache = false) => ({ metadata: { fromCache }, get: () => ({ seconds, nanoseconds: 0 }) });
  watches[0]!.next(value(1));
  watches[0]!.next(value(1, true));
  assert.deepEqual(updates, [{ revision: '1:0' }], 'a metadata-only cache transition keeps the confirmed roster');
  watches[0]!.fail({ code: 'unavailable' });
  watches[0]!.next(value(2));
  assert.deepEqual(updates, [{ revision: '1:0' }, { invalidated: true }]);
  context.mock.timers.tick(1000);
  assert.equal(watches.length, 2);
  watches[1]!.next(value(2, true));
  watches[1]!.next(value(3));
  assert.deepEqual(updates, [{ revision: '1:0' }, { invalidated: true }, { revision: '3:0' }]);
  stop();
  assert.equal(stops, 2);
});

function watch(conversationId = '', reads?: { getDocsFromCache(): Promise<unknown>; getDocs(): Promise<unknown>; getDocFromCache?(): Promise<unknown> }, authorize = true, db = {} as never, current = () => true) {
  const listeners: Listener[] = [];
  let stopped = 0;
  const target = (kind: string, path: unknown[]) => ({ kind, path: path.filter(part => typeof part === 'string').join('/') });
  const sdk = {
    collection: (_db: unknown, ...path: string[]) => target('collection', path),
    doc: (_db: unknown, ...path: string[]) => target('doc', path),
    query: (source: { path: string }, ...parts: { order?: string }[]) => ({ kind: 'query',
      path: source.path + (parts.some(part => part.order === 'lastMessage.at') ? '/recent' : '') }),
    where: () => ({}), limit: () => ({}), orderBy: (order: string) => ({ order }),
    onSnapshot: (source: { kind: string; path: string }, _options: unknown, next: Listener['next'], fail: Listener['fail']) => {
      listeners.push({ path: `${source.kind}:${source.path}`, next, fail }); return () => { stopped++; };
    },
    ...reads,
  } as unknown as typeof import('firebase/firestore');
  const received: MessageSnapshot[] = [];
  const stop = watchFirestoreMessages(sdk, db, uid, scope, conversationId, value => received.push(value), current, undefined, !!reads?.getDocFromCache);
  const on = (path: string) => listeners.find(value => value.path === path)!;
  const confirm = () => on('doc:teams/test-team/members/alice').next({ data: () => ({ generation: 1 }), metadata: { fromCache: false } });
  if (authorize) confirm();
  const document = (id: string, value: Record<string, unknown>) => ({ id, data: () => ({ kind: 'group', title: id, participants: ['user:alice'], lastSeq: 2, lastChangeSeq: 2, lastMessage: null, ...value }) });
  const directory = (docs: unknown[]) => on('query:teams/test-team/conversations').next({ size: docs.length, metadata: { fromCache: false }, docChanges: () => [], docs });
  const indexBuilding = () => on('query:teams/test-team/conversations/recent').fail({ code:'failed-precondition' });
  const member = on('doc:teams/test-team/members/alice');
  return { received, directory, document, confirm, stop, on, registered: () => listeners.length, stopped: () => stopped, indexBuilding, member,
    signals: on('collection:teams/test-team/signals'),
    latestPublic: () => listeners.filter(l => l.path.endsWith('/signals')).at(-1)!,
    latestPrivate: () => listeners.filter(l => l.path.endsWith('/botViews/1/changes')).at(-1)!,
    privateSignals: on('collection:teams/test-team/members/alice/botViews/1/changes') };
}

test('Desktop directory cache needs a matching member lease and cannot replace a faster live result', async context => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  context.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  let lease = Date.now();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => String(lease) } });
  for (const mode of ['hit', 'expired', 'stale', 'live', 'closed']) {
    lease = Date.now() - (mode === 'expired' ? 301000 : 0);
    const metadata = { fromCache: true };
    let reads = 0;
    const chat = watch('', {
      getDocFromCache: async () => ({ metadata, data: () => ({ generation: mode === 'stale' ? 2 : 1 }) }),
      getDocsFromCache: async () => {
        reads++;
        await Promise.resolve();
        return { metadata, docs: [chat.document('cached-row', {})] };
      },
      getDocs: async () => { throw new Error('unexpected network read'); },
    }, false);
    if (mode === 'live') { chat.confirm(); chat.directory([chat.document('live-row', {})]); }
    if (mode === 'closed') chat.stop();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, mode === 'expired' ? 0 : 1);
    const ids = chat.received.flatMap(event => event.kind === 'directory' ? event.conversations.map(row => row.id) : []);
    assert.deepEqual(ids, mode === 'hit' ? ['cached-row'] : mode === 'live' ? ['live-row'] : [], mode);
    chat.stop();
  }
});

test('only an initial server-confirmed missing member is eligible for a cache check', () => {
  for (const reason of ['initial', 'lost', 'generation', 'denied']) {
    const chat = watch('', undefined, reason === 'lost');
    if (reason === 'denied') chat.member.fail({ code: 'permission-denied' });
    else {
      if (reason === 'initial') {
        chat.member.next({ data: () => undefined, metadata: { fromCache: true } });
        assert.equal(chat.received.length, 0);
      }
      chat.member.next({ data: () => reason === 'generation' ? { generation: 2 } : undefined, metadata: { fromCache: false } });
    }
    const event = chat.received.at(-1);
    assert.ok(event?.kind === 'error');
    assert.equal(event.error, reason === 'denied' ? 'MEMBERSHIP_REQUIRED' : 'STALE_MEMBERSHIP');
    assert.equal(!!event.initialMemberMissing, reason === 'initial');
    assert.equal(chat.stopped(), 5);
  }
});

test('a full directory keeps its deterministic ID window while the activity index builds', () => {
  const chat = watch();
  chat.directory(Array.from({ length:50 }, (_, n) => chat.document('chat-' + n, {})));
  assert.ok(chat.received.some(event => event.kind === 'directory' && event.fromCache));
  chat.indexBuilding();
  const latest = chat.received.at(-1);
  assert.ok(latest?.kind === 'directory' && !latest.fromCache);
  assert.equal(latest.conversations.length, 50);
  assert.equal(latest.conversations[0]!.id, 'chat-0');
  chat.stop();
});

test('switching conversations starts the SDK cache before authorization and the server read without waiting for cache', async context => {
  type Page = Awaited<ReturnType<typeof import('firebase/firestore')['getDocs']>>;
  let resolveCache!: (page: Page) => void, resolveServer!: (page: Page) => void;
  const cache = new Promise<Page>(resolve => { resolveCache = resolve; });
  const server = new Promise<Page>(resolve => { resolveServer = resolve; });
  const calls: string[] = [];
  const chat = watch('test-chat', {
    getDocsFromCache() { calls.push('cache'); return cache; },
    getDocs() { calls.push('server'); return server; },
  }, false);
  context.after(chat.stop);
  const page = (text: string) => ({
    size: 1, metadata: { fromCache: false },
    docs: [{ id: 'message-2', data: () => ({ author: { kind: 'user', uid }, seq: 2, text }) }],
  }) as Page;
  assert.deepEqual(calls, ['cache']);
  chat.directory([chat.document('test-chat', {})]);
  assert.deepEqual(calls, ['cache'], 'the remote read still requires confirmed access');
  chat.confirm();
  assert.deepEqual(calls, ['cache', 'server']);
  resolveServer(page('fresh'));
  await server;
  resolveCache(page('stale'));
  await cache;
  await Promise.resolve();
  assert.deepEqual(chat.received.flatMap(value => value.kind === 'messages' ? value.messages.map(message => message.text) : []), ['fresh']);
});

test('returning to a cached conversation shows its messages as soon as access is confirmed', async context => {
  const cached = Promise.resolve({
    size: 1,
    docs: [{ id: 'message-2', data: () => ({ author: { kind: 'user', uid }, seq: 2, text: 'Cached message' }) }],
  });
  const chat = watch('test-chat', { getDocsFromCache: () => cached, getDocs: () => new Promise(() => {}) }, false);
  context.after(chat.stop);
  chat.directory([chat.document('test-chat', {})]);
  await cached;
  assert.ok(!chat.received.some(value => value.kind === 'messages'));
  chat.confirm();
  await new Promise(resolve => setImmediate(resolve));
  const initial = chat.received.find(value => value.kind === 'messages');
  assert.ok(initial?.fromCache);
  assert.equal(initial.messages[0].text, 'Cached message');
});

test('directory snapshots carry each conversation lastMessage through the Firestore watcher', () => {
  const { received, directory, document, stop } = watch();
  directory([
    document('with-preview', { lastMessage: { id: 'message-2', seq: 2, at: Timestamp.fromDate(new Date(at)), preview: 'Hello', author: { kind: 'user', uid: 'bob' } } }),
    document('recalled', { lastMessage: { id: 'message-3', seq: 3, at: Timestamp.fromDate(new Date(at)), preview: '', recalled: true, author: { kind: 'shared_bot', displayName: 'Helper', sharedBotId: 'assistant-fixture' } } }),
    document('empty', {}),
  ]);
  stop();
  const rows = new Map(received.find((value): value is Extract<MessageSnapshot, { kind: 'directory' }> => value.kind === 'directory')!.conversations.map(value => [value.id, value]));
  assert.deepEqual(rows.get('with-preview')!.lastMessage, { id: 'message-2', seq: 2, at, preview: 'Hello', author: { kind: 'user', uid: 'bob' } });
  assert.deepEqual(rows.get('recalled')!.lastMessage, { id: 'message-3', seq: 3, at, preview: '', recalled: true, author: { kind: 'shared_bot', displayName: 'Helper', sharedBotId: 'assistant-fixture' } });
  assert.ok(!('lastMessage' in rows.get('empty')!));
  assert.ok(!received.some(value => value.kind === 'error'));
});

test('a conversation whose pointer breaks the contract stops the listeners with INVALID_DATA instead of being shown half-parsed', () => {
  const stamp = Timestamp.fromDate(new Date(at));
  for (const lastMessage of [{ id: 'message-2', seq: 2, at: stamp }, 'oops', {}]) {
    const { received, directory, document, stopped } = watch();
    directory([document('fine', {}), document('broken', { lastMessage })]);
    assert.ok(!received.some(value => value.kind === 'directory'), 'no directory with a guessed row');
    const failure = received.find((value): value is Extract<MessageSnapshot, { kind: 'error' }> => value.kind === 'error');
    assert.equal(failure?.error, 'INVALID_DATA', JSON.stringify(lastMessage));
    assert.equal(stopped(), 5, 'the member, directory, team signal, private Bot and inbox signal listeners are released');
    directory([document('fine', {})]);
    assert.equal(received.filter(value => value.kind === 'error').length, 1, 'and nothing arrives afterwards');
  }
});

test('SDK message reader rejects retired Bot author format', () => { assert.throws(() => firestoreMessage('old-message', { seq: 1, author: { kind: 'bot', uid: 'owner', botKey: 'retired' } }), /INVALID_DATA/); });

test('Bot signals carry changed IDs only for a verified scope and invalidate siblings on a host transition', t => {
  const { received, signals, stop } = watch();
  t.after(stop);
  const send = (ids: string[], fromCache = false, hostChanged = false) => signals.next({
    metadata: { fromCache }, docChanges: () => ids.map(id => ({ doc: { id, data: () => ({ hostChanged }) } })),
  });
  const events = () => received.flatMap(s => s.kind === 'signal' ? [s.signal] : []);
  const full = { bots: true, botTeam: scope.teamId, botGeneration: scope.generation };
  send(['sharedbot1']);
  assert.deepEqual(events(), [{ ...full, botIds: ['sharedbot1'] }]);
  send([]);
  send(['sharedbot2'], true);
  assert.equal(events().length, 1);
  send([]);
  send(['membership']);
  send(['sharedbot1'], false, true);
  assert.deepEqual(events().slice(1), [full, full, full]);
  const pending = watch('', undefined, false);
  t.after(pending.stop);
  pending.signals.next({ metadata: { fromCache: false }, docChanges: () => [{ doc: { id: 'sharedbot1' } }] });
  assert.equal(pending.received.filter(s => s.kind === 'signal').length, 0);
  pending.confirm();
  assert.deepEqual(pending.received.flatMap(s => s.kind === 'signal' ? [s.signal] : []), [{ ...full, botIds: ['sharedbot1'] }]);
});

test('private and team signal caches confirm separately and preserve initial server timestamps', t => {
  const { signals, privateSignals, received, stop } = watch();
  t.after(stop);
  const bot = { id: 'bot-00001', data: () => ({ updatedAt: Timestamp.fromMillis(1500) }) };
  privateSignals.next({ metadata: { fromCache: true }, docChanges: () => [{ doc: bot }] });
  signals.next({ metadata: { fromCache: false }, docChanges: () => [] });
  assert.equal(received.filter(value => value.kind === 'signal').length, 0);
  privateSignals.next({ metadata: { fromCache: false }, docChanges: () => [], docs: [bot] });
  const events = () => received.flatMap(value => value.kind === 'signal' ? [value.signal] : []);
  assert.equal(events()[0]?.botChannelsDown, 0);
  assert.equal(events()[1]?.initialBotStamp, 1500);
  privateSignals.next({ metadata: { fromCache: false }, docChanges: () => [{ doc: bot }] });
  assert.deepEqual(events()[2]?.botIds, [bot.id]);
});

test('a denied private Bot listener does not revoke chat, reconnects independently and decodes grouped ids', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const state = watch('', undefined, false);
  t.after(state.stop);
  state.privateSignals.fail({ code: 'permission-denied' });
  assert.equal(state.received.length, 0);
  state.confirm();
  assert.equal(state.stopped(), 0);
  state.directory([state.document('still-here', {})]);
  assert.ok(state.received.some(event => event.kind === 'directory'));
  assert.ok(!state.received.some(event => event.kind === 'error'));
  assert.ok(state.received.some(event => event.kind === 'signal' && event.signal?.botFeedDown));
  state.signals.next({ metadata: { fromCache: false }, docChanges: () => [] });
  t.mock.timers.tick(1100);
  const reconnect = state.latestPrivate();
  assert.notEqual(reconnect, state.privateSignals);
  reconnect.next({ metadata: { fromCache: false }, docChanges: () => [] });
  assert.ok(state.received.some(event => event.kind === 'signal' && event.signal?.botFeedDown === false));
  reconnect.next({ metadata: { fromCache: false }, docChanges: () => [{ type: 'modified', doc: {
    id: 'batch_001', data: () => ({ presenceOnly: true, botIds: ['shared_001','shared_002','shared_001'] }),
  } }] });
  const last = state.received.at(-1);
  assert.ok(last?.kind === 'signal');
  assert.deepEqual(last.signal?.botIds, ['shared_001','shared_002']);
});

test('replacement conversation keeps signal watches within one membership and closes them after last release', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const db = {} as never;
  const first = watch('', undefined, true, db);
  first.stop();
  const next = watch('', undefined, true, db);
  await Promise.resolve();
  assert.equal(first.stopped(), 3);
  assert.equal(next.privateSignals, undefined);
  first.signals.next({ metadata: { fromCache: false }, docChanges: () => [{ doc: first.document('shared_001', {}) }] });
  assert.ok(next.received.some(event => event.kind === 'signal'));
  next.stop(); t.mock.timers.tick(251);
  assert.equal(first.stopped(), 5);
  assert.equal(next.stopped(), 3);
});

test('a thousand conversation handoffs share two Bot listeners and release both on exit', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const db = {} as never;
  const first = watch('', undefined, true, db);
  let current = first;
  for (let i = 0; i < 1000; i++) {
    current.stop();
    await new Promise(resolve => setImmediate(resolve));
    current = watch('', undefined, true, db);
    assert.equal(current.signals, undefined);
    assert.equal(current.privateSignals, undefined);
    await Promise.resolve();
  }
  assert.equal(first.stopped(), 3);
  current.stop();
  t.mock.timers.tick(251);
  assert.equal(first.stopped(), 5);
});

test('a healthy public signal survives private failure and missing grouped versions force revalidation', t => {
  const c = watch(); t.after(c.stop);
  c.privateSignals.fail({ code:'permission-denied' });
  const change = (sequence: number) => c.signals.next({ metadata:{fromCache:false}, docChanges:()=>[{
    type:'modified', doc:{id:'group_id',data:()=>({ sequence, presenceOnly:true, botIds:['public_bot'],
      updatedAt:{toMillis:()=>100+sequence}, hints:[{id:'public_bot',revision:1,hostUntil:0,readyUntil:0}] })},
  }] });
  const events = () => c.received.flatMap(s => s.kind === 'signal' ? [s.signal] : []);
  assert.equal(events().at(-1)?.botChannelsDown, 2);
  change(1); change(2);
  assert.deepEqual(events().at(-1)?.botIds, ['public_bot']);
  assert.equal(events().at(-1)?.botHints?.[0]?.stamp, 102);
  change(4);
  assert.equal(events().at(-1)?.botIds, undefined);
  assert.equal(events().at(-1)?.botHints, undefined);
});

test('pending membership separates channel failures from updates and preserves shared signal identity', t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const db = {} as never;
  const clients = Array.from({length:10},()=>watch('',undefined,false,db));
  t.after(()=>clients.forEach(c=>c.stop()));
  const first=clients[0]!;
  const frame = (sequence:number) => {
    const doc = {id:'slot_group',data:()=>({botIds:['public_bot'],sequence,presenceOnly:true})};
    return {metadata:{fromCache:false},docs:[doc],docChanges:()=>[{type:'modified',doc}]};
  };
  first.privateSignals.fail({code:'permission-denied'});
  first.signals.next(frame(1));
  assert.ok(clients.every(client=>client.received.length===0));
  clients.forEach(c=>c.confirm());
  const signals = () => clients.flatMap(c=>c.received.flatMap(e=>e.kind==='signal'?[e.signal]:[]));
  assert.equal(new Set(signals()).size,2);
  assert.equal(signals().filter(e=>e?.botIds?.includes('public_bot')).length,10);
  assert.equal(signals().filter(e=>e?.botChannelsDown===2).length,10);
  t.mock.timers.tick(1100);
  const again=first.latestPrivate();
  again.next(frame(5));again.next(frame(6));
  assert.deepEqual(signals().at(-1)?.botIds,['public_bot']);
  again.next(frame(8));
  assert.equal(signals().at(-1)?.botIds,undefined);
});

test('cached member confirmation cannot replay a private failure after recovery',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const prior=Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  Object.defineProperty(globalThis,'localStorage',{value:{getItem:()=>String(Date.now())},configurable:true});
  t.after(()=>{if(prior)Object.defineProperty(globalThis,'localStorage',prior);else Reflect.deleteProperty(globalThis,'localStorage');});
  const c=watch('',undefined,false,{} as never);t.after(c.stop);
  c.privateSignals.fail({code:'permission-denied'});
  c.member.next({data:()=>({generation:1}),metadata:{fromCache:true}});
  t.mock.timers.tick(1100);
  c.latestPrivate().next({metadata:{fromCache:false},docChanges:()=>[],docs:[]});
  c.confirm();
  assert.deepEqual(c.received.flatMap(e=>e.kind==='signal'?[e.signal?.botChannelsDown]:[]),[0]);
});

test('a warm feed retains public changes independently of a private outage',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const db={} as never,a=watch('',undefined,true,db);
  a.privateSignals.fail({code:'permission-denied'});a.stop();
  a.signals.next({metadata:{fromCache:false},docChanges:()=>[{type:'modified',doc:{id:'public_bot',
    data:()=>({botIds:['public_bot'],presenceOnly:true})}}]});
  const b=watch('',undefined,true,db);t.after(b.stop);
  const signals=b.received.flatMap(e=>e.kind==='signal'?[e.signal]:[]);
  assert.equal(signals[0]?.botChannelsDown,2);
  assert.deepEqual(signals[1]?.botIds,['public_bot']);
  let inspected=0;
  const botIds=Array.from({length:40},(_,i)=>'public_bot_'+i);
  const hints=botIds.map(id=>({get id(){inspected++;return id;},revision:1,hostUntil:0,readyUntil:0}));
  a.signals.next({metadata:{fromCache:false},docChanges:()=>[{type:'modified',doc:{id:'slot_group',
    data:()=>({botIds,hints,presenceOnly:true,updatedAt:{toMillis:()=>100}})}}]});
  assert.equal(b.received.flatMap(e=>e.kind==='signal'?[e.signal]:[]).at(-1)?.botHints?.length,40);
  assert.ok(inspected<=120);
});

test('a transient unconfirmed subscriber cannot consume a warm invalidation', t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const db={} as never, a=watch('',undefined,true,db);
  a.stop();
  a.signals.next({metadata:{fromCache:false},docChanges:()=>[{type:'modified',doc:{id:'public_bot',
    data:()=>({botIds:['public_bot'],presenceOnly:true})}}]});
  for(let i=0;i<5;i++)watch('',undefined,false,db).stop();
  const b=watch('',undefined,true,db);
  assert.deepEqual(b.received.flatMap(e=>e.kind==='signal'?e.signal?.botIds??[]:[]),['public_bot']);
  b.stop();
  const c=watch('',undefined,true,db);t.after(c.stop);
  assert.ok(!c.received.some(e=>e.kind==='signal'));
});

for(const mask of [1,2])test('a recovered channel is reported even with unchanged outage mask '+mask,t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const db={} as never,a=watch('',undefined,true,db);
  const channels=[a.signals,a.privateSignals];
  channels[mask-1]!.fail({code:'permission-denied'});
  a.stop();
  const b=watch('',undefined,false,db);t.after(b.stop);
  channels[2-mask]!.fail({code:'permission-denied'});
  t.mock.timers.tick(1100);
  const recovered=mask===1?a.latestPrivate():a.latestPublic();
  recovered.next({metadata:{fromCache:false},docChanges:()=>[],docs:[]});
  b.confirm();
  const changes=b.received.flatMap(e=>e.kind==='signal'?[e.signal]:[]);
  assert.equal(changes.length,1);
  assert.equal(changes[0]?.botChannelsDown,mask);
  assert.equal(changes[0]?.botRecovered,true);
});

test('closing an invalid session during a channel failure does not reconnect',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let valid=true;
  const c=watch('',undefined,true,{} as never,()=>valid);
  valid=false;
  c.privateSignals.fail({code:'unavailable'});
  assert.equal(c.stopped(),5);
  t.mock.timers.tick(65000);c.stop();
  assert.equal(c.registered(),5);
  assert.equal(c.stopped(),5);
});

test('a new feed confirms empty server channels after a fatal message listener failure',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const db={} as never, a=watch('',undefined,true,db);
  a.signals.fail({code:'unavailable'});
  a.privateSignals.fail({code:'unavailable'});
  a.member.fail({code:'unavailable'});
  const b=watch('',undefined,true,db);t.after(b.stop);
  const empty={metadata:{fromCache:false},docs:[],docChanges:()=>[]};
  b.signals.next(empty);
  b.privateSignals.next({...empty,metadata:{fromCache:true}});
  const masks=()=>b.received.flatMap(e=>e.kind==='signal'?[e.signal?.botChannelsDown]:[]);
  assert.deepEqual(masks(),[]);
  b.privateSignals.next(empty);b.privateSignals.next(empty);
  assert.deepEqual(masks(),[0]);
});

test('a full recent page avoids decoding discarded ID-window entries and a shorter page fills its gap', context => {
  const chat = watch();
  context.after(chat.stop);
  let reads = 0;
  const page = (docs: unknown[]) => ({ docs, size: docs.length, metadata: { fromCache: false } });
  const ids = Array.from({ length: 50 }, (_, index) => {
    const row = chat.document('id-' + index, {});
    return { ...row, data() { reads++; return row.data(); } };
  });
  chat.on('query:teams/test-team/conversations').next(page(ids));
  const recent = chat.on('query:teams/test-team/conversations/recent');
  const docs = Array.from({ length: 50 }, (_, index) => chat.document('recent-' + index, {}));
  reads = 0;
  recent.next(page(docs));
  assert.equal(reads, 0);
  recent.next(page(docs.slice(0, 49)));
  assert.equal(reads, 1);
  const latest = chat.received.filter(event => event.kind === 'directory').at(-1)!;
  assert.equal(latest.conversations.length, 50);
  assert.ok(latest.conversations.some(row => row.id === 'id-0'));
});

test('a single new deletion reads only its change and the first overlapping row', async context => {
  const empty = { size: 0, empty: true, metadata: { fromCache: false }, docs: [] };
  const chat = watch('test-chat', { getDocsFromCache: async () => empty, getDocs: async () => empty });
  context.after(chat.stop);
  chat.directory([chat.document('test-chat', { lastChangeSeq: 49 })]);
  await new Promise(resolve => setTimeout(resolve, 0));
  let reads = 0;
  const docs = Array.from({ length: 50 }, (_, i) => ({
    id: 'change' + i,
    data() { reads++; return { seq: 50 - i, operation: 'delete', messageId: 'msg' + i, at: Timestamp.now() }; },
  }));
  const changes = chat.on('query:teams/test-team/conversations/test-chat/changes');
  changes.next({ docs, size: docs.length, empty: false, metadata: { fromCache: false } });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(reads, 2);
  const latest = chat.received.filter(event => event.kind === 'messages').at(-1)!;
  assert.deepEqual(latest.removed, ['msg0']);
});
