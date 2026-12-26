import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  requireNotificationCompositeIndexes, requireNotificationFieldIndexes, requireNotificationFunctions, requirePushInstallationIndex
} from '../scripts/check-notification-cutover.mjs';
import { InboxJobs, inboxTaskQueue } from '../src/inbox-jobs.mjs';
import { inboxStageFunctions, inboxStageProject } from '../src/inbox-stage-config.mjs';
import { scheduleInboxRecovery } from '../src/inbox-recovery.mjs';
import { reconcileInvitationOfferPage } from '../src/invitation-offers.mjs';
import * as functions from '../src/index.mjs';
import { notificationStartTime } from '../src/notification-cutover.mjs';
import { expirePendingNotifications, notificationVersion } from '../src/notifications.mjs';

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
  let version = 1, transactions = 0;
  const versionAt = () => {
    const seconds = version;
    return { version: seconds, seconds, nanoseconds: 0, isEqual: earlier => earlier.seconds === seconds };
  };
  const documents = new Map([[thread, {}]]), queue = new Map();
  const snapshot = path => ({
    exists: documents.has(path), data: () => documents.get(path),
    updateTime: path === thread && versionAt()
  });
  const collection = prefix => ({ doc: id => {
    const path = prefix + '/' + id;
    return { path, get: async () => snapshot(path), collection: name => collection(path + '/' + name) };
  } });
  const db = {
    collection,
    runTransaction: async callback => {
      transactions++;
      return callback({
        get: async doc => snapshot(doc.path),
        getAll: async (...docs) => docs.map(doc => snapshot(doc.path)),
        set: (doc, data) => documents.set(doc.path, data),
        update: (doc, patch) => documents.set(doc.path, { ...documents.get(doc.path), ...patch }),
        delete: doc => documents.delete(doc.path)
      });
    }
  };
  let failContinuation = false;
  const jobs = new InboxJobs({ db, clock: () => 42_000, fanout }, null,
    async (payload, id, delay = 0) => {
      assert.equal(delay, 0);
      if (payload.pass && failContinuation) { failContinuation = false; throw Error('enqueue unavailable'); }
      if (!queue.has(id)) queue.set(id, payload);
    });
  return { jobs, queue, versionAt, advance() { version++; }, get transactions() { return transactions; },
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
  const { jobs, queue, ref } = harness;
  const current = { memberUids: ['sender'] };
  await jobs.conversation(ref, current, current);
  for (let i = 0; i < 49; i++) { harness.advance(); await jobs.conversation(ref, current, current); }
  assert.equal(queue.size, 1);
  assert.equal(harness.transactions, 2);
  const first = queue.values().next().value;
  await jobs.run(first);
  assert.deepEqual(heads, [50, 51]);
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
  const recovery = [
    field('expiresAt', 'READY', 'COLLECTION', 'inboxFoldJobs'), field('state', 'READY', 'COLLECTION_GROUP', 'inboxJobs'),
    field('state', 'READY', 'COLLECTION_GROUP', 'inboxReadBatches'), field('expiresAt', 'READY', 'COLLECTION_GROUP', 'uploads'),
    field('at', 'READY', 'COLLECTION_GROUP', 'changes'), field('expiresAt', 'READY', 'COLLECTION_GROUP', 'heldReplies')
  ];
  assert.doesNotThrow(() => requireNotificationFieldIndexes(fieldOverrides, [key, teamId, ...recovery]));
  assert.throws(() => requireNotificationFieldIndexes(fieldOverrides, [key, ...recovery]), /teamId/u);
  assert.throws(() => requireNotificationFieldIndexes(fieldOverrides, [key, teamId]), /inboxFoldJobs/u);
  assert.throws(() => requireNotificationFieldIndexes(fieldOverrides, [field('key', 'CREATING'), teamId, ...recovery]), /key/u);
  assert.throws(() => requireNotificationFieldIndexes(fieldOverrides,
    [field('key', 'READY', 'COLLECTION_GROUP'), teamId, ...recovery]), /key/u);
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
  for (const [group, fields] of [['tasks', 'requester.uid,state'], ['inbox', 'category,isUnread']]) {
    const match = i => i.collectionGroup === group && i.fields.map(f => f.fieldPath).join() === fields;
    assert.throws(() => requireNotificationCompositeIndexes(indexes.filter(i => !match(i)), ready),
      /definition is missing/u);
    assert.throws(() => requireNotificationCompositeIndexes(indexes, ready.filter(i => !match(i))),
      /missing or building/u);
  }
  const unread = index => index.collectionGroup === 'inboxCountEvents' && index.fields[0].fieldPath === 'seq';
  assert.throws(() => requireNotificationCompositeIndexes(indexes.filter(index => !unread(index)), ready),
    /definition is missing: inboxCountEvents COLLECTION seq, actor, at/u);
  assert.throws(() => requireNotificationCompositeIndexes(indexes, ready.filter(index => !unread(index))),
    /missing or building: inboxCountEvents COLLECTION seq, actor, at/u);
  assert.doesNotThrow(() => requireNotificationCompositeIndexes(indexes, ready));
  for (const field of ['seenAt', 'result']) {
    const summary = index => index.collectionGroup === 'inboxNotices' &&
      index.fields.map(f => f.fieldPath).join() === 'notificationVersion,' + field;
    assert.throws(() => requireNotificationCompositeIndexes(indexes.filter(i => !summary(i)), ready),
      /definition is missing: inboxNotices COLLECTION notificationVersion/u);
    assert.throws(() => requireNotificationCompositeIndexes(indexes, ready.map(i =>
      summary(i) ? { ...i, state: 'CREATING' } : i)), /missing or building: inboxNotices COLLECTION notificationVersion/u);
  }
  const receipts = index => index.collectionGroup === 'inboxNotices' &&
    index.fields.map(field => field.fieldPath).join() === 'key,generation,seenAt';
  assert.throws(() => requireNotificationCompositeIndexes(indexes.filter(index => !receipts(index)), ready),
    /definition is missing: inboxNotices COLLECTION key, generation, seenAt/u);
  assert.throws(() => requireNotificationCompositeIndexes(indexes, ready.map(index =>
    receipts(index) ? { ...index, state: 'CREATING' } : index)),
    /missing or building: inboxNotices COLLECTION key, generation, seenAt/u);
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

test('public Inbox work and maintenance use separate rate-limited queues', () => {
  assert.equal(functions.inboxWork.__endpoint.taskQueueTrigger.rateLimits.maxConcurrentDispatches, 16);
  assert.deepEqual(functions.inboxMaintenance.__endpoint.taskQueueTrigger.rateLimits,
    { maxConcurrentDispatches: 4, maxDispatchesPerSecond: 4 });
  for (const type of ['fold', 'readBatch', 'notificationDeliver', 'replyRound', 'heldReply'])
    assert.equal(inboxTaskQueue(type), 'inboxWork', type);
  for (const type of ['bootstrap', 'reconcile', 'inboxRecovery', 'notificationSweep', 'assistantConsentPrune',
    'invitationAuthoritySweep', 'friendOfferExpiry', 'visualizationSweep', 'conversationMemberRemoval'])
    assert.equal(inboxTaskQueue(type), 'inboxMaintenance', type);
  assert.ok(inboxStageFunctions.every(name => functions[name]?.__endpoint));
  assert.equal(functions.pruneTeamUploads.__endpoint.scheduleTrigger.schedule, 'every 5 minutes');
  assert.equal(functions.sweepInboxWork.__endpoint.scheduleTrigger.schedule, '* * * * *');
});

test('Bot timeouts recover every minute while normal Inbox scans keep the five-minute cadence', async () => {
  const runs = [], enqueue = async task => runs.push(task.work);
  await scheduleInboxRecovery(enqueue, Date.UTC(2026, 11, 2, 22, 1));
  assert.deepEqual(runs.splice(0), ['botDeadlines']);
  await scheduleInboxRecovery(enqueue, Date.UTC(2026, 11, 2, 22, 5));
  assert.deepEqual(runs, ['botDeadlines', 'fold', 'source', 'bootstrap', 'readBatch']);
});

test('Firebase discovery for Inbox Stage registers no secrets for unused services', () => {
  const script = [
    "import * as functions from './src/index.mjs';",
    "import { inboxStageFunctions, inboxStageServiceAccount } from './src/inbox-stage-config.mjs';",
    "import assert from 'node:assert/strict';",
    "assert.deepEqual(functions.teamsPresenceApi.__endpoint.httpsTrigger.invoker, [inboxStageServiceAccount]);",
    "for (const name of ['teamsPresenceApi', 'onPresenceRepair', 'onPresenceMembershipChange', 'sweepTeamPresence',",
    "  'botHostDelivery', 'onBotHostFollowup', 'onBotHostGroupReady', 'onBotHostChange']) {",
    "  assert.ok(inboxStageFunctions.includes(name), name);",
    "  assert.equal(functions[name].__endpoint.serviceAccountEmail, inboxStageServiceAccount, name);",
    "}",
    "import { declaredParams } from 'firebase-functions/params';",
    'console.log(JSON.stringify(declaredParams.map(param => param.name)));'
  ].join('\n');
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: { ...process.env, GCLOUD_PROJECT: inboxStageProject,
      FIREBASE_CONFIG: JSON.stringify({ projectId: inboxStageProject }), LINGXI_DATASET_RENDER_ORIGIN: '' },
    encoding: 'utf8'
  });
  assert.deepEqual(JSON.parse(output), []);
});

