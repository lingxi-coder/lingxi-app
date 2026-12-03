import assert from 'node:assert/strict';
import test from 'node:test';
import { TeamMessaging, applyMessageSnapshot, emptyProjection, pendingCommands, pendingPayload, projectionKey, type MessageApi, type MessageSnapshot, type PendingCommands, type CommandStorage, type TeamConversation, type TeamMessage } from '../../../packages/teams/messages.js';
import { AccountTeamOutbox } from '../../../packages/teams/account-outbox.js';
import { teamDirectId } from '../../../packages/teams/dm-id.js';

test('legacy team DM identities are stable across clients, member order and display names', async () => {
  const expected = 'dm_Vc-4RqJ5i3wnEVtrAQXNAPAMAtgS2q9moMd720t3iC8';
  assert.equal(await teamDirectId('team-test', 'alice', 'bob'), expected);
  assert.equal(await teamDirectId('team-test', 'bob', 'alice'), expected);
  assert.equal(await teamDirectId('team-test', '😀', '\uE000'), 'dm_Co1ZoKYt-s7z5uMGhVP16MzgwGS5iYPG-hhZzn9cva8');
  assert.notEqual(await teamDirectId('team-test', 'a_b', 'c'), await teamDirectId('team-test', 'a', 'b_c'));
});
const scope = { teamId: 'test-team', generation: 1 }, uid = 'owner';
const conversation: TeamConversation = { id: 'test-chat', kind: 'dm', title: 'Fixture', participants: ['user:owner'], lastSeq: 1, lastChangeSeq: 1, lastReadSeq: 0 };
const message: TeamMessage = { id: 'message01', seq: 1, author: { kind: 'user', uid }, kind: 'text', text: 'Synthetic', createdAt: null, changeSeq: 1, changeId: 'change001' };
function memoryStorage(): CommandStorage & { records: Map<string, PendingCommands> } {
  const records = new Map<string, PendingCommands>();
  return { records, async load(key) { return structuredClone(records.get(key)); }, async update(key, reduce) { const value = pendingCommands(reduce(structuredClone(records.get(key)))); records.set(key, structuredClone(value)); return value; } };
}
const until = async (condition: () => boolean) => { const end = Date.now() + 3000; while (!condition()) { if (Date.now() > end) throw new Error('Condition timed out'); await new Promise(resolve => setTimeout(resolve, 5)); } };
function fixture(write: MessageApi['messages'] = async () => { throw new Error('Unexpected HTTP read'); }, conversations = [conversation]) {
  const listeners = new Set<(snapshot: MessageSnapshot) => void>();
  const api: MessageApi = { messages: write, onMessagesChanged: () => () => {}, watchMessages(current, id, next) {
    listeners.add(next);
    queueMicrotask(() => { if (!listeners.has(next)) return; next({ uid, ...current, fromCache: false, kind: 'directory', conversations }); if (id) next({ uid, ...current, fromCache: false, kind: 'messages', conversationId: id, messages: [message] }); });
    return () => { listeners.delete(next); };
  } };
  return { api, listeners, emit(value: MessageSnapshot) { for (const next of listeners) next(value); } };
}

test('a team cannot queue a private chat offline', async context => {
  const storage = memoryStorage();
  const model = new TeamMessaging(fixture().api, storage, uid, scope);
  context.after(() => model.close());
  await assert.rejects(model.create('dm', 'Alice', [uid, 'alice']), /FRIEND_REQUIRED/);
  assert.equal(storage.records.size, 0);
});

test('SDK deltas preserve unchanged rows and apply old edits, recalls, and removals', () => {
  const second = { ...message, id: 'message02', seq: 2, text: 'Second' };
  const initial: MessageSnapshot = { uid, ...scope, kind: 'messages', conversationId: conversation.id, fromCache: true, replace: true, messages: [message, second] };
  const state = applyMessageSnapshot(emptyProjection(uid, scope), initial);
  assert.equal(applyMessageSnapshot(state, { ...initial, replace: false, fromCache: false, messages: [] }), state);
  const edited = applyMessageSnapshot(state, { ...initial, replace: false, messages: [{ ...message, text: '', recalled: true, changeSeq: 7 }] });
  assert.equal(edited.threads[conversation.id]!.messages[1], second);
  assert.equal(edited.threads[conversation.id]!.messages[0]!.text, '');
  assert.equal(edited.threads[conversation.id]!.messages[0]!.recalled, true);
  const removed = applyMessageSnapshot(edited, { ...initial, replace: false, messages: [], removed: [second.id] });
  assert.deepEqual(removed.threads[conversation.id]!.messages.map(value => value.id), [message.id]);
  assert.equal(applyMessageSnapshot(removed, { ...initial, messages: [] }).threads[conversation.id]!.messages.length, 0);
});

