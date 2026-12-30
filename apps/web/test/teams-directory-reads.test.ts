import assert from 'node:assert/strict';
import test from 'node:test';
import { withDirectoryReads } from '../../../packages/teams/directory-reads.js';
import type { ConversationReadState, MessageSnapshot } from '../../../packages/teams/messages.js';
import { conversation, until } from './support/fakeTeams.js';

const scope = { teamId:'test-team', generation:1 }, uid = 'alice';
const envelope = { ...scope, uid, fromCache:false };
const room = 'chat-one', other = 'chat-two';
type State = ConversationReadState & { id:string; shard:string };
const state = (id:string, n:number):State => ({ id, shard:id === room ? '1' : '2', lastReadSeq:0, unreadCount:n,
  unreadSourceRevision:8, unreadStateRevision:1, manualUnreadRevision:0 });

function setup() {
  const received: MessageSnapshot[] = [];
  let emit!: (event:MessageSnapshot) => void;
  const calls: { ids:string[]; resolve(value:{states:State[]}):void; reject(error:Error):void }[] = [];
  const watch = withDirectoryReads(uid, (_scope, _id, next) => { emit = next; return () => {}; },
    (_scope, ids) => new Promise((resolve, reject) => calls.push({ ids, resolve, reject })));
  const open = (selection = '') => watch(scope, selection, event => received.push(event));
  const directory = (ids = [room, other]) => emit({ ...envelope, kind:'directory', conversations:ids.map(id => conversation(id, {unreadCount:0})) });
  const shard = (revision:number) => emit({ ...envelope, kind:'readInvalidation', shards:['1'], revisions:{'1':revision} });
  const rows = () => received.filter(event => event.kind === 'directory').at(-1)?.conversations ?? [];
  return { open, directory, calls, rows, shard, received, read:(n:number) => emit({
    ...envelope, kind:'read', conversationId:room, lastReadSeq:1, unreadCount:n, unreadSourceRevision:8, unreadStateRevision:2,
  }) };
}

test('one bulk read populates a directory; changing a shard and switching rooms preserve confirmed personal state', async t => {
  const h = setup();
  let stop = h.open();
  t.after(() => stop());
  h.shard(1); h.directory();
  await until(() => h.calls.length === 1);
  assert.deepEqual(h.calls[0]!.ids, [room, other]);
  h.calls[0]!.resolve({states:[state(room, 3), state(other, 2)]});
  await until(() => h.rows()[0]?.unreadCount === 3);
  h.shard(2); h.shard(2);
  await until(() => h.calls.length === 2);
  assert.deepEqual(h.calls[1]!.ids, [room]);
  const prior = h.received.length;
  h.calls[1]!.resolve({states:[state(room, 3)]});
  await Promise.resolve();
  assert.equal(h.received.length, prior, 'an unrelated conversation in the same shard leaves the directory untouched');
  h.shard(3);
  await until(() => h.calls.length === 3);
  // A late batch which found no projection must never clear a newer observed personal receipt.
  h.read(0);
  h.calls[2]!.resolve({states:[{id:room, shard:'1', personalMissing:true, lastReadSeq:0, unreadCount:0}]});
  await Promise.resolve();
  stop(); stop = h.open(other);
  h.directory(); h.shard(3);
  assert.equal(h.rows()[0]?.unreadStateRevision, 2);
  assert.equal(h.rows()[1]?.unreadCount, 2);
  // At most the invalidated shard can be refreshed again after a handoff.
  await new Promise(resolve => setTimeout(resolve, 125));
  assert.ok(h.calls.slice(3).every(call => call.ids.length === 1 && call.ids[0] === room));
});

test('an absent projection cannot acknowledge an existing recipient counter', async t => {
  const h = setup(), stop = h.open();
  t.after(stop);
  h.shard(1); h.directory([room]);
  await until(() => h.calls.length === 1);
  h.calls[0]!.resolve({states:[state(room, 4)]});
  await until(() => h.rows()[0]?.unreadCount === 4);
  h.shard(2);
  await until(() => h.calls.length === 2);
  h.calls[1]!.resolve({states:[{id:room, shard:'1', personalMissing:true, lastReadSeq:0, unreadCount:0}]});
  await Promise.resolve();
  h.directory([room]);
  assert.equal(h.rows()[0]?.unreadCount, 4);
});

