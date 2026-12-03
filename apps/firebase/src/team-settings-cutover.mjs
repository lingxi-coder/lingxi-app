import { createHash } from 'node:crypto';
import { FieldPath, FieldValue } from 'firebase-admin/firestore';
import { shard } from './inbox-model.mjs';
import { prepareInboxRow } from './inbox-store.mjs';
import { isNotification } from './notifications.mjs';
import { SERVICE_PREFIX } from './hosted-bot-service.mjs';

const protectedId = id => id.startsWith('f_') || id.startsWith(SERVICE_PREFIX);
const ordinary = (id, data) => !protectedId(id) && (data?.kind === 'ordinary' || data?.kind === undefined);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const stamp = doc => doc.updateTime ? [doc.updateTime.seconds, doc.updateTime.nanoseconds].join('.') : null;
const scopedKey = (key, ids) => {
  if (typeof key !== 'string') return false;
  const [kind, teamId] = key.split(':');
  return (kind === 'team' || kind === 'invite') && ids.has(teamId);
};
const userFields = {
  teams: [], teamJoinRequests: ['teamId'], teamOffers: [],
  friendRequests: ['offerId'], inbox: ['ref.kind', 'ref.sourceId'], inboxNotices: ['key', 'offerId'],
};
const userPath = /^users\/[^/]+\/(?:teams|teamJoinRequests|teamOffers|friendRequests|inbox|inboxNotices)\/[^/]+$/u;
const grantPath = /^datasetV2\/[^/]+\/grants\/[^/]+$/u;
const conversationResourcePath = /^datasetV2Conversations\/[A-Za-z0-9_-]{43}\/resources\/[^/]+$/u;
const sharedPath = /^(?:teamInvites|teamVisualizationCleanup|datasetV2Deliveries|datasetPageQuotas)\/[^/]+$/u;
const publicationPath = /^(?:teamVisualizations|datasetPages)\/[^/]+\/versions\/[^/]+$/u;
// The pinned Core reports "collected" when all 16 Dataset collections have been processed.
const collectedDatasetCleanupGroup = 16;
// Match Core's SHA-256 of the canonical Conversation JSON.
const conversationKey = (team, conversation) =>
  createHash('sha256').update(JSON.stringify({ conversation, team })).digest('base64url');
const fromUser = (doc, ids) => {
  const { id, parent } = doc.ref;
  const row = doc.data();
  switch (parent.id) {
    case 'teams':
    case 'teamOffers': return ids.has(id);
    case 'teamJoinRequests': return ids.has(row.teamId);
    case 'friendRequests': return ids.has(row.offerId);
    case 'inbox': return scopedKey(id, ids) || row.ref?.kind === 'team' && ids.has(row.ref.sourceId);
    case 'inboxNotices': return scopedKey(row.key, ids) || ids.has(row.offerId);
    default: return false;
  }
};

function* batches(values, size) {
  for (let offset = 0; offset < values.length; offset += size) yield values.slice(offset, offset + size);
}

async function* listRoots(db) {
  // listDocuments also returns missing team parents that still hold descendants.
  const refs = (await db.collection('teams').listDocuments()).filter(ref => !protectedId(ref.id));
  for (const refsBatch of batches(refs, 100)) {
    for (const doc of await db.getAll(...refsBatch, { fieldMask: ['kind'] })) {
      if (ordinary(doc.id, doc.data())) yield doc;
    }
  }
}

async function* scanPublications(db, ids) {
  if (!ids.size) return;
  for await (const doc of db.collectionGroup('versions').select('destination.team', 'ownerKey').stream()) {
    if (publicationPath.test(doc.ref.path) && ids.has(doc.data().destination?.team)) yield doc;
  }
}