test('initial cache waits for server confirmation; errors and timeout still settle offline', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let receive!: (snapshot: MessageSnapshot) => void;
  const api: MessageApi = { messages: async () => { throw new Error('Unexpected command'); }, onMessagesChanged: () => () => {},
    watchMessages(_scope, _id, next) { receive = next; return () => {}; } };
  const model = new TeamMessaging(api, memoryStorage(), uid, scope); context.after(() => model.close());
  await model.start();
  const cached: MessageSnapshot = { uid, ...scope, kind: 'directory', fromCache: true, conversations: [conversation] };
  receive(cached);
  assert.equal(model.connecting, true); assert.equal(model.offline, true);
  receive({ ...cached, uid: 'another-user', fromCache: false });
  assert.equal(model.connecting, true, 'another account cannot confirm this connection');
  receive({ ...cached, fromCache: false });
  assert.equal(model.connecting, false); assert.equal(model.offline, false);
  model.reconnect(); receive(cached);
  assert.equal(model.connecting, true);
  context.mock.timers.tick(10000);
  assert.equal(model.connecting, false); assert.equal(model.offline, true);
  model.reconnect();
  receive({ uid, ...scope, kind: 'error', fromCache: false, error: 'SERVICE_UNAVAILABLE' });
  assert.equal(model.connecting, false); assert.equal(model.offline, true);
  model.reconnect(); model.close(); context.mock.timers.tick(10000);
  assert.equal(model.connecting, false, 'closing cancels the pending connection period');
});

test('a terminal live listener recovers an idle conversation with bounded backoff', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const watches: Array<{ id: string; next: (value: MessageSnapshot) => void; stopped: boolean }> = [];
  const api: MessageApi = { messages: async () => { throw new Error('Unexpected command'); }, onMessagesChanged: () => () => {},
    watchMessages(_scope, id, next) {
      const watch = { id, next, stopped: false };
      watches.push(watch);
      return () => { watch.stopped = true; };
    } };
  const model = new TeamMessaging(api, memoryStorage(), uid, scope);
  context.after(() => model.close());
  const trusted = { uid, ...scope, fromCache: false };
  const directory: MessageSnapshot = { ...trusted, kind: 'directory', conversations: [conversation] };
  const transcript: MessageSnapshot = { ...trusted, kind: 'messages', conversationId: conversation.id, replace: true, messages: [message] };
  const rebases: MessageSnapshot[] = [];
  model.onTranscriptChanged(snapshot => { if (snapshot.rebase) rebases.push(snapshot); });
  const failed: MessageSnapshot = { ...trusted, kind: 'error', error: 'MESSAGE_LISTENER_FAILED', retryable: true };
  const tick = (ms: number) => context.mock.timers.tick(ms);
  await model.start();
  model.select(conversation.id);
  const stopped = watches.at(-1)!;
  stopped.next(directory);
  stopped.next(transcript);
  assert.equal(model.offline, false);
  stopped.next(failed);
  stopped.next(transcript);
  assert.equal(model.offline, true, 'late data from the failed watch is ignored');
  assert.equal(stopped.stopped, true);

  let count = watches.length;
  for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
    tick(delay - 1);
    assert.equal(watches.length, count);
    tick(1);
    assert.equal(watches.length, ++count);
    assert.equal(watches.at(-1)?.id, conversation.id);
    watches.at(-1)!.next({ ...directory, fromCache: true });
    watches.at(-1)!.next(failed);
  }
  tick(30000);
  const recovered = watches.at(-1)!;
  recovered.next(directory);
  assert.equal(model.offline, true, 'the active transcript also needs server confirmation');
  recovered.next({ ...transcript, fromCache: true });
  assert.equal(rebases.length, 0);
  recovered.next({ ...transcript, messages: [{ ...message, changeSeq: 2, text: 'After reconnect' }] });
  assert.equal(model.offline, false);
  assert.equal(model.state.threads[conversation.id]!.messages[0]!.text, 'After reconnect');
  recovered.next(transcript);
  assert.equal(rebases.length, 1, 'recovery invalidates old post pages exactly once after an authoritative head');
  recovered.next(failed);
  tick(1000);
  assert.notEqual(watches.at(-1), recovered, 'a verified recovery resets the backoff');

  watches.at(-1)!.next({ ...failed, retryable: false });
  count = watches.length;
  tick(30000);
  assert.equal(watches.length, count, 'invalid queries stay terminal');
  model.reconnect();
  watches.at(-1)!.next(failed);
  model.select('another-conversation');
  count = watches.length;
  tick(30000);
  assert.equal(watches.length, count, 'switching conversations cancels the previous retry');
  watches.at(-1)!.next(failed);
  model.close();
  tick(30000);
  assert.equal(watches.length, count, 'closing cancels the selected conversation retry');
});