test('access loss hides omitted rows and a membership error prevents cached directory replay', async t => {
  const h = setup(), stop = h.open();
  t.after(stop);
  h.directory();
  await until(() => h.calls.length === 1);
  h.calls[0]!.resolve({states:[state(room, 3)]});
  await until(() => h.rows().length === 1);
  assert.deepEqual(h.rows().map(r => r.id), [room]);
  h.shard(1);
  await until(() => h.calls.length === 2);
  h.calls[1]!.reject(new Error('STALE_MEMBERSHIP'));
  await until(() => h.received.at(-1)?.kind === 'error');
  const length = h.received.length;
  h.directory();
  assert.equal(h.received.length, length);
});

test('a rejected read reports the error and waits for a fresh directory or shard signal', async t => {
  const h = setup(), stop = h.open();
  t.after(stop);
  h.directory();
  await until(() => h.calls.length === 1);
  h.calls[0]!.reject(Object.assign(new Error('INVALID_INPUT'), { status: 400 }));
  await until(() => h.received.at(-1)?.kind === 'error');
  await new Promise(resolve => setTimeout(resolve, 125));
  assert.equal(h.calls.length, 1);
  assert.equal(h.rows().length, 2);
  h.directory([room]);
  await until(() => h.calls.length === 2);
  assert.deepEqual(h.calls[1]!.ids, [room]);
  h.calls[1]!.reject(Object.assign(new Error('NOT_FOUND'), { status: 404 }));
  await until(() => h.received.at(-1)?.kind === 'error');
  h.shard(2);
  await until(() => h.calls.length === 3);
  h.calls[2]!.resolve({ states: [state(room, 5)] });
  await until(() => h.rows()[0]?.unreadCount === 5);
});

test('a shard signal received during a rejected request is not lost', async t => {
  const h = setup(), stop = h.open();
  t.after(stop);
  h.directory([room]);
  await until(() => h.calls.length === 1);
  h.shard(1);
  h.calls[0]!.reject(new Error('INVALID_INPUT'));
  await until(() => h.calls.length === 2);
  h.calls[1]!.resolve({ states: [state(room, 2)] });
  await until(() => h.rows()[0]?.unreadCount === 2);
});

test('an explicitly unsupported service retains its directory without retrying readStates', async t => {
  const h = setup(), stop = h.open();
  t.after(stop);
  h.directory();
  await until(() => h.calls.length === 1);
  h.calls[0]!.reject(Object.assign(new Error('SERVICE_SCOPE_UNSUPPORTED'), { status: 403 }));
  await Promise.resolve();
  h.directory([room]); h.shard(2);
  await new Promise(resolve => setTimeout(resolve, 125));
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.rows().map(row => row.id), [room]);
  assert.ok(!h.received.some(event => event.kind === 'error'));
});

test('an expired login or generic access refusal never impersonates membership removal', async t => {
  for (const [code, status, expected] of [
    ['INVALID_SESSION', 401, 'INVALID_SESSION'], ['SOURCE_ACCESS_REQUIRED', 403, 'INVALID_SESSION'],
    ['FORBIDDEN', 403, 'INVALID_SESSION'], ['SIGN_IN_REQUIRED', 401, 'SIGN_IN_REQUIRED'],
    ['MEMBERSHIP_REQUIRED', 403, 'MEMBERSHIP_REQUIRED'], ['STALE_MEMBERSHIP', 403, 'STALE_MEMBERSHIP'],
  ] as const) {
    const h = setup();
    t.after(h.open());
    h.directory();
    await until(() => h.calls.length === 1);
    h.calls[0]!.reject(Object.assign(new Error(code), { status }));
    await until(() => h.received.at(-1)?.kind === 'error');
    const event = h.received.at(-1)!;
    assert.equal(event.kind === 'error' && event.error, expected);
  }
});
