import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createHash } from 'node:crypto';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { emptyRow, makeKey, shard } from '../src/inbox-model.mjs';
import { notificationVersion } from '../src/notifications.mjs';
import { applyTeamsSettingsCutover, planTeamsSettingsCutover } from '../src/team-settings-cutover.mjs';

const projectId = 'demo-lingxi-teams-t0';
const options = { skip: !process.env.FIRESTORE_EMULATOR_HOST, timeout: 60000 };
let app, db;
const resourceIndex = (team, conversation, grant) =>
  'datasetV2Conversations/' + createHash('sha256').update(JSON.stringify({ conversation, team })).digest('base64url') +
    '/resources/' + grant;
before(() => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) return;
  assert.match(process.env.FIRESTORE_EMULATOR_HOST, /^(?:127\.0\.0\.1|localhost):\d+$/);
  app = initializeApp({ projectId }, 'team-settings-cutover');
  db = getFirestore(app);
});
after(async () => { await db?.terminate(); if (app) await deleteApp(app); });

test('ordinary team cutover removes physical descendants and derived records, preserving pair data and account', options, async () => {
  const ordinary = 'cutover-team', pair = 'f_cutover-pair', service = 's_cutover-service', uid = 'cutover-owner';
  const ownerKey = 'a'.repeat(64), ordinaryVersion = 'b'.repeat(64), friendVersion = 'c'.repeat(64);
  const ordinaryPage = `datasetPages/shared-page/versions/${ordinaryVersion}`;
  const friendPage = `datasetPages/shared-page/versions/${friendVersion}`;
  const ordinaryObject = `dataset-pages/${ownerKey}/shared-page/${ordinaryVersion}.json`;
  const friendObject = `dataset-pages/${ownerKey}/shared-page/${friendVersion}.json`;
  const destination = { team: ordinary, conversation: 'night-watch' };
  const targetPaths = {
    [`teams/${ordinary}`]: { state: 'active' },
    [`teams/${ordinary}/members/${uid}`]: { role: 'owner' },
    [`teams/${ordinary}/conversations/night-watch`]: { kind: 'channel', memberUids: [uid] },
    [`teams/${ordinary}/conversations/night-watch/messages/night-message`]: { text: 'channel message' },
    [`teams/${ordinary}/uploads/team-upload`]: { state: 'attached' },
    [`teams/${ordinary}/uploads/team-upload/parts/0`]: { data: 'channel bytes' },
    [`teams/${ordinary}/channelInvites/old-link`]: { code: 'removed' },
    'teams/cutover-tombstone': { state: 'deleted' },
    'teams/cutover-tombstone/uploads/orphan-upload/parts/0': { data: 'retired bytes' },
    'teams/cutover-orphan/uploads/orphan-upload/parts/0': { data: 'orphan bytes' },
    [`users/${uid}/teams/${ordinary}`]: { role: 'owner' },
    [`users/${uid}/inbox/team:${ordinary}:removed-room/metadata/checkpoint`]: { generation: 1 },
    [`users/${uid}/inbox/team:${ordinary}:marked-room/epochs/1/inboxTaskMarks/task-01`]: { revision: 1 },
    [`users/${uid}/inboxTombstones/team:${ordinary}:deleted-room`]: { generation: 1 },
    [`users/${uid}/teamJoinRequests/receipt1`]: { teamId: ordinary },
    [`users/${uid}/teamOffers/${ordinary}`]: { teamId: ordinary },
    [`users/${uid}/teamOffers/${ordinary}/states/obsolete`]: { state: 'obsolete' },
    [`users/${uid}/friendRequests/team-offer-receipt`]: { offerId: ordinary },
    'teamInvites/cutover-receipt': { teamId: ordinary },
    'teamVisualizations/cutover-page/versions/version-a': { destination },
    'teamVisualizationCleanup/cutover-directory': { team: ordinary },
    'datasetV2/existing-dataset/grants/ordinary-share': { destination },
    [resourceIndex(ordinary, destination.conversation, 'ordinary-share')]: { dataset: 'existing-dataset', grant: 'ordinary-share' },
    [resourceIndex(ordinary, destination.conversation, 'retired-grant')]: { dataset: 'existing-dataset', grant: 'retired-grant' },
    'datasetV2Deliveries/ordinary-delivery': { destination, state: 'pending' },
    [`datasetPageQuotas/${ordinary}`]: { bytes: 60 },
    [ordinaryPage]: { ownerKey, destination },
    [`${ordinaryPage}/readerStates/current`]: { state: 'team page state' },
  };
  const keepPaths = {
    [`users/${uid}`]: { name: 'Account' },
    [`users/${uid}/inbox/team:${pair}:friend_chat/metadata/checkpoint`]: { generation: 4 },
    [`users/${uid}/inboxTombstones/team:${pair}:friend_chat`]: { generation: 4 },
    [`users/${uid}/inbox/service:${service}:normal-chat/metadata/checkpoint`]: { generation: 3 },
    [`users/${uid}/inboxTombstones/service:${service}:normal-chat`]: { generation: 3 },
    [`users/${uid}/friendRequests/friendship-receipt`]: { otherUid: 'friend', teamId: ordinary },
    [`users/${uid}/friendRequests/other-offer-receipt`]: { offerId: pair },
    [`teams/${pair}`]: { kind: 'pair', state: 'active' },
    [`teams/${pair}/conversations/friend_chat/messages/friend-message`]: { text: 'friend conversation' },
    [`teams/${pair}/uploads/friend-upload/parts/0`]: { data: 'friend bytes' },
    [`services/${service}`]: { state: 'active' },
    'datasetV2/existing-dataset': { owner: { kind: 'user', id: uid } },
    'datasetV2/existing-dataset/grants/friend-share': { destination: { team: pair, conversation: 'friend_chat' } },
    [resourceIndex(pair, 'friend_chat', 'friend-share')]: { dataset: 'existing-dataset', grant: 'friend-share' },
    'datasetV2Deliveries/friend-delivery': { destination: { team: pair }, state: 'delivered' },
    'datasetV2/collected-team-dataset': { owner: { kind: 'team', id: ordinary }, deleted: true, cleanupGroup: 16 },
    'datasetPages/shared-page': { uid },
    [friendPage]: { ownerKey, destination: { team: pair } },
  };
  await Promise.all(Object.entries({ ...targetPaths, ...keepPaths }).map(([path, value]) => db.doc(path).set(value)));
  const intactVisualization = 'team-visualizations/kept-page/version-a/0';
  const visualizationObjects = Array.from({ length: 35 }, (_, index) => `team-visualizations/cutover-page/version-a/${index}`);
  const objectPaths = new Set([...visualizationObjects, intactVisualization, ordinaryObject, friendObject]);
  const file = path => ({ delete: async () => objectPaths.delete(path), exists: async () => [objectPaths.has(path)] });
  const bucket = { file, getFiles: async ({ prefix, pageToken, maxResults, autoPaginate }) => {
    assert.equal(autoPaginate, false);
    const matches = [...objectPaths].filter(path => path.startsWith(prefix) && (!pageToken || path > pageToken)).sort();
    const page = matches.slice(0, maxResults);
    return [page.map(file), matches.length > page.length ? { pageToken: page.at(-1) } : undefined];
  } };
  const manifest = await planTeamsSettingsCutover(db);
  for (const id of [ordinary, 'cutover-tombstone', 'cutover-orphan']) assert.ok(manifest.roots.some(row => row.id === id));
  assert.ok(!manifest.roots.some(row => row.id === pair));
  await assert.rejects(applyTeamsSettingsCutover(db, manifest, { bucket }), /TEAM_WRITES_MUST_BE_STOPPED/);
  await assert.rejects(applyTeamsSettingsCutover(db, manifest, { writersStopped: true }), /TEAM_PUBLICATION_BUCKET_REQUIRED/);
  assert.equal((await db.doc(`teams/${ordinary}`).get()).exists, true);
  const result = await applyTeamsSettingsCutover(db, manifest, { bucket, writersStopped: true });
  assert.equal(result.ordinaryTeamsRemaining, 0);
  for (const path of Object.keys(targetPaths)) assert.equal((await db.doc(path).get()).exists, false, path);
  for (const [path, value] of Object.entries(keepPaths)) assert.deepEqual((await db.doc(path).get()).data(), value);
  assert.deepEqual([...objectPaths], [intactVisualization, friendObject]);
  assert.equal((await applyTeamsSettingsCutover(db, manifest, { bucket, writersStopped: true })).ordinaryTeamsRemaining, 0);
});