test('SDK message snapshots update views without any HTTP reads or durable history writes', async context => {
  const storage = memoryStorage(), source = fixture();
  const loads = context.mock.method(storage, 'load');
  let timers = 0;
  context.mock.method(globalThis, 'setInterval', () => { timers++; throw new Error('Unexpected fixed polling'); });
  const model = new TeamMessaging(source.api, storage, uid, scope); context.after(() => model.close()); await model.start(); model.select(conversation.id);
  await until(() => !!model.state.threads[conversation.id]); await model.refresh();
  assert.equal(model.state.threads[conversation.id]!.messages[0]!.text, 'Synthetic');
  assert.equal(storage.records.size, 0); assert.equal(timers, 0);
  const idleLoads = loads.mock.callCount();
  source.emit({ uid, ...scope, kind: 'directory', fromCache: false, conversations: [conversation] });
  source.emit({ uid, ...scope, kind: 'messages', conversationId: conversation.id, fromCache: false, replace: false, messages: [] });
  assert.equal(loads.mock.callCount(), idleLoads, 'live snapshots do not reopen command storage');
  await model.refresh();
  assert.equal(loads.mock.callCount(), idleLoads + 1, 'one durable read on an explicit refresh of the idle queue');
  source.emit({ uid, ...scope, kind: 'messages', conversationId: conversation.id, fromCache: true, messages: [{ ...message, text: '', recalled: true, changeSeq: 10 }] });
  assert.equal(model.offline, true); assert.equal(model.state.threads[conversation.id]!.messages[0]!.text, '');
  source.emit({ uid, ...scope, kind: 'messages', conversationId: conversation.id, fromCache: false, messages: [{ ...message, text: '', recalled: true, changeSeq: 10 }] });
  assert.equal(model.offline, false);
});

test('a durable command arriving as a refresh finishes starts another cycle', async context => {
  const storage = memoryStorage();
  const sent: string[] = [];
  const source = fixture(async command => { sent.push(command.action); return {} as never; });
  const model = new TeamMessaging(source.api, storage, uid, scope);
  context.after(() => model.close());
  const key = projectionKey(uid, scope);
  // Another tab publishes after the current cycle's last notification and completion check.
  const notified = new Promise<void>(resolve => {
    const unsubscribe = model.onChanged(() => {
      unsubscribe();
      queueMicrotask(() => queueMicrotask(() => {
        storage.records.set(key, { ...pendingCommands(emptyProjection(uid, scope)), outbox: [{ command: {
          ...scope, action: 'mutate', conversationId: conversation.id, operation: 'create',
          messageId: 'new-message', changeId: 'new-change', text: 'Just queued',
        } }] });
        resolve(model.refresh());
      }));
    });
  });
  await Promise.all([model.refresh(), notified]);
  assert.deepEqual(sent, ['mutate']);
  assert.deepEqual(storage.records.get(key)?.outbox, []);
});

test('cross-device read snapshots are monotonic; wrong UID/generation and late selection are ignored', async context => {
  const source = fixture(), model = new TeamMessaging(source.api, memoryStorage(), uid, scope); context.after(() => model.close());
  await model.start(); model.select(conversation.id); await until(() => !!model.state.threads[conversation.id]);
  source.emit({ uid, ...scope, kind: 'read', conversationId: conversation.id, fromCache: false, lastReadSeq: 1 });
  source.emit({ uid, ...scope, kind: 'read', conversationId: conversation.id, fromCache: true, lastReadSeq: 0 });
  assert.equal(model.state.conversations[0]!.lastReadSeq, 1);
  for (const wrong of [{ uid: 'bob', generation: 1 }, { uid, generation: 2 }]) source.emit({ ...scope, ...wrong, kind: 'messages', conversationId: conversation.id, fromCache: false, messages: [] });
  assert.equal(model.state.threads[conversation.id]!.messages.length, 1);
  model.select('other-chat'); source.emit({ uid, ...scope, kind: 'messages', conversationId: conversation.id, fromCache: false, messages: [] });
  assert.equal(model.state.threads[conversation.id], undefined);
});

test('directory, read document and personal Inbox snapshots keep the newest recipient state', async context => {
  const source = fixture(), storage = memoryStorage();
  const loads = context.mock.method(storage, 'load');
  const model = new TeamMessaging(source.api, storage, uid, scope);
  context.after(() => model.close());
  await model.start();
  await model.refresh();
  const directory = (row: TeamConversation) =>
    source.emit({ uid, ...scope, kind: 'directory', fromCache: true, conversations: [row] });
  const receipt = { uid, ...scope, kind: 'read' as const, conversationId: conversation.id, fromCache: false };
  const latest = { ...receipt, lastReadSeq: 3, unreadCount: 1, manualUnread: true, manualUnreadRevision: 2,
    unreadSourceRevision: 11, unreadStateRevision: 4 };
  directory({ ...conversation, lastSeq: 8, lastChangeSeq: 11 });
  const countBeforeReads = loads.mock.callCount();
  source.emit(latest);
  // An intervening message may be the viewer's own. The separate source cursor cannot recalculate the count.
  source.emit({ ...receipt, lastReadSeq: 4 });
  const row = model.state.conversations[0]!;
  assert.equal(row.lastReadSeq, 4);
  assert.equal(row.unreadCount, 1);
  assert.equal(row.manualUnread, true);
  source.emit({ ...latest, unreadCount: 7, unreadSourceRevision: 10, fromCache: true });
  source.emit({ ...latest, manualUnread: false, unreadStateRevision: 3, fromCache: true });
  assert.equal(model.state.conversations[0], row);
  assert.equal(loads.mock.callCount(), countBeforeReads, 'read receipts do not reload the command outbox');
  directory({ ...conversation, lastSeq: 8, lastChangeSeq: 11, unreadCount: 0 });
  assert.equal(model.state.conversations[0], row, 'unversioned first directory of the next listener');
  source.emit({ ...latest, lastReadSeq: 8, unreadCount: 0, manualUnread: false, unreadStateRevision: 5, manualUnreadRevision: 3 });
  source.emit(latest);
  assert.equal(model.state.conversations[0]?.unreadCount, 0);
  assert.equal(model.state.conversations[0]?.manualUnread, false);
  source.emit({ ...receipt, lastReadSeq: 8, personalMissing: true });
  assert.equal(model.state.conversations[0]?.unreadCount, undefined);
  assert.equal(model.state.conversations[0]?.manualUnreadRevision, undefined);
  directory({ ...conversation, lastSeq: 9, lastReadSeq: 8, unreadCount: 0 });
  assert.equal(model.state.conversations[0]?.unreadCount, undefined, 'legacy read mark survives another unverified directory');
});