test('the active Push device query requires the index in the named Push database', async () => {
  const { indexes } = JSON.parse(await readFile(new URL('../../../infra/firebase/push.indexes.json', import.meta.url), 'utf8'));
  const deployed = indexes.map(index => ({ ...index, state: 'READY',
    name: 'projects/demo-fixture/databases/push-notifications/collectionGroups/pushInstallations/indexes/index' }));
  assert.doesNotThrow(() => requirePushInstallationIndex(indexes, deployed));
  assert.throws(() => requirePushInstallationIndex(indexes, []), /missing or building/u);
});

test('a Bot policy continuation pages through notification records directly', async () => {
  const cursor = { key: 'team:team:chat', taskId: 'one', path: 'users/user/inboxNotices/notice' };
  const queue = [], read = [];
  const runner = new InboxJobs({ async pruneBotNotificationPage(task) {
    read.push(task.noticeAfter);
    return task.noticeAfter ? null : cursor;
  } }, null, async task => queue.push(task));
  await runner.run({ type: 'botNotificationPolicy', kind: 'team', sourceId: 'team', botId: 'bot', eventId: 'event' });
  for (const task of queue) await runner.run(task);
  assert.deepEqual(read, [undefined, cursor]);
  assert.deepEqual(queue.map(({ type }) => type), ['botNotificationPolicy']);
});

