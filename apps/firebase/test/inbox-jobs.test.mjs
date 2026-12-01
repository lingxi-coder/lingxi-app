import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  requireNotificationCompositeIndexes, requireNotificationFieldIndexes, requireNotificationFunctions
} from '../scripts/check-notification-cutover.mjs';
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

function foldHarness(fanout) {
  const thread = 'teams/team-one/conversations/conversation-one';
  let version = 1;
  const versionAt = () => {
    const seconds = version;
    return { version: seconds, seconds, nanoseconds: 0, isEqual: earlier => earlier.seconds === seconds };
  };
  const documents = new Map([[thread, {}]]), queue = new Map(), removed = [];
  const snapshot = path => ({
    exists: documents.has(path), data: () => documents.get(path),
    updateTime: path === thread && versionAt()
  });
  const collection = prefix => ({ doc: id => {
    const path = prefix + '/' + id;
    return { path, collection: name => collection(path + '/' + name) };
  } });
  const db = {
    collection,
    runTransaction: async callback => callback({
      get: async doc => snapshot(doc.path),
      getAll: async (...docs) => docs.map(doc => snapshot(doc.path)),
      set: (doc, data) => documents.set(doc.path, data),
      update: (doc, patch) => documents.set(doc.path, { ...documents.get(doc.path), ...patch }),
      delete: doc => documents.delete(doc.path)
    })
  };
  let failContinuation = false;
  const jobs = new InboxJobs({ db, clock: () => 42_000, fanout, fold: async uid => removed.push(uid) }, null,
    async (payload, id, delay = 0) => {
      assert.equal(delay, 0);
      if (payload.pass && failContinuation) { failContinuation = false; throw Error('enqueue unavailable'); }
      if (!queue.has(id)) queue.set(id, payload);
    });
  return { jobs, queue, removed, versionAt, advance() { version++; },
    failContinuation() { failContinuation = true; },
    ref: { kind: 'team', sourceId: 'team-one', conversationId: 'conversation-one' } };
}

test('one immediate fold coalesces a burst and catches a commit made during a running pass', async () => {
  assert.equal('onTeamMessage' in functions, false);
  assert.equal(functions.onInboxTeamConversation.__endpoint.eventTrigger.eventFilterPathPatterns.document,
    'teams/{sourceId}/conversations/{conversationId}');
  assert.equal(functions.onInboxTeamConversation.__endpoint.eventTrigger.retry, true);
  const heads = [];
  const harness = foldHarness(async (_, __, head) => {
    heads.push(head.updateTime.version);
    if (heads.length === 1) { harness.advance(); await harness.jobs.wake(harness.ref); }
    return false;
  });
  const { jobs, queue, ref, removed } = harness;
  const current = { memberUids: ['sender'] };
  await jobs.conversation(ref, { memberUids: ['sender', 'former-member'] }, current);
  for (let i = 0; i < 49; i++) { harness.advance(); await jobs.conversation(ref, current, current); }
  assert.equal(queue.size, 1);
  const first = queue.values().next().value;
  await jobs.run(first);
  assert.deepEqual(heads, [50, 51]);
  assert.deepEqual(removed, ['former-member']);
  await jobs.run(first);
  assert.equal(heads.length, 2);
  harness.advance();
  await jobs.wake(ref);
  assert.equal(queue.size, 2);
});

test('retry recovers a continuation after its enqueue failed', async () => {
  let passes = 0;
  const { jobs, queue, ref, failContinuation } = foldHarness(async () => ++passes <= 4);
  await jobs.wake(ref);
  const initial = queue.values().next().value;
  failContinuation();
  await assert.rejects(jobs.run(initial), /enqueue unavailable/);
  assert.equal(passes, 4);
  await jobs.run(initial);
  assert.equal(queue.size, 2);
  await jobs.run([...queue.values()][1]);
  assert.equal(passes, 5);
});