test('switching channels overlaps listener handoff and ignores delayed callbacks from the old watch', async context => {
  const callbacks: ((snapshot: MessageSnapshot) => void)[] = [];
  const events: string[] = [];
  const source = fixture();
  source.api.watchMessages = (_scope, id, next) => {
    events.push(`watch:${id}`);
    callbacks.push(next);
    return () => { events.push(`stop:${id}`); };
  };
  const model = new TeamMessaging(source.api, memoryStorage(), uid, scope);
  context.after(() => model.close());
  model.select(conversation.id);
  model.select('other-chat');
  assert.deepEqual(events, ['watch:test-chat', 'watch:other-chat', 'stop:test-chat']);
  callbacks[0]({ uid, ...scope, kind: 'directory', fromCache: false, conversations: [conversation] });
  assert.equal(model.selected, 'other-chat');
  callbacks[0]({ uid, ...scope, kind: 'error', fromCache: false, error: 'CONVERSATION_REQUIRED' });
  assert.equal(model.error, '');
});

test('channel prefetch waits for navigation intent, shares the handoff, and is scoped to one authorized conversation', async context => {
  const source = fixture();
  const starts: string[] = [], stops: string[] = [];
  source.api.prefetchMessages = (_scope, id) => {
    starts.push(id);
    return () => { stops.push(id); };
  };
  const model = new TeamMessaging(source.api, memoryStorage(), uid, scope);
  context.after(() => model.close());
  await model.start();
  await until(() => !model.offline);
  context.mock.timers.enable({ apis: ['setTimeout'] });

  model.prefetchConversation('unlisted');
  model.prefetchConversation(conversation.id);
  context.mock.timers.tick(40);
  model.cancelPrefetch(conversation.id);
  context.mock.timers.tick(100);
  assert.deepEqual(starts, []);

  model.prefetchConversation(conversation.id);
  context.mock.timers.tick(80);
  assert.deepEqual(starts, [conversation.id]);
  assert.equal(model.selected, '');
  assert.deepEqual(model.state.threads, {});
  model.select(conversation.id);
  assert.deepEqual(stops, [], 'clicking keeps the matching query in flight');
  context.mock.timers.tick(1500);
  assert.deepEqual(stops, [conversation.id]);
});

test('HTTP outbox survives ACK loss and restart; SDK history never enters the command journal', async context => {
  const storage = memoryStorage(); let drop = true; const calls: unknown[] = [];
  const source = fixture(async command => { assert.equal(command.action, 'mutate'); if (drop && calls.length) throw new Error('SERVICE_UNAVAILABLE'); calls.push(structuredClone(command)); if (drop) throw new Error('SERVICE_UNAVAILABLE'); return {} as never; });
  const first = new TeamMessaging(source.api, storage, uid, scope); context.after(() => first.close()); await first.start(); first.select(conversation.id);
  await until(() => !first.offline); await first.queue('create', 'Retained pending text'); await until(() => calls.length === 1 && first.offline); first.close(); drop = false;
  assert.ok([...storage.records.values()].every(value => !('threads' in value) && !('conversations' in value)));
  const second = new TeamMessaging(source.api, storage, uid, scope); context.after(() => second.close()); await second.start();
  await until(() => calls.length === 2 && !second.state.outbox.length); assert.deepEqual(calls[1], calls[0]);
});