test('200 revoked members are deferred in bounded, deduplicated maintenance pages', async () => {
  const queue = new Map(), removed = [], pruned = [];
  const runner = new InboxJobs({
    async removeRevokedConversation(uid) { removed.push(uid); },
    async pruneNotificationSourcePage(uid) { pruned.push(uid); }
  }, null, async (task, id) => queue.set(id, task));
  const ref = { kind: 'team', sourceId: 'team', conversationId: 'chat' };
  const memberUids = Array.from({ length: 200 }, (_, i) => `member-${i}`);
  await runner.conversation(ref, { memberUids }, null, undefined, 'remove-all');
  await runner.conversation(ref, { memberUids }, null, undefined, 'remove-all');
  assert.deepEqual([removed.length, pruned.length], [0, 0]);
  assert.deepEqual([...queue.values()].map(({ uids }) => uids.length), [32, 32, 32, 32, 32, 32, 8]);
  for (const task of queue.values()) await runner.run(task);
  assert.deepEqual(removed, memberUids);
  assert.deepEqual(pruned, memberUids);
});

test('an invitation authority page reads the same team and sender only once', async () => {
  const ref = path => ({ path, id: path.split('/').at(-1), collection: name => ({ doc: id => ref(path + '/' + name + '/' + id) }) });
  const snapshot = (ref, value) => ({ ref, id: ref.id, data: () => value, exists: value !== undefined });
  const docs = Array.from({ length: 16 }, (_, i) => {
    const user = ref('users/recipient-' + i), offer = ref(user.path + '/teamOffers/team');
    return snapshot({ ...offer, parent: { parent: user } }, { teamId: 'team', fromUid: 'sender' });
  });
  const query = { where: () => query, orderBy: () => query, limit: () => query };
  const reads = [], queued = [];
  const db = { doc: ref, collectionGroup: () => query, runTransaction: callback => callback({
    get: async actual => { assert.equal(actual, query); return { docs, size: docs.length }; },
    getAll: async (...refs) => refs.map(doc => {
      reads.push(doc.path);
      return snapshot(doc, doc.path === 'teams/team' ? { state: 'active', kind: 'standard' }
        : doc.path.endsWith('/sender') && doc.path.startsWith('teams/') ? { role: 'owner' }
        : doc.path.startsWith('friendships/') ? { state: 'friends' } : undefined);
    })
  }) };
  await reconcileInvitationOfferPage(db, async payload => queued.push(payload), { teamId: 'team', senderUid: 'sender', eventId: 'review' }, 1000);
  assert.equal(reads.length, 66);
  assert.equal(reads.filter(path => path === 'teams/team').length, 1);
  assert.equal(reads.filter(path => path === 'teams/team/members/sender').length, 1);
  assert.equal(queued[0].after, docs.at(-1).ref.path);
});