async function* scanShared(db, ids) {
  if (!ids.size) return;
  const collections = [
    ['teamInvites', 'teamId'], ['teamVisualizationCleanup', 'team'],
    ['datasetV2Deliveries', 'destination.team'], ['datasetPageQuotas', FieldPath.documentId()],
  ];
  for (const teamBatch of batches([...ids], 20)) {
    for (const [name, field] of collections) {
      yield* db.collection(name).where(field, 'in', teamBatch).select().stream();
    }
  }
  const conversationKeys = new Set();
  for (const team of ids) {
    const conversations = await db.doc(`teams/${team}`).collection('conversations').listDocuments();
    for (const ref of conversations) conversationKeys.add(conversationKey(team, ref.id));
  }
  for await (const doc of db.collectionGroup('grants').select('destination').stream()) {
    const destination = doc.data().destination;
    if (!grantPath.test(doc.ref.path) || !ids.has(destination?.team)) continue;
    if (typeof destination.conversation === 'string') {
      conversationKeys.add(conversationKey(destination.team, destination.conversation));
    }
    yield doc;
  }
  for (const key of conversationKeys) {
    yield* db.doc(`datasetV2Conversations/${key}`).collection('resources').select().stream();
  }
}

async function* scanOwnedDatasets(db, ids) {
  for (const teamBatch of batches([...ids], 20)) {
    for await (const doc of db.collection('datasetV2').where('owner.id', 'in', teamBatch)
      .select('owner', 'deleted', 'cleanupGroup').stream()) {
      const { owner, deleted, cleanupGroup } = doc.data();
      if (owner?.kind === 'team' && !(deleted === true && cleanupGroup === collectedDatasetCleanupGroup)) {
        yield { path: doc.ref.path, team: owner.id, deleted: deleted === true };
      }
    }
  }
}

const inboxHistoryPath = /^users\/([^/]+)\/(?:inboxTombstones\/([^/]+)|inbox\/([^/]+)\/(?:metadata\/checkpoint|epochs\/[^/]+\/inboxTaskMarks\/[^/]+))$/u;

async function* scanUsers(db, ids) {
  if (!ids.size) return;
  const liveInbox = new Set();
  for (const [name, fields] of Object.entries(userFields)) {
    for await (const doc of db.collectionGroup(name).select(...fields).stream()) {
      if (userPath.test(doc.ref.path) && fromUser(doc, ids)) {
        if (name === 'inbox') liveInbox.add(doc.ref.path);
        yield doc;
      }
    }
  }
  // Firestore collection queries omit deleted parents, even while their checkpoints or task marks remain.
  const orphanPaths = new Set();
  for (const group of ['metadata', 'inboxTaskMarks', 'inboxTombstones']) {
    for await (const doc of db.collectionGroup(group).select().stream()) {
      const match = inboxHistoryPath.exec(doc.ref.path);
      if (!match) continue;
      const [, uid, tombstoneKey, inboxKey] = match, key = tombstoneKey ?? inboxKey;
      const path = `users/${uid}/inbox/${key}`;
      if (scopedKey(key, ids) && !liveInbox.has(path)) orphanPaths.add(path);
    }
  }
  for (const paths of batches([...orphanPaths], 100)) {
    for (const doc of await db.getAll(...paths.map(path => db.doc(path)), { fieldMask: ['__name__'] })) {
      if (doc.exists) throw new Error('TEAM_CUTOVER_USER_SCOPE_CHANGED');
      yield doc;
    }
  }
}

async function* scanSignals(db, ids, inboxByAccount) {
  if (!ids.size) return;
  for await (const doc of db.collectionGroup('inboxSignals').select('changes', 'teamSourceId').stream()) {
    if (!/^users\/[^/]+\/inboxSignals\/[^/]+$/u.test(doc.ref.path)) continue;
    const keys = inboxByAccount.get(doc.ref.parent.parent.path);
    const matches = change => scopedKey(change.key, ids) || keys?.has(change.key);
    const { changes, teamSourceId } = doc.data();
    if (changes?.some(matches) || ids.has(teamSourceId)) yield { ref: doc.ref, matches };
  }
}

async function* scanBadges(db, noticesByAccount) {
  for (const [account, ids] of noticesByAccount) {
    for await (const badge of db.doc(account).collection('notificationBadges').select('changes').stream()) {
      const matches = change => ids.has(change.id);
      if (badge.data().changes?.some(matches)) yield { ref: badge.ref, matches };
    }
  }
}