test('an accepted message retries local retirement without replaying transport', async context => {
  const memory = memoryStorage();
  let fault = false, sends = 0;
  const storage: CommandStorage = {
    load: memory.load,
    async update(key, reduce) {
      const previous = await memory.load(key);
      const next = reduce(previous);
      if (!fault && previous?.outbox.length && !next.outbox.length) {
        fault = true;
        throw new Error('STORAGE_FAILED');
      }
      return memory.update(key, () => next);
    },
  };
  const source = fixture(async () => { sends++; return {} as never; });
  const model = new TeamMessaging(source.api, storage, uid, scope);
  context.after(() => model.close());
  await model.start();
  model.select(conversation.id);
  await until(() => !model.offline);
  await model.queue('create', 'The server already accepted this');
  await until(() => fault && model.error === 'STORAGE_FAILED');
  assert.equal((await memory.load(projectionKey(uid, scope)))?.outbox.length, 1);
  assert.equal(model.visiblePending.length, 1);
  assert.equal(model.visiblePending[0]?.acknowledged, true);
  await model.refresh();
  assert.equal((await memory.load(projectionKey(uid, scope)))?.outbox.length, 0);
  assert.equal(sends, 1);
});

test('revocation clears messages immediately even if command-journal cleanup fails', async context => {
  const source = fixture(), storage: CommandStorage = { async load() { return undefined; }, async update() { throw new Error('STORAGE_FAILED'); } };
  const model = new TeamMessaging(source.api, storage, uid, scope); context.after(() => model.close()); await model.start(); model.select(conversation.id); await until(() => !!model.state.threads[conversation.id]);
  source.emit({ uid, ...scope, kind: 'error', fromCache: false, error: 'MEMBERSHIP_REQUIRED' });
  assert.equal(model.selected, ''); assert.deepEqual(model.state.threads, {}); assert.equal(source.listeners.size, 0);
  await assert.rejects(model.queue('create', 'Must not send'), /INVALID_INPUT/);
});

test('pending command claims coordinate windows and an attempted identity cannot be discarded', async context => {
  const storage = memoryStorage(); let release: (() => void) | undefined, sends = 0;
  const pending = emptyProjection(uid, scope);
  pending.outbox = [{ command: { action: 'mutate', ...scope, conversationId: conversation.id, messageId: message.id, changeId: 'pending001', operation: 'create', text: 'Queued' } }];
  await storage.update(JSON.stringify([uid, scope.teamId, 1]), () => pending);
  const source = fixture(async () => { sends++; await new Promise<void>(resolve => { release = resolve; }); return {} as never; });
  const first = new TeamMessaging(source.api, storage, uid, scope), second = new TeamMessaging(source.api, storage, uid, scope);
  context.after(() => { first.close(); second.close(); release?.(); }); await Promise.all([first.start(), second.start()]); await until(() => !!release);
  await assert.rejects(second.discard('pending001'), /MESSAGE_IN_FLIGHT/); assert.equal(sends, 1); release!(); await until(() => !first.state.outbox.length || !second.state.outbox.length); assert.equal(sends, 1);
});

test('command notifications coordinate durable backoff across tabs without a retry storm', async context => {
  const memory = memoryStorage(), listeners = new Set<() => void>();
  const storage: CommandStorage = { load: memory.load, onChanged(_key, callback) { listeners.add(callback); return () => { listeners.delete(callback); }; }, async update(key, reduce) {
    const before = JSON.stringify(memory.records.get(key)), value = await memory.update(key, reduce);
    if (JSON.stringify(value) !== before) queueMicrotask(() => listeners.forEach(callback => callback()));
    return value;
  } };
  let online = false; const calls: unknown[] = [];
  const source = fixture(async command => { calls.push(structuredClone(command)); if (!online) throw new Error('SERVICE_UNAVAILABLE'); return {} as never; });
  const first = new TeamMessaging(source.api, storage, uid, scope), second = new TeamMessaging(source.api, storage, uid, scope);
  context.after(() => { first.close(); second.close(); });
  await Promise.all([first.start(), second.start()]); first.select(conversation.id); await first.queue('create', 'Shared durable intent');
  await until(() => calls.length > 0); await new Promise(resolve => setTimeout(resolve, 100)); assert.equal(calls.length, 1);
  first.close(); online = true; const future = Date.now() + 2000; context.mock.method(Date, 'now', () => future);
  await second.refresh(); await until(() => !second.state.outbox.length);
  assert.equal(calls.length, 2); assert.deepEqual(calls[1], calls[0]);
});

test('a departed mention recipient fails only its offline message and the outbox continues', async context => {
  const storage = memoryStorage();
  const create = (messageId: string, text: string) => ({
    ...scope, action: 'mutate' as const, operation: 'create' as const, conversationId: conversation.id,
    messageId, changeId: messageId + '-change', text,
  });
  const first = { ...create('queued01', '@Mary Jane'), mentionEntities: [{ userId: 'former-member', offset: 0, length: 10 }] };
  const next = create('queued02', 'Still send this');
  storage.records.set(projectionKey(uid, scope), { version: 2, uid, ...scope, outbox: [{ command: first }, { command: next }] });
  const attempted: string[] = [];
  const source = fixture(async command => {
    if (command.action !== 'mutate') throw new Error('Unexpected command');
    attempted.push(command.messageId);
    if (command.messageId === first.messageId) throw new Error('MENTION_TARGET_REQUIRED');
    return {} as never;
  });
  const model = new TeamMessaging(source.api, storage, uid, scope); context.after(() => model.close());
  await model.start(); model.select(conversation.id);
  await until(() => model.state.outbox.length === 1 && model.state.outbox[0]?.error === 'MENTION_TARGET_REQUIRED');
  assert.deepEqual(attempted, ['queued01', 'queued02']);
  assert.equal(model.offline, false);
  assert.equal(model.state.conversations[0]?.id, conversation.id);
  assert.deepEqual(storage.records.get(projectionKey(uid, scope))?.outbox[0]?.command, first);
});

