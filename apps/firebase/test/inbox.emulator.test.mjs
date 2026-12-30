import assert from 'node:assert/strict';
import { test, before, after, beforeEach } from 'node:test';
import { readFileSync } from 'node:fs';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import * as sdk from 'firebase/firestore';
import { doc, getDoc, getDocs, collection, setDoc } from 'firebase/firestore';
import { watchInbox } from '../../../packages/inbox/firestore.ts';
import { createInboxRequest } from '../../../packages/inbox/client.ts';
import { InboxStore } from '../src/inbox-store.mjs';
import { InboxDelivery } from '../src/inbox-delivery.mjs';
import { TeamMessagesStore } from '../src/team-messages.mjs';
import { InboxJobs, inboxBootstrapID } from '../src/inbox-jobs.mjs';
import { traceReads } from './transaction-reads.mjs';
import { recoverInboxWork } from '../src/inbox-recovery.mjs';
import { shard } from '../src/inbox-model.mjs';
import { expirePendingNotifications, notificationExpiry, notificationId } from '../src/notifications.mjs';
import { purgeLegacyNotifications } from '../scripts/purge-legacy-notifications.mjs';

const options = { skip: !process.env.FIRESTORE_EMULATOR_HOST, timeout: 90000 };
const notificationScenario = JSON.parse(readFileSync(new URL('../../../packages/inbox/fixtures/notification-vectors.json', import.meta.url), 'utf8'));
const projectId = 'demo-lingxi-teams-t0',
  tid = 'team_0001',
  cid = 'chat_0001',
  key = 'team:' + tid + ':' + cid;
const ref = { kind: 'team', sourceId: tid, conversationId: cid },
  team = 'teams/' + tid,
  thread = team + '/conversations/' + cid;
const read = (through, manualUnreadRevision = 0) => ({
  action: 'markRead',
  key,
  generation: 1,
  through,
  manualUnreadRevision
});
let db, app, env, store, now;
before(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) return;
  const [host, port] = process.env.FIRESTORE_EMULATOR_HOST.split(':');
  assert.ok(['127.0.0.1', 'localhost'].includes(host));
  env = await initializeTestEnvironment({
    projectId,
    firestore: {
      host,
      port: Number(port),
      rules: readFileSync(new URL('../../../infra/firebase/firestore.default.rules', import.meta.url), 'utf8')
    }
  });
  app = initializeApp({ projectId }, 'inbox-test');
  db = getFirestore(app);
});
beforeEach(async () => {
  if (!env) return;
  await env.clearFirestore();
  now = Date.now();
  store = new InboxStore(db, () => now);
  const batch = db.batch();
  batch.set(db.doc(team), { state: 'active', name: 'Team' });
  for (const uid of ['me', 'peer'])
    batch.set(db.doc(team + '/members/' + uid), { generation: 1, joinedAt: new Date(0) });
  batch.set(db.doc(thread), {
    kind: 'dm',
    title: 'Chat',
    memberUids: ['me', 'peer'],
    participants: ['user:me', 'user:peer'],
    lastSeq: 0,
    lastChangeSeq: 0
  });
  await batch.commit();
});
after(async () => {
  await env?.cleanup();
  await db?.terminate();
  if (app) await deleteApp(app);
});
async function seed(n, foldInitial = true, fields = () => ({}), target = ref) {
  const root = (target.kind === 'service' ? 'services/' : 'teams/') + target.sourceId;
  const thread = root + '/conversations/' + target.conversationId;
  const batch = db.batch();
  for (let i = 1; i <= n; i++) {
    const id = 'message_' + String(i).padStart(4, '0'),
      change = 'change_' + String(i).padStart(4, '0');
    batch.set(db.doc(thread + '/changes/' + change), {
      operation: 'create',
      seq: i,
      messageId: id,
      actorUid: 'peer',
      generation: 1
    });
    batch.set(db.doc(thread + '/messages/' + id), {
      seq: i,
      changeId: change,
      kind: 'text',
      author: { uid: 'peer', kind: 'user' },
      createdAt: new Date(now),
      text: 'synthetic',
      ...fields(i)
    });
  }
  batch.update(db.doc(thread), {
    lastSeq: n,
    lastChangeSeq: n,
    lastMessage: { at: new Date(now), preview: 'synthetic' }
  });
  await batch.commit();
  if (foldInitial) while (await store.fold('me', target)) {}
}
const get = async () => (await store.execute('me', { action: 'get', key })).item;
const notices = async () => (await store.execute('me', { action: 'notices' })).items;
const inspected = async (deviceId, uid = 'me') => {
  const { items } = await store.execute(uid, { action: 'notices' });
  return Promise.all(items.map(async ({ id }) =>
    (await store.execute(uid, { action: 'notice', id, ...(deviceId ? { deviceId } : {}) })).item));
};
const candidates = async (deviceId = 'phone') =>
  (await store.execute('me', { action: 'notificationCandidates', deviceId })).items;
const unseen = async () => (await store.execute('me', { action: 'notificationCount' })).count;
const observed = (...messageIds) => ({ action: 'notificationObserved', key, generation: 1, messageIds });
const assistantActionNoticeId = (key, id) => notificationId(db.doc('users/me'), key, 1, 0, 'action:' + id);

test('recovery restarts expired fold leases and missed bootstrap events without admitting old notices', options, async () => {
  const cutoff = now;
  store = new InboxStore(db, () => now, undefined, undefined, cutoff);
  await seed(4, false, () => ({ createdAt: new Date(cutoff - 1) }));
  const tasks = new Map();
  const jobs = new InboxJobs(store, null, async (payload, id) => { if (!tasks.has(id)) tasks.set(id, payload); });
  await jobs.bootstrap('me');
  await jobs.wake(ref);
  const expired = [...tasks.values()][0];
  tasks.clear();
  const lease = jobs.foldLease(ref);
  now += 11 * 60_000;

  assert.deepEqual(await recoverInboxWork(jobs, { work: 'fold', cutoff: now }), { work: 'fold', scanned: 1, resumed: 1 });
  const recovered = [...tasks.values()][0];
  assert.notEqual(recovered.ticket, expired.ticket);
  assert.deepEqual((await lease.get()).data().ref, ref);
  await jobs.run(expired);
  assert.equal((await db.doc('users/me/inbox/' + key).get()).exists, false);
  await jobs.run(recovered);
  assert.equal((await get()).unreadCount, 4);

  tasks.clear();
  assert.deepEqual(await recoverInboxWork(jobs, { work: 'bootstrap', cutoff: now }),
    { work: 'bootstrap', scanned: 1, resumed: 1 });
  for (const task of tasks.values()) await jobs.run(task);
  assert.deepEqual((await db.doc('users/me/inboxJobs/' + inboxBootstrapID).get()).data(), { state: 'done' });
  assert.equal((await get()).unreadCount, 4);
  assert.equal((await db.collection('users/me/inboxNotices').get()).size, 0);
  assert.equal((await db.collection('users/me/notificationReceipts').get()).size, 0);
  assert.equal((await db.collection('users/me/inboxDeliveryKeys').get()).size, 0);
});

test('bootstrap pages only outstanding tasks across source paths and rechecks current membership', options, async () => {
  await seed(1, false);
  const batch = db.batch();
  const states = ['waiting', 'failed', 'authorization_required', 'needs_reconciliation', 'interrupted'];
  const kinds = ['services', 'teams'];
  const expected = [team];
  const maintainer = { uid: 'me', generation: 1 }, sharedBotId = 'bot_bootstrap';
  batch.update(db.doc(thread), { participants: ['user:me', 'user:peer', 'shared_bot:' + sharedBotId] });
  batch.set(db.doc(team + '/sharedBots/' + sharedBotId), {
    identity: { schemaVersion: 1, sharedBotId, teamId: tid, maintainer, revision: 1, state: 'published',
      usePolicy: { mode: 'all' }, activeDeploymentId: 'deployment_bootstrap' }, grants: []
  });
  batch.set(db.doc(team + '/tasks/task_same_name'), {
    requester: maintainer, maintainer, sharedBotId, botRevision: 1, taskId: 'task_same_name', conversationId: cid,
    messageSeq: 1, messageId: 'message_0001', changeId: 'change_0001', state: 'failed', finishedAt: now, createdAt: now
  });
  for (let i = 0; i < 116; i++) {
    const candidate = i % 7 === 0, path = kinds[i % 2] + '/source_' + String(i).padStart(3, '0');
    if (candidate) expected.push(path);
    batch.set(db.doc(path + '/tasks/task_same_name'), {
      requester: { uid: 'me', generation: 7 }, conversationId: 'chat_1',
      state: candidate ? states[i % states.length] : 'completed', payload: 'ignored'
    });
  }
  await batch.commit();
  const job = db.doc('users/me/inboxJobs/' + inboxBootstrapID);
  await job.create({ state: 'queued', phase: 'tasks' });
  const queue = [], reads = [], memberReads = [];
  const measured = {
    collection: path => db.collection(path),
    collectionGroup: path => db.collectionGroup(path),
    doc: path => db.doc(path),
    runTransaction: callback => db.runTransaction(tx => {
      const getAll = tx.getAll.bind(tx);
      tx.getAll = (...refs) => {
        memberReads.push(...refs.filter(r => r.path === team + '/members/me'));
        reads.push(...refs.map(r => r.path).filter(path => /^(teams|services)\/[^/]+$/u.test(path)));
        return getAll(...refs);
      };
      return callback(tx);
    })
  };
  const jobs = new InboxJobs(new InboxStore(measured, () => now), null, async task => queue.push(task));
  const task = { type: 'bootstrap', uid: 'me', jobId: inboxBootstrapID };
  await jobs.run(task);
  assert.equal(queue.length, 1);
  assert.equal((await job.get()).data().after, expected.sort()[15] + '/tasks/task_same_name');
  await jobs.run(queue.shift());
  await jobs.run(task);
  assert.equal(queue.length, 0);
  assert.deepEqual((await job.get()).data(), { state: 'done' });
  assert.deepEqual(reads.sort(), expected);
  assert.equal(memberReads.length, 1, 'requester and maintainer share one transaction read');
  assert.deepEqual((await notices()).map(item => item.kind), ['failure']);
});

test('source recovery discovers both old heads and new receipts without a trigger or fold lease', options, async () => {
  const notificationsStartAt = now;
  store = new InboxStore(db, () => now, undefined, undefined, notificationsStartAt);
  await seed(4, false, () => ({ createdAt: new Date(notificationsStartAt - 1) }));
  const queue = [];
  const jobs = new InboxJobs(store, null, async task => queue.push(task));
  assert.equal((await jobs.foldLease(ref).get()).exists, false);
  assert.deepEqual(await recoverInboxWork(jobs, { work: 'source', cutoff: now }), { work: 'source', scanned: 1, resumed: 1 });
  await jobs.run(queue.shift());
  assert.equal((await get()).unreadCount, 4);
  for (const collection of ['inboxNotices', 'notificationReceipts', 'inboxDeliveryKeys'])
    assert.equal((await db.collection('users/me/' + collection).get()).size, 0);

  const at = new Date(now + 10_000), messageId = 'message_0005', changeId = 'change_0005';
  const batch = db.batch();
  batch.create(db.doc(thread + '/changes/' + changeId), { at, seq: 5, operation: 'create', actorUid: 'peer', generation: 1, messageId });
  batch.create(db.doc(thread + '/messages/' + messageId), {
    seq: 5, changeId, createdAt: at, author: { kind: 'user', uid: 'peer' }, kind: 'text', text: 'Only a new receipt'
  });
  batch.update(db.doc(thread), { lastSeq: 5, lastChangeSeq: 5, lastChange: { id: changeId, seq: 5 },
    lastMessage: { id: messageId, seq: 5, at, preview: 'Only a new receipt' } });
  await batch.commit();
  now += 71_000;
  assert.deepEqual(await recoverInboxWork(jobs, { work: 'source', cutoff: now }), { work: 'source', scanned: 1, resumed: 1 });
  await jobs.run(queue.shift());
  assert.equal((await get()).unreadCount, 5);
  assert.deepEqual((await notices()).map(item => item.messageId), [messageId]);
  assert.deepEqual(await recoverInboxWork(jobs, { work: 'source', cutoff: now }), { work: 'source', scanned: 0, resumed: 0 });
});

test('Inbox recovery only scans jobs with a due recovery time and skips 1,000 fresh jobs in steady state', options, async () => {
  const queue = [];
  const jobs = new InboxJobs(store, null, async task => queue.push(task));
  const invalid = db.doc('users/me/inboxJobs/bootstrap');
  await invalid.create({ state: 'queued' });
  assert.deepEqual(await recoverInboxWork(jobs, { work: 'bootstrap', cutoff: now }), { work: 'bootstrap', scanned: 0, resumed: 0 });
  assert.deepEqual(queue, []);
  assert.equal((await invalid.get()).data().recoveryAt, undefined);
  for (let start = 0; start < 1000; start += 400) {
    const writes = db.batch();
    for (let i = start; i < Math.min(start + 400, 1000); i++) {
      const job = db.doc('users/fresh-' + i + '/inboxJobs/' + inboxBootstrapID);
      writes.create(job, { state: 'queued', recoveryAt: now + 1 });
    }
    await writes.commit();
  }
  await db.doc('users/peer/inboxJobs/' + inboxBootstrapID).create({ state: 'queued', recoveryAt: now - 1 });
  assert.deepEqual(await recoverInboxWork(jobs, { work: 'bootstrap', cutoff: now }), { work: 'bootstrap', scanned: 1, resumed: 1 });
  assert.deepEqual(queue, [{ type: 'bootstrap', uid: 'peer', jobId: inboxBootstrapID }]);
});

test('an overdue read batch is recovered without its create event', options, async () => {
  await seed(1);
  const id = 'read_batch_recovery';
  await store.execute('me', { action: 'markAllReadSnapshot', operationId: id, requestedAt: now });
  const queue = [];
  const jobs = new InboxJobs(store, null, async task => queue.push(task));
  now += 11 * 60_000;
  assert.deepEqual(await recoverInboxWork(jobs, { work: 'readBatch', cutoff: now }), { work: 'readBatch', scanned: 1, resumed: 1 });
  const task = queue.find(item => item.type === 'readBatch');
  assert.deepEqual(task, { type: 'readBatch', uid: 'me', id });
  await jobs.run(task);
  assert.equal((await get()).unreadCount, 0);
  assert.equal((await db.doc('users/me/inboxReadBatches/' + id).get()).get('state'), 'complete');
});

test('an already projected read takes the fast path and a changed source or generation still folds', options, async () => {
  await seed(1);
  await store.execute('me', read(1));
  const mark = (await db.doc(thread + '/reads/me').get()).data();
  let folds = 0;
  store.fold = async () => { folds++; return true; };
  assert.equal(await store.foldRead('me', ref, mark), false);
  assert.equal(folds, 0);
  assert.equal(await store.foldRead('me', ref, { ...mark, generation: mark.generation + 1 }), true);
  assert.equal(await store.foldRead('me', ref), true);
  await seed(2, false);
  assert.equal(await store.foldRead('me', ref, mark), true);
  assert.equal(folds, 3);
});

test('fanout shares bounded change windows and preserves exact pages for separated watermarks', options, async () => {
  await seed(180, false, seq => [2, 42].includes(seq) ? { replyTo: 'message_0110' } : {});
  const cursors = [0, 1, 38, 40, 41, 120, 123, 180];
  const uids = cursors.map(cursor => 'reader-' + cursor);
  const batch = db.batch();
  batch.update(db.doc(thread), { memberUids: uids });
  batch.set(db.doc(thread + '/inboxMetadata/countIndex'), { revision: 180, visualizationsAfter: 0 });
  for (const [index, uid] of uids.entries())
    batch.set(db.doc(`users/${uid}/inbox/${key}`), { sourceRevision: cursors[index] });
  await batch.commit();

  const prepared = new Map();
  let cost;
  store.fold = async (uid, _ref, page) => {
    prepared.set(uid, page);
    return false;
  };
  store.observe = sample => { cost = sample; };
  assert.equal(await store.fanout(ref), false);
  assert.equal(cost.recipientCount, cursors.length);
  // One read of each change and message in windows of 80, 40 and 43, two shared reply lookups and two head reads.
  assert.equal(cost.logicalCanonicalReads, 330);
  for (const cursor of cursors) {
    const page = prepared.get('reader-' + cursor);
    assert.equal(page.after, cursor);
    assert.equal(page.head, 180);
    assert.deepEqual(page.entries.map(change => change.seq),
      Array.from({ length: Math.min(180 - cursor, 40) }, (_, index) => cursor + index + 1));
  }
  assert.deepEqual(prepared.get('reader-0').byId.get('message_0110'), { author: { uid: 'peer', kind: 'user' } });

  await db.doc(thread + '/changes/change_0010').delete();
  await assert.rejects(store.fanout(ref), { code: 'CHANGE_GAP' });
});

test('fanout rechecks the live source head before applying prepared changes and can retry', options, async () => {
  await seed(3, false);
  const checkpoint = db.doc(thread + '/inboxMetadata/countIndex');
  await checkpoint.set({ revision: 3, visualizationsAfter: 0 });
  const fold = store.fold.bind(store);
  let sourceReset;
  store.fold = async (...args) => {
    sourceReset ??= db.doc(thread).update({ lastSeq: 2, lastChangeSeq: 2 });
    await sourceReset;
    return fold(...args);
  };
  assert.equal(await store.fanout(ref), false);
  const row = db.doc(`users/me/inbox/${key}`);
  const first = (await row.get()).data();
  assert.deepEqual([first.sourceRevision, first.sourceCursor, first.unreadCount], [2, 2, 2]);

  await checkpoint.update({ revision: 2 });
  store.fold = fold;
  assert.equal(await store.fanout(ref), false);
  const replay = (await row.get()).data();
  assert.deepEqual([replay.sourceRevision, replay.sourceCursor, replay.unreadCount], [2, 2, 2]);
});

function traceInboxReads({ countDecodes = false } = {}) {
  const batches = [], queries = [], masks = [], decoded = [];
  const database = {
    collection: path => db.collection(path),
    runTransaction: (work, options) => db.runTransaction(tx => {
      const getAll = tx.getAll.bind(tx), get = tx.get.bind(tx);
      tx.getAll = (...refs) => {
        masks.push(refs.at(-1)?.fieldMask);
        batches.push(refs.filter(ref => !ref.fieldMask).map(ref => ref.path));
        const docs = getAll(...refs);
        if (!countDecodes) return docs;
        return docs.then(rows => rows.map(doc => {
          const data = doc.data.bind(doc);
          doc.data = () => { decoded.push(doc.ref.path); return data(); };
          return doc;
        }));
      };
      tx.get = ref => {
        queries.push(ref);
        return get(ref);
      };
      return work(tx);
    }, options)
  };
  return { store: new InboxStore(database, () => now), database, batches, queries, masks, decoded };
}