const record = doc => ({ path: doc.ref.path, stamp: stamp(doc) });
const byPath = (a, b) => a.path.localeCompare(b.path);
function publicationRecord(doc) {
  return { ...record(doc), ...(doc.ref.path.startsWith('datasetPages/') ? { ownerKey: doc.data().ownerKey } : {}) };
}

function publicationTarget(row) {
  const [collection, page, child, versionId, extra] = row.path.split('/');
  if (child !== 'versions' || !page || !versionId || extra !== undefined)
    throw new Error('TEAM_CUTOVER_PUBLICATIONS_CHANGED');
  if (collection === 'teamVisualizations') return { prefix: `team-visualizations/${page}/${versionId}/` };
  if (collection === 'datasetPages' && /^[A-Za-z0-9_-]{1,64}$/u.test(page) &&
      /^[a-f0-9]{64}$/u.test(versionId) && /^[a-f0-9]{64}$/u.test(row.ownerKey))
    return { object: `dataset-pages/${row.ownerKey}/${page}/${versionId}.json` };
  throw new Error('TEAM_CUTOVER_PUBLICATIONS_CHANGED');
}

export async function planTeamsSettingsCutover(db) {
  const roots = [], versions = [], shared = [], users = [], ownedDatasets = [];
  for await (const doc of listRoots(db)) roots.push({ id: doc.id, stamp: stamp(doc) });
  const ids = new Set(roots.map(root => root.id));
  for await (const dataset of scanOwnedDatasets(db, ids)) ownedDatasets.push(dataset);
  for await (const doc of scanPublications(db, ids)) versions.push(publicationRecord(doc));
  for await (const doc of scanShared(db, ids)) shared.push(record(doc));
  for await (const doc of scanUsers(db, ids)) users.push(record(doc));
  let userRecords = users.length;
  for await (const _ of scanSignals(db, ids, new Map())) userRecords++;
  const plan = { version: 3, roots: roots.sort((a, b) => a.id.localeCompare(b.id)), versions: versions.sort(byPath),
    shared: shared.sort(byPath), users: users.sort(byPath), ownedDatasets: ownedDatasets.sort(byPath) };
  versions.forEach(publicationTarget);
  return { ...plan, digest: hash(plan), counts: { teams: roots.length, publications: versions.length, shared: shared.length,
    userRecords, ownedDatasets: ownedDatasets.length } };
}

async function verifyAbsent(db, paths, error) {
  for (const pathsBatch of batches([...paths], 100)) {
    const docs = await db.getAll(...pathsBatch.map(path => db.doc(path)), { fieldMask: ['__name__'] });
    if (docs.some(doc => doc.exists)) throw new Error(error);
  }
}

async function verifyRecords(db, approved, documents, error, describe = record) {
  const unseen = new Map(approved.map(row => [row.path, row]));
  for await (const doc of documents) {
    const expected = unseen.get(doc.ref.path), actual = describe(doc);
    if (!expected || (doc.exists && expected.stamp !== actual.stamp) || expected.ownerKey !== actual.ownerKey) throw new Error(error);
    unseen.delete(doc.ref.path);
  }
  // A retired document can be absent. An occupied path outside the approved scope cannot be reused.
  await verifyAbsent(db, unseen.keys(), error);
}

async function clearObjects(bucket, { object, prefix }) {
  if (object) {
    const file = bucket.file(object);
    await file.delete({ ignoreNotFound: true });
    if ((await file.exists())[0]) throw new Error('TEAM_CUTOVER_STORAGE_INCOMPLETE');
    return;
  }
  let pageToken;
  do {
    const [files, next] = await bucket.getFiles({ prefix, pageToken, maxResults: 32, autoPaginate: false });
    const outcomes = await Promise.allSettled(files.map(file => file.delete({ ignoreNotFound: true })));
    const failed = outcomes.find(outcome => outcome.status === 'rejected');
    if (failed) throw failed.reason;
    pageToken = next?.pageToken;
  } while (pageToken);
  if ((await bucket.getFiles({ prefix, maxResults: 1, autoPaginate: false }))[0].length)
    throw new Error('TEAM_CUTOVER_STORAGE_INCOMPLETE');
}