test('an unavailable channel releases only that channel and other durable sends finish', async context => {
  const storage = memoryStorage(), other = 'other-chat', key = projectionKey(uid, scope);
  const pending = emptyProjection(uid, scope);
  pending.outbox = [conversation.id, other].map(conversationId => ({ command: {
    action: 'mutate', ...scope, conversationId, operation: 'create',
    messageId: conversationId + '-message', changeId: conversationId + '-change', text: 'Queued',
  } }));
  await storage.update(key, () => pending);
  const sent: string[] = [];
  const source = fixture(async command => {
    assert.equal(command.action, 'mutate');
    if (command.conversationId === conversation.id) throw new Error('CONVERSATION_REQUIRED');
    sent.push(command.conversationId);
    return {} as never;
  });
  const model = new TeamMessaging(source.api, storage, uid, scope);
  context.after(() => model.close());
  await model.start();
  await until(() => sent.length === 1 && !storage.records.get(key)?.outbox.length);
  assert.deepEqual(sent, [other]);
  assert.equal(model.isClosed, false);
});

test('a delayed older page reconciles newer edits and removals before it enters the projection', async context => {
  const source = fixture();
  let finish!: (page: TeamMessage[]) => void;
  source.api.historyPage = () => new Promise(resolve => { finish = resolve; });
  const model = new TeamMessaging(source.api, memoryStorage(), uid, scope);
  context.after(() => model.close());
  await model.start(); model.select(conversation.id);
  await until(() => !model.offline);
  const delta = { uid, ...scope, kind: 'messages' as const, conversationId: conversation.id, fromCache: false };
  const newest = { ...message, id: 'newest', seq: 3, changeSeq: 3 };
  const second = { ...message, id: 'second', seq: 2, changeSeq: 2 };
  source.emit({ ...delta, replace: true, messages: [newest] });
  const older = model.older();
  const edited = { ...message, changeSeq: 4, text: 'New edit' };
  source.emit({ ...delta, replace: false, updatedIds: [message.id], removed: [second.id], messages: [edited] });
  finish([message, second]);
  await older;
  assert.deepEqual(model.state.threads[conversation.id]?.messages, [edited, newest]);
});

test('a joined channel stays selected while waiting for the exact server admission generation', async context => {
  const source = fixture();
  const listeners: Array<(snapshot: MessageSnapshot) => void> = [];
  source.api.watchMessages = (_scope, _id, next) => { listeners.push(next); return () => {}; };
  const model = new TeamMessaging(source.api, memoryStorage(), uid, scope);
  context.after(() => model.close());
  await model.start();
  model.select(conversation.id, true, 4);
  const directory = (generation: number, fromCache: boolean): MessageSnapshot => ({ uid, ...scope, kind: 'directory',
    fromCache, conversations: [{ ...conversation, channelMemberGenerations: { ['user:' + uid]: generation } }] });
  const head: MessageSnapshot = { uid, ...scope, kind: 'messages', conversationId: conversation.id, fromCache: false,
    replace: true, messages: [message] };
  const first = listeners.at(-1)!;
  first(directory(3, false));
  first(directory(4, true));
  first(head);
  assert.equal(model.selected, conversation.id);
  assert.equal(model.state.conversations.length, 0);
  assert.deepEqual(model.state.threads, {});
  first(directory(4, false));
  const fresh = listeners.at(-1)!;
  assert.notEqual(fresh, first, 'the authenticated admission obtains its own head');
  fresh(directory(4, false));
  fresh(head);
  assert.equal(model.state.conversations[0]?.id, conversation.id);
  assert.deepEqual(model.state.threads[conversation.id]?.messages, [message]);
});

test('the account outbox resumes an offline send after its workspace detaches and after a reopen', async context => {
  const storage = memoryStorage(), environment = new EventTarget(), key = projectionKey(uid, scope);
  storage.pendingScopes = async user => user === uid && storage.records.get(key)?.outbox.some(command => !command.error) ? [scope] : [];
  let available = false;
  const sent: string[] = [];
  const source = fixture(async command => {
    assert.equal(command.action, 'mutate');
    if (!available) throw new Error('SERVICE_UNAVAILABLE');
    sent.push(command.text);
    return {} as never;
  });
  const account = new AccountTeamOutbox(source.api, uid, storage, environment);
  context.after(() => account.close());
  const view = account.attach(scope);
  await view.model.start(); view.model.select(conversation.id);
  await view.model.queue('create', 'From the departed view');
  await until(() => view.model.error === 'SERVICE_UNAVAILABLE');
  view.release();
  assert.equal(source.listeners.size, 0);
  available = true;
  let now = Date.now() + 60_000;
  context.mock.method(Date, 'now', () => now);
  environment.dispatchEvent(new Event('online'));
  await until(() => sent.length === 1 && !storage.records.get(key)?.outbox.length);
  assert.deepEqual(sent, ['From the departed view']);

  available = false;
  const reopened = account.attach(scope);
  await reopened.model.start(); reopened.model.select(conversation.id);
  await reopened.model.queue('create', 'Persisted before logout');
  await until(() => reopened.model.error === 'SERVICE_UNAVAILABLE');
  account.close();
  available = true;
  now += 60_000;
  const signedBackIn = new AccountTeamOutbox(source.api, uid, storage, environment);
  context.after(() => signedBackIn.close());
  await until(() => sent.length === 2 && !storage.records.get(key)?.outbox.length);
  assert.deepEqual(sent, ['From the departed view', 'Persisted before logout']);
  assert.equal(source.listeners.size, 0, 'discovery starts delivery without a transcript view');
});

