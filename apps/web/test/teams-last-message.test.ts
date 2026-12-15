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

function watch(conversationId = '', reads?: { getDocsFromCache(): Promise<unknown>; getDocs(): Promise<unknown>; getDocFromCache?(): Promise<unknown> }, authorize = true) {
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
  const stop = watchFirestoreMessages(sdk, {} as never, uid, scope, conversationId, value => received.push(value), () => true, undefined, !!reads?.getDocFromCache);
  const on = (path: string) => listeners.find(value => value.path === path)!;
  const confirm = () => on('doc:teams/test-team/members/alice').next({ data: () => ({ generation: 1 }), metadata: { fromCache: false } });
  if (authorize) confirm();
  const document = (id: string, value: Record<string, unknown>) => ({ id, data: () => ({ kind: 'group', title: id, participants: ['user:alice'], lastSeq: 2, lastChangeSeq: 2, lastMessage: null, ...value }) });
  const directory = (docs: unknown[]) => on('query:teams/test-team/conversations').next({ metadata: { fromCache: false }, docChanges: () => [], docs });
  const indexBuilding = () => on('query:teams/test-team/conversations/recent').fail({ code:'failed-precondition' });
  const member = on('doc:teams/test-team/members/alice');
  return { received, directory, document, confirm, stop, stopped: () => stopped, indexBuilding, member };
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
    assert.equal(chat.stopped(), 4);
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
    assert.equal(stopped(), 4, 'the member, directory, team signal and inbox signal listeners are released');
    directory([document('fine', {})]);
    assert.equal(received.filter(value => value.kind === 'error').length, 1, 'and nothing arrives afterwards');
  }
});

test('SDK message reader rejects retired Bot author format', () => { assert.throws(() => firestoreMessage('old-message', { seq: 1, author: { kind: 'bot', uid: 'owner', botKey: 'retired' } }), /INVALID_DATA/); });