function guardUser(doc, row, ids) {
  if (stamp(doc) !== row.stamp || !fromUser(doc, ids)) throw new Error('TEAM_CUTOVER_USER_SCOPE_CHANGED');
}

async function retireNotice(db, ref, row, ids, noticeIds) {
  const account = ref.parent.parent;
  await db.runTransaction(async tx => {
    const live = await tx.get(ref);
    if (!live.exists) return;
    guardUser(live, row, ids);
    const notice = live.data();
    const badge = isNotification(notice) ? account.collection('notificationBadges').doc(shard(notice.key)) : null;
    const previous = badge && (await tx.get(badge)).data();
    tx.delete(ref);
    tx.delete(account.collection('notificationReceipts').doc(ref.id));
    if (badge) {
      // Keep unrelated history and publish only the latest scoped removal until history is scrubbed.
      const changes = (previous?.changes ?? []).filter(change => !noticeIds.has(change.id));
      changes.push({ id: ref.id, state: 'removed' });
      tx.set(badge, {
        count: FieldValue.increment(notice.seenAt === null ? -1 : 0), revision: FieldValue.increment(1),
        changes,
      }, { merge: true });
    }
  });
}

async function retireInboxRow(db, ref, row, ids) {
  const account = ref.parent.parent;
  await db.runTransaction(async tx => {
    const live = await tx.get(ref);
    if (!live.exists) return;
    guardUser(live, row, ids);
    (await prepareInboxRow(tx, account, ref, live.data(), null, Date.now()))();
  });
  // The projection can create a checkpoint after deleting the parent. Retry its descendants by approved path.
  await db.recursiveDelete(ref);
  await account.collection('inboxTombstones').doc(ref.id).delete();
}

async function clearHistory(db, { ref, matches }, ids) {
  await db.runTransaction(async tx => {
    const current = (await tx.get(ref)).data();
    if (!current) return;
    const changes = current.changes ?? [];
    const remaining = changes.filter(change => !matches(change));
    const inboxSignal = ref.parent.id === 'inboxSignals';
    const retiredSource = inboxSignal && ids.has(current.teamSourceId);
    if (remaining.length === changes.length && !retiredSource) return;
    // Clients reload Inbox below its history floor and notifications on a skipped revision.
    const revision = (current.revision ?? 0) + (inboxSignal ? 1 : 2);
    tx.update(ref, {
      changes: remaining, revision,
      ...(inboxSignal ? { historyFloor: revision } : {}),
      ...(retiredSource ? { teamSourceId: FieldValue.delete(), teamUnreadRevision: FieldValue.increment(2) } : {}),
    });
  });
}

async function retireUserIndex(db, row, ids) {
  const ref = db.doc(row.path);
  if (ref.parent.id !== 'friendRequests') return db.recursiveDelete(ref);
  // Friendship writers may still use this collection while Team writers are stopped.
  return db.runTransaction(async tx => {
    const live = await tx.get(ref);
    if (!live.exists) return;
    guardUser(live, row, ids);
    tx.delete(live.ref);
  });
}

function idsByAccount(db, records) {
  const result = new Map();
  for (const { path } of records) {
    const ref = db.doc(path), account = ref.parent.parent.path;
    if (!result.has(account)) result.set(account, new Set());
    result.get(account).add(ref.id);
  }
  return result;
}