test('a remaining view takes the delivery lease from the first view without losing FIFO', async context => {
  const storage = memoryStorage(), key = projectionKey(uid, scope);
  const sendOrder: string[] = [];
  let available = false;
  const source = fixture(async command => {
    assert.equal(command.action, 'mutate');
    if (!available) throw new Error('SERVICE_UNAVAILABLE');
    sendOrder.push(command.text);
    return {} as never;
  });
  const owner = new AccountTeamOutbox(source.api, uid, storage);
  context.after(() => owner.close());
  const first = owner.attach(scope), second = owner.attach(scope);
  await first.model.start(); first.model.select(conversation.id);
  await second.model.start(); second.model.select(conversation.id);
  await first.model.queue('create', 'First');
  await until(() => first.model.error === 'SERVICE_UNAVAILABLE');
  await second.model.queue('create', 'Second');
  assert.equal(storage.records.get(key)?.outbox.length, 2);
  available = true;
  const now = Date.now() + 60_000;
  context.mock.method(Date, 'now', () => now);
  first.release();
  await until(() => sendOrder.length === 2 && !storage.records.get(key)?.outbox.length);
  assert.deepEqual(sendOrder, ['First', 'Second']);
  assert.equal(second.model.selected, conversation.id);
  second.release();
});

test('account discovery rescans if an unknown scope is admitted during route startup', async context => {
  const storage = memoryStorage(), key = projectionKey(uid, scope);
  let notify!: (key: string) => void, finishInitial!: (scopes: typeof scope[]) => void, scans = 0;
  storage.onAccountChanged = (_uid, changed) => { notify = changed; return () => {}; };
  storage.pendingScopes = async () => {
    if (++scans === 1) return new Promise(resolve => { finishInitial = resolve; });
    return storage.records.get(key)?.outbox.length ? [scope] : [];
  };
  const sent: string[] = [];
  const source = fixture(async command => {
    if (command.action === 'mutate') sent.push(command.text);
    return {} as never;
  });
  const owner = new AccountTeamOutbox(source.api, uid, storage);
  context.after(() => owner.close());
  const pending = emptyProjection(uid, scope);
  pending.outbox = [{ command: {
    action: 'mutate', ...scope, conversationId: conversation.id, operation: 'create', messageId: 'after-scan',
    changeId: 'after-scan-change', text: 'Committed across views',
  } }];
  await storage.update(key, () => pending);
  notify(key);
  finishInitial([]);
  await until(() => sent.length === 1);
  assert.equal(scans, 2);
});

function observedCommandStorage() {
  const memory = memoryStorage();
  const listeners = new Set<() => void>();
  return {
    ...memory,
    onChanged(_key: string, callback: () => void) {
      listeners.add(callback);
      return () => { listeners.delete(callback); };
    },
    async update(key: string, reduce: Parameters<CommandStorage['update']>[1]) {
      const before = JSON.stringify(memory.records.get(key));
      const value = await memory.update(key, reduce);
      if (JSON.stringify(value) !== before) queueMicrotask(() => listeners.forEach(callback => callback()));
      return value;
    },
  };
}

test('an acceptance in another outbox view keeps the author bubble until its Firestore echo', async context => {
  const storage = observedCommandStorage();
  let accept!: () => void, messageId = '';
  const source = fixture(async command => {
    assert.equal(command.action, 'mutate');
    messageId = command.messageId;
    return new Promise(resolve => { accept = () => resolve({ changeSeq: 2 } as never); });
  });
  const owner = new AccountTeamOutbox(source.api, uid, storage);
  context.after(() => owner.close());
  const delivery = owner.attach(scope), author = owner.attach(scope);
  await delivery.model.start(); delivery.model.select(conversation.id);
  await author.model.start(); author.model.select(conversation.id);
  await author.model.queue('create', 'Keep this bubble');
  await until(() => !!accept);
  accept();
  await until(() => author.model.visiblePending.some(pending => pending.acknowledged));
  assert.equal(author.model.state.outbox.length, 0);
  assert.equal(author.model.visiblePending.length, 1);
  source.emit({ uid, ...scope, fromCache: false, kind: 'messages', conversationId: conversation.id,
    messages: [{ ...message, id: messageId, seq: 2, changeSeq: 2 }] });
  assert.equal(author.model.visiblePending.length, 0);
  assert.equal(author.model.state.threads[conversation.id]?.messages.at(-1)?.id, messageId);
});