test('one worker owns a fold and a redelivered source version cannot run it again', async () => {
  let release, entered, runs = 0;
  const started = new Promise(resolve => { entered = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  const { jobs, queue, ref, versionAt, advance } = foldHarness(async () => {
    runs++;
    entered();
    await blocked;
    return false;
  });
  const thread = { memberUids: ['sender'] }, commit = versionAt();
  await jobs.conversation(ref, thread, thread, commit);
  const task = queue.values().next().value;
  const working = jobs.run(task);
  await started;
  try {
    await assert.rejects(jobs.run(task), /INBOX_FOLD_IN_PROGRESS/);
    assert.equal(runs, 1);
  } finally { release(); }
  await working;
  await jobs.conversation(ref, thread, thread, commit);
  assert.equal(queue.size, 1);
  advance();
  await jobs.conversation(ref, thread, thread, versionAt());
  assert.equal(queue.size, 2);
});

test('a failing worker releases the same pass for its retry', async () => {
  let attempts = 0;
  const {jobs, queue, ref} = foldHarness(async () => {
    if (++attempts === 1) throw Error('transient');
    return false;
  });
  await jobs.wake(ref);
  const task = queue.values().next().value;
  await assert.rejects(jobs.run(task), /transient/);
  await jobs.run(task);
  assert.equal(attempts, 2);
});

test('cutover requires explicit, ready field indexes for source and invitation cleanup', async () => {
  const { fieldOverrides } = JSON.parse(await readFile(new URL('../../../infra/firebase/firestore.teams.indexes.json',
    import.meta.url), 'utf8'));
  const field = (fieldPath, state = 'READY', queryScope = 'COLLECTION', group = 'inboxNotices') => ({
    name: `projects/demo-fixture/databases/(default)/collectionGroups/${group}/fields/${fieldPath}`,
    indexConfig: { indexes: [{ state, queryScope, fields: [{ fieldPath, order: 'ASCENDING' }] }] }
  });
  const key = field('key'), teamId = field('teamId', 'READY', 'COLLECTION_GROUP', 'teamOffers');
  assert.doesNotThrow(() => requireNotificationFieldIndexes(fieldOverrides, [key, teamId]));
  assert.throws(() => requireNotificationFieldIndexes(fieldOverrides, [key]), /teamId/u);
  assert.throws(() => requireNotificationFieldIndexes(fieldOverrides, [field('key', 'CREATING'), teamId]), /key/u);
  assert.throws(() => requireNotificationFieldIndexes(fieldOverrides, [field('key', 'READY', 'COLLECTION_GROUP'), teamId]), /key/u);
  assert.throws(() => requireNotificationFieldIndexes(fieldOverrides,
    [{ ...key, indexConfig: { ...key.indexConfig, reverting: true } }, teamId]), /key/u);
});

test('cutover requires the exact ready timestamp-first membership baseline composite', async () => {
  const { indexes } = JSON.parse(await readFile(new URL('../../../infra/firebase/firestore.teams.indexes.json',
    import.meta.url), 'utf8'));
  const baseline = index => index.collectionGroup === 'messages' && index.fields[0].fieldPath === 'createdAt';
  const deploy = index => ({ ...index, state: 'READY',
    name: `projects/demo-fixture/databases/(default)/collectionGroups/${index.collectionGroup}/indexes/index` });
  const ready = indexes.map(deploy);
  assert.doesNotThrow(() => requireNotificationCompositeIndexes(indexes, ready));
  assert.throws(() => requireNotificationCompositeIndexes(indexes.filter(index => !baseline(index)), ready),
    /definition is missing: messages COLLECTION createdAt, seq/u);
  const required = /missing or building: messages COLLECTION createdAt, seq/u;
  assert.throws(() => requireNotificationCompositeIndexes(indexes, ready.map(index =>
    baseline(index) ? { ...index, queryScope: 'COLLECTION_GROUP' } : index)), required);
  assert.throws(() => requireNotificationCompositeIndexes(indexes, ready.map(index =>
    baseline(index) ? { ...index, fields: [...index.fields].reverse() } : index)), required);
  assert.throws(() => requireNotificationCompositeIndexes(indexes, ready.map(index =>
    baseline(index) ? { ...index, state: 'CREATING' } : index)), required);
});

test('Messages backfill has its own rate-limited worker', () => {
  assert.equal(functions.inboxWork.__endpoint.taskQueueTrigger.rateLimits.maxConcurrentDispatches, 16);
  assert.deepEqual(functions.inboxUnreadBackfill.__endpoint.taskQueueTrigger.rateLimits,
    { maxConcurrentDispatches: 2, maxDispatchesPerSecond: 2 });
});

test('cutover requires all notification authority triggers with the same cutoff', () => {
  const cutoff = '2026-11-30T00:00:00Z';
  const deployed = Object.keys(functions).map(key => ({
    state: 'ACTIVE',
    name: `projects/demo-fixture/locations/us-central1/functions/${key}`,
    serviceConfig: { environmentVariables: { NOTIFICATIONS_START_AT: cutoff } }
  }));
  assert.doesNotThrow(() => requireNotificationFunctions(deployed, cutoff));
  for (const trigger of ['onInboxAssistantConsent', 'onInboxTeamBotPolicy', 'onInboxServiceBotPolicy']) {
    assert.throws(() => requireNotificationFunctions(deployed.filter(fn => !fn.name.endsWith('/' + trigger)), cutoff),
      error => error.message.includes('Missing active function ' + trigger));
  }
  assert.throws(() => requireNotificationFunctions(deployed.map(fn => fn.name.endsWith('/onInboxAssistantConsent')
    ? { ...fn, serviceConfig: { environmentVariables: {} } } : fn), cutoff),
  /onInboxAssistantConsent has a mismatched NOTIFICATIONS_START_AT/u);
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
