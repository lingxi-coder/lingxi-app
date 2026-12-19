import assert from 'node:assert/strict';
import test from 'node:test';
import {
  alertEnabled,
  applyRead,
  badge,
  command,
  delaySeconds,
  emptyRow,
  messageEvent,
  shard
} from '../src/inbox-model.mjs';
import { InboxStore } from '../src/inbox-store.mjs';
import { eligible } from '../src/inbox-delivery.mjs';
import { notificationChanged, notificationVersion, retireNotification, runNotificationTransaction } from '../src/notifications.mjs';
import { createTeamsHandler } from '../src/teams.mjs';

const ref = { kind: 'team', sourceId: 'team', conversationId: 'chat', generation: 1 };

test('fanout starts the shared count index while recipient cursor reads are pending', async () => {
  const recipientReads = Promise.withResolvers();
  const head = { exists: true, data: () => ({ memberUids: ['reader'], lastChangeSeq: 0 }) };
  const cursor = { data: () => ({ revision: 0, sourceRevision: 0 }) };
  const doc = { collection: () => ({ doc: () => doc }) };
  let indexStarted = false;
  const db = {
    collection: doc.collection,
    getAll: () => recipientReads.promise,
    runTransaction: work => {
      indexStarted = true;
      return work({ getAll: () => [head, cursor] });
    }
  };
  const store = new InboxStore(db);
  const folded = [];
  store.fold = async (uid, _ref, page) => { folded.push([uid, page.head, page.after]); return false; };

  const fanout = store.fanout(ref, [], head);
  try {
    assert.equal(indexStarted, true);
    assert.deepEqual(folded, []);
  } finally { recipientReads.resolve([cursor]); }
  assert.equal(await fanout, false);
  assert.deepEqual(folded, [['reader', 0, 0]]);
});

test('manual unread is independently versioned; reads do not resolve required actions', () => {
  const r = { ...emptyRow(ref), readThrough: 5, manualUnread: true, manualUnreadRevision: 3, pendingActionCount: 1 };
  assert.equal(applyRead(r, 3, 2).readThrough, 5);
  assert.equal(applyRead(r, 8, 2).manualUnread, true);
  assert.equal(applyRead(r, 8, 3).manualUnread, false);
  assert.equal(badge(applyRead(r, 8, 3)), true);
});
test('count incoming user-visible items and distinguish balanced DM, mention, reply and ordinary chat', () => {
  const m = { author: { kind: 'user', uid: 'peer' }, seq: 3, kind: 'text' };
  for (const excluded of [
    { ...m, recalled: true },
    { ...m, kind: 'tool' },
    { ...m, author: { kind: 'system' } },
    { ...m, author: { kind: 'user', uid: 'me' } }
  ])
    assert.equal(messageEvent(excluded, 'me', {}), null);
  for (const [input, conversation, reply, kind] of [
    [m, {}, null, 'message'],
    [{ ...m, kind: 'visualization' }, { kind: 'channel' }, null, 'message'],
    [m, { kind: 'dm' }, null, 'dm'],
    [{ ...m, mentions: ['user:me'] }, {}, null, 'mention'],
    [m, {}, { author: { kind: 'user', uid: 'me' } }, 'reply']
  ])
    assert.equal(messageEvent(input, 'me', conversation, reply).kind, kind);
  assert.equal(alertEnabled('mentions', 'message'), false);
  assert.equal(alertEnabled('mentions', 'dm'), true);
  assert.equal(delaySeconds('completion'), 5);
  assert.equal(delaySeconds('approval'), 6);
});
test('an exact seen receipt cancels delivery independently of the conversation cursor', () => {
  const row = { ...emptyRow(ref), readThrough: 3, manualUnread: true, actualReadRevision: 4 };
  const event = {
    generation: 1,
    kind: 'dm',
    through: 3,
    deliverUntil: 5000,
    retainUntil: 5000,
    seenAt: null
  };
  assert.equal(eligible(event, row, 1000), true);
  assert.equal(eligible(event, { ...row, actualReadRevision: 5, readThrough: 10 }, 1000), true);
  assert.equal(eligible({ ...event, seenAt: 999 }, row, 1000), false);
  assert.equal(eligible({ ...event, through: 4 }, { ...row, actualReadRevision: 5 }, 1000), true);
  assert.equal(eligible(event, row, 5000), false);
  assert.equal(eligible(event, { ...row, ref: { ...ref, generation: 2 } }, 1000), false);
});
const readBatch = Array.from({ length: 50 }, (_, i) => ({
  key: 'team:source:chat_' + (i % 37), generation: 1, manualUnreadRevision: 0, through: i
}));
const batchStore = () => new InboxStore({ collection: () => ({ doc: () => ({}) }) });