export async function applyTeamsSettingsCutover(db, manifest, { writersStopped, bucket } = {}) {
  if (writersStopped !== true) throw new Error('TEAM_WRITES_MUST_BE_STOPPED');
  const { version, roots, versions, shared, users, ownedDatasets, digest } = manifest;
  if (version !== 3 || ![roots, versions, shared, users, ownedDatasets].every(Array.isArray) ||
      digest !== hash({ version, roots, versions, shared, users, ownedDatasets }))
    throw new Error('TEAM_CUTOVER_MANIFEST_INVALID');
  if (roots.some(({ id }) => !/^[^/]+$/u.test(id) || protectedId(id)) ||
      versions.some(row => !publicationPath.test(row.path)) ||
      shared.some(({ path }) => !sharedPath.test(path) && !grantPath.test(path) && !conversationResourcePath.test(path)) ||
      users.some(row => !userPath.test(row.path))) throw new Error('TEAM_CUTOVER_SCOPE_CHANGED');
  if (versions.length && !bucket) throw new Error('TEAM_PUBLICATION_BUCKET_REQUIRED');

  const approvedRoots = new Map(roots.map(root => [root.id, root.stamp])), ids = new Set(approvedRoots.keys());
  if (ownedDatasets.length) throw new Error('TEAM_CUTOVER_OWNED_DATASETS');
  for await (const _ of scanOwnedDatasets(db, ids)) throw new Error('TEAM_CUTOVER_OWNED_DATASETS');
  const currentRoots = [];
  for await (const doc of listRoots(db)) {
    if (!approvedRoots.has(doc.id) || doc.exists && approvedRoots.get(doc.id) !== stamp(doc))
      throw new Error('TEAM_CUTOVER_ROOTS_CHANGED');
    currentRoots.push(doc.ref);
    approvedRoots.delete(doc.id);
  }
  await verifyAbsent(db, [...approvedRoots.keys()].map(id => `teams/${id}`), 'TEAM_CUTOVER_ROOTS_CHANGED');
  await verifyRecords(db, versions, scanPublications(db, ids), 'TEAM_CUTOVER_PUBLICATIONS_CHANGED', publicationRecord);
  await verifyRecords(db, shared, scanShared(db, ids), 'TEAM_CUTOVER_SCOPE_CHANGED');
  await verifyRecords(db, users, scanUsers(db, ids), 'TEAM_CUTOVER_USER_SCOPE_CHANGED');

  const targets = versions.map(row => ({ path: row.path, ...publicationTarget(row) }));
  for (const target of targets) {
    await clearObjects(bucket, target);
    await db.recursiveDelete(db.doc(target.path));
  }
  const noticeRows = [], inboxRows = [], userIndexes = [];
  for (const row of users) {
    const [, , collection] = row.path.split('/');
    if (collection === 'inboxNotices') noticeRows.push(row);
    else if (collection === 'inbox') inboxRows.push(row);
    else userIndexes.push(row);
  }
  const inboxByAccount = idsByAccount(db, inboxRows), noticesByAccount = idsByAccount(db, noticeRows);
  for (const row of noticeRows) {
    const ref = db.doc(row.path);
    await retireNotice(db, ref, row, ids, noticesByAccount.get(ref.parent.parent.path));
  }
  for (const row of inboxRows) await retireInboxRow(db, db.doc(row.path), row, ids);
  // Retire the indexes before the grants that identify their destination.
  const resourcePaths = shared.map(row => row.path).filter(path => conversationResourcePath.test(path));
  for (const path of resourcePaths) await db.recursiveDelete(db.doc(path));
  await verifyAbsent(db, resourcePaths, 'TEAM_CUTOVER_INCOMPLETE');
  for (const { path } of shared) {
    if (!conversationResourcePath.test(path)) await db.recursiveDelete(db.doc(path));
  }
  for (const row of userIndexes) await retireUserIndex(db, row, ids);
  for await (const signal of scanSignals(db, ids, inboxByAccount)) await clearHistory(db, signal, ids);
  for await (const badge of scanBadges(db, noticesByAccount)) await clearHistory(db, badge, ids);
  for (const root of currentRoots) await db.recursiveDelete(root);

  for (const remaining of [listRoots(db), scanPublications(db, ids), scanShared(db, ids), scanUsers(db, ids),
    scanSignals(db, ids, inboxByAccount), scanBadges(db, noticesByAccount)]) {
    for await (const _ of remaining) throw new Error('TEAM_CUTOVER_INCOMPLETE');
  }
  return { clearedTeams: roots.length, clearedPublications: versions.length, ordinaryTeamsRemaining: 0 };
}
