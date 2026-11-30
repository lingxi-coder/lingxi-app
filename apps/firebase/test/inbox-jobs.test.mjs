import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { requireNotificationFieldIndexes } from '../scripts/check-notification-cutover.mjs';
import { InboxJobs } from '../src/inbox-jobs.mjs';
import * as functions from '../src/index.mjs';
import { notificationStartTime } from '../src/notification-cutover.mjs';
import { notificationVersion } from '../src/notifications.mjs';

test('notification admission stays disabled until an explicit valid UTC cutoff', () => {
  assert.equal(notificationStartTime(undefined), Infinity);
  assert.equal(notificationStartTime(''), Infinity);
  assert.equal(notificationStartTime('2026-11-30T08:15:00Z'), Date.UTC(2026, 10, 30, 8, 15));
  assert.equal(notificationStartTime('2026-11-30T08:15:00.12Z'), Date.UTC(2026, 10, 30, 8, 15, 0, 120));
  for (const invalid of ['Infinity', '2026-11-30', '2026-11-30T08:15:00', '2026-11-30T08:15:00-08:00',
    '2026-02-29T08:15:00Z', '2026-11-31T08:15:00Z', '2026-11-30T24:00:00Z'])
    assert.throws(() => notificationStartTime(invalid), /NOTIFICATIONS_START_AT/u);
});

test('one Team trigger coalesces a 50-update burst and delayed retries by commit second', async () => {
  assert.equal('onTeamMessage' in functions, false);
  assert.equal(functions.onInboxTeamConversation.__endpoint.eventTrigger.eventFilterPathPatterns.document,
    'teams/{sourceId}/conversations/{conversationId}');
  assert.equal(functions.onInboxTeamConversation.__endpoint.eventTrigger.retry, true);
  let now = 42_050;
  const taskIds = [], folds = [], queued = new Map();
  const jobs = new InboxJobs({ clock: () => now, fold: async uid => folds.push(uid) }, null,
    async (payload, id, delay) => {
      assert.equal(payload.type, 'fold');
      taskIds.push(id);
      if (!queued.has(id)) queued.set(id, now + delay * 1000);
    });
  const ref = { kind: 'team', sourceId: 'team-one', conversationId: 'conversation-one' };
  const before = { memberUids: ['sender', 'former-member'] }, after = { memberUids: ['sender'] };
  await jobs.conversation(ref, before, after, 42);
  for (let i = 0; i < 49; i++) {
    now += 18;
    await jobs.conversation(ref, after, after, 42);
  }
  assert.equal(queued.size, 1);
  assert.ok(queued.get(taskIds[0]) >= 43_000);
  now += 5_000;
  await jobs.conversation(ref, before, after, 42);
  assert.equal(taskIds.at(-1), taskIds[0]);
  await jobs.conversation(ref, after, after, 43);
  assert.equal(queued.size, 2);
  assert.notEqual(taskIds.at(-1), taskIds[0]);
  assert.deepEqual(folds, ['former-member', 'former-member']);
});

test('cutover requires explicit, ready collection indexes for retention and source cleanup', async () => {
  const { fieldOverrides } = JSON.parse(await readFile(new URL('../../../infra/firebase/firestore.teams.indexes.json',
    import.meta.url), 'utf8'));
  const field = (fieldPath, state = 'READY', queryScope = 'COLLECTION') => ({
    name: `projects/demo-fixture/databases/(default)/collectionGroups/inboxNotices/fields/${fieldPath}`,
    indexConfig: { indexes: [{ state, queryScope, fields: [{ fieldPath, order: 'ASCENDING' }] }] }
  });
  const key = field('key'), retained = field('retained');
  assert.doesNotThrow(() => requireNotificationFieldIndexes(fieldOverrides, [key, retained]));
  assert.throws(() => requireNotificationFieldIndexes(fieldOverrides, [key]), /retained/u);
  assert.throws(() => requireNotificationFieldIndexes(fieldOverrides, [field('key', 'CREATING'), retained]), /key/u);
  assert.throws(() => requireNotificationFieldIndexes(fieldOverrides, [field('key', 'READY', 'COLLECTION_GROUP'), retained]), /key/u);
  assert.throws(() => requireNotificationFieldIndexes(fieldOverrides,
    [{ ...key, indexConfig: { ...key.indexConfig, reverting: true } }, retained]), /key/u);
});

test('Messages backfill has its own rate-limited worker', () => {
  assert.equal(functions.inboxWork.__endpoint.taskQueueTrigger.rateLimits.maxConcurrentDispatches, 16);
  assert.deepEqual(functions.inboxUnreadBackfill.__endpoint.taskQueueTrigger.rateLimits,
    { maxConcurrentDispatches: 2, maxDispatchesPerSecond: 2 });
});

test('notification expiry queues an immediate continuation when it reaches its page budget', async () => {
  const account = { collection: () => ({ doc: id => ({ path: 'badge/' + id }) }) };
  const expired = new Map(Array.from({ length: 4001 }, (_, i) => [i, {
    id: String(i), ref: { i, parent: { parent: account } },
    data: () => ({ notificationVersion, retainUntil: i + 1, key: 'test-channel', seenAt: null })
  }]));
  let pageSize;
  const query = {
    where: () => query, orderBy: () => query,
    limit: size => { pageSize = size; return query; },
    get: async () => {
      const docs = Array.from(expired.values()).slice(0, pageSize);
      return { docs, empty: !docs.length, size: docs.length };
    }
  };
  const db = {
    collectionGroup: () => query,
    runTransaction: async callback => callback({
      getAll: async (...refs) => refs.map(({ i }) => expired.get(i)),
      delete: ({ i }) => expired.delete(i),
      set: () => {}
    })
  };
  const queued = [];
  const jobs = new InboxJobs({ db, clock: () => 5_000 }, null,
    async (payload, id, delay) => queued.push({ payload, id, delay }));
  const first = { sweep: 'history', cutoff: 5_000, continuation: 0 };
  assert.deepEqual(await jobs.notificationSweep(first), {
    ...first, pages: 20, scanned: 4000, processed: 4000, oldestAt: 1, continued: true
  });
  assert.equal(queued.length, 1);
  assert.equal(queued[0].delay, 2);
  assert.equal(queued[0].payload.continuation, 1);
  assert.equal(queued[0].payload.cutoff, first.cutoff);
  assert.equal((await jobs.notificationSweep(queued[0].payload)).processed, 1);
  assert.equal(expired.size, 0);
  assert.equal(queued.length, 1);
});