test('cutover inventories independent Team Datasets and checks again before deleting a Team', options, async () => {
  const team = 'cutover-dataset-owner';
  const root = db.doc(`teams/${team}`);
  const live = db.doc('datasetV2/team-owned-live'), retained = db.doc('datasetV2/team-owned-retained');
  await root.set({ kind: 'ordinary', state: 'active' });
  try {
    const before = await planTeamsSettingsCutover(db);
    assert.equal(before.counts.ownedDatasets, 0);
    await Promise.all([
      live.set({ owner: { kind: 'team', id: team }, deleted: false }),
      retained.set({ owner: { kind: 'team', id: team }, deleted: true }),
    ]);
    const manifest = await planTeamsSettingsCutover(db);
    assert.equal(manifest.counts.ownedDatasets, 2);
    assert.deepEqual(manifest.ownedDatasets.map(row => [row.team, row.deleted]), [[team, false], [team, true]]);
    for (const plan of [before, manifest]) {
      await assert.rejects(applyTeamsSettingsCutover(db, plan, { writersStopped: true }), /TEAM_CUTOVER_OWNED_DATASETS/);
    }
    for (const ref of [root, live, retained]) assert.equal((await ref.get()).exists, true);
  } finally {
    await Promise.all([root.delete(), live.delete(), retained.delete()]);
  }
});