test('cutover requires all notification authority triggers with the same cutoff', () => {
  const cutoff = '2026-11-30T00:00:00Z';
  const deployed = Object.keys(functions).map(key => ({
    state: 'ACTIVE',
    name: `projects/demo-fixture/locations/us-central1/functions/${key}`,
    serviceConfig: { environmentVariables: { NOTIFICATIONS_START_AT: cutoff } }
  }));
  assert.doesNotThrow(() => requireNotificationFunctions(deployed, cutoff));
  for (const trigger of ['onInboxAssistantConsent', 'onInboxTeamBotPolicy', 'onInboxServiceBotPolicy',
    'inboxMaintenance', 'sweepInboxWork', 'pruneTeamUploads']) {
    assert.throws(() => requireNotificationFunctions(deployed.filter(fn => !fn.name.endsWith('/' + trigger)), cutoff),
      error => error.message.includes('Missing active function ' + trigger));
  }
  assert.throws(() => requireNotificationFunctions(deployed.map(fn => fn.name.endsWith('/onInboxAssistantConsent')
    ? { ...fn, serviceConfig: { environmentVariables: {} } } : fn), cutoff),
  /onInboxAssistantConsent has a mismatched NOTIFICATIONS_START_AT/u);
});

test('bootstrap merges live creates and only caches confirmed jobs for a bounded time and account count', async () => {
  let now = 1_000, failure;
  const creates = [];
  const collection = prefix => ({ doc(id) {
    const path = prefix + '/' + id;
    return { path, collection: name => collection(path + '/' + name), async create() {
      creates.push(path);
      if (failure) throw failure;
    } };
  } });
  const jobs = new InboxJobs({ db: { collection }, clock: () => now });
  await Promise.all([jobs.bootstrap('a'), jobs.bootstrap('a'), jobs.bootstrap('b')]);
  await jobs.bootstrap('a');
  assert.equal(creates.length, 2);
  now += 60_000;
  failure = { code: 6 };
  await jobs.bootstrap('a');
  await jobs.bootstrap('a');
  assert.equal(creates.length, 3);
  failure = new Error('offline');
  await Promise.all([jobs.bootstrap('b'), jobs.bootstrap('b')].map(p => assert.rejects(p, /offline/)));
  assert.equal(creates.length, 4);
  failure = { code: 'already-exists' };
  await jobs.bootstrap('b');
  await jobs.bootstrap('b');
  assert.equal(creates.length, 5);
  failure = null;
  for (let i = 0; i < 1024; i++) await jobs.bootstrap('other-' + i);
  await jobs.bootstrap('a');
  assert.equal(creates.length, 1030);
  assert.equal(creates.at(-1), creates[0]);
});

test('pending expiry counts only the successful attempt and reads each page once inside the transaction', async () => {
  const account = { collection: () => ({ doc: id => ({ path: 'badge/' + id }) }) };
  const notices = [1, 2].map(actionUntil => ({
    id: String(actionUntil), ref: { parent: { parent: account } },
    data: () => ({ notificationVersion, actionUntil, key: 'team', seenAt: null, result: 'pending' })
  }));
  const query = { where: () => query, orderBy: () => query, limit: () => query, select: () => query };
  const updates = [];
  let reads = 0;
  const db = {
    collectionGroup: () => query,
    async runTransaction(callback) {
      const run = docs => callback({
        async get(q) { assert.equal(q, query); reads++; return { docs, size: docs.length, empty: !docs.length }; },
        update(ref, patch) { updates.push(patch); }, set() {}
      });
      await run(notices);
      updates.length = 0;
      return run(notices.slice(1));
    }
  };
  assert.deepEqual(await expirePendingNotifications(db, 3), { scanned: 1, processed: 1, oldestAt: 2 });
  assert.equal(reads, 2);
  assert.deepEqual(updates, [{ seenAt: 3, result: 'unavailable' }]);
});

test('notification expiry queues an immediate continuation when it reaches its page budget', async () => {
  const account = { collection: () => ({ doc: id => ({ path: 'badge/' + id }) }) };
  const expired = new Map(Array.from({ length: 4001 }, (_, i) => [i, {
    id: String(i), ref: { i, parent: { parent: account } },
    data: () => ({ notificationVersion, retainUntil: i + 1, key: 'test-channel', seenAt: null })
  }]));
  let pageSize, reads = 0;
  const query = {
    where: () => query, orderBy: () => query, select: () => query,
    limit: size => { pageSize = size; return query; },
  };
  const db = {
    collectionGroup: () => query,
    runTransaction: async callback => callback({
      get: async q => {
        assert.equal(q, query);
        reads++;
        const docs = Array.from(expired.values()).slice(0, pageSize);
        return { docs, empty: !docs.length, size: docs.length };
      },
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
  assert.equal(reads, 21);
  assert.equal(queued.length, 1);
});