test('the submitting view receives a Bot answer refusal from the delivery owner', async context => {
  const storage = observedCommandStorage();
  let refuse!: () => void, completed = false;
  const source = fixture(async command => {
    assert.equal(command.action, 'answerWait');
    return new Promise((_resolve, reject) => { refuse = () => reject(new Error('WAIT_CLOSED')); });
  });
  const owner = new AccountTeamOutbox(source.api, uid, storage);
  context.after(() => owner.close());
  const delivery = owner.attach(scope), author = owner.attach(scope);
  await delivery.model.start(); delivery.model.select(conversation.id);
  await author.model.start(); author.model.select(conversation.id);
  const result = author.model.answer('bot-wait', 'Keep this answer').finally(() => { completed = true; });
  const rejected = assert.rejects(result, /WAIT_CLOSED/);
  await until(() => !!refuse);
  assert.equal(completed, false);
  refuse();
  await rejected;
  assert.equal(author.model.state.outbox.length, 0);
});

test('channel drafts retain their observed generation and files when a stale send is refused', async context => {
  const storage = memoryStorage();
  const channel: TeamConversation = { ...conversation, id: 'channel-1', kind: 'channel', channelMemberGenerations: { 'user:owner': 4 } };
  const attempted: Array<{ generation?: number; operation?: string }> = [];
  const source = fixture(async command => {
    if (command.action === 'submit') attempted.push({ generation: command.payload.channelGeneration });
    else if (command.action === 'mutate') attempted.push({ generation: command.channelGeneration, operation: command.operation });
    else throw new Error('Unexpected command');
    if (command.action === 'submit') throw new Error('STALE_CHANNEL_MEMBERSHIP');
    return { changeSeq: 2 } as never;
  }, [channel, conversation]);
  const model = new TeamMessaging(source.api, storage, uid, scope);
  context.after(() => model.close());
  model.setDeliveryEnabled(false);
  await model.start(); model.select(channel.id);
  await model.queue('create', 'Draft with file', undefined, undefined, [], ['test-file-id']);
  await model.queue('edit', 'Revised', 'message001');
  await model.queue('recall', '', 'message002');
  model.select(conversation.id);
  await model.queue('create', 'Independent DM');
  source.emit({ uid, ...scope, kind: 'directory', fromCache: false,
    conversations: [{ ...channel, channelMemberGenerations: { 'user:owner': 5 } }, conversation] });
  model.setDeliveryEnabled(true);
  await until(() => attempted.length === 4 && model.state.outbox.length === 1);
  assert.deepEqual(attempted, [
    { generation: 4 }, { generation: 4, operation: 'edit' }, { generation: 4, operation: 'recall' },
    { generation: undefined, operation: 'create' },
  ]);
  const failed = storage.records.get(projectionKey(uid, scope))?.outbox[0];
  assert.equal(failed?.error, 'STALE_CHANNEL_MEMBERSHIP');
  assert.equal(failed?.command.action, 'submit');
  if (failed?.command.action !== 'submit') throw new Error('Expected the recorded attachment send');
  assert.equal(failed.command.payload.text, 'Draft with file');
  assert.deepEqual(failed.command.payload.attachments, ['test-file-id']);
});

test('a terminal maintainer change and a transient conversation failure allow other sends to drain', async context => {
  const storage = memoryStorage();
  const transient = 'retryable-chat', retired = 'retired-chat', key = projectionKey(uid, scope);
  const pending = emptyProjection(uid, scope);
  pending.outbox = [retired, transient, transient, conversation.id].map((conversationId, index) => ({ command: {
    action: 'mutate', ...scope, conversationId, operation: 'create',
    messageId: 'message-' + index, changeId: 'change-' + index, text: 'Draft ' + index,
  } }));
  await storage.update(key, () => pending);
  const tried: string[] = [];
  const source = fixture(async command => {
    if (command.action !== 'mutate') throw new Error('Unexpected command');
    tried.push(command.messageId);
    if (command.conversationId === retired) throw new Error('BOT_MAINTAINER_CHANGED');
    if (command.conversationId === transient) throw new Error('SERVICE_UNAVAILABLE');
    return {} as never;
  });
  const model = new TeamMessaging(source.api, storage, uid, scope);
  context.after(() => model.close());
  await model.start();
  await until(() => tried.length === 3 && !model.state.outbox.some(item => pendingPayload(item).conversationId === conversation.id));
  assert.deepEqual(tried, ['message-0', 'message-1', 'message-3']);
  assert.equal(model.state.outbox[0]?.error, 'BOT_MAINTAINER_CHANGED');
  assert.equal(model.state.outbox[1]?.error, undefined);
  assert.equal(model.state.outbox[2]?.attempted, undefined);
});