test('cutover resumes retired inbox descendants and badge history from the same manifest', options, async () => {
  const ordinary = 'cutover-replay-team', pair = 'f_cutover-replay-pair', uid = 'cutover-replay-owner';
  const ref = { kind: 'team', sourceId: ordinary, conversationId: 'night-watch', generation: 1 };
  const key = makeKey(ref), friendKey = `team:${pair}:friend-chat-30`;
  assert.equal(shard(friendKey), shard(key));
  const root = db.doc(`teams/${ordinary}`), account = db.doc(`users/${uid}`);
  const inbox = account.collection('inbox').doc(key), checkpoint = inbox.collection('metadata').doc('checkpoint');
  const notice = account.collection('inboxNotices').doc('team-notice');
  const friendNotice = account.collection('inboxNotices').doc('friend-notice');
  const receipt = account.collection('notificationReceipts').doc(notice.id);
  const notificationBadge = account.collection('notificationBadges').doc(shard(key));
  const inboxBadge = account.collection('inboxBadges').doc(shard(key));
  const inboxSignal = account.collection('inboxSignals').doc(shard(key));
  const teamChange = { id: notice.id, state: 'changed' }, friendChange = { id: friendNotice.id, state: 'changed' };
  const friendSignal = { key: friendKey, revision: 4 };
  const teamNotification = { notificationVersion, key, seenAt: null };
  const friendNotification = { notificationVersion, key: friendKey, seenAt: null };
  await Promise.all([
    root.set({ kind: 'ordinary', state: 'active' }),
    account.set({ displayName: 'Keep account' }),
    inbox.set({ ...emptyRow(ref), unreadCount: 2, messageUnreadContribution: 2 }),
    notice.set(teamNotification), friendNotice.set(friendNotification), receipt.set({ delivered: true }),
    notificationBadge.set({ count: 2, revision: 7, changes: [friendChange, teamChange] }),
    inboxBadge.set({ count: 2, messageUnreadCount: 5 }),
    inboxSignal.set({ revision: 4, changes: [friendSignal] }),
  ]);

  const manifest = await planTeamsSettingsCutover(db);
  assert.ok(manifest.users.some(row => row.path === inbox.path));
  assert.ok(manifest.users.some(row => row.path === notice.path));
  const interrupted = new Proxy(db, { get(target, name) {
    if (name === 'recursiveDelete') return async targetRef => {
      if (targetRef.path === inbox.path) throw new Error('INTERRUPTED_AFTER_INBOX_RETIREMENT');
      return target.recursiveDelete(targetRef);
    };
    const value = target[name];
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  await assert.rejects(applyTeamsSettingsCutover(interrupted, manifest, { writersStopped: true }), /INTERRUPTED_AFTER_INBOX_RETIREMENT/);
  for (const removed of [inbox, notice, receipt]) assert.equal((await removed.get()).exists, false, removed.path);
  assert.equal((await checkpoint.get()).exists, true);
  const tombstone = account.collection('inboxTombstones').doc(key);
  assert.equal((await tombstone.get()).exists, true);
  assert.deepEqual((await notificationBadge.get()).data().changes, [friendChange, { id: notice.id, state: 'removed' }]);

  await notice.set(friendNotification);
  await assert.rejects(applyTeamsSettingsCutover(db, manifest, { writersStopped: true }), /TEAM_CUTOVER_USER_SCOPE_CHANGED/);
  assert.deepEqual((await notice.get()).data(), friendNotification);
  await notice.delete();

  await applyTeamsSettingsCutover(db, manifest, { writersStopped: true });
  assert.equal((await checkpoint.get()).exists, false);
  assert.equal((await tombstone.get()).exists, false);
  assert.deepEqual((await notificationBadge.get()).data(), { count: 1, revision: 10, changes: [friendChange] });
  assert.deepEqual((await inboxBadge.get()).data(), { count: 1, messageUnreadCount: 3 });
  assert.deepEqual((await inboxSignal.get()).data(), {
    revision: 6, historyFloor: 6, teamUnreadRevision: 3, changes: [friendSignal],
  });
  assert.deepEqual((await friendNotice.get()).data(), friendNotification);
  assert.deepEqual((await account.get()).data(), { displayName: 'Keep account' });
});

test('cutover rechecks a Team offer receipt before deleting it from the shared friend request collection', options, async () => {
  const teamId = 'cutover-receipt-race';
  const root = db.doc(`teams/${teamId}`);
  const invite = db.doc('teamInvites/cutover-receipt-race');
  const receipt = db.doc('users/cutover-receipt-account/friendRequests/shared-request-id');
  await Promise.all([
    root.set({ kind: 'ordinary', state: 'active' }),
    invite.set({ teamId }),
    receipt.set({ offerId: teamId }),
  ]);
  const manifest = await planTeamsSettingsCutover(db);
  const friendRequest = { otherUid: 'cutover-friend', digest: 'friend-request' };
  const concurrent = new Proxy(db, { get(target, key) {
    if (key === 'recursiveDelete') return async ref => {
      await target.recursiveDelete(ref);
      if (ref.path === invite.path) await receipt.set(friendRequest);
    };
    const value = target[key];
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  await assert.rejects(applyTeamsSettingsCutover(concurrent, manifest, { writersStopped: true }), /TEAM_CUTOVER_USER_SCOPE_CHANGED/);
  assert.deepEqual((await receipt.get()).data(), friendRequest);
  assert.equal((await root.get()).exists, true);
  const nextManifest = await planTeamsSettingsCutover(db);
  assert.equal(nextManifest.users.some(row => row.path === receipt.path), false);
  await applyTeamsSettingsCutover(db, nextManifest, { writersStopped: true });
  assert.deepEqual((await receipt.get()).data(), friendRequest);
});