test('batch reads preserve signal shard order, six-worker limit and partial results by input position', async () => {
  const store = batchStore(), active = new Set(), order = new Map();
  const errors = new Map([[3, 403], [15, 409]]);
  let peak = 0;
  store.mutate = async (uid, p) => {
    assert.equal(uid, 'me');
    assert.equal(p.action, 'markRead');
    const id = shard(p.key);
    assert.ok(!active.has(id));
    active.add(id);
    peak = Math.max(peak, active.size);
    if (!order.has(id)) order.set(id, []);
    order.get(id).push(p.through);
    await new Promise(resolve => setImmediate(resolve));
    active.delete(id);
    if (errors.has(p.through)) throw Object.assign(new Error(), { status: errors.get(p.through), code: 'expected_' + p.through });
  };
  const { results } = await store.execute('me', { action: 'markAllRead', entries: readBatch });
  assert.equal(peak, 6);
  for (const [id, indices] of order)
    assert.deepEqual(indices, readBatch.filter(entry => shard(entry.key) === id).map(entry => entry.through));
  assert.deepEqual(results, readBatch.map(({ key }, i) =>
    errors.has(i) ? { key, ok: false, code: 'expected_' + i } : { key, ok: true }));
});

test('an unknown batch outcome stops new writes and drains other active shards before rejecting', async () => {
  const store = batchStore(), error = Object.assign(new Error('unknown outcome'), { status: 503 });
  let started = 0, finished = 0;
  store.mutate = async (_, p) => {
    started++;
    if (p.through === 0) throw error;
    await new Promise(resolve => setImmediate(resolve));
    finished++;
  };
  await assert.rejects(store.execute('me', { action: 'markAllRead', entries: readBatch }), e => e === error);
  assert.equal(started, 6);
  assert.equal(finished, 5);
});

test('retiring notices decodes once and counts only scheduled deletes, including expired current notices', async () => {
  const account = { collection: name => ({ doc: id => ({ path: 'users/me/' + name + '/' + id }) }) };
  const deleted = [], changes = [];
  const db = { runTransaction: work => work({
    delete: ref => deleted.push(ref.id),
    set: (_, value) => changes.push(...value.changes)
  }) };
  const current = { key: 'team:source:chat', notificationVersion, seenAt: null };
  const rows = [current, { ...current, seenAt: 5, retainUntil: new Date(0) },
    { ...current, notificationVersion: notificationVersion - 1 }, undefined];
  let decodes = 0;
  const results = await runNotificationTransaction(db, tx => rows.map((row, id) =>
    retireNotification(tx, account, { ref: { id }, id, data: () => { decodes++; return row; } })));
  assert.deepEqual(results, [true, true, false, false]);
  assert.equal(decodes, rows.length);
  assert.deepEqual(deleted, [0, 1]);
  assert.deepEqual(changes, [{ id: 0, state: 'removed' }, { id: 1, state: 'removed' }]);
});