function watchMessageBadge(t, client) {
  const events = [], failures = [];
  t.after(watchInbox(sdk, client, 'me', () => {}, () => {}, e => failures.push(e), count => events.push(count)));
  return {
    events,
    async waitFor(count, since = 0) {
      const deadline = performance.now() + 8_000;
      while (!events.slice(since).includes(count)) {
        if (failures.length) throw failures[0];
        assert.ok(performance.now() < deadline, 'Messages badge did not reach ' + count);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
  };
}

async function seedPrivateChat(count = 4) {
  const sourceId = 'f_pair_me_peer', conversationId = 'friend_chat';
  const team = 'teams/' + sourceId, thread = team + '/conversations/' + conversationId;
  const ref = { kind: 'team', sourceId, conversationId };
  const key = 'team:' + sourceId + ':' + conversationId;
  const batch = db.batch();
  batch.set(db.doc(team), { kind: 'pair', state: 'active', name: 'Friends' });
  const memberUids = ['me', 'peer'];
  for (const uid of memberUids) {
    batch.set(db.doc(team + '/members/' + uid), { generation: 1, joinedAt: new Date(0) });
    const other = uid === 'me' ? 'peer' : 'me';
    batch.set(db.doc('users/' + uid + '/friends/' + other), { state: 'friends', teamId: sourceId, generation: 1, displayName: other });
  }
  batch.set(db.doc(thread), { kind: 'dm', memberUids, participants: memberUids.map(uid => 'user:' + uid), title: 'Friends', lastSeq: 0, lastChangeSeq: 0 });
  await batch.commit();
  await seed(count, true, () => ({}), ref);
  const get = async () => (await store.execute('me', { action: 'get', key })).item;
  return { team, thread, ref, key, get, read: through => ({ action: 'markRead', key, generation: 1, through, manualUnreadRevision: 0 }) };
}

test('private chat contributions are written once with the live Inbox row', options, async () => {
  const { key, get } = await seedPrivateChat();
  const badges = await db.collection('users/me/inboxBadges').get();
  assert.equal(badges.docs.reduce((sum, d) => sum + (d.data().privateChatUnreadCount ?? 0), 0), 4);
  assert.equal((await db.doc('users/me/inbox/' + key).get()).data().privateChatUnreadContribution, 4);
  assert.equal((await get()).privateChatUnreadContribution, undefined);
  assert.equal((await db.collection('users/me/inboxJobs').get()).size, 0);
});

test('Private chat badge follows cross-device reads and reconnect, independently of Notifications', options, async t => {
  const { team, thread, ref, key, read, get } = await seedPrivateChat();
  const jobs = new InboxJobs(store, null, async () => {});
  const deviceA = env.authenticatedContext('me').firestore(), deviceB = env.authenticatedContext('me').firestore();
  const a = watchMessageBadge(t, deviceA), b = watchMessageBadge(t, deviceB);
  await Promise.all([a.waitFor(4), b.waitFor(4)]);
  await assertFails(getDocs(collection(env.authenticatedContext('peer').firestore(), 'users/me/inboxBadges')));
  await assertFails(setDoc(doc(deviceA, 'users/me/inboxBadges/0'), { privateChatUnreadCount: 999 }));
  assert.equal(await unseen(), 4);
  await store.execute('me', { action: 'notificationSeen', ids: [(await notices())[0].id] });
  assert.equal(await unseen(), 3);
  assert.equal((await get()).unreadCount, 4);

  await sdk.disableNetwork(deviceB);
  await store.execute('me', read(2));
  await a.waitFor(2);
  assert.equal(await unseen(), 3);
  assert.equal(b.events.at(-1), 4);
  const beforeReconnect = b.events.length;
  await sdk.enableNetwork(deviceB);
  await b.waitFor(2, beforeReconnect);

  await db.doc(thread + '/reads/me').set({ generation: 1, lastReadSeq: 3 });
  await store.fold('me', ref);
  await Promise.all([a.waitFor(1), b.waitFor(1)]);
  for (const archived of [true, false]) {
    const beforeChange = [a.events.length, b.events.length];
    await store.execute('me', { action: 'preferences', key, generation: 1,
      expectedPreferencesRevision: (await get()).preferencesRevision, patch: { archived } });
    const expected = archived ? 0 : 1;
    await Promise.all([a.waitFor(expected, beforeChange[0]), b.waitFor(expected, beforeChange[1])]);
  }
  const beforeRevoke = [a.events.length, b.events.length];
  await db.doc(team + '/members/me').delete();
  await jobs.run({ type: 'reconcile', uid: 'me', kind: 'team', sourceId: ref.sourceId });
  await Promise.all([a.waitFor(0, beforeRevoke[0]), b.waitFor(0, beforeRevoke[1])]);
  assert.equal((await db.doc('users/me/inbox/' + key).get()).exists, false);
});

test('new channels notify on mentions and direct replies once, and mute only suppresses delivery', options, async () => {
  await db.doc(thread).update({ kind: 'channel', channelMemberGenerations: { 'user:peer': 1, 'user:me': 1 } });
  await seed(5, false, i => i === 1 ? { author: { uid: 'me', kind: 'user' } } :
    i === 3 ? { mentionRecipientUids: ['me'] } :
    i === 4 ? { replyTo: 'message_0001' } :
    i === 5 ? { replyTo: 'message_0001', mentionRecipientUids: ['me'] } : {});
  await store.fold('me', ref);
  const initial = await notices();
  assert.deepEqual(initial.map(n => [n.messageId, n.kind]).sort(),
    [['message_0003', 'mention'], ['message_0004', 'reply'], ['message_0005', 'mention']]);
  assert.equal(await unseen(), 3);
  await store.execute('me', { action: 'preferences', key, generation: 1,
    expectedPreferencesRevision: (await get()).preferencesRevision, patch: { notificationMode: 'none' } });
  const messages = new TeamMessagesStore(db, () => now);
  await messages.execute({ uid: 'peer' }, { action: 'mutate', teamId: tid, conversationId: cid,
    generation: 1, channelGeneration: 1, operation: 'create', messageId: 'message_six', changeId: 'change_six',
    text: 'A reply', replyTo: 'message_0001' });
  await store.fold('me', ref);
  assert.equal(await unseen(), 4);
  assert.deepEqual(await candidates(), []);
});

test('observations after a mode change clear only existing exact notices and batch the shard revision', options, async () => {
  await db.doc(thread).update({ kind: 'channel', channelMemberGenerations: { 'user:peer': 1, 'user:me': 1 } });
  await store.fold('me', ref);
  const mode = async value => store.execute('me', { action: 'preferences', key, generation: 1,
    expectedPreferencesRevision: (await get()).preferencesRevision, patch: { notificationMode: value } });
  await mode('all');
  await seed(40, false);
  let cost;
  store.observe = sample => { cost = sample; };
  await store.fanout(ref);
  assert.deepEqual([cost.notificationReceiptReads, cost.notificationWrites, cost.notificationReceiptWrites,
    cost.notificationBadgeWrites], [40, 40, 40, 1]);
  const rows = await notices(), badge = db.doc('users/me/notificationBadges/' + shard(key));
  const first = (await badge.get()).data();
  assert.equal(first.count, 40);
  assert.equal(first.revision, 1);
  assert.deepEqual(first.changes.map(change => change.id).sort(), rows.map(row => row.id).sort());
  assert.ok(first.changes.every(change => change.state === 'changed'));
  await mode('mentions');
  await store.execute('me', observed('message_0001', 'message_0002'));
  const second = (await badge.get()).data();
  assert.equal(second.revision, 2);
  assert.equal(second.count, 38);
  assert.deepEqual(second.changes.map(change => change.state), ['seen', 'seen']);
  await mode('none');
  store.notificationsStartAt = now + 1;
  await store.execute('me', observed('message_0002', 'message_0003'));
  const third = (await badge.get()).data();
  assert.equal(third.revision, 3);
  assert.equal(third.count, 37);
  assert.deepEqual(third.changes, [{ id: rows.find(row => row.messageId === 'message_0003').id, state: 'seen', seenAt: now }]);
  await seed(41, false);
  await store.execute('me', observed('message_0041'));
  assert.equal((await db.collection('users/me/notificationReceipts').get()).size, 40);
  assert.equal((await get()).unreadCount, 40);
});

test('pre-observation survives a later all-messages opt-in and mute preserves the previous mode', options, async () => {
  await db.doc(thread).update({ kind: 'channel', channelMemberGenerations: { 'user:peer': 1, 'user:me': 1 } });
  await seed(2, false);
  const before = await store.execute('me', observed('message_0001'));
  assert.equal(before.seen.length, 1);
  assert.equal(before.seen[0].seenAt, now);
  const preference = (revision, value) => store.execute('me', { action: 'preferences', key, generation: 1,
    expectedPreferencesRevision: revision, patch: { notificationMode: value } });
  await preference(0, 'all');
  const muted = (await preference(1, 'none')).item;
  assert.equal(muted.notificationModeBeforeMute, 'all');
  await store.fold('me', ref);
  const history = await inspected();
  assert.equal(history.find(item => item.messageId === 'message_0001').id, before.seen[0].id);
  assert.equal(history.find(item => item.messageId === 'message_0001').seenAt, now);
  assert.deepEqual(history.map(item => item.deliverable), [false, false]);
  assert.equal(await unseen(), 1);
  await preference(2, muted.notificationModeBeforeMute);
  assert.deepEqual((await candidates()).map(item => item.messageId), ['message_0002']);
});

test('rapid channel rejoin fences history, direct lookup, and old exact observations before the remove job', options, async () => {
  await db.doc(team + '/members/peer').update({ role: 'owner' });
  await db.doc(thread).update({ kind: 'channel', channelMemberGenerations: { 'user:peer': 1 }, memberUids: ['peer'], participants: ['user:peer'] });
  const messages = new TeamMessagesStore(db, () => now);
  const channel = (uid, op, args = {}) => messages.execute({ uid }, {
    action: 'channelSettings', teamId: tid, generation: 1, request: { op, conversationId: cid, ...args }
  });
  const { code } = await channel('peer', 'createInvite', { actorChannelGeneration: 1, name: 'Channel invitation', requestId: 'create-invite', ttlSeconds: 3600, maxUses: 2 });
  await channel('me', 'join', { code, requestId: 'first-join', channelGeneration: 0 });
  await seed(1, true, () => ({ mentionRecipientUids: ['me'] }));
  const [old] = await inspected();
  assert.equal(old.deliverable, true);
  const previousChannel = (await db.doc(thread).get()).data();
  await channel('peer', 'remove', { uid: 'me', channelGeneration: 1, actorChannelGeneration: 1 });
  const removedChannel = (await db.doc(thread).get()).data();
  await channel('me', 'join', { code, requestId: 'second-join', channelGeneration: 2 });
  assert.deepEqual(await notices(), []);
  await assert.rejects(store.execute('me', { action: 'notice', id: old.id }), { code: 'NOTICE_MISSING' });
  assert.deepEqual((await store.execute('me', { action: 'notificationSeen', ids: [old.id] })).seen, []);
  assert.deepEqual((await store.execute('me', observed('message_0001'))).seen, []);

  await seed(2, true, () => ({ mentionRecipientUids: ['me'] }));
  const [fresh] = await inspected();
  assert.equal(fresh.messageId, 'message_0002');
  assert.equal(fresh.deliverable, true);
  const maintenance = [];
  const runner = new InboxJobs(store, null, async task => maintenance.push(task));
  await runner.conversation(ref, previousChannel, removedChannel, undefined, 'delayed-channel-removal');
  for (const task of maintenance) await runner.run(task);
  assert.deepEqual((await notices()).map(item => item.id), [fresh.id]);
  assert.equal(await unseen(), 1);
});

test('exact Bot message observations are durable before projection and leave the pending decision unchanged', options, async t => {
  const botId = 'bot_notice', taskId = 'task_notice', waitId = 'wait_for_approval';
  const maintainer = { uid: 'peer', generation: 1 }, requester = { uid: 'me', generation: 1 };
  await seed(3, false, i => i === 1 ? {} : {
    author: { kind: 'shared_bot', sharedBotId: botId },
    taskId, ...(i === 2 ? { waitId } : {})
  });
  const bot = db.doc(team + '/sharedBots/' + botId), task = db.doc(team + '/tasks/' + taskId);
  await db.doc(thread).update({ participants: ['user:me', 'user:peer', 'shared_bot:' + botId] });
  await bot.set({ identity: { schemaVersion: 1, sharedBotId: botId, teamId: tid, maintainer,
    revision: 1, state: 'published', usePolicy: { mode: 'all' }, activeDeploymentId: 'deployment_notice' }, grants: [] });
  await task.set({ requester, maintainer, sharedBotId: botId, taskId, botRevision: 1,
    conversationId: cid, messageSeq: 1, messageId: 'message_0001', changeId: 'change_0001',
    state: 'waiting', currentWaitId: waitId, currentWaitKind: 'tool_approval', deadline: now + 30_000, createdAt: now });
  const wait = db.doc(team + '/waits/' + waitId);
  await wait.set({ taskId, conversationId: cid, recipient: requester, kind: 'tool_approval',
    state: 'pending', messageId: 'message_0002', createdAt: now });
  const maintenance = new Map();
  const runner = new InboxJobs(store, null, async (payload, id) => {
    if (payload.type === 'notificationSourcePrune' && !maintenance.has(id)) maintenance.set(id, payload);
  });
  const job = { type: 'task', uid: 'me', ref: { ...ref, generation: 1 }, taskId };
  const attempts = traceReads(t, db);
  const checkTaskReads = () => {
    const projections = attempts.splice(0).filter(paths => paths.includes(task.path));
    assert.ok(projections.length);
    for (const paths of projections) {
      for (const path of [team + '/members/me', thread, thread + '/messages/message_0001']) {
        assert.equal(paths.filter(p => p === path).length, 1, path);
      }
    }
  };
  assert.deepEqual((await store.execute('me', observed('message_0003'))).seen, []);
  const [confirmed] = (await store.execute('me', observed('message_0002'))).seen;
  assert.equal(confirmed.seenAt, now);
  assert.equal((await db.collection('users/me/inboxNotices').get()).size, 0);
  await runner.run(job);
  checkTaskReads();
  const [pending] = await notices();
  assert.equal(pending.id, confirmed.id);
  assert.equal(pending.seenAt, confirmed.seenAt);
  assert.equal(pending.result, 'pending');
  assert.equal(await unseen(), 0);

  now += 500;
  assert.deepEqual((await store.execute('me', observed('message_0002'))).seen, [confirmed]);
  await wait.update({ state: 'resolved', decision: 'approve' });
  await task.update({ state: 'completed', replyId: 'message_0003', deliveredAt: now });
  await runner.run(job);
  checkTaskReads();
  const history = await notices();
  assert.equal(history.find(item => item.id === confirmed.id).result, 'approved');
  const completion = history.find(item => item.kind === 'completion');
  assert.equal(completion.seenAt, null);
  assert.equal(await unseen(), 1);
  assert.deepEqual((await store.execute('me', observed('message_0003'))).seen, [{ id: completion.id, seenAt: now }]);
  assert.equal(await unseen(), 0);
  await task.update({ state: 'failed', replyId: null, epoch: 2, finishedAt: now });
  await runner.run(job);
  checkTaskReads();
  assert.equal(await unseen(), 1);
  const [failure] = (await notices()).filter(item => item.kind === 'failure');
  now += 16_000;
  let sends = 0;
  const delivery = new InboxDelivery({
    db, clock: () => now, enqueue: async () => {}, messaging: { send: async () => sends++ },
    pushStore: { device: deviceId => ({ async get() {
      if (deviceId === 'second') await db.doc(team + '/members/me').update({ generation: 2 });
      return { data: () => ({ uid: 'me', platform: 'android', revision: 1, notificationsEnabled: true,
        fcmInstallationId: deviceId, expiresAt: now + 60_000 }) };
    } }) }
  });
  attempts.length = 0;
  await delivery.deliver({ uid: 'me', id: failure.id, deviceId: 'first', revision: 1 });
  assert.equal(attempts.filter(paths => paths.includes(task.path)).length, 2);
  checkTaskReads();
  await delivery.deliver({ uid: 'me', id: failure.id, deviceId: 'second', revision: 1 });
  assert.equal(sends, 1, 'a fresh delivery check sees the changed generation after the claim');
  await db.doc(team + '/members/me').update({ generation: 1 });
  await bot.update({ 'identity.state': 'paused', 'identity.revision': 2 });
  assert.deepEqual(await notices(), []);
  await runner.run({ type: 'botNotificationPolicy', kind: 'team', sourceId: tid, botId, eventId: 'pause-bot' });
  for (const task of maintenance.values()) await runner.run(task);
  assert.equal(await unseen(), 0);
});

test('Inbox head versions and exact rows share authority across member changes', options, async () => {
  await seed(1, false);
  await store.fold('me', ref);
  const signal = shard(key);
  const page = await store.execute('me', { action: 'list', category: 'team', includeSignals: true, includeVersions: true });
  assert.equal(page.items[0].key, key);
  assert.ok(page.signals[signal] > 0);
  const document = () => db.doc('users/me/inboxSignals/' + signal).get();
  assert.equal((await document()).data().revision, page.signals[signal]);
  assert.deepEqual((await document()).data().changes, [{ key, revision: page.signals[signal] }]);
  const exact = await store.execute('me', { action: 'inboxItems', keys: [key, key] });
  assert.deepEqual(exact.items, page.items);
  const known = page.versions;
  assert.ok(known[key]);
  assert.deepEqual(await store.execute('me', { action: 'inboxItems', keys: [key], known }),
    { items: [], unchanged: [key], versions: {} });
  await db.doc(team + '/members/me').delete();
  assert.deepEqual(await store.execute('me', { action: 'inboxItems', keys: [key], known }),
    { items: [], unchanged: [], versions: {} });
  assert.deepEqual(await store.execute('me', { action: 'inboxItems', keys: [key] }), { items: [] });
  await store.fold('me', ref);
  const changed = (await document()).data();
  assert.equal(changed.revision, page.signals[signal] + 1);
  assert.deepEqual(changed.changes, [{ key, revision: changed.revision }]);
  assert.equal(changed.historyFloor, 0);
});

test('a burst keeps each distinct change once, with an explicit retained revision floor', options, async () => {
  await seed(1, false);
  await store.fold('me', ref);
  const signal = shard(key), document = db.doc('users/me/inboxSignals/' + signal);
  const first = (await document.get()).data().revision;
  for (let version = 0; version < 20; version++)
    await store.execute('me', { action: 'preferences', key, generation: 1, expectedPreferencesRevision: version,
      patch: { notificationMode: version % 2 ? 'none' : 'all' } });
  let current = (await document.get()).data();
  assert.equal(current.historyFloor, 0);
  assert.deepEqual(current.changes, [{ key, revision: first + 20 }]);
  const template = (await db.doc(thread).get()).data();
  const ids = [];
  for (let i = 0; ids.length < 16; i++) {
    const conversationId = 'collision_' + i;
    if (shard('team:' + tid + ':' + conversationId) === signal) ids.push(conversationId);
  }
  const { lastSeq, lastChangeSeq, lastMessage, ...empty } = template;
  const batch = db.batch();
  for (const id of ids) batch.set(db.doc(team + '/conversations/' + id), { ...empty, lastSeq: 0, lastChangeSeq: 0 });
  await batch.commit();
  for (const id of ids) await store.fold('me', { ...ref, conversationId: id });
  current = (await document.get()).data();
  assert.equal(current.historyFloor, first + 20);
  assert.equal(current.changes.length, 16);
  assert.equal(current.changes.at(-1).revision, current.revision);
});

test('opening a notice returns its authorized navigation target and revocation removes it', options, async () => {
  store = new InboxStore(db, () => now, null, null, now - 60_000);
  await seed(1, false);
  await store.fold('me', ref);
  const [notice] = (await store.execute('me', { action: 'notices' })).items;
  assert.ok(notice?.id);
  const command = { action: 'notice', id: notice.id, includeRoute: true };
  const { item } = await store.execute('me', command);
  assert.deepEqual(item.route, { key, ref: { ...ref, generation: 1 }, category: 'team' });
  assert.equal(item.messageId, 'message_0001');
  await db.doc(team + '/members/me').delete();
  await assert.rejects(store.execute('me', command), /NOTICE_MISSING/);
});

test('an immediate fold drains an arriving commit and prioritizes a mention', options, async () => {
  const third = 'targeted';
  await db.doc(team + '/members/' + third).set({ generation: 1, joinedAt: new Date(0) });
  await db.doc(thread).update({ kind: 'channel', channelMemberGenerations: { 'user:peer': 1, 'user:me': 1, ['user:' + third]: 1 }, memberUids: ['peer', 'me', third] });
  await seed(1, false, () => ({ mentionRecipientUids: [third] }));
  const queue = [], recipients = [];
  const originalFold = store.fold.bind(store), originalFanout = store.fanout.bind(store);
  store.fold = async (uid, ...args) => { recipients.push(uid); return originalFold(uid, ...args); };
  const runner = new InboxJobs(store, null, async (payload, _, wait = 0) => {
    assert.equal(wait, 0);
    queue.push(payload);
  });
  let passes = 0;
  store.fanout = async (...args) => {
    const more = await originalFanout(...args);
    if (++passes === 1) {
      await seed(2, false, i => ({ mentionRecipientUids: i === 1 ? [third] : ['me'] }));
      await runner.wake(ref);
    }
    return more;
  };
  await runner.wake(ref);
  await runner.run(queue[0]);
  assert.equal(queue.length, 1);
  assert.equal(passes, 2);
  assert.equal(recipients[0], third);
  assert.equal((await get()).sourceCursor, 2);
  assert.equal(await unseen(), 1);
  await runner.run(queue[0]);
  assert.equal(await unseen(), 1);
});

test('a 50-item history page batches source ACLs and exact targets, and exact lookup omits recalled messages', options, async t => {
  await seed(50);
  const trace = traceInboxReads();
  const samples = [];
  let items;
  for (let i = 0; i < 10; i++) {
    trace.batches.length = 0;
    const start = performance.now();
    ({ items } = await trace.store.execute('me', { action: 'notices' }));
    samples.push(performance.now() - start);
    assert.deepEqual(trace.batches.map(batch => batch.length), [3, 50]);
  }
  t.diagnostic('50 notices: 2 secondary getAll calls, 53 documents, local emulator p95 ms: ' +
    samples.sort((a, b) => a - b).at(-1).toFixed(1));
  assert.equal(items.length, 50);
  assert.ok(items.every(item => !('deliverable' in item) && !('deliverAfter' in item)));
  await db.doc(thread + '/messages/' + items[0].messageId).update({ recalled: true });
  const exact = await trace.store.execute('me', { action: 'notificationItems', ids: [items[0].id, items[1].id, '0'.repeat(64)] });
  assert.deepEqual(exact.items, [items[1]]);
  await db.doc(team + '/members/me').delete();
  assert.deepEqual(await trace.store.execute('me', { action: 'notificationItems', ids: [items[1].id] }), { items: [] });
});

test('device eligibility decodes shared snapshots once per transaction and rechecks membership on the next read', options, async t => {
  await seed(50);
  const ids = (await notices()).map(row => row.id);
  const trace = traceInboxReads({ countDecodes: true });
  const command = { action: 'notificationItems', ids, deviceId: 'desktop' };
  const response = await trace.store.execute('me', command);
  assert.equal(response.items.filter(item => item.deliverable).length, 50);
  const decodes = path => trace.decoded.filter(value => value === path).length;
  t.diagnostic(JSON.stringify({ decodes: trace.decoded.length, distinct: new Set(trace.decoded).size,
    membership: decodes(team + '/members/me'), thread: decodes(thread), inbox: decodes('users/me/inbox/' + key) }));
  assert.equal(trace.decoded.length, new Set(trace.decoded).size);
  assert.equal(decodes(thread), 1);
  await db.doc(team + '/members/me').delete();
  assert.deepEqual(await trace.store.execute('me', command), { items: [] });
  assert.equal(decodes(team + '/members/me'), 2);
});

test('device batch checks match individual delivery decisions and omit unavailable targets', options, async () => {
  await seed(4);
  const ids = (await notices()).map(row => row.id);
  const deviceId = 'phone';
  await store.execute('me', { action: 'notificationSeen', ids: [ids[0]] });
  const expected = await Promise.all(ids.map(async id =>
    (await store.execute('me', { action: 'notice', id, deviceId })).item));
  assert.equal(expected[0].deliverable, false);
  assert.equal(expected[1].deliverable, true);
  await db.doc(thread + '/messages/' + expected.pop().messageId).update({ recalled: true });
  const command = { action: 'notificationItems', deviceId, ids: [...ids, ids[0], '0'.repeat(64)] };
  assert.deepEqual((await store.execute('me', command)).items, expected);
  assert.deepEqual((await store.execute('peer', command)).items, []);
  await db.doc(team + '/members/me').delete();
  assert.deepEqual((await store.execute('me', command)).items, []);
});

test('an empty candidate page still advances past ineligible unseen messages to the next eligible device alert', options, async () => {
  await seed(51);
  const first = await store.execute('me', { action: 'notices' });
  assert.equal(first.items.length, 50);
  assert.ok(first.next);
  const batch = db.batch();
  for (const row of first.items) batch.update(db.doc(thread + '/messages/' + row.messageId), { recalled: true });
  await batch.commit();
  const request = { action: 'notificationCandidates', deviceId: 'phone' };
  const skipped = await store.execute('me', request);
  assert.deepEqual(skipped, { items: [], next: first.next });
  const next = await store.execute('me', { ...request, after: skipped.next });
  assert.equal(next.items.length, 1);
  assert.ok(next.items[0].deliverable);
  assert.equal(next.next, null);
  now += 3600_001;
  assert.deepEqual(await store.execute('me', request), { items: [], next: null });
});

test('two devices merge exact notification receipts and a source read can arrive before projection', options, async () => {
  await db.doc(thread).update({ kind: 'channel', channelMemberGenerations: { 'user:peer': 1, 'user:me': 1 } });
  await store.fold('me', ref);
  await store.execute('me', { action: 'preferences', key, generation: 1,
    expectedPreferencesRevision: (await get()).preferencesRevision, patch: { notificationMode: 'all' } });
  const scenario = notificationScenario;
  await seed(scenario.initialCount, false, i => i === scenario.initialCount ? { mentionRecipientUids: ['me'] } : {});
  await store.fold('me', ref);
  const list = await notices();
  assert.equal(await unseen(), scenario.initialCount);
  assert.equal(list.filter(n => n.kind === 'message').length, scenario.groups[1]);
  const mention = list.find(n => n.kind === 'mention');
  const seen = { action: 'notificationSeen', ids: [mention.id] };
  await store.execute('me', seen);
  await store.execute('me', seen);
  assert.equal(await unseen(), scenario.seenSameItemCount);
  await store.execute('me', read(9));
  assert.equal(await unseen(), 8);
  await store.execute('me', observed('message_0001'));
  await store.execute('me', observed('message_0001'));
  assert.equal(await unseen(), scenario.seenDistinctItemsCount);
  assert.equal((await notices()).filter(n => n.seenAt !== null).length, 2);
  await store.execute('peer', seen);
  assert.equal(await unseen(), 7);
  const messages = new TeamMessagesStore(db, () => now);
  await messages.execute({ uid: 'peer' }, { action: 'mutate', teamId: tid, conversationId: cid,
    generation: 1, channelGeneration: 1, operation: 'create', messageId: 'message_ten', changeId: 'change_ten', text: 'New' });
  await store.execute('me', observed('message_ten'));
  await store.fold('me', ref);
  assert.equal((await notices()).find(n => n.messageId === 'message_ten').seenAt, now);
  assert.equal(await unseen(), 7);
  const user = env.authenticatedContext('me').firestore();
  const other = env.authenticatedContext('peer').firestore();
  assert.ok((await assertSucceeds(getDocs(collection(user, 'users/me/notificationBadges')))).size > 0);
  await assertFails(getDocs(collection(other, 'users/me/notificationBadges')));
  await assertFails(setDoc(doc(user, 'users/me/notificationBadges/manual'), { count: 0 }));
});

test('Bot announcements and scheduled Dataset posts use the channel unread and all-notification paths', options, async () => {
  await db.doc(thread).update({ kind: 'channel', channelMemberGenerations: { 'user:peer': 1, 'user:me': 1 } });
  await store.fold('me', ref);
  await store.execute('me', { action: 'preferences', key, generation: 1,
    expectedPreferencesRevision: (await get()).preferencesRevision, patch: { notificationMode: 'all' } });
  const messages = [
    { author: { kind: 'shared_bot', sharedBotId: 'bot_announcement' }, channelPost: true },
    { author: { kind: 'task', taskId: 'scheduled-report' }, resourceGrant: 'approved-share', channelPost: true },
    { author: { kind: 'shared_bot', sharedBotId: 'bot_announcement' }, taskId: 'unrelated-task', waitId: 'wait-for-answer' },
  ];
  await seed(messages.length, true, seq => messages[seq - 1]);
  assert.equal((await get()).unreadCount, 2);
  assert.equal((await get()).mentionCount, 0);
  assert.equal(await unseen(), 2);
  assert.equal((await db.collection(thread + '/inboxCountEvents').get()).size, 2);
  await store.execute('me', observed('message_0002'));
  assert.equal(await unseen(), 1);
  await store.execute('me', read(1));
  assert.equal((await get()).unreadCount, 1);
});

test('cutover drops old notification projections and keeps other accounts, receipts and original source data scoped', options, async () => {
  const older = now - 100;
  const batch = db.batch();
  for (const uid of ['me', 'peer']) {
    batch.set(db.doc('users/' + uid + '/inboxNotices/' + 'a'.repeat(64)), { lastActivityAt: older });
    batch.set(db.doc('users/' + uid + '/inboxDeliveryKeys/key'), { state: 'sent' });
    batch.set(db.doc('users/' + uid + '/inboxRetention/head'), { next: 1 });
    batch.set(db.doc('users/' + uid + '/inboxRetention/3'), { id: 'old' });
    batch.set(db.doc('users/' + uid + '/inboxRetention/notifications'), { next: 1 });
    batch.set(db.doc('users/' + uid + '/inboxRetention/notification-0'), { id: 'old' });
    batch.set(db.doc('users/' + uid + '/inboxRetention/notification-999'), { id: 'old' });
    batch.set(db.doc('users/' + uid + '/inboxRetention/notification-1000'), { sentinel: true });
    batch.set(db.doc('users/' + uid + '/teamOffers/source'), { version: 1 });
  }
  batch.set(db.doc(thread + '/pushAttempts/old'), { state: 'finished' });
  batch.set(db.doc(thread + '/tasks/source'), { state: 'waiting' });
  await batch.commit();
  store = new InboxStore(db, () => now, null, null, now);
  await seed(2, true, i => i === 1 ? { createdAt: new Date(older) } : {});
  assert.equal(await unseen(), 1);
  assert.deepEqual((await notices()).map(n => n.messageId), ['message_0002']);
  const obsoleteAction = db.doc('users/me/inboxNotices/' + 'b'.repeat(64));
  const obsoleteActionKey = 'assistant:historical:session';
  const currentAction = db.doc('users/me/inboxNotices/' + 'c'.repeat(64));
  await obsoleteAction.set({ notificationVersion: 2, key: obsoleteActionKey, kind: 'approval',
    sourceEventId: 'action:7', result: 'pending', seenAt: null, retainUntil: new Date(now + 60_000) });
  await currentAction.set({ notificationVersion: 2, key: obsoleteActionKey, kind: 'approval',
    sourceEventId: 'action:' + '1'.repeat(64), assistantActionId: '1'.repeat(64),
    result: 'processed', seenAt: now, retainUntil: new Date(now + 60_000) });
  await db.doc('users/me/notificationBadges/' + shard(obsoleteActionKey)).set({
    count: FieldValue.increment(1), revision: FieldValue.increment(1),
  }, { merge: true });
  assert.equal(await unseen(), 2);
  const expected = { inboxNotices: 3, inboxDeliveryKeys: 2, inboxRetention: 10, pushAttempts: 1 };
  assert.deepEqual(await purgeLegacyNotifications(db), expected);
  assert.equal(await unseen(), 2);
  assert.deepEqual(await purgeLegacyNotifications(db, true), expected);
  assert.deepEqual(await purgeLegacyNotifications(db, true),
    { inboxNotices: 0, inboxDeliveryKeys: 0, inboxRetention: 0, pushAttempts: 0 });
  assert.equal(await unseen(), 1);
  assert.equal((await obsoleteAction.get()).exists, false);
  assert.equal((await currentAction.get()).exists, true);
  assert.equal((await db.doc('users/me/inboxRetention/notification-1000').get()).exists, true);
  assert.equal((await db.doc('users/peer/teamOffers/source').get()).exists, true);
  assert.equal((await db.doc(thread + '/tasks/source').get()).exists, true);
  assert.equal((await db.doc(thread + '/messages/message_0001').get()).exists, true);
});
test('the latest recalled preview stays at its original position until another message arrives', options, async () => {
  await db.doc(thread).update({ kind: 'group' });
  const messages = new TeamMessagesStore(db, () => now);
  const send = (operation, messageId, changeId, text) => messages.execute({ uid: 'peer' }, {
    action: 'mutate', teamId: tid, conversationId: cid, generation: 1, operation, messageId, changeId, text
  });
  await send('create', 'message_one', 'change_one', 'First draft');
  await store.fold('me', ref);
  const initial = await get();
  now += 1000;
  await send('edit', 'message_one', 'change_two', 'Edited message');
  await store.fold('me', ref);
  assert.equal((await get()).preview, 'Edited message');
  await send('recall', 'message_one', 'change_three', '');
  await store.fold('me', ref);
  const recalled = await get();
  assert.equal(recalled.preview, '');
  assert.equal(recalled.previewRecalled, true);
  assert.equal(recalled.lastActivityAt, initial.lastActivityAt);
  assert.equal(recalled.unreadCount, 0);
  await send('create', 'message_two', 'change_four', 'Next message');
  await store.fold('me', ref);
  const next = await get();
  assert.equal(next.preview, 'Next message');
  assert.equal(next.previewRecalled, undefined);
  assert.ok(next.lastActivityAt > initial.lastActivityAt);
  assert.equal(next.unreadCount, 1);
});

test('visualization unread begins where the shared index first admits it, including for a lagging reader', options, async () => {
  await seed(3, false, () => ({ kind: 'visualization' }));
  await db.doc(thread + '/inboxMetadata/countIndex').set({ revision: 2 });
  await store.fold('me', ref);
  assert.equal((await get()).unreadCount, 1);
  await store.execute('me', read(1));
  assert.equal((await get()).unreadCount, 1);
  assert.deepEqual((await db.collection(thread + '/inboxCountEvents').get()).docs.map(doc => doc.id), ['message_0003']);
  assert.equal((await db.collection('users/me/inboxNotices').get()).size, 1);
});
test('legacy Bot visualizations stay counted before and after a recount', options, async () => {
  await seed(2, false, index => index === 1 ? {
    kind: 'visualization', author: { uid: 'peer', kind: 'shared_bot' }, taskId: 'task', deliveryId: 'delivery'
  } : {});
  await db.doc(thread + '/inboxMetadata/countIndex').set({ revision: 1 });
  await db.doc(thread + '/inboxCountEvents/message_0001').set({ seq: 1, at: now, actor: 'assistant', mentions: [] });
  await store.fold('me', ref);
  assert.equal((await get()).unreadCount, 2);
  await db.doc('users/me/inbox/' + key).update({ unreadCount: 1, countProjectionVersion: FieldValue.delete() });
  await store.fold('me', ref);
  assert.equal((await get()).unreadCount, 2);
  await store.execute('me', read(1));
  assert.equal((await get()).unreadCount, 1);
});

test('the shared Inbox client accepts real single, mixed batch and global read receipts', options, async () => {
  await seed(3);
  const request = createInboxRequest('/v1/inbox', async () => 'fixture', async (_, init) =>
    Response.json(await store.execute('me', JSON.parse(init.body))));
  assert.equal((await request(read(1))).item.readThrough, 1);
  const unread = await request({ action: 'markUnread', key, generation: 1, expectedManualUnreadRevision: 0,
    operationId: 'receipt_unread' });
  assert.equal(unread.item.manualUnread, true);
  const prefs = await request({ action: 'preferences', key, generation: 1, expectedPreferencesRevision: 0,
    operationId: 'receipt_preferences', patch: { archived: true } });
  assert.equal(prefs.item.archived, true);
  const entry = { key, generation: 1, through: 2, manualUnreadRevision: 1 };
  const { results } = await request({ action: 'markAllRead', entries: [entry, { ...entry, generation: 2 }] });
  assert.deepEqual(results.map(result => result.ok), [true, false]);
  const job = await request({ action: 'markAllReadSnapshot', operationId: 'receipt_snapshot', requestedAt: now });
  assert.equal(job.state, 'queued');
  assert.deepEqual(await request({ action: 'readBatchStatus', jobId: job.jobId }), job);
});

test('ordered fold, duplicates, 99+ partial reads, frozen manual revision, and legacy healing', options, async () => {
  await seed(130);
  assert.equal((await get()).unreadCount, 100);
  await store.fold('me', ref);
  assert.equal((await get()).sourceRevision, 130);
  await store.execute('me', read(20));
  assert.equal((await get()).unreadCount, 100);
  const op = { action: 'markUnread', expectedManualUnreadRevision: 0, key, generation: 1, operationId: 'read_later' };
  await store.execute('me', op);
  await store.execute('me', {
    action: 'markAllRead',
    entries: [{ key, generation: 1, through: 45, manualUnreadRevision: 0 }]
  });
  assert.equal((await get()).manualUnread, true);
  assert.equal((await get()).unreadCount, 85);
  await store.execute('me', read(50, 1));
  await store.execute('me', op);
  assert.equal((await get()).manualUnread, false);
  assert.equal((await db.doc(thread + '/reads/me').get()).data().lastReadSeq, 50);
  await db.doc(thread + '/reads/me').set({ generation: 1, lastReadSeq: 125 });
  await store.fold('me', ref);
  assert.equal((await get()).unreadCount, 5);
  await Promise.all([store.execute('me', read(126, 1)), store.execute('me', read(130, 1))]);
  assert.equal((await get()).readThrough, 130);
  assert.equal((await get()).unreadCount, 0);
  const badges = await db.collection('users/me/inboxBadges').get();
  assert.equal(
    badges.docs.reduce((s, d) => s + d.data().count, 0),
    0
  );
});
test('own rules, revoked membership, DM double opt-in and generation reset', options, async () => {
  const { key, team, thread, ref, get, read } = await seedPrivateChat(1);
  await db.doc(thread + '/reads/peer').set({ lastReadSeq: 1, generation: 1 });
  const receipt = () => store.execute('me', { action: 'peerReceipt', key, generation: 1 });
  assert.deepEqual(await receipt(), { readThrough: null });
  await store.execute('me', { action: 'accountPreferences', dmReceipts: true, expectedDMReceiptsRevision: 0 });
  assert.deepEqual(await receipt(), { readThrough: null });
  await store.execute('peer', { action: 'accountPreferences', dmReceipts: true, expectedDMReceiptsRevision: 0 });
  assert.deepEqual(await receipt(), { readThrough: 1 });
  const me = env.authenticatedContext('me').firestore(),
    other = env.authenticatedContext('peer').firestore();
  await assertSucceeds(getDoc(doc(me, 'users/me/inbox/' + key)));
  await assertFails(getDoc(doc(other, 'users/me/inbox/' + key)));
  await assertFails(getDocs(collection(me, 'users/me/inbox')));
  await assertFails(setDoc(doc(me, 'users/me/inbox/' + key), {}));
  await assertFails(getDoc(doc(me, thread + '/reads/peer')));
  await db.doc(team + '/members/me').delete();
  await assertFails(getDoc(doc(me, 'users/me/inbox/' + key)));
  assert.deepEqual((await store.execute('me', { action: 'list' })).items, []);
  await store.fold('me', ref);
  assert.equal((await db.doc('users/me/inbox/' + key).get()).exists, false);
  await db.doc(team + '/members/me').set({ generation: 2, joinedAt: new Date(now + 10) });
  await store.fold('me', ref);
  await assert.rejects(store.execute('me', read(1)), { code: 'STALE_MEMBERSHIP' });
  assert.equal((await get()).unreadCount, 0);
});
test('a queued receipt opt-in cannot override a newer opt-out', options, async () => {
  await seed(1);
  await db.doc(thread + '/reads/me').set({ lastReadSeq: 1, generation: 1 });
  const preference = (dmReceipts, expectedDMReceiptsRevision) => ({
    action: 'accountPreferences', dmReceipts, expectedDMReceiptsRevision
  });
  const queued = preference(true, 0);
  await store.execute('peer', preference(true, 0));
  await store.execute('me', preference(true, 0));
  await store.execute('me', preference(false, 1));
  await assert.rejects(store.execute('me', queued), { code: 'DM_RECEIPTS_REVISION_CONFLICT' });
  await assert.rejects(store.execute('me', { action: 'accountPreferences', dmReceipts: true }),
    { code: 'DM_RECEIPTS_REVISION_REQUIRED' });
  assert.deepEqual(await store.execute('me', { action: 'accountPreferences' }), {
    dmReceipts: false, dmReceiptsRevision: 2
  });
  assert.deepEqual(await store.execute('peer', { action: 'peerReceipt', key, generation: 1 }), { readThrough: null });
  const enable = { ...preference(true, 2), operationId: 'retry_safe_enable' };
  assert.deepEqual(await store.execute('me', enable), { dmReceipts: true, dmReceiptsRevision: 3 });
  await store.execute('me', preference(false, 3));
  assert.deepEqual(await store.execute('me', enable), { dmReceipts: true, dmReceiptsRevision: 3 });
  await assert.rejects(store.execute('me', preference(true, 2)), { code: 'DM_RECEIPTS_REVISION_CONFLICT' });
  assert.deepEqual(await store.execute('me', { action: 'accountPreferences' }), { dmReceipts: false, dmReceiptsRevision: 4 });
  now += 7 * 24 * 60 * 60 * 1000;
  // TTL cleanup can lag behind logical expiry. The old receipt is still stored.
  assert.equal((await db.collection('users/me/inboxOperations').get()).size, 1);
  await assert.rejects(store.execute('me', enable), { code: 'DM_RECEIPTS_REVISION_CONFLICT' });
});

test('lost preference acknowledgements replay the committed operation without losing the subsequent edit', options, async () => {
  await seed(1);
  const pin = { action: 'preferences', key, generation: 1, expectedPreferencesRevision: 0, operationId: 'pin-operation', patch: { pinOrder: 1024 } };
  const mute = { ...pin, expectedPreferencesRevision: 1, operationId: 'mute-operation', patch: { notificationMode: 'none' } };
  const [first, concurrent] = await Promise.all([store.execute('me', pin), store.execute('me', pin)]);
  assert.deepEqual(concurrent, first);
  assert.equal(first.item.preferencesRevision, 1);
  assert.equal('lastPreferenceOperation' in first.item, false);
  assert.deepEqual(await store.execute('me', pin), first);
  await assert.rejects(store.execute('me', { ...pin, patch: { archived: true } }), { code: 'OPERATION_CONFLICT' });
  await assert.rejects(store.execute('me', { ...pin, expectedPreferencesRevision: 1 }), { code: 'OPERATION_CONFLICT' });
  await assert.rejects(store.execute('me', { ...pin, operationId: 'other-device' }), { code: 'PREFERENCE_REVISION_CONFLICT' });
  const second = await store.execute('me', mute);
  assert.equal(second.item.preferencesRevision, 2);
  assert.equal(second.item.notificationMode, 'none');
  assert.deepEqual(await store.execute('me', pin), second);
  assert.deepEqual(await store.execute('me', mute), second);
  assert.equal((await store.execute('peer', pin)).item.preferencesRevision, 1);
  now += 8 * 86400000;
  await assert.rejects(store.execute('me', pin), { code: 'PREFERENCE_REVISION_CONFLICT' });
  assert.deepEqual(await store.execute('me', mute), second, 'the latest receipt survives an extended offline interval');
});

test('rejoining a team does not restore access to a legacy team DM', options, async () => {
  await db.doc(thread).update({ kind: 'dm' });
  await db.doc(team + '/members/me').set({ generation: 2, joinedAt: new Date(now) });
  const messages = new TeamMessagesStore(db, () => now);
  await assert.rejects(messages.execute({ uid: 'me' }, {
    action: 'history', teamId: tid, generation: 2, conversationId: cid,
  }), { code: 'FRIEND_REQUIRED' });
});

test('rejoined group starts reading after the prior team membership', options, async () => {
  await db.doc(thread).update({ kind: 'group' });
  await seed(100);
  assert.equal((await get()).unreadCount, 100);
  now += 1000;
  await db.doc(team + '/members/me').set({ generation: 2, joinedAt: new Date(now) });
  const messages = new TeamMessagesStore(db, () => now);
  await messages.execute({ uid: 'peer' }, {
    action: 'mutate', teamId: tid, generation: 1, conversationId: cid, messageId: 'after_join', changeId: 'after_join_change',
    operation: 'create', text: 'First message of the new membership'
  });
  while (await store.fold('me', ref)) {}
  const row = await get();
  assert.equal(row.ref.generation, 2);
  assert.equal(row.readThrough, 100);
  assert.equal(row.unreadCount, 1);
  const state = (await messages.execute({ uid: 'me' }, { action: 'readStates', teamId: tid, generation: 2, conversationIds: [cid] })).states[0];
  assert.equal(state.lastReadSeq, 100);
  const canonical = await db.doc(thread + '/reads/me').get();
  assert.deepEqual(canonical.data(), { generation: 2, lastReadSeq: 100 });
  assert.equal((await db.doc('users/me/inbox/' + key).get()).get('actualReadRevision') ?? 0, 0);
  const afterRead = (await store.execute('me', { ...read(101), generation: 2 })).item;
  assert.equal(afterRead.readThrough, 101);
  assert.equal(afterRead.unreadCount, 0);
  assert.equal((await store.execute('me', { action: 'teamUnread' })).byTeam[tid]?.badge ?? 0, 0);
});

test('channel admission skips old history and fences reads frozen before a rapid rejoin', options, async () => {
  await db.doc(team + '/members/peer').update({ role: 'owner' });
  await db.doc(thread).update({ kind: 'channel', channelMemberGenerations: { 'user:peer': 1 }, memberUids: ['peer'], participants: ['user:peer'] });
  await seed(100, false);
  const messages = new TeamMessagesStore(db, () => now);
  const channel = (uid, op, args = {}) => messages.execute({ uid }, {
    action: 'channelSettings', teamId: tid, generation: 1, request: { op, conversationId: cid, ...args }
  });
  const { code } = await channel('peer', 'createInvite', { actorChannelGeneration: 1, name: 'Channel invitation', requestId: 'create-invite', ttlSeconds: 3600, maxUses: 2 });
  await channel('me', 'join', { code, requestId: 'first-join', channelGeneration: 0 });
  const directory = async () => (await messages.execute({ uid: 'me' }, {
    action: 'readStates', teamId: tid, generation: 1, conversationIds: [cid]
  })).states[0];
  assert.equal((await directory()).lastReadSeq, 100);
  assert.equal((await get()).unreadCount, 0);
  const admitted = (await db.doc('users/me/inbox/' + key).get()).data();
  assert.equal(admitted.actualReadRevision ?? 0, 0);

  await messages.execute({ uid: 'peer' }, {
    action: 'mutate', teamId: tid, generation: 1, conversationId: cid,
    channelGeneration: 1, messageId: 'after_join', changeId: 'after_join_change', operation: 'create', text: 'New message'
  });
  while (await store.fold('me', ref)) {}
  assert.equal((await directory()).lastReadSeq, 100);
  assert.equal((await directory()).unreadCount, 1);
  await store.execute('me', read(101));
  assert.equal((await directory()).unreadCount, 0);

  const markUnread = expectedManualUnreadRevision => store.execute('me', {
    action: 'markUnread', key, generation: 1, expectedManualUnreadRevision,
    operationId: 'unread_' + expectedManualUnreadRevision
  });
  const old = (await markUnread(0)).item;
  const oldPreference = { action: 'preferences', key, generation: 1, operationId: 'pre-removal-mute',
    expectedPreferencesRevision: old.preferencesRevision, patch: { notificationMode: 'none' } };
  await store.execute('me', oldPreference);
  const batch = 'frozen-channel-read';
  await store.execute('me', { action: 'markAllReadSnapshot', operationId: batch, requestedAt: now });
  await channel('peer', 'remove', { uid: 'me', channelGeneration: 1, actorChannelGeneration: 1 });
  await assert.rejects(get(), { code: 'SOURCE_ACCESS_REQUIRED' });
  // No projector ran during the removal. Re-admission still reserves a new version range.
  await channel('me', 'join', { code, requestId: 'second-join', channelGeneration: 2 });
  const restored = await get();
  assert.equal(restored.readThrough, 101);
  assert.ok(restored.manualUnreadRevision > old.manualUnreadRevision + 10_000);
  assert.ok(restored.preferencesRevision > old.preferencesRevision + 10_000);
  await assert.rejects(store.execute('me', oldPreference), { code: 'PREFERENCE_REVISION_CONFLICT' });
  const fresh = (await markUnread(restored.manualUnreadRevision)).item;
  assert.deepEqual((await store.execute('me', read(101, old.manualUnreadRevision + 10_000))).item, fresh);
  await new InboxJobs(store, null, async () => {}).run({ type: 'readBatch', uid: 'me', id: batch });
  assert.deepEqual(await get(), fresh);
  assert.equal((await store.execute('me', read(101, fresh.manualUnreadRevision))).item.manualUnread, false);
});

test('Teams unread totals include authorized conversations outside the first page', options, async () => {
  await seed(1);
  const original = (await db.doc('users/me/inbox/' + key).get()).data();
  const originalChat = (await db.doc(thread).get()).data();
  const batch = db.batch();
  for (let index = 0; index < 50; index++) {
    const id = 'new_thread_' + index;
    const ref = { ...original.ref, conversationId: id };
    const key = 'team:' + tid + ':' + id;
    batch.set(db.doc(team + '/conversations/' + id), { ...originalChat });
    batch.set(db.doc('users/me/inbox/' + key), {
      ...original, ref, key, lastActivityAt: now + index + 1, isUnread: false, unreadCount: 0, readThrough: 1
    });
  }
  await batch.commit();
  assert.equal((await store.execute('me', { action: 'list', category: 'team' })).items.some(item => item.key === key), false);
  const totals = () => store.execute('me', { action: 'teamUnread' });
  assert.deepEqual(await totals(), { byTeam: { [tid]: { count: 1, manualCount: 0, badge: 1 } } });
  await store.execute('me', read(1));
  await store.execute('me', { action: 'markUnread', key, generation: 1, operationId: 'manual_only', expectedManualUnreadRevision: 0 });
  assert.deepEqual(await totals(), { byTeam: { [tid]: { count: 0, manualCount: 1, badge: 1 } } });
  await db.doc(team + '/members/me').delete();
  assert.deepEqual(await totals(), { byTeam: {} });
});

test('scoped Teams totals batch one team and member across 128 conversations', options, async t => {
  await seed(1);
  const template = (await db.doc('users/me/inbox/' + key).get()).data();
  const chat = (await db.doc(thread).get()).data(), batch = db.batch();
  for (let i = 1; i < 128; i++) {
    const conversationId = 'unread_' + i;
    const key = 'team:' + tid + ':' + conversationId;
    batch.set(db.doc(team + '/conversations/' + conversationId), chat);
    batch.set(db.doc('users/me/inbox/' + key), { ...template, key, ref: { ...template.ref, conversationId } });
  }
  await batch.commit();
  const trace = traceInboxReads(), samples = [];
  for (let i = 0; i < 10; i++) {
    trace.batches.length = 0;
    const start = performance.now();
    const scoped = await trace.store.execute('me', { action: 'teamUnread', teamIds: [tid] });
    samples.push(performance.now() - start);
    assert.deepEqual(scoped.byTeam[tid], { count: 128, manualCount: 0, badge: 128 });
    assert.deepEqual(trace.batches.map(batch => batch.length), [130]);
    assert.deepEqual(trace.masks.at(-1), ['state', 'generation', 'memberUids']);
  }
  t.diagnostic('128 Teams rows: 1 secondary getAll, 130 documents, local emulator p95 ms: ' +
    samples.sort((a, b) => a - b).at(-1).toFixed(1));
  trace.batches.length = 0;
  assert.deepEqual(await trace.store.execute('me', { action: 'teamUnread', teamIds: ['another'] }), { byTeam: {} });
  assert.deepEqual(trace.batches, []);
  const signal = db.doc('users/me/inboxSignals/' + shard(key)), initial = (await signal.get()).data();
  await store.execute('me', { action: 'preferences', key, generation: 1, expectedPreferencesRevision: 0,
    patch: { notificationMode: 'none' } });
  assert.equal((await signal.get()).data().teamUnreadRevision, initial.teamUnreadRevision);
  await store.execute('me', read(1));
  const changed = (await signal.get()).data();
  assert.equal(changed.teamUnreadRevision, initial.teamUnreadRevision + 1);
  assert.equal(changed.teamSourceId, tid);
});

test('Teams totals page an identical sort boundary and check live membership and generation', options, async () => {
  await seed(1);
  const template = (await db.doc('users/me/inbox/' + key).get()).data();
  const chat = (await db.doc(thread).get()).data(), batch = db.batch();
  for (let i = 1; i < 206; i++) {
    const conversationId = 'page_' + i;
    const rowKey = 'team:' + tid + ':' + conversationId;
    batch.set(db.doc(team + '/conversations/' + conversationId), i === 3 ? { ...chat, memberUids: ['peer'] } : chat);
    batch.set(db.doc('users/me/inbox/' + rowKey), { ...template, key: rowKey, archived: i === 4,
      ref: { ...template.ref, conversationId, generation: i === 1 ? 2 : 1 } });
  }
  await batch.commit();
  for (const scope of [{}, { teamIds: [tid, tid] }]) {
    const trace = traceInboxReads();
    const result = await trace.store.execute('me', { action: 'teamUnread', ...scope });
    assert.deepEqual(result.byTeam[tid], { count: 203, manualCount: 0, badge: 203 });
    assert.deepEqual(trace.batches.map(batch => batch.length), [202, 5]);
    assert.equal(trace.batches.flat().filter(path => path === team + '/members/me').length, 1);
  }
  await db.doc(team + '/members/me').update({ generation: 2 });
  const result = await store.execute('me', { action: 'teamUnread' });
  assert.deepEqual(result.byTeam[tid], { count: 1, manualCount: 0, badge: 1 });
});

test('status expires a read batch even if its worker never starts', options, async () => {
  const jobId = 'expired_job';
  await store.execute('me', { action: 'markAllReadSnapshot', operationId: jobId, requestedAt: now });
  now += 56 * 60_000;
  assert.deepEqual(await store.execute('me', { action: 'readBatchStatus', jobId }), {
    jobId, state: 'expired', processed: 0
  });
});

test('Assistant opt-in, baseline, stale publishing, source secrecy and highwater persistence', options, async () => {
  const sourceId = 'host',
    sourceSecret = 's'.repeat(32),
    conversationId = 'session';
  const bind = { action: 'assistantSource', sourceId, sourceSecret, enabled: true };
  const publish = {
    action: 'assistantPublish',
    sourceId,
    sourceSecret,
    conversationId,
    generation: 1,
    baseline: 9,
    sourceCursor: 10,
    sourceRevision: 1,
    lastActivityAt: now,
    state: 'completed',
    pendingActionCount: 0,
    previewKind: 'taskResult'
  };
  await assert.rejects(store.execute('me', publish), { code: 'SOURCE_ACCESS_REQUIRED' });
  await store.execute('me', bind);
  await assert.rejects(store.execute('peer', publish), { code: 'SOURCE_ACCESS_REQUIRED' });
  await store.execute('me', publish);
  const k = 'assistant:host:session';
  await store.execute('me', {
    action: 'preferences',
    expectedPreferencesRevision: 0,
    key: k,
    generation: 1,
    patch: { pinOrder: 1 }
  });
  await store.execute('me', { ...read(10), key: k });
  await store.execute('me', {
    ...publish,
    sourceRevision: 2,
    sourceCursor: 14,
    state: 'waiting_for_approval',
    pendingActionCount: 1
  });
  await store.execute('me', publish);
  const row = (await store.execute('me', { action: 'get', key: k })).item;
  assert.equal(row.unreadCount, 4);
  assert.equal(row.pendingActionCount, 1);
  assert.equal(row.pinOrder, 1);
  await assert.rejects(store.execute('me', { ...bind, sourceSecret: 'x'.repeat(32) }), {
    code: 'SOURCE_ACCESS_REQUIRED'
  });
  await store.execute('me', { ...read(14), key: k });
  const beforeDisable = await notices();
  assert.ok(beforeDisable.length > 0);
  await store.execute('me', { ...bind, enabled: false });
  assert.equal((await store.execute('me', { action: 'list' })).items.length, 0);
  const reenabled = await store.execute('me', bind);
  assert.equal(reenabled.generation, 3);
  await assert.rejects(store.execute('me', publish), { code: 'STALE_MEMBERSHIP' });
  await store.execute('me', {
    ...publish, generation: 3, sourceRevision: 2, sourceCursor: 14,
    state: 'waiting_for_approval', pendingActionCount: 1
  });
  const restored = (await store.execute('me', { action: 'get', key: k })).item;
  assert.equal(restored.readThrough, 14);
  assert.equal(restored.unreadCount, 0);
  assert.equal(restored.pinOrder, 1);
  await store.execute('me', {
    ...publish, generation: 3, sourceRevision: 2, sourceCursor: 14,
    state: 'waiting_for_approval', pendingActionCount: 1,
    pendingActions: [{ id: 'a'.repeat(64), kind: 'approval' }]
  });
  assert.deepEqual(await notices(), []);
  assert.equal((await db.collection('users/me/inboxNotices').get()).size, 0);
  assert.equal(await unseen(), 0);
  await store.execute('me', { ...publish, generation: 3, sourceRevision: 3, sourceCursor: 15 });
  await store.execute('me', {
    action: 'markUnread', key: k, generation: 3, operationId: 'assistant_reminder',
    expectedManualUnreadRevision: restored.manualUnreadRevision
  });
  const merged = await store.execute('me', {
    ...read(15, restored.manualUnreadRevision + 1), key: k, generation: 3, preserveManualUnread: true
  });
  assert.equal(merged.item.readThrough, 15);
  assert.equal(merged.item.manualUnread, true);
});
test('assistant removal preserves an older generation read cursor when source cleanup is delayed', options, async () => {
  const source = { sourceId: 'racing-source', sourceSecret: 'r'.repeat(40) };
  const key = 'assistant:racing-source:session';
  const bind = { action: 'assistantSource', ...source, enabled: true, consentRevision: 1 };
  const publish = {
    action: 'assistantPublish', ...source, conversationId: 'session', generation: 1,
    baseline: 0, sourceCursor: 2, sourceRevision: 1, lastActivityAt: now, state: 'completed',
    pendingActionCount: 0, previewKind: 'reply', conversationConsentRevision: 1
  };
  await store.execute('me', bind);
  await store.execute('me', publish);
  await store.execute('me', { ...read(2), key });
  const reconcile = store.reconcileOwner.bind(store);
  let entered, release;
  const reconciling = new Promise(resolve => { entered = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  store.reconcileOwner = async (...args) => { entered(); await wait; await reconcile(...args); };
  const disable = store.execute('me', { ...bind, enabled: false, consentRevision: 2 });
  try {
    await Promise.race([reconciling, disable]);
    const { generation } = await store.execute('me', { ...bind, consentRevision: 3 });
    assert.equal(generation, 3);
    await store.execute('me', {
      action: 'assistantRemove', ...source, conversationId: 'session', generation,
      sourceRevision: 1, conversationConsentRevision: 2
    });
    await store.execute('me', { ...publish, generation, conversationConsentRevision: 3 });
    const { item } = await store.execute('me', { action: 'get', key });
    assert.equal(item.readThrough, 2);
    assert.equal(item.unreadCount, 0);
  } finally {
    release();
    await disable;
  }
});

test('Assistant revoke retries retire history after the Messages row was deleted', options, async () => {
  const source = { sourceId: 'revoke_retry', sourceSecret: 'r'.repeat(40) };
  const key = 'assistant:revoke_retry:session';
  const bind = { action: 'assistantSource', ...source, enabled: true, consentRevision: 1 };
  const publish = {
    action: 'assistantPublish', ...source, conversationId: 'session', generation: 1,
    baseline: 0, sourceCursor: 2, sourceRevision: 1, lastActivityAt: now, state: 'completed',
    pendingActionCount: 0, previewKind: 'reply', conversationConsentRevision: 1
  };
  await store.execute('me', bind);
  await store.execute('me', publish);
  const prune = store.pruneNotificationSource.bind(store);
  let interrupted = false;
  store.pruneNotificationSource = async (...args) => {
    if (!interrupted) {
      interrupted = true;
      throw new Error('prune interrupted');
    }
    return prune(...args);
  };
  const disable = { ...bind, enabled: false, consentRevision: 2 };
  await assert.rejects(store.execute('me', disable), /prune interrupted/u);
  assert.equal((await db.doc('users/me/inbox/' + key).get()).exists, false);
  assert.equal(await unseen(), 1);
  await store.execute('me', disable);
  assert.deepEqual(await notices(), []);
  assert.equal(await unseen(), 0);
});

test('retrying an accepted Assistant consent update prunes the old version after rapid reenable', options, async () => {
  const source = { sourceId: 'consent_retry', sourceSecret: 'c'.repeat(40) };
  const bind = { action: 'assistantSource', ...source, enabled: true, consentRevision: 1 };
  const publish = {
    action: 'assistantPublish', ...source, conversationId: 'session', generation: 1,
    baseline: 0, sourceCursor: 2, sourceRevision: 1, lastActivityAt: now, state: 'completed',
    pendingActionCount: 0, previewKind: 'reply', conversationConsentRevision: 1
  };
  await store.execute('me', bind);
  await store.execute('me', publish);
  const prune = store.pruneNotificationSource.bind(store);
  let interrupted = false;
  store.pruneNotificationSource = async (...args) => {
    if (!interrupted) {
      interrupted = true;
      throw new Error('prune interrupted');
    }
    return prune(...args);
  };
  const reenable = { ...publish, conversationConsentRevision: 3 };
  await assert.rejects(store.execute('me', reenable), /prune interrupted/u);
  assert.deepEqual(await notices(), []);
  assert.equal(await unseen(), 1);
  await store.execute('me', reenable);
  assert.equal(await unseen(), 0);
});

test('overlapping Assistant actions keep exact pending history and process only identities that leave', options, async () => {
  const source = { sourceId: 'action_revisions', sourceSecret: 'a'.repeat(40) };
  const publish = { action: 'assistantPublish', ...source, conversationId: 'session', generation: 1,
    baseline: 0, sourceCursor: 0, previewKind: null };
  await store.execute('me', { action: 'assistantSource', ...source, enabled: true });
  const a = { id: 'a'.repeat(64), kind: 'approval' }, b = { id: 'b'.repeat(64), kind: 'input' };
  const key = 'assistant:action_revisions:session';
  const first = assistantActionNoticeId(key, a.id), second = assistantActionNoticeId(key, b.id);
  const initialTime = now;
  const inspect = async () => Object.fromEntries((await inspected()).map(item => [item.id, item]));
  const counts = [];
  for (const [i, pendingActions] of [[a], [a, b], [b], []].entries()) {
    now += 1000;
    await store.execute('me', { ...publish, sourceRevision: i + 1, pendingActionRevision: i + 1,
      pendingActionCount: pendingActions.length, pendingActions, pendingActionAt: now, lastActivityAt: now,
      state: pendingActions.length ? 'waiting_for_approval' : 'idle' });
    counts.push(await unseen());
    const history = await inspect();
    if (i === 1) {
      assert.notEqual(first, second);
      assert.equal(history[first].deliverable, true);
      assert.equal(history[second].deliverable, true);
    }
    assert.equal(history[first].lastActivityAt, initialTime + 1000);
    assert.equal(history[first].result, i < 2 ? 'pending' : 'processed');
    if (i > 0) {
      assert.equal(history[second].lastActivityAt, initialTime + 2000);
      assert.equal(history[second].result, i < 3 ? 'pending' : 'processed');
    }
  }
  assert.deepEqual(counts, [1, 2, 1, 0]);
  await store.execute('me', { ...publish, state: 'completed', previewKind: 'taskResult', pendingActionCount: 0,
    sourceRevision: 5, sourceCursor: 1, lastActivityAt: now, privateNoticeVersions: { through: 1 } });
  assert.equal(await unseen(), 0);
  await store.execute('me', { ...publish, state: 'completed', previewKind: 'taskResult', pendingActionCount: 0,
    sourceRevision: 6, sourceCursor: 2, lastActivityAt: now, privateNoticeVersions: { through: 1 } });
  assert.equal(await unseen(), 1);
});

test('warm notification summaries read one changed notice and rebuild across a revision gap', options, async () => {
  await seed(55);
  const trace = traceInboxReads();
  const summary = () => trace.store.execute('me', { action: 'notificationCount', includeSessions: 'summaryWithReceipts' });
  const account = db.doc('users/me');
  const ids = (await account.collection('inboxNotices').get()).docs.map(doc => doc.id);
  assert.equal(ids.length, 55);
  const first = await summary();
  assert.deepEqual(first, { count: 1, sessionSummaries: { [key]: { unread: true, pending: [] } } });
  const queryCount = trace.queries.length;
  trace.queries.length = 0;
  assert.deepEqual(await summary(), first);
  assert.equal(trace.queries.length, queryCount - 2); // 50 + 5 cold candidates
  trace.batches.length = 0;
  await store.execute('me', { action: 'notificationSeen', ids: [ids[0]] });
  assert.deepEqual(await summary(), first);
  assert.deepEqual(trace.batches.flat().filter(path => path.includes('/inboxNotices/')), ['users/me/inboxNotices/' + ids[0]]);
  await store.execute('me', { action: 'notificationSeen', ids: [ids[1]] });
  await store.execute('me', { action: 'notificationSeen', ids: [ids[2]] });
  trace.queries.length = 0;
  assert.deepEqual(await summary(), first);
  assert.equal(trace.queries.length, queryCount);
  await store.execute('me', { action: 'notificationSeen', ids: ids.slice(3, 50) });
  await store.execute('me', { action: 'notificationSeen', ids: ids.slice(50) });
  assert.deepEqual(await summary(), { count: 0, sessionSummaries: {} });
});

test('session summaries stop reading covered targets and recheck recalls, expiry and membership', options, async () => {
  await seed(55);
  const trace = traceInboxReads();
  const summary = () => trace.store.execute('me', { action: 'notificationCount', includeSessions: 'summaryWithReceipts' });
  const targets = () => trace.batches.flat().filter(path => path.includes('/messages/'));
  const expected = { count: 1, sessionSummaries: { [key]: { unread: true, pending: [] } } };
  assert.deepEqual(await summary(), expected);
  assert.equal(targets().length, 1);
  await db.doc(targets()[0]).update({ recalled: true });
  trace.batches.length = 0;
  assert.deepEqual(await summary(), expected);
  assert.ok(targets().length > 1);
  const empty = { count: 0, sessionSummaries: {} };
  await db.doc(thread).update({ memberUids: ['peer'] });
  assert.deepEqual(await summary(), empty);
  await db.doc(thread).update({ memberUids: ['peer', 'me'] });
  now += 31 * 86400000;
  assert.deepEqual(await summary(), empty);
});

test('cloud notification sessions count a source once and keep seen actions pending', options, async () => {
  const source = { sourceId: 'cloud_sessions', sourceSecret: 'a'.repeat(40) };
  const sessionKey = 'assistant:cloud_sessions:session';
  const a = { id: 'c'.repeat(64), kind: 'approval' }, b = { id: 'd'.repeat(64), kind: 'input' };
  const publish = { action: 'assistantPublish', ...source, conversationId: 'session', generation: 1,
    baseline: 0, sourceCursor: 0, previewKind: null, state: 'waiting_for_approval', sourceRevision: 1,
    pendingActionRevision: 1, pendingActionCount: 2, pendingActions: [a, b], pendingActionAt: now, lastActivityAt: now };
  await store.execute('me', { action: 'assistantSource', ...source, enabled: true });
  await store.execute('me', publish);
  const summary = () => store.execute('me', { action: 'notificationCount', includeSessions: 'summaryWithReceipts' });
  const first = await summary();
  assert.equal(first.count, 1);
  assert.equal(first.sessionSummaries[sessionKey].unread, true);
  assert.deepEqual(new Set(first.sessionSummaries[sessionKey].pending), new Set(['input', 'approval']));
  const page = await store.execute('me', { action: 'notificationReceiptPage', key: sessionKey, generation: 1,
    through: { lastActivityAt: now, key: '0'.repeat(64) } });
  assert.deepEqual(page.ids, [a, b].map(action => assistantActionNoticeId(sessionKey, action.id)).sort());
  await store.execute('me', { action: 'notificationSeen', ids: page.ids });
  const seen = await summary();
  assert.equal(seen.count, 0);
  assert.equal(seen.sessionSummaries[sessionKey].unread, false);
  assert.deepEqual(new Set(seen.sessionSummaries[sessionKey].pending), new Set(['input', 'approval']));
  await store.execute('me', { ...publish, state: 'idle', sourceRevision: 2, pendingActionRevision: 2,
    pendingActionCount: 0, pendingActions: [] });
  assert.deepEqual(await summary(), { count: 0, sessionSummaries: {} });
});

test('one receipt page skips seen history and obsolete generations before applying the limit', options, async () => {
  await seed(1);
  const notices = db.collection('users/me/inboxNotices');
  const original = (await notices.get()).docs[0], row = original.data();
  const batch = db.batch();
  for (let i = 0; i < 150; i++) {
    batch.set(notices.doc(i.toString(16).padStart(64, '0')),
      i < 100 ? { ...row, seenAt: now } : { ...row, generation: 2 });
  }
  await batch.commit();
  const request = { action: 'notificationReceiptPage', key, generation: 1,
    through: { lastActivityAt: row.lastActivityAt, key: original.id } };
  assert.deepEqual(await store.execute('me', request), { ids: [original.id], next: null });
  await store.execute('me', { action: 'notificationSeen', ids: [original.id] });
  assert.deepEqual(await store.execute('me', request), { ids: [], next: null });
});

test('session count pages isolate accounts, versions and consent, and keep same-time receipts exact', options, async () => {
  const source = { sourceId: 'mixed_sessions', sourceSecret: 'm'.repeat(40) };
  await store.execute('me', { action: 'assistantSource', ...source, enabled: true });
  const notices = db.collection('users/me/inboxNotices');
  const sessionKey = room => 'assistant:mixed_sessions:' + room;
  const publish = async room => {
    await store.execute('me', { action: 'assistantPublish', ...source, conversationId: room, generation: 1,
      baseline: 0, sourceCursor: 0, previewKind: null, state: 'waiting_for_input', sourceRevision: 1,
      pendingActionRevision: 1, pendingActionCount: 1, pendingActions: [{ id: 'd'.repeat(64), kind: 'input' }],
      pendingActionAt: now, lastActivityAt: now });
    return (await notices.where('key', '==', sessionKey(room)).get()).docs[0];
  };
  const first = await publish('one'), second = await publish('two');
  const seed = first.data(), batch = db.batch();
  const ids = [first.id];
  for (let i = 0; i < 55; i++) {
    const id = i.toString(16).padStart(64, '0');
    ids.push(id);
    batch.set(notices.doc(id), seed);
  }
  batch.set(notices.doc('a'.repeat(64)), { ...seed, notificationVersion: 1 });
  batch.set(notices.doc('b'.repeat(64)), { ...seed, conversationConsentRevision: 99 });
  batch.set(notices.doc('c'.repeat(64)), { ...seed, key: sessionKey('two'), seenAt: now });
  await batch.commit();
  const summary = uid => store.execute(uid, { action: 'notificationCount', includeSessions: 'summaryWithReceipts' });
  const cutoff = { lastActivityAt: now, key: (7).toString(16).padStart(64, '0') };
  const request = { action: 'notificationReceiptPage', key: sessionKey('one'), generation: 1, through: cutoff };
  const page1 = await store.execute('me', request);
  assert.ok(page1.next);
  assert.deepEqual(await store.execute('me', request), page1);
  const page2 = await store.execute('me', { ...request, after: page1.next });
  assert.equal(page2.next, null);
  assert.deepEqual([...page1.ids, ...page2.ids], ids.filter(id => id >= cutoff.key).sort());
  assert.deepEqual(await store.execute('peer', request), { ids: [], next: null });
  assert.deepEqual((await store.execute('me', { ...request, through: { ...cutoff, lastActivityAt: now - 1 } })).ids, []);
  assert.deepEqual((await store.execute('me', { ...request, generation: 2 })).ids, []);
  assert.deepEqual(await summary('me'), { count: 2, sessionSummaries: {
    [sessionKey('one')]: { unread: true, pending: ['input'] },
    [sessionKey('two')]: { unread: true, pending: ['input'] },
  } });
  assert.deepEqual(await summary('peer'), { count: 0, sessionSummaries: {} });
  await Promise.all([first.id, second.id].map(id =>
    store.execute('me', { action: 'notificationSeen', ids: [id] })));
  assert.deepEqual(await summary('me'), { count: 1, sessionSummaries: {
    [sessionKey('one')]: { unread: true, pending: ['input'] },
    [sessionKey('two')]: { unread: false, pending: ['input'] },
  } });
  assert.deepEqual(await summary('peer'), { count: 0, sessionSummaries: {} });
  await store.execute('me', { action: 'assistantSource', ...source, enabled: false, consentRevision: 2 });
  assert.deepEqual(await summary('me'), { count: 0, sessionSummaries: {} });
  assert.deepEqual((await store.execute('me', { ...request, after: page1.next })).ids, []);
  assert.deepEqual((await store.execute('me', { action: 'notificationSeen', ids: page1.ids })).seen, []);
});

async function measureSessionTally(account) {
  let queryDocs = 0, aclDocs = 0, signalDocs = 0, largestPage = 0;
  const start = performance.now();
  const result = await db.runTransaction(tx => store.notificationSessions({
    async get(q) {
      const snap = await tx.get(q);
      if (snap.docs[0]?.ref.parent.id === 'notificationBadges') signalDocs += snap.size;
      else queryDocs += snap.size;
      largestPage = Math.max(largestPage, snap.size);
      return snap;
    },
    async getAll(...refs) { const docs = await tx.getAll(...refs); aclDocs += docs.length; return docs; },
  }, 'me', account), { readOnly: true });
  assert.ok(signalDocs <= 16);
  return { result, queryDocs, signalDocs, largestPage, aclDocs, bytes: Buffer.byteLength(JSON.stringify(result)),
    elapsedMs: Math.round(performance.now() - start) };
}

test('measure exact session count capacity on retained unread pending notices', {
  ...options, skip: options.skip || process.env.INBOX_CAPACITY !== '1',
}, async () => {
  const source = { sourceId: 'capacity', sourceSecret: 'z'.repeat(40) };
  await store.execute('me', { action: 'assistantSource', ...source, enabled: true });
  await store.execute('me', { action: 'assistantPublish', ...source, conversationId: 'room', generation: 1,
    baseline: 0, sourceCursor: 0, previewKind: null, state: 'waiting_for_input', sourceRevision: 1,
    pendingActionRevision: 1, pendingActionCount: 1, pendingActions: [{ id: 'd'.repeat(64), kind: 'input' }],
    pendingActionAt: now, lastActivityAt: now });
  const account = db.doc('users/me'), notices = account.collection('inboxNotices');
  const seed = (await notices.limit(1).get()).docs[0].data();
  let size = 1;
  for (const target of [32, 256, 1024]) {
    while (size < target) {
      const batch = db.batch();
      const end = Math.min(target, size + 250);
      while (size < end) batch.set(notices.doc((size++).toString(16).padStart(64, '0')), seed);
      await batch.commit();
    }
    const { result, queryDocs, signalDocs, largestPage, aclDocs, bytes, elapsedMs } = await measureSessionTally(account);
    assert.equal(result.count, 1);
    assert.deepEqual(result.sessionSummaries, {
      'assistant:capacity:room': { unread: true, pending: ['input'] },
    });
    assert.equal(queryDocs, target);
    assert.equal(aclDocs, 2);
    assert.ok(largestPage <= 50);
    console.log(JSON.stringify({ retained: target, queryDocs, signalDocs, largestPage, aclDocs, count: result.count,
      bytes, elapsedMs }));
  }
});

for (const fixedTotal of [true, false]) {
  const axis = fixedTotal ? 'authorizedSessions' : 'fixedPerSession';
  test(`measure summary capacity as authorized session count grows: ${axis}`, {
    ...options, skip: options.skip || process.env.INBOX_CAPACITY !== '1',
  }, async () => {
    const source = { sourceId: 'capacity', sourceSecret: 'z'.repeat(40) };
    await store.execute('me', { action: 'assistantSource', ...source, enabled: true });
    const account = db.doc('users/me'), notices = account.collection('inboxNotices');
    const keyFor = n => 'assistant:capacity:room' + n;
    let active = 0, seed, originalId;
    for (const sessions of [1, 4, 16, 64]) {
      const retained = fixedTotal ? 256 : 32 * sessions;
      while (active < sessions) {
        const n = active++;
        await store.execute('me', { action: 'assistantPublish', ...source, conversationId: 'room' + n, generation: 1,
          baseline: 0, sourceCursor: 0, previewKind: null, sourceRevision: 1, lastActivityAt: now,
          ...(n === 0 ? { state: 'waiting_for_input', pendingActionRevision: 1, pendingActionCount: 1,
            pendingActions: [{ id: 'd'.repeat(64), kind: 'input' }], pendingActionAt: now } : { state: 'idle', pendingActionCount: 0 }) });
      }
      if (!seed) {
        const first = (await notices.get()).docs;
        assert.equal(first.length, 1);
        seed = first[0].data();
        originalId = first[0].id;
      }
      for (let start = 0; start < retained; start += 250) {
        const batch = db.batch();
        for (let i = start; i < Math.min(start + 250, retained); i++) {
          const id = i === 0 ? originalId : i.toString(16).padStart(64, '0');
          batch.set(notices.doc(id), { ...seed, key: keyFor(i % sessions) });
        }
        await batch.commit();
      }
      const expected = Object.fromEntries(Array.from({ length: sessions }, (_, i) =>
        [keyFor(i), { unread: true, pending: ['input'] }]));
      const { result, queryDocs, signalDocs, largestPage, aclDocs, bytes, elapsedMs } = await measureSessionTally(account);
      assert.deepEqual(result, { count: sessions, sessionSummaries: expected });
      assert.equal(queryDocs, retained);
      assert.equal(aclDocs, sessions + 1); // Shared binding plus one conversation checkpoint per session.
      assert.ok(largestPage <= 50);
      console.log(JSON.stringify({ axis, retained, sessions, queryDocs, signalDocs, largestPage,
        aclDocs, count: result.count, bytes, elapsedMs }));
    }
  });
}

test('an incomplete Assistant action sidecar preserves pending history, and an exact replay repairs only an unconfirmed revision', options, async () => {
  const source = { sourceId: 'action_sidecar', sourceSecret: 'a'.repeat(40) };
  const key = 'assistant:action_sidecar:session';
  const p = { action: 'assistantPublish', ...source, conversationId: 'session', generation: 1,
    baseline: 0, sourceCursor: 0, previewKind: null, state: 'waiting_for_input', lastActivityAt: now };
  const a = { id: 'a'.repeat(64), kind: 'input' }, b = { id: 'b'.repeat(64), kind: 'approval' },
    c = { id: 'c'.repeat(64), kind: 'input' }, d = { id: 'd'.repeat(64), kind: 'approval' };
  const aNotice = assistantActionNoticeId(key, a.id), cNotice = assistantActionNoticeId(key, c.id);
  const expectedHistory = [aNotice, cNotice].sort();
  const publish = (revision, count, extra) => store.execute('me', {
    ...p, sourceRevision: revision, pendingActionRevision: revision, pendingActionCount: count, ...extra
  });
  const row = async () => (await store.execute('me', { action: 'get', key })).item;
  await store.execute('me', { action: 'assistantSource', ...source, enabled: true });
  await publish(1, 1);
  assert.equal((await row()).pendingActionCount, 1);
  assert.deepEqual(await notices(), []);
  await publish(1, 1, { pendingActions: [a] });
  assert.equal((await notices())[0].id, aNotice);
  assert.equal((await notices())[0].assistantActionId, undefined);

  await publish(2, 3, { pendingActions: [b] });
  assert.equal((await row()).pendingActionCount, 3);
  assert.equal((await notices())[0].result, 'pending');
  await publish(2, 3, { pendingActions: [b, b, c] });
  assert.deepEqual((await notices()).map(item => item.id), [aNotice]);
  await publish(2, 3, { pendingActions: [a, b, c], privateNoticeVersions: { pendingActionIds: [b.id] } });
  await publish(2, 3, { pendingActions: [a, b, d] });
  assert.deepEqual((await notices()).map(item => item.id).sort(), expectedHistory);

  await publish(3, 1);
  assert.equal((await row()).pendingActionCount, 1);
  assert.equal(await unseen(), 2);
  await publish(3, 1, { pendingActions: [c] });
  assert.equal((await notices()).find(item => item.id === aNotice).result, 'processed');
  assert.equal(await unseen(), 1);
  await assert.rejects(publish(4, 0, { state: 'idle', pendingActions: [c] }), { code: 'INVALID_PENDING_ACTIONS' });
  assert.equal((await row()).pendingActionCount, 1);
  assert.equal(await unseen(), 1);
  await publish(4, 0, { state: 'idle' });
  assert.equal(await unseen(), 0);
  await publish(5, 1, { pendingActions: [b] });
  assert.deepEqual((await notices()).map(item => item.id).sort(), expectedHistory);
  assert.equal((await row()).assistantPendingActions, undefined);
});

test(
  'stable tied-activity pages, filtered archive access, keyed notice delivery and 15-second fallback',
  options,
  async () => {
    await store.execute('me', { action: 'presence', deviceId: 'first', key, generation: 1, foreground: true });
    await seed(1);
    const uid = 'me',
      sent = [],
      installs = new Map(
        ['first', 'second'].map(id => [
          id,
          {
            id,
            uid,
            revision: 1,
            notificationsEnabled: true,
            fcmInstallationId: id,
            expiresAt: { toMillis: () => now + 60000 },
            appId: 'test.app'
          }
        ])
      );
    const scheduled = [],
      enqueue = async (payload, id, delay) => scheduled.push({ payload, id, delay });
    const pushStore = {
      active: async () => [...installs.values()],
      device: id => ({ get: async () => ({ data: () => installs.get(id) }) })
    };
    const delivery = new InboxDelivery({
      db,
      pushStore,
      messaging: { send: async m => sent.push(m) },
      enqueue,
      clock: () => now
    });
    const notice = (await db.collection('users/me/inboxNotices').get()).docs[0].id;
    await store.execute(uid, { action: 'presence', deviceId: 'first', key, generation: 1, foreground: true });
    await delivery.onNotice(uid, notice);
    const poll = async deviceId => (await candidates(deviceId))[0];
    assert.equal((await poll('first')).deliverAfter, now);
    assert.equal((await poll('second')).deliverAfter, now + 15000);
    const early = scheduled.find(job => job.payload.deviceId === 'second').payload;
    await delivery.deliver(early);
    assert.equal(sent.length, 0);

    assert.equal(scheduled.find(job => job.payload.deviceId === 'second').delay, 15);
    await delivery.deliver(scheduled.find(job => job.payload.deviceId === 'first').payload);
    assert.equal(sent.length, 0);
    await store.execute(uid, {
      action: 'markUnread',
      expectedManualUnreadRevision: 0,
      key,
      generation: 1,
      operationId: 'later'
    });
    const queued = scheduled.find(job => job.payload.deviceId === 'second').payload;
    now += 15000;
    await delivery.deliver(queued);
    await delivery.deliver(queued);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].data.route, 'notifications/' + notice);
    assert.equal(sent[0].data.kind, 'notification');
    assert.equal(sent[0].data.body, 'Conversation update');
    assert.equal(sent[0].data.recipientUid, uid);
    const first = scheduled.find(job => job.payload.deviceId === 'first').payload;
    await store.execute(uid, { action: 'presence', deviceId: 'first', key: null, foreground: false });
    await store.execute(uid, read(1, 1));
    await store.execute(uid, observed('message_0001'));
    await delivery.deliver(first);
    assert.equal(sent.length, 1);
    assert.deepEqual(await candidates(), []);
    const bind = { action: 'assistantSource', sourceId: 'host', sourceSecret: 'a'.repeat(40), enabled: true };
    await store.execute(uid, bind);
    const shared = { sourceId: bind.sourceId, sourceSecret: bind.sourceSecret, generation: 1 };
    const publish = {
      action: 'assistantPublish',
      ...shared,
      baseline: 1,
      sourceCursor: 1,
      sourceRevision: 1,
      lastActivityAt: now,
      state: 'idle',
      pendingActionCount: 0,
      previewKind: null
    };
    for (let i = 0; i < 52; i++) await store.execute(uid, { ...publish, conversationId: 'c' + i });
    const page = await store.execute(uid, { action: 'list', category: 'assistant' });
    assert.equal(page.items.length, 50);
    const tail = await store.execute(uid, { action: 'list', category: 'assistant', after: page.next });
    assert.equal(tail.items.length, 2);
    assert.equal(new Set([...page.items, ...tail.items].map(r => r.key)).size, 52);
    const row = page.items[0];
    await store.execute(uid, {
      action: 'preferences',
      expectedPreferencesRevision: 0,
      key: row.key,
      generation: 1,
      patch: { archived: true }
    });
    assert.deepEqual(
      (await store.execute(uid, { action: 'list', archived: true })).items.map(v => v.key),
      [row.key]
    );
    const remove = {
      action: 'assistantRemove',
      ...shared,
      conversationId: row.ref.conversationId,
      sourceRevision: 1
    };
    await store.execute(uid, remove);
    await store.execute(uid, remove);
    await assert.rejects(store.execute(uid, { ...publish, conversationId: row.ref.conversationId }), {
      code: 'SOURCE_REMOVED'
    });
  }
);
test(
  'existing history and HTTP read share authoritatively confirmed cursor without clearing manual unread',
  options,
  async () => {
    await db.doc(thread).update({ kind: 'group' });
    await seed(55);
    const messages = new TeamMessagesStore(db, () => now),
      scope = { teamId: tid, conversationId: cid, generation: 1 };
    const page = await messages.execute({ uid: 'me' }, { ...scope, action: 'history' });
    assert.equal(page.messages.length, 50);
    assert.equal(page.messages[0].seq, 6);
    assert.equal(page.next, 6);
    const prev = await messages.execute({ uid: 'me' }, { ...scope, action: 'history', before: page.next });
    assert.deepEqual(
      prev.messages.map(m => m.seq),
      [1, 2, 3, 4, 5]
    );
    await store.execute('me', {
      action: 'markUnread',
      expectedManualUnreadRevision: 0,
      key,
      generation: 1,
      operationId: 'later'
    });
    await messages.execute({ uid: 'me' }, { ...scope, action: 'read', lastReadSeq: 50 });
    const row = await get();
    assert.equal(row.manualUnread, true);
    assert.equal(row.readThrough, 50);
    assert.equal(row.unreadCount, 5);
  }
);
test(
  'authoritative task waiting/approval outranks success, survives reading, and expires after its deadline',
  options,
  async () => {
    await seed(2);
    const botId = 'shared_bot1',
      taskId = 'pending_01',
      waitId = 'wait_0001',
      maintainer = { uid: 'peer', generation: 1 };
    await db.doc(thread).update({ participants: ['user:me', 'user:peer', 'shared_bot:' + botId] });
    await db.doc(team + '/sharedBots/' + botId).set({
      identity: {
        schemaVersion: 1,
        sharedBotId: botId,
        teamId: tid,
        maintainer,
        revision: 1,
        state: 'published',
        usePolicy: { mode: 'all' },
        activeDeploymentId: 'deploy_01'
      },
      grants: []
    });
    const task = {
      requester: { uid: 'me', generation: 1 },
      maintainer,
      sharedBotId: botId,
      taskId,
      conversationId: cid,
      messageSeq: 1,
      messageId: 'message_0001',
      changeId: 'change_0001',
      botRevision: 1,
      state: 'waiting',
      currentWaitId: waitId,
      currentWaitKind: 'tool_approval',
      deadline: now + 30000,
      createdAt: now
    };
    await db.doc(team + '/tasks/' + taskId).set(task);
    await db
      .doc(team + '/waits/' + waitId)
      .set({ state: 'pending', kind: 'tool_approval', messageId: 'message_0002', createdAt: now });
    const jobs = [],
      runner = new InboxJobs(store, null, async (payload, id, delay) => jobs.push({ payload, id, delay }));
    const job = { type: 'task', uid: 'me', ref: { ...ref, generation: 1 }, taskId };
    await runner.run(job);
    await runner.run(job);
    assert.ok(jobs.some(j => j.delay === 30));
    assert.equal((await get()).pendingActionCount, 1);
    assert.equal((await get()).state, 'waiting_for_approval');
    assert.ok(
      (await candidates()).some(
        n => n.kind === 'approval' && n.deliverable && n.deliverAfter === now + 6000
      )
    );
    await store.execute('me', { ...read(2), observedPendingActionRevision: (await get()).pendingActionRevision });
    assert.equal((await get()).pendingActionCount, 1);
    assert.equal(
      (await inspected()).find(n => n.kind === 'approval').deliverable,
      false
    );
    now += 30001;
    await runner.run(job);
    assert.equal((await get()).pendingActionCount, 0);

    // The initiating message was already read. Terminal failure has its own notification identity.
    const taskRef = db.doc(team + '/tasks/' + taskId);
    await taskRef.update({ state: 'failed', epoch: 1, finishedAt: now });
    await runner.run(job);
    await runner.run(job);
    const first = (await candidates()).filter(n => n.kind === 'failure');
    assert.equal(first.length, 1);
    assert.equal(first[0].through, 1);
    assert.equal(first[0].deliverable, true);
    await taskRef.update({ state: 'running', epoch: 2 });
    assert.equal((await inspected()).find(n => n.id === first[0].id).deliverable, false);
    now += 1;
    await taskRef.update({ state: 'failed', finishedAt: now });
    await runner.run(job);
    const second = (await candidates()).filter(n => n.kind === 'failure');
    assert.equal(second.length, 1);
    assert.notEqual(second[0].id, first[0].id);
    await store.execute('me', { action: 'notificationSeen', ids: [second[0].id] });
    assert.equal((await inspected()).find(n => n.id === second[0].id).deliverable, false);
  }
);
test(
  'bounded 200-member local fanout updates rows and badge shards with no self or duplicate increment',
  options,
  async t => {
    const users = Array.from({ length: 200 }, (_, i) =>
      i === 0 ? 'peer' : 'recipient_' + String(i).padStart(3, '0')
    );
    const b = db.batch();
    for (const uid of users) b.set(db.doc(team + '/members/' + uid), { generation: 1, joinedAt: new Date(0) });
    b.update(db.doc(thread), { kind: 'group', memberUids: users, participants: users.map(uid => 'user:' + uid) });
    await b.commit();
    await seed(1, false);
    let cost;
    store.observe = data => {
      cost = data;
    };
    const completed = [],
      started = performance.now(),
      fold = store.fold.bind(store);
    store.fold = async (...args) => {
      const more = await fold(...args);
      completed.push(performance.now() - started);
      return more;
    };
    assert.equal(await store.fanout(ref), false);
    assert.equal(cost.normalizedEventWrites, 1);
    assert.equal(cost.recipientCount, 200);
    assert.equal(cost.rowWrites, 200);
    assert.equal(cost.signalWrites, 200);
    assert.equal(cost.badgeWrites, 199);
    assert.equal(cost.recountQueries, 0);
    assert.ok(cost.logicalCanonicalReads >= 800);
    t.diagnostic(JSON.stringify(cost));
    const sorted = completed.sort((a, b) => a - b);
    t.diagnostic(
      'Cold local fold after source commit, 200 recipients, excluding queue delay: p50=' +
        Math.round(sorted[99]) +
        'ms p95=' +
        Math.round(sorted[189]) +
        'ms max=' +
        Math.round(sorted[199]) +
        'ms'
    );
    assert.equal(completed.length, 200);
    const rows = await db.getAll(...users.map(u => db.doc('users/' + u + '/inbox/' + key)));
    assert.equal(rows[0].data().unreadCount, 0);
    assert.ok(rows.slice(1).every(d => d.data().unreadCount === 1));
    const badgeDocs = await db.collectionGroup('inboxBadges').get();
    assert.equal(
      badgeDocs.docs.reduce((sum, d) => sum + d.data().count, 0),
      199
    );
    await fold(users[1], ref);
    assert.equal((await rows[1].ref.get()).data().unreadCount, 1);
  }
);
test(
  'existing inactive conversations are bootstrapped once from per-user membership and changes',
  options,
  async () => {
    await seed(1);
    const jobs = new InboxJobs(store, null, async () => {});
    await jobs.bootstrap('peer');
    await jobs.bootstrap('peer');
    await jobs.run({ type: 'bootstrap', uid: 'peer', jobId: inboxBootstrapID });
    await jobs.run({ type: 'bootstrap', uid: 'peer', jobId: inboxBootstrapID });
    const me = await store.execute('peer', { action: 'list' });
    assert.equal(me.items[0].sourceCursor, 1);
    assert.equal(me.items[0].unreadCount, 0);
    assert.equal((await db.doc('users/peer/inboxJobs/' + inboxBootstrapID).get()).data().state, 'done');
  }
);
test('friend card uses incoming projection count and pair key with consent-gated receipts', options, async () => {
  await db.doc(team).update({ kind: 'pair' });
  await db.doc('users/me/friends/peer').set({ teamId: tid, state: 'friends', displayName: 'Friend', generation: 1 });
  await db.doc('users/peer/friends/me').set({ teamId: tid, state: 'friends', displayName: 'Me', generation: 1 });
  const human = { ...ref, conversationId: 'friend_chat' };
  const humanKey = 'team:' + tid + ':' + human.conversationId;
  const humanThread = team + '/conversations/' + human.conversationId;
  await db.doc(humanThread).set((await db.doc(thread).get()).data());
  await db.doc(thread).update({ kind: 'bot_dm' });
  const card = db.doc('users/me/friends/peer');
  const markUnread = (key, expectedManualUnreadRevision) => store.execute('me', {
    action: 'markUnread', key, generation: 1, expectedManualUnreadRevision, operationId: 'read_later'
  });
  await markUnread(humanKey, 0);
  assert.equal((await card.get()).get('manualUnread'), true, 'a mark before the first fold is mirrored immediately');
  assert.notEqual((await db.doc('users/peer/friends/me').get()).get('manualUnread'), true);
  await seed(2, true, undefined, human);
  const row = (await store.execute('me', { action: 'get', key: humanKey })).item;
  assert.equal(row.peerUid, 'peer');
  assert.equal(row.title, 'Friend');
  assert.equal(row.category, 'friend');
  assert.equal(row.key, humanKey);
  assert.equal(row.conversationKind, 'dm', 'rows say what kind of conversation they are');
  await seed(3);
  assert.equal((await get()).unreadCount, 3, 'the Bot DM has its own Inbox count');
  assert.equal((await db.doc('users/me/friends/peer').get()).data().unreadCount, 2);
  const beforeBot = (await card.get()).updateTime;
  await markUnread(key, 0);
  await store.execute('me', read(3, 1));
  assert.ok((await card.get()).updateTime.isEqual(beforeBot), 'marking or clearing a Bot DM does not write the friend card');
  await store.fold('peer', human);
  assert.equal((await db.doc('users/peer/friends/me').get()).data().unreadCount, 0);
  assert.equal((await db.doc(humanThread + '/reads/peer').get()).exists, false);
  await store.execute('me', { ...read(1), key: humanKey });
  assert.equal((await card.get()).get('unreadCount'), 1);
  assert.equal((await card.get()).get('manualUnread'), true, 'a read with an older manual revision keeps the reminder');
  await store.execute('me', { ...read(1, 1), key: humanKey });
  const cleared = await card.get();
  assert.equal(cleared.get('manualUnread'), false, 'the same observed revision clears it without moving the cursor');
  await markUnread(humanKey, 0);
  assert.ok((await card.get()).updateTime.isEqual(cleared.updateTime), 'a stale mark leaves the cleared card alone');
});
test(
  'a delayed replay of a prior true read cannot cancel a newer same-cursor Assistant approval',
  options,
  async () => {
    const sourceId = 'writer',
      sourceSecret = 'p'.repeat(40),
      conversationId = 'session',
      k = 'assistant:writer:session';
    await store.execute('me', { action: 'assistantSource', sourceId, sourceSecret, enabled: true });
    const p = {
      action: 'assistantPublish',
      sourceId,
      sourceSecret,
      conversationId,
      generation: 1,
      baseline: 1,
      sourceCursor: 1,
      sourceRevision: 1,
      lastActivityAt: now,
      state: 'idle',
      pendingActionCount: 0,
      previewKind: null
    };
    await store.execute('me', p);
    const first = { ...read(1), key: k, operationId: 'actual-first' };
    await store.execute('me', first);
    await store.execute('me', { ...p, sourceRevision: 2, state: 'waiting_for_approval', pendingActionCount: 1,
      pendingActions: [{ id: 'a'.repeat(64), kind: 'approval' }] });
    await store.execute('me', first);
    assert.equal((await inspected())[0].deliverable, true);
    await store.execute('me', { ...first, operationId: 'actual-next', observedPendingActionRevision: 1 });
    assert.equal((await inspected())[0].deliverable, false);
    now += 500;
    await store.execute('me', { ...p, sourceRevision: 3, state: 'waiting_for_approval', pendingActionCount: 1,
      pendingActions: [{ id: 'b'.repeat(64), kind: 'approval' }] });
    const replacement = await inspected();
    assert.equal(replacement.length, 2);
    assert.equal(replacement.find(item => item.result === 'pending').deliverable, true);
  }
);
test('a new Hosted Service entitlement counts activity from enteredAt', options, async () => {
  const service = 'services/membership_test';
  const ref = { kind: 'service', sourceId: 'membership_test', conversationId: cid };
  const key = 'service:membership_test:' + cid;
  await db.doc(service).set({ kind: 'service', state: 'active', name: 'Service', audience: { mode: 'users', uids: ['me'] } });
  await db.doc(service + '/members/me').set({ role: 'member', generation: 2, enteredAt: now - 5000 });
  await db.doc(service + '/conversations/' + cid).set({
    title: 'Session', memberUids: ['me', 'peer'], lastSeq: 0, lastChangeSeq: 0,
  });
  await seed(2, true, index => ({ createdAt: new Date(now - (index === 1 ? 10000 : 1000)) }), ref);
  const get = async () => (await store.execute('me', { action: 'get', key })).item;
  assert.equal((await get()).readThrough, 1);
  assert.equal((await get()).unreadCount, 1);
  await db.doc('users/me/inbox/' + key).update({ unreadCount: 2, countProjectionVersion: FieldValue.delete() });
  await store.fold('me', ref);
  assert.equal((await get()).unreadCount, 1);
});

test('service inbox checks live service audience and entitlement generation even before purge', options, async () => {
  const sid = 's_service1',
    kind = 'service',
    k = 'service:' + sid + ':' + cid;
  await db
    .doc('services/' + sid)
    .set({ kind: 'service', state: 'active', name: 'Test service', audience: { mode: 'users', uids: ['me'] } });
  await db.doc('services/' + sid + '/members/me').set({ role: 'member', generation: 1 });
  await db
    .doc('services/' + sid + '/conversations/' + cid)
    .set({ memberUids: ['me'], lastSeq: 0, lastChangeSeq: 0, title: 'Service session' });
  await store.fold('me', { kind, sourceId: sid, conversationId: cid });
  assert.equal((await store.execute('me', { action: 'get', key: k })).item.category, 'service');
  await db.doc('services/' + sid).update({ audience: { mode: 'users', uids: [] } });
  assert.equal((await store.execute('me', { action: 'list', category: 'service' })).items.length, 0);
  await assert.rejects(store.execute('me', { action: 'get', key: k }), { code: 'SOURCE_ACCESS_REQUIRED' });
  await store.reconcileOwner('me', 'service', sid);
  assert.equal((await db.doc('users/me/inbox/' + k).get()).exists, false);
});
test(
  'pending alerts use action time on first turn and causal action version on old cursors or reopen',
  options,
  async () => {
    const sourceId = 'source',
      sourceSecret = 'h'.repeat(40),
      k = 'assistant:source:first';
    await store.execute('me', {
      action: 'assistantSource',
      sourceId,
      sourceSecret,
      enabled: true,
      consentRevision: 1
    });
    const start = {
      action: 'assistantPublish',
      sourceId,
      sourceSecret,
      conversationId: 'first',
      generation: 1,
      baseline: 0,
      sourceCursor: 0,
      sourceRevision: 1,
      lastActivityAt: 0,
      state: 'waiting_for_input',
      pendingActionCount: 1,
      pendingActions: [{ id: 'a'.repeat(64), kind: 'input' }],
      previewKind: null,
      pendingActionAt: now,
      pendingActionRevision: 1
    };
    await store.execute('me', start);
    const history = () => inspected();
    const first = (await history())[0];
    assert.ok(first.deliverable);
    assert.equal(first.deliverAfter, now + 6000);
    assert.equal((await store.execute('me', { action: 'get', key: k })).item.lastActivityAt, 0);
    now += 100;
    await store.execute('me', {
      ...start,
      sourceRevision: 2,
      state: 'idle',
      pendingActionCount: 0,
      pendingActions: [],
      pendingActionAt: now,
      pendingActionRevision: 2,
      sourceCursor: 10
    });
    await store.execute('me', {
      ...read(10),
      key: k,
      operationId: 'frozen-before-open',
      observedPendingActionRevision: 2
    });
    now += 100;
    await store.execute('me', {
      ...start,
      sourceRevision: 3,
      sourceCursor: 10,
      pendingActionAt: now,
      pendingActions: [{ id: 'b'.repeat(64), kind: 'input' }],
      pendingActionRevision: 3
    });
    const active = (await history()).find(n => n.kind === 'input' && n.id !== first.id);
    assert.ok(active.deliverable);
    assert.equal((await history()).find(n => n.id === first.id).deliverable, false);
    await store.execute('me', { ...read(1), key: k, operationId: 'tablet-late', observedPendingActionRevision: 3 });
    await store.execute('me', {
      ...read(10),
      key: k,
      operationId: 'before-open-same-cursor',
      observedPendingActionRevision: 2
    });
    await store.execute('me', { ...read(10), key: k, operationId: 'version-unknown' });
    assert.equal((await history()).find(n => n.id === active.id).deliverable, true);
    await store.execute('me', {
      ...read(10),
      key: k,
      operationId: 'observed-new-input',
      observedPendingActionRevision: 3
    });
    assert.equal((await history()).find(n => n.id === active.id).deliverable, false);
    assert.equal((await store.execute('me', { action: 'get', key: k })).item.pendingActionCount, 1);
  }
);
test(
  'indexed prefix search finds old titles beyond the initial page; versioned disable survives reordered requests',
  options,
  async () => {
    const src = { action: 'assistantSource', sourceId: 'reader', sourceSecret: 'h'.repeat(40) };
    const disabled = await store.execute('me', { ...src, enabled: false, consentRevision: 2 });
    assert.equal(disabled.enabled, false);
    assert.deepEqual(await store.execute('me', { ...src, enabled: true, consentRevision: 1 }), disabled);
    await assert.rejects(store.execute('me', { ...src, enabled: true }), { code: 'CONSENT_REVISION_REQUIRED' });
    await assert.rejects(store.execute('me', { ...src, enabled: true, consentRevision: 2 }), {
      code: 'CONSENT_REVISION_CONFLICT'
    });
    const { generation } = await store.execute('me', { ...src, enabled: true, consentRevision: 3 });
    const p = {
      action: 'assistantPublish',
      sourceId: src.sourceId,
      sourceSecret: src.sourceSecret,
      generation,
      baseline: 1,
      sourceRevision: 1,
      sourceCursor: 1,
      pendingActionCount: 0,
      state: 'idle',
      previewKind: null,
      lastActivityAt: now
    };
    await store.execute('me', { ...p, title: 'Ａlpha🙂', conversationId: 'old', lastActivityAt: 1 });
    for (let i = 0; i < 51; i++) await store.execute('me', { ...p, title: 'Recent ' + i, conversationId: 'new' + i });
    assert.ok(!(await store.execute('me', { action: 'list' })).items.some(i => i.ref.conversationId === 'old'));
    const page = await store.execute('me', { action: 'list', searchPrefix: ' ALPhA ' });
    assert.deepEqual(
      page.items.map(i => i.ref.conversationId),
      ['old']
    );
    const recent = await store.execute('me', { action: 'list', searchPrefix: 'recent' });
    assert.equal(recent.items.length, 50);
    assert.ok(recent.next.titleSort.startsWith('recent'));
    assert.equal(
      (await store.execute('me', { action: 'list', searchPrefix: 'recent', after: recent.next })).items.length,
      1
    );
  }
);
test('other-device notice polling and Cloud Tasks keep the same delay until actual read', options, async () => {
  await store.execute('me', { action: 'presence', deviceId: 'desktop', key, generation: 1, foreground: true });
  await seed(1);
  const list = async deviceId => (await inspected(deviceId))[0];
  const original = await list('phone');
  assert.equal(original.deliverAfter, now + 15000);
  await store.execute('me', { action: 'presence', deviceId: 'desktop', key: null, foreground: false });
  assert.equal((await list('phone')).deliverAfter, original.deliverAfter);
  let sends = 0;
  const delivery = new InboxDelivery({
    db,
    pushStore: { active: async () => [], device: () => ({ get: async () => ({ data: () => null }) }) },
    messaging: { send: async () => sends++ },
    enqueue: async () => {},
    clock: () => now
  });
  now += 5000;
  await store.execute('me', { ...read(1), operationId: 'desktop-actually-read' });
  assert.equal((await list('phone')).deliverable, true);
  await store.execute('me', observed('message_0001'));
  now += 10000;
  assert.equal((await list('phone')).deliverable, false);
  await delivery.deliver({ uid: 'me', id: original.id, deviceId: 'phone', revision: 1 });
  assert.equal(sends, 0);
  const src = { action: 'assistantSource', sourceId: 'solo', sourceSecret: 'x'.repeat(32), enabled: true };
  await store.execute('me', src);
  const pub = {
    action: 'assistantPublish',
    sourceId: 'solo',
    sourceSecret: src.sourceSecret,
    conversationId: 'chat',
    generation: 1,
    sourceRevision: 1,
    baseline: 0,
    sourceCursor: 0,
    pendingActionAt: now,
    pendingActionRevision: 1,
    lastActivityAt: 0,
    state: 'waiting_for_input',
    pendingActionCount: 1,
    pendingActions: [{ id: 'a'.repeat(64), kind: 'input' }],
    previewKind: null
  };
  await store.execute('me', pub);
  const noForeground = await list('phone');
  assert.equal(noForeground.deliverAfter, now + 6000);
});
test('a transient device lookup can retry before dispatch without sending twice', options, async () => {
  await seed(1);
  const notice = (await db.collection('users/me/inboxNotices').get()).docs[0].id;
  let lookups = 0, sent = 0;
  const delivery = new InboxDelivery({
    db, clock: () => now, enqueue: async () => {},
    pushStore: {
      active: async () => [],
      device: () => ({ async get() {
        if (++lookups === 1) throw new Error('transient read');
        return { data: () => ({
          uid: 'me', revision: 1, notificationsEnabled: true, platform: 'ios', fcmInstallationId: 'fixture',
          expiresAt: now + 60_000, appId: 'test.app'
        }) };
      } })
    },
    messaging: { async send() { sent++; } }
  });
  await delivery.onNotice('me', notice);
  const work = { uid: 'me', id: notice, deviceId: 'second', revision: 1 };
  await assert.rejects(delivery.deliver(work), /transient read/);
  await delivery.deliver(work);
  await delivery.deliver(work);
  assert.equal(lookups, 3);
  assert.equal(sent, 1);
});

test('a seen receipt during the delivery lease suppresses the popup and the next push uses the notification count', options, async () => {
  await seed(2);
  const [first, second] = await notices();
  await db.doc('users/me/inboxBadges/0').set({ count: 50 });
  await db.doc('users/me/inboxBadges/1').set({ count: 50 });
  let lookups = 0;
  const sent = [];
  const delivery = new InboxDelivery({
    db, clock: () => now, enqueue: async () => {},
    pushStore: {
      device: () => ({ async get() {
        if (++lookups === 1) await store.execute('me', { action: 'notificationSeen', ids: [first.id] });
        return { data: () => ({
          uid: 'me', revision: 1, notificationsEnabled: true, platform: 'ios', fcmInstallationId: 'fixture',
          expiresAt: now + 60_000, appId: 'test.app'
        }) };
      } })
    },
    messaging: { async send(message) { sent.push(message); } }
  });
  const work = { uid: 'me', deviceId: 'phone', revision: 1 };
  await delivery.deliver({ ...work, id: first.id });
  assert.equal(sent.length, 0);
  assert.equal(await unseen(), 1);
  await delivery.deliver({ ...work, id: second.id });
  assert.deepEqual(sent.map(message => [message.data.notificationId, message.apns.payload.aps.badge]), [[second.id, 1]]);
});

test('Android final dispatch sends without querying notification badge shards', options, async () => {
  await seed(1);
  const notice = (await notices())[0], trace = traceInboxReads(), sent = [];
  const delivery = new InboxDelivery({
    db: trace.database, clock: () => now, enqueue: async () => {},
    pushStore: { device: () => ({ get: async () => ({ data: () => ({
      uid: 'me', platform: 'android', revision: 1, notificationsEnabled: true, fcmInstallationId: 'fixture',
      expiresAt: now + 60_000, appId: 'test.app'
    }) }) }) },
    messaging: { send: async message => sent.push(message) }
  });
  await delivery.deliver({ uid: 'me', id: notice.id, deviceId: 'android', revision: 1 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].apns.payload.aps.badge, undefined);
  const badgeQuery = db.collection('users/me/notificationBadges').select('count');
  assert.ok(!trace.queries.some(ref => !ref.path && ref.isEqual(badgeQuery)));
});

test('revocation cleanup paginates independently of source access checks', options, async () => {
  const queued = [],
    enqueue = async p => queued.push(p),
    paged = new InboxStore(db, () => now, enqueue);
  const active = new Set(), fold = paged.fold.bind(paged);
  let peak = 0;
  paged.fold = async (uid, ref) => {
    const index = shard([ref.kind, ref.sourceId, ref.conversationId].join(':'));
    assert.equal(active.has(index), false, 'each signal shard is written by one worker at a time');
    active.add(index);
    peak = Math.max(peak, active.size);
    try { return await fold(uid, ref); }
    finally { active.delete(index); }
  };
  const p = {
    action: 'assistantSource',
    sourceId: 'purge',
    sourceSecret: 's'.repeat(40),
    enabled: true,
    consentRevision: 1
  };
  const { generation } = await paged.execute('me', p);
  const b = db.batch();
  for (let i = 0; i < 70; i++) {
    const conversationId = 'old' + String(i).padStart(2, '0'),
      ref = { kind: 'assistant', sourceId: 'purge', conversationId, generation };
    const key = 'assistant:purge:' + conversationId;
    b.set(db.doc('users/me/inbox/' + key), {
      key,
      ref,
      title: 'Old',
      category: 'assistant',
      archived: false,
      pinRank: 1,
      lastActivityAt: 1,
      sourceRevision: 1,
      readThrough: 0,
      sourceCursor: 0
    });
  }
  await b.commit();
  await paged.execute('me', { ...p, enabled: false, consentRevision: 2 });
  assert.ok(queued.some(j => j.type === 'reconcile' && j.after));
  assert.equal((await paged.execute('me', { action: 'list' })).items.length, 0);
  const runner = new InboxJobs(paged, null, enqueue);
  while (queued.length) await runner.run(queued.shift());
  assert.equal((await db.collection('users/me/inbox').get()).size, 0);
  assert.ok(peak > 1 && peak <= 6);
});
test('Private chat batches skip pages of unrelated unread rows and exclude friend Bot chats', options, async () => {
  const privateChat = await seedPrivateChat(1);
  const inbox = db.collection('users/me/inbox');
  const batch = db.batch();
  batch.update(inbox.doc(privateChat.key), { conversationKind: FieldValue.delete() });
  for (let i = 0; i < 101; i++) {
    batch.set(inbox.doc('a' + i), { category: 'team', isUnread: true });
  }
  batch.set(inbox.doc('bot'), { category: 'friend', isUnread: true,
    ref: { kind: 'team', conversationId: 'other_chat' }, conversationKind: 'bot_dm' });
  await batch.commit();
  const start = { action: 'markAllReadSnapshot', category: 'messages', operationId: 'private-snapshot', requestedAt: now };
  await store.execute('me', start);
  const queue = [];
  await new InboxJobs(store, null, async task => queue.push(task)).run({ type: 'readBatch', uid: 'me', id: start.operationId });
  assert.deepEqual(queue, []);
  assert.equal((await privateChat.get()).unreadCount, 0);
  assert.equal((await inbox.where('isUnread', '==', true).get()).size, 102);
  const status = await store.execute('me', { action: 'readBatchStatus', jobId: start.operationId });
  assert.deepEqual([status.state, status.processed], ['complete', 1]);
});

test('Private chat search and mark-all-read preserve Team and Project unread state', options, async () => {
  await seed(1);
  const privateChat = await seedPrivateChat();
  const src = { sourceId: 'project-device', sourceSecret: 'p'.repeat(40) };
  const { generation } = await store.execute('me', { action: 'assistantSource', ...src, enabled: true });
  await store.execute('me', {
    action: 'assistantPublish', ...src, generation, conversationId: 'project-chat', title: 'Chat project',
    baseline: 0, sourceRevision: 1, sourceCursor: 1, lastActivityAt: now,
    previewKind: 'reply', pendingActionCount: 0, state: 'completed'
  });
  const messages = await store.execute('me', { action: 'list', category: 'messages', searchPrefix: 'peer' });
  assert.deepEqual(messages.items.map(row => row.key), [privateChat.key]);
  const projects = await store.execute('me', { action: 'list', category: 'assistant' });
  assert.deepEqual(projects.items.map(row => row.key), ['assistant:project-device:project-chat']);
  const start = { action: 'markAllReadSnapshot', category: 'messages', operationId: 'message-batch', requestedAt: now };
  await store.execute('me', start);
  await new InboxJobs(store, null, async () => {}).run({ type: 'readBatch', uid: 'me', id: start.operationId });
  const remaining = await store.execute('me', { action: 'list', filter: 'unread' });
  assert.deepEqual(remaining.items.map(row => row.key).sort(), ['assistant:project-device:project-chat', key].sort());
  assert.equal((await privateChat.get()).unreadCount, 0);
});

test(
  'global batch freezes every unread row at one server snapshot and preserves new/unseen marks',
  options,
  async () => {
    const src = { sourceId: 'batch', sourceSecret: 's'.repeat(40) };
    await store.execute('me', { action: 'assistantSource', ...src, enabled: true });
    const base = {
      action: 'assistantPublish',
      ...src,
      generation: 1,
      baseline: 0,
      sourceRevision: 1,
      sourceCursor: 1,
      lastActivityAt: now,
      previewKind: 'reply',
      pendingActionCount: 0,
      state: 'completed'
    };
    for (let i = 0; i < 55; i++)
      await store.execute('me', { ...base, conversationId: 'item' + String(i).padStart(2, '0') });
    const start = { action: 'markAllReadSnapshot', operationId: 'frozen-online', requestedAt: now };
    assert.equal((await store.execute('me', start)).state, 'queued');
    await store.execute('me', { ...base, conversationId: 'newborn' });
    await store.execute('me', { ...base, conversationId: 'item53', sourceRevision: 2, sourceCursor: 4 });
    await store.execute('me', {
      action: 'markUnread',
      key: 'assistant:batch:item54',
      generation: 1,
      expectedManualUnreadRevision: 0,
      operationId: 'later'
    });
    const jobs = [],
      runner = new InboxJobs(store, null, async j => jobs.push(j));
    await runner.run({ type: 'readBatch', uid: 'me', id: start.operationId });
    while (jobs.length) await runner.run(jobs.shift());
    const done = await store.execute('me', { action: 'readBatchStatus', jobId: start.operationId });
    assert.equal(done.state, 'complete');
    assert.equal(done.processed, 55);
    const remaining = (await store.execute('me', { action: 'list', filter: 'unread' })).items;
    assert.deepEqual(remaining.map(r => [r.ref.conversationId, r.unreadCount, r.manualUnread]).sort(), [
      ['item53', 3, false],
      ['item54', 0, true],
      ['newborn', 1, false]
    ]);
    assert.deepEqual(await store.execute('me', start), done);
  }
);
test(
  'per-session opt-out fences stale publications and permits explicit same-revision restore; first failure alerts without a result',
  options,
  async () => {
    const src = { sourceId: 'privacy', sourceSecret: 's'.repeat(40) };
    await store.execute('me', { action: 'assistantSource', ...src, enabled: true });
    const p = {
      action: 'assistantPublish',
      ...src,
      generation: 1,
      conversationId: 'private',
      baseline: 0,
      sourceRevision: 1,
      sourceCursor: 0,
      lastActivityAt: 0,
      failureAt: now,
      failureRevision: 1,
      previewKind: 'failure',
      pendingActionCount: 0,
      state: 'failed',
      conversationConsentRevision: 1
    };
    await store.execute('me', p);
    const k = 'assistant:privacy:private';
    assert.equal((await store.execute('me', { action: 'get', key: k })).item.unreadCount, 0);
    assert.ok(
      (await candidates()).some(
        n => n.kind === 'failure' && n.deliverable && n.lastActivityAt === now
      )
    );
    await store.execute('me', { ...read(0), key: k, operationId: 'older-failure', observedFailureRevision: 0 });
    assert.equal((await inspected())[0].deliverable, true);
    await store.execute('me', { ...read(0), key: k, operationId: 'observed-failure', observedFailureRevision: 1 });
    assert.equal((await inspected())[0].deliverable, false);
    assert.equal((await store.execute('me', { action: 'get', key: k })).item.state, 'failed');
    const remove = {
      action: 'assistantRemove',
      ...src,
      generation: 1,
      conversationId: p.conversationId,
      sourceRevision: 1,
      conversationConsentRevision: 2
    };
    await store.execute('me', remove);
    await assert.rejects(store.execute('me', p), { code: 'STALE_CONVERSATION_CONSENT' });
    await store.execute('me', { ...p, conversationConsentRevision: 3 });
    await assert.rejects(store.execute('me', remove), { code: 'STALE_CONVERSATION_CONSENT' });
    await store.execute('me', {
      ...p,
      sourceRevision: 2,
      state: 'idle',
      failureRevision: 2,
      conversationConsentRevision: 3
    });
    assert.deepEqual(await candidates(), []);
  }
);
test(
  'capped counts share one metadata-only source index and old preferences/manual/read retries are bounded',
  options,
  async () => {
    await seed(130);
    await store.fold('peer', ref);
    assert.equal((await db.collection(thread + '/inboxCountEvents').get()).size, 130);
    assert.equal((await db.collectionGroup('occurrences').get()).size, 0);
    const op = { action: 'markUnread', key, generation: 1, operationId: 'old', expectedManualUnreadRevision: 0 };
    await store.execute('me', op);
    await store.execute('me', read(10, 1));
    await store.execute('me', op);
    for (let n = 11; n <= 17; n++) await store.execute('me', { ...read(n, 2), operationId: 'read_' + n });
    assert.equal((await db.collection('users/me/inboxOperations').get()).size, 0);
    assert.equal((await get()).manualUnread, false);
    await store.execute('me', {
      action: 'preferences',
      key,
      generation: 1,
      expectedPreferencesRevision: 0,
      patch: { archived: true }
    });
    await assert.rejects(
      store.execute('me', {
        action: 'preferences',
        key,
        generation: 1,
        expectedPreferencesRevision: 0,
        patch: { archived: false }
      }),
      { code: 'PREFERENCE_REVISION_CONFLICT' }
    );
    assert.equal((await get()).archived, true);
  }
);
test(
  'sparse shared counts stay exact through recalls at the cap, own messages, bounded mentions and legacy reads',
  options,
  async () => {
    await seed(130, true, i => ({
      ...(i >= 125 ? { mentions: ['user:me'] } : {}),
      ...(i === 129 ? { kind: 'visualization' } : {}),
      ...(i === 128 ? { author: { uid: 'me', kind: 'user' } } : {})
    }));
    assert.equal((await get()).unreadCount, 100);
    assert.equal((await get()).mentionCount, 5);
    const b = db.batch(),
      target = 'message_0130',
      change = 'recall_last';
    b.update(db.doc(thread + '/messages/' + target), { recalled: true, text: '', changeSeq: 131, changeId: change });
    b.set(db.doc(thread + '/changes/' + change), {
      operation: 'recall',
      seq: 131,
      messageId: target,
      actorUid: 'peer',
      generation: 1
    });
    b.update(db.doc(thread), { lastChangeSeq: 131, lastMessage: { at: new Date(now), preview: '' } });
    await b.commit();
    await store.fold('me', ref);
    assert.equal((await get()).unreadCount, 100);
    assert.equal((await get()).mentionCount, 4);
    await store.execute('me', read(33));
    assert.equal((await get()).unreadCount, 95);
    await store.execute('me', read(125));
    assert.equal((await get()).unreadCount, 3);
    assert.equal((await get()).mentionCount, 3);
    assert.equal((await db.collection(thread + '/inboxCountEvents').get()).size, 129);
    assert.deepEqual(Object.keys((await db.doc(thread + '/inboxCountEvents/message_0129').get()).data()).sort(), [
      'actor',
      'at',
      'mentions',
      'seq'
    ]);
  }
);
test(
  'notice click reauthorizes exact source and target; disabled session hides history across explicit restore',
  options,
  async () => {
    await seed(1);
    const teamEvent = (await store.execute('me', { action: 'notices' })).items[0];
    assert.equal((await store.execute('me', { action: 'notice', id: teamEvent.id })).item.messageId, 'message_0001');
    await db.doc(thread + '/messages/message_0001').update({ recalled: true, text: '' });
    await assert.rejects(store.execute('me', { action: 'notice', id: teamEvent.id }), { code: 'NOTICE_MISSING' });
    const src = { sourceId: 'history', sourceSecret: 'x'.repeat(40) };
    await store.execute('me', { action: 'assistantSource', ...src, enabled: true });
    const p = {
      action: 'assistantPublish',
      ...src,
      generation: 1,
      conversationId: 'row',
      baseline: 0,
      sourceCursor: 1,
      sourceRevision: 1,
      lastActivityAt: now,
      conversationConsentRevision: 1,
      pendingActionCount: 0,
      previewKind: 'reply',
      state: 'completed'
    };
    await store.execute('me', p);
    const earlier = (await store.execute('me', { action: 'notices' })).items.find(n =>
      n.key.startsWith('assistant:')
    );
    await store.execute('me', {
      action: 'assistantRemove',
      ...src,
      generation: 1,
      conversationId: 'row',
      sourceRevision: 1,
      conversationConsentRevision: 2
    });
    await assert.rejects(store.execute('me', { action: 'notice', id: earlier.id }), { code: 'NOTICE_MISSING' });
    await store.execute('me', { ...p, conversationConsentRevision: 3 });
    await assert.rejects(store.execute('me', { action: 'notice', id: earlier.id }), { code: 'NOTICE_MISSING' });
    assert.ok(!(await store.execute('me', { action: 'notices' })).items.some(n => n.key === earlier.key));
  }
);
test(
  'notice retention preserves history below the cap and enforces expiry at read time',
  options,
  async () => {
    await seed(1);
    const account = db.doc('users/me'),
      rows = account.collection('inboxNotices');
    const fresh = (await rows.get()).docs[0];
    const old = 'f'.repeat(64);
    await rows.doc(old).set({ ...fresh.data(), id: old, seenAt: now, lastActivityAt: now - 1 });
    const delivery = new InboxDelivery({
      db,
      pushStore: { active: async () => [] },
      messaging: {},
      enqueue: async () => {},
      clock: () => now
    });
    await delivery.onNotice('me', fresh.id);
    await delivery.onNotice('me', fresh.id);
    await delivery.retain('me');
    await delivery.retain('me');
    assert.equal((await rows.doc(old).get()).exists, true);
    now += 31 * 86400000;
    assert.equal((await store.execute('me', { action: 'notices' })).items.length, 0);
    await assert.rejects(store.execute('me', { action: 'notice', id: fresh.id }), { code: 'NOTICE_MISSING' });
    await notificationExpiry(db, now);
    assert.equal(await unseen(), 0);
  }
);

test('pending and history expiry advance badges once even when a seen write races them', options, async () => {
  await seed(1);
  const event = (await db.collection('users/me/inboxNotices').get()).docs[0];
  await event.ref.update({ result: 'pending', actionUntil: now - 1, retainUntil: new Date(now + 1) });
  assert.equal(await unseen(), 1);
  const [page] = await Promise.all([
    expirePendingNotifications(db, now),
    store.execute('me', { action: 'notificationSeen', ids: [event.id] })
  ]);
  assert.deepEqual(page, { scanned: 1, processed: 1, oldestAt: now - 1 });
  assert.equal((await event.ref.get()).data().result, 'unavailable');
  assert.equal(await unseen(), 0);
  assert.deepEqual(await expirePendingNotifications(db, now), { scanned: 0, processed: 0, oldestAt: null });
  assert.deepEqual(await notificationExpiry(db, now + 1), { scanned: 1, processed: 1, oldestAt: now + 1 });
  assert.equal((await event.ref.get()).exists, false);
  assert.equal((await db.doc('users/me/notificationBadges/' + shard(key)).get()).data().count, 0);
});

test('burst retention caps live history by activity and exact ID, subtracting unseen evictions', options, async t => {
  await seed(41);
  const account = db.doc('users/me'), rows = account.collection('inboxNotices');
  const fresh = (await rows.get()).docs;
  const oldIds = Array.from({ length: 1000 }, (_, i) => (1000 - i).toString(16).padStart(64, '0'));
  for (let offset = 0; offset < oldIds.length; offset += 250) {
    const batch = db.batch();
    for (const [i, id] of oldIds.slice(offset, offset + 250).entries()) {
      batch.set(rows.doc(id), { ...fresh[0].data(), id, lastActivityAt: offset + i < 42 ? now - 1 : now + 1 });
    }
    await batch.commit();
  }
  const expired = rows.doc('z'.repeat(64));
  await expired.set({ ...fresh[0].data(), id: expired.id, lastActivityAt: now - 10, retainUntil: new Date(now - 1) });
  await account.collection('notificationBadges').doc(shard(key)).update({ count: FieldValue.increment(1001) });
  let attempts = 0, transactions = 0;
  const measured = {
    collection: path => db.collection(path),
    runTransaction: (work, options) => {
      transactions++;
      return db.runTransaction(tx => { attempts++; return work(tx); }, options);
    }
  };
  const jobs = [], delivery = new InboxDelivery({ db: measured, clock: () => now,
    pushStore: { active: async () => [] }, enqueue: async (job, id) => jobs.push({ job, id }) });
  await Promise.all(fresh.slice(0, 4).map(doc => delivery.onNotice('me', doc.id)));
  assert.equal(new Set(jobs.map(entry => entry.id)).size, 1);
  assert.ok(jobs.every(entry => entry.job.type === 'notificationRetention'));
  // Concurrent and repeated workers must remove only the exact live overflow.
  attempts = 0;
  transactions = 0;
  await Promise.all([delivery.retain('me'), delivery.retain('me')]);
  await delivery.retain('me');
  t.diagnostic('41 live evictions, transaction retries: ' + (attempts - transactions));
  const survivors = await db.getAll(...oldIds.slice(0, 42).map(id => rows.doc(id)));
  assert.equal(survivors[0].exists, true, 'highest ID survives the same-time tie');
  assert.ok(survivors.slice(1).every(doc => !doc.exists));
  assert.equal((await expired.get()).exists, false);
  assert.equal((await rows.count().get()).data().count, 1000);
  assert.equal(await unseen(), 1000);
  assert.ok(jobs.some(entry => !entry.id), 'page budget enqueues continuation');
});

test(
  'privacy transitions preserve personal state and fence a frozen batch and delayed preferences',
  options,
  async () => {
    const src = { sourceId: 'privacy-source', sourceSecret: 'z'.repeat(40) },
      key = 'assistant:privacy-source:session';
    await store.execute('me', { action: 'assistantSource', ...src, enabled: true });
    const base = {
      action: 'assistantPublish',
      ...src,
      conversationId: 'session',
      generation: 1,
      baseline: 0,
      sourceCursor: 3,
      sourceRevision: 1,
      lastActivityAt: now,
      state: 'completed',
      pendingActionCount: 0,
      previewKind: 'reply',
      title: 'Private session',
      conversationConsentRevision: 1
    };
    const row = async () => (await store.execute('me', { action: 'get', key })).item;
    await store.execute('me', base);
    await store.execute('me', {
      action: 'markUnread',
      key,
      generation: 1,
      expectedManualUnreadRevision: 0,
      operationId: 'first'
    });
    assert.equal((await row()).manualUnreadRevision, 1);
    const batch = { action: 'markAllReadSnapshot', operationId: 'frozen-before-removal', requestedAt: now };
    await store.execute('me', batch);
    const remove = {
      action: 'assistantRemove',
      ...src,
      conversationId: 'session',
      generation: 1,
      sourceRevision: 1,
      conversationConsentRevision: 2
    };
    await store.execute('me', remove);
    const watermark = db.doc('users/me/inboxSources/privacy-source/checkpoints/session');
    const first = (await watermark.get()).data();
    assert.equal(JSON.stringify(first).includes('Private session'), false);
    await store.execute('me', remove);
    assert.deepEqual((await watermark.get()).data().personal, first.personal);
    await store.execute('me', { ...base, conversationConsentRevision: 3 });
    const restored = await row();
    assert.equal(restored.manualUnread, true);
    assert.ok(restored.manualUnreadRevision > 1);
    assert.ok(restored.preferencesRevision > 0);
    await assert.rejects(
      store.execute('me', {
        action: 'preferences',
        key,
        generation: 1,
        expectedPreferencesRevision: 0,
        patch: { archived: true }
      }),
      { code: 'PREFERENCE_REVISION_CONFLICT' }
    );
    await store.execute('me', {
      action: 'markUnread',
      key,
      generation: 1,
      expectedManualUnreadRevision: restored.manualUnreadRevision,
      operationId: 'fresh'
    });
    const fresh = await row();
    await new InboxJobs(store, null, async () => {}).run({ type: 'readBatch', uid: 'me', id: batch.operationId });
    assert.equal((await store.execute('me', { action: 'readBatchStatus', jobId: batch.operationId })).processed, 1);
    assert.deepEqual(await row(), fresh);
    const prefs = { pinOrder: 7, archived: true, notificationMode: 'none' };
    await store.execute('me', {
      action: 'preferences',
      key,
      generation: 1,
      expectedPreferencesRevision: fresh.preferencesRevision,
      patch: prefs
    });
    const customized = await row();
    await store.execute('me', { ...remove, conversationConsentRevision: 4 });
    await store.execute('me', { ...base, conversationConsentRevision: 5 });
    const final = await row();
    for (const [name, value] of Object.entries(prefs)) assert.equal(final[name], value);
    assert.ok(final.preferencesRevision > customized.preferencesRevision);
    assert.ok(final.manualUnreadRevision > customized.manualUnreadRevision);
    await assert.rejects(
      store.execute('me', {
        action: 'preferences',
        key,
        generation: 1,
        expectedPreferencesRevision: customized.preferencesRevision,
        patch: { notificationMode: 'all' }
      }),
      { code: 'PREFERENCE_REVISION_CONFLICT' }
    );
    await store.execute('me', { ...base, conversationConsentRevision: 7 });
    await assert.rejects(store.execute('me', { ...remove, conversationConsentRevision: 6 }), {
      code: 'STALE_CONVERSATION_CONSENT'
    });
    assert.ok((await row()).preferencesRevision > final.preferencesRevision);
  }
);
test('archived muted rows remain discoverable via unread and attention without unarchiving', options, async () => {
  const src = { sourceId: 'archive-source', sourceSecret: 'z'.repeat(40) },
    key = 'assistant:archive-source:row';
  await store.execute('me', { action: 'assistantSource', ...src, enabled: true });
  await store.execute('me', {
    action: 'assistantPublish',
    ...src,
    conversationId: 'row',
    generation: 1,
    baseline: 0,
    sourceCursor: 2,
    sourceRevision: 1,
    lastActivityAt: now,
    state: 'waiting_for_input',
    pendingActionCount: 1,
    pendingActionRevision: 1,
    pendingActionAt: now,
    previewKind: 'reply',
    title: 'Archived chat'
  });
  await store.execute('me', {
    action: 'preferences',
    key,
    generation: 1,
    expectedPreferencesRevision: 0,
    patch: { archived: true, notificationMode: 'none' }
  });
  const listing = async p => (await store.execute('me', { action: 'list', ...p })).items;
  assert.deepEqual(await listing({ filter: 'all' }), []);
  assert.deepEqual(await listing({ filter: 'all', archived: false }), []);
  assert.equal((await listing({ filter: 'all', archived: true }))[0].key, key);
  for (const filter of ['unread', 'attention']) {
    for (const archive of [{}, { archived: false }, { archived: true }]) {
      const matches = await listing({ filter, category: 'assistant', ...archive });
      assert.equal(matches[0].key, key);
      assert.equal(matches[0].archived, true);
    }
    assert.equal((await listing({ filter, category: 'assistant', searchPrefix: 'archived' }))[0].key, key);
  }
  await store.execute('me', {
    action: 'markAllReadSnapshot',
    filter: 'unread',
    archived: false,
    operationId: 'archived-filter-click',
    requestedAt: now
  });
  await new InboxJobs(store, null, async () => {}).run({ type: 'readBatch', uid: 'me', id: 'archived-filter-click' });
  assert.deepEqual(await listing({ filter: 'unread' }), []);
  const row = (await listing({ filter: 'attention' }))[0];
  assert.equal(row.key, key);
  assert.equal(row.archived, true);
  assert.equal(row.notificationMode, 'none');
  assert.equal(row.pendingActionCount, 1);
});

// Emulator-only proof for accounts containing one Assistant session and only input notices.
// Existing writers atomically touch a notificationBadges shard on each notice mutation.
// Capture every shard's update time (including newly created shards), never just the count.
test('opt-in single Assistant session projection agrees with exact counts and fences mutations', {
  ...options, skip: options.skip || process.env.INBOX_PROJECTION_PROBE !== '1',
}, async () => {
  const { runNotificationTransaction, prepareNotifications, isNotification } = await import('../src/notifications.mjs');
  const account = db.doc('users/me'), notices = account.collection('inboxNotices');
  const projection = account.collection('probeSessionSummaries').doc('assistant:capacity:room');
  const source = { sourceId: 'capacity', sourceSecret: 'z'.repeat(40) };
  const session = projection.id;
  await store.execute('me', { action: 'assistantSource', ...source, enabled: true });
  await store.execute('me', { action: 'assistantPublish', ...source, conversationId: 'room', generation: 1,
    baseline: 0, sourceCursor: 0, previewKind: null, state: 'waiting_for_input', sourceRevision: 1,
    pendingActionRevision: 1, pendingActionCount: 1, pendingActions: [{ id: 'd'.repeat(64), kind: 'input' }],
    pendingActionAt: now, lastActivityAt: now });
  const seed = (await notices.limit(1).get()).docs[0].data();
  const supports = v => isNotification(v) && v.key === session && v.kind === 'input';
  const witness = v => supports(v) && v.seenAt === null && v.result === 'pending' && v.lastActivityAt !== undefined;
  function costs() {
    return { candidate: 0, acl: 0, summary: 0, shard: 0, candidateWrites: 0, aclWrites: 0,
      summaryWrites: 0, shardWrites: 0, readCalls: 0, writeCalls: 0 };
  }
  function measured(native, cost) {
    function classify(ref) {
      switch (ref.parent?.id) {
        case 'probeSessionSummaries': return 'summary';
        case 'notificationBadges': return 'shard';
        case 'inboxSources': return 'acl';
        default: return 'candidate';
      }
    }
    function write(method, ref, ...args) {
      cost.writeCalls++;
      cost[classify(ref) + 'Writes']++;
      return native[method](ref, ...args);
    }
    return {
      async get(ref, category = classify(ref)) {
        cost.readCalls++;
        const snap = await native.get(ref);
        cost[category] += snap.size ?? Number(snap.exists);
        return snap;
      },
      async getAll(...refs) {
        cost.readCalls++;
        const docs = await native.getAll(...refs);
        cost.acl += docs.filter(d => d.exists).length;
        return docs;
      },
      set: (...args) => write('set', ...args),
      update: (...args) => write('update', ...args),
    };
  }
  async function stamps(tx) {
    const snapshot = await tx.get(account.collection('notificationBadges').select('revision').limit(17), 'shard');
    if (snapshot.size > 16 || snapshot.docs.some(d => !/^(?:[0-9]|1[0-5])$/.test(d.id))) return null;
    return JSON.stringify(snapshot.docs.map(d => [d.id, d.updateTime.seconds, d.updateTime.nanoseconds]));
  }
  // Cold certification is deliberately explicit and linear. Never initialize on a count read.
  async function certify(cost = costs()) {
    return db.runTransaction(async native => {
      const tx = measured(native, cost);
      const docs = await tx.get(notices);
      const proof = docs.docs.find(d => witness(d.data()));
      const versions = await stamps(tx);
      if (!versions || !proof || !docs.docs.every(d => supports(d.data()))) return false;
      tx.set(projection, { version: 1, complete: true, key: session, versions, witnessId: proof.id });
      return true;
    });
  }
  async function tally(cost = costs()) {
    return db.runTransaction(async native => {
      const tx = measured(native, cost);
      const summary = (await tx.get(projection)).data();
      if (summary?.version === 1 && summary.complete === true && summary.key === session &&
          /^[a-f0-9]{64}$/.test(summary.witnessId) && typeof summary.versions === 'string' &&
          summary.versions === await stamps(tx)) {
        const proof = await tx.get(notices.doc(summary.witnessId));
        const [failures, otherKeys, otherKinds] = await Promise.all([
          tx.get(account.collection('inbox').where('attentionKind', '==', 'failure').limit(1)),
          tx.get(notices.where('key', '!=', session).limit(1)),
          tx.get(notices.where('kind', '!=', 'input').limit(1)),
        ]);
        if (proof.exists && witness(proof.data()) && failures.empty && otherKeys.empty && otherKinds.empty &&
            await store.notificationAccess(tx, 'me', proof.data())) {
          return { path: 'fast', result: { count: 1, sessionSummaries: {
            [session]: { unread: true, pending: ['input'] },
          } } };
        }
      }
      const result = await store.notificationSessions(tx, 'me', account);
      return { path: 'exact', result };
    }, { readOnly: true });
  }
  async function check(path) {
    const cost = costs();
    const actual = await tally(cost);
    if (actual.path === 'fast') assert.equal(cost.readCalls, 7);
    const exact = await measureSessionTally(account);
    assert.equal(actual.path, path);
    assert.deepEqual(actual.result, exact.result);
    return { docs: cost.candidate + cost.acl + cost.summary + cost.shard, calls: cost.readCalls, exactDocs: exact.queryDocs + exact.aclDocs, bytes: exact.bytes };
  }
  async function append(start, end) {
    const events = Array.from({ length: end - start }, (_, i) => ({
      ...seed, id: (start + i).toString(16).padStart(64, '0'),
    }));
    await runNotificationTransaction(db, async tx => {
      const write = await prepareNotifications(tx, account, events, now, 0);
      write();
    });
  }
  await check('exact'); // Existing nonempty account without initialization.
  let size = 1;
  for (const retained of [32, 256, 1024]) {
    while (size < retained) {
      const end = Math.min(size + 100, retained);
      await append(size, end);
      size = end;
    }
    await check('exact');
    assert.ok(await certify());
    const stats = await check('fast');
    assert.equal(stats.docs, 5);
    console.log(JSON.stringify({ axis: 'singleSessionProjection', retained, ...stats }));
  }
  // Each schedule starts cold at the same retained backlog. Fresh acknowledged notices remain pending.
  // Certify once before the first refresh and after each mutation-related miss; an ACL miss alone
  // needs no refresh of the projection. Count shared source mutations separately for both arms.
  const { markNotificationSeen } = await import('../src/notifications.mjs');
  let nextSeen = 1;
  for (const [name, schedule] of [
    ['noWrites', 'rrrrrrrr'], ['readHeavy', 'rrrwrrrr'], ['writeEveryRefresh', 'wwwwwwww'],
    ['revocation', 'rw-dr+rr'],
  ]) {
    const probe = costs(), baseline = costs(), shared = costs();
    let hits = 0, fallbacks = 0, recertifications = 0, enabled = true;
    assert.ok(await certify(probe)); // Include one cold certification in each total.
    for (const step of schedule) {
      if (step === '-' || step === '+') {
        enabled = step === '+';
        await db.runTransaction(native => {
          measured(native, shared).update(account.collection('inboxSources').doc(source.sourceId), { enabled });
          return Promise.resolve();
        });
        continue;
      }
      if (step === 'w') {
        const ref = notices.doc((nextSeen++).toString(16).padStart(64, '0'));
        const meteredDb = { runTransaction: work => db.runTransaction(tx => work(measured(tx, shared))) };
        await runNotificationTransaction(meteredDb, async tx => {
          const doc = await tx.get(ref);
          assert.equal(doc.data().seenAt, null);
          markNotificationSeen(tx, account, doc, now);
        });
      }
      const before = probe.readCalls;
      const actual = await tally(probe);
      const exact = await db.runTransaction(tx => store.notificationSessions(measured(tx, baseline),
        'me', account), { readOnly: true });
      assert.deepEqual(actual.result, exact);
      assert.equal(exact.count, Number(enabled));
      const expectFast = enabled && step !== 'w';
      assert.equal(actual.path, expectFast ? 'fast' : 'exact');
      if (expectFast) {
        assert.equal(probe.readCalls - before, 7);
        hits++;
      } else {
        fallbacks++;
        if (step === 'w') {
          assert.ok(await certify(probe));
          recertifications++;
        }
      }
    }
    console.log(JSON.stringify({ workload: name, schedule, hits, fallbacks, initialCertifications: 1,
      recertifications, probe, baseline, shared }));
  }
  await Promise.all([append(1024, 1025), append(1024, 1026)]);
  assert.equal((await notices.count().get()).data().count, 1026);
  await check('exact');
  assert.ok(await certify());
  await append(1024, 1026); // Admitted receipt replay must not dirty the projection.
  await check('fast');
  const binding = account.collection('inboxSources').doc(source.sourceId);
  await binding.update({ enabled: false }); // Simulate revoked access before notice cleanup.
  await check('exact');
  assert.equal((await tally()).result.count, 0);
  await binding.update({ enabled: true });
  await check('fast');
  const extra = notices.doc('e'.repeat(64));
  await extra.create({ ...seed, kind: 'approval' }); // A mixed historical record outside the revision protocol.
  await check('exact');
  await extra.delete();
  const proofId = (await projection.get()).data().witnessId;
  await store.execute('me', { action: 'notificationSeen', ids: [proofId] });
  await check('exact');
  assert.ok(await certify());
  await projection.update({ complete: false });
  await check('exact');
  assert.ok(await certify());
  now += 31 * 86400000;
  await check('exact'); // Time-dependent eligibility changes without a shard write.
  now -= 31 * 86400000;
  await store.execute('me', { action: 'assistantSource', ...source, enabled: false, consentRevision: 2 });
  await check('exact');
  assert.equal((await tally()).result.count, 0);
});

test('a sequence-first partial recount excludes the reader, recalled rows and messages before joining', options, async () => {
  await db.doc(team + '/members/me').update({ joinedAt: new Date(now - 100) });
  await seed(12, true, i => {
    if (i === 9) return { createdAt: new Date(now - 200) };
    if (i === 10) return { author: { kind: 'user', uid: 'me' } };
    if (i === 11) return { recalled: true, text: '' };
    return {};
  });
  await store.execute('me', read(8));
  assert.equal((await get()).unreadCount, 1);
  await store.execute('me', read(12));
  assert.equal((await get()).unreadCount, 0);
});