test('a retried multi-notice transaction reports only committed changes and metrics', async () => {
  const account = { collection: name => ({ doc: id => ({ path: 'users/me/' + name + '/' + id }) }) };
  const attempts = [], reports = [];
  const db = { runTransaction: async work => {
    for (let i = 0; i < 2; i++) {
      const writes = [];
      attempts.push(writes);
      const value = await work({ set: (ref, data) => writes.push({ ref, data }) });
      if (i === 1) return value;
    }
  } };
  await runNotificationTransaction(db, (tx, metrics) => {
    const id = attempts.length === 1 ? 'discarded' : 'committed';
    metrics.notificationWrites++;
    notificationChanged(tx, account, 'shared', id, 'changed', 1);
    notificationChanged(tx, account, 'shared', 'other', 'seen', -1);
  }, undefined, report => reports.push(report));
  assert.deepEqual(attempts.map(writes => writes.length), [1, 1]);
  assert.deepEqual(attempts[1][0].data.changes, [{ id: 'committed', state: 'changed' }, { id: 'other', state: 'seen' }]);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].notificationWrites, 1);
  assert.equal(reports[0].notificationBadgeWrites, 1);
  assert.equal(reports[0].transactionRetries, 1);
});

test('strict Assistant publisher rejects private metadata, transcript inputs and filesystem labels', () => {
  const input = {
    action: 'assistantPublish',
    sourceId: 'abc',
    sourceSecret: 'a'.repeat(32),
    conversationId: 'session',
    generation: 1,
    baseline: 0,
    sourceRevision: 1,
    sourceCursor: 1,
    lastActivityAt: 1,
    state: 'completed',
    pendingActionCount: 0,
    previewKind: 'taskResult'
  };
  assert.ok(command.safeParse(input).success);
  for (const field of [
    { title: '/Users/name/secret' },
    { sourceLabel: 'C:\\Windows\\x' },
    { prompt: 'x' },
    { preview: 'x' },
    { tool: 'x' },
    { events: [] }
  ])
    assert.equal(command.safeParse({ ...input, ...field }).success, false);
  const action = { id: 'a'.repeat(64), kind: 'input' };
  const withActions = { ...input, pendingActionCount: 1, pendingActions: [action],
    privateNoticeVersions: { pendingActionIds: [action.id] } };
  assert.equal(command.safeParse(withActions).success, true);
  for (const pendingActions of [
    [{ ...action, id: 'not-an-opaque-digest' }],
    [{ ...action, id: 'A'.repeat(64) }],
    [{ ...action, text: 'private action body' }],
    Array(101).fill(action)
  ])
    assert.equal(command.safeParse({ ...withActions, pendingActions }).success, false);
});
test('inboxApi authenticates revoked-token verifier, enforces origin, uid and payload path', async () => {
  let invoked = 0;
  const handler = createTeamsHandler({
    inbox: {
      execute: async (uid, body) => {
        invoked++;
        return { uid, action: body.action };
      }
    },
    verifyToken: async token => {
      if (token !== 'valid') throw Error();
      return { uid: 'self' };
    },
    origins: ['https://allowed']
  });
  const req = (token, origin) =>
    new Request('https://local/v1/inbox', {
      method: 'POST',
      headers: { Origin: origin, Authorization: 'Bearer ' + token },
      body: '{"action":"list"}'
    });
  assert.equal((await handler(req('valid', 'https://foreign'))).status, 403);
  assert.equal((await handler(req('bad', 'https://allowed'))).status, 401);
  assert.deepEqual(await (await handler(req('valid', 'https://allowed'))).json(), { uid: 'self', action: 'list' });
  assert.equal(invoked, 1);
});

test('notification counts accept plain counts or the session summary with scoped receipts', () => {
  const request = { action: 'notificationCount' };
  assert.ok(command.safeParse(request).success);
  assert.ok(command.safeParse({ ...request, includeSessions: 'summaryWithReceipts' }).success);
  for (const includeSessions of [true, 'summary']) assert.equal(command.safeParse({ ...request, includeSessions }).success, false);
});
