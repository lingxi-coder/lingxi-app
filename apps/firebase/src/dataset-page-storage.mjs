import { pooled } from './async-work.mjs';

const queue = 'datasetPageCleanup';
const reservation = 15 * 60_000;
const recheck = 24 * 60 * 60_000;
const jobRef = (db, { page, version }) => db.doc(queue + '/page_' + page + '_' + version);
export const storedPage = (db, page, version) => db.doc('datasetPages/' + page + '/versions/' + version);
export const pageFile = (bucket, row) => bucket.file('dataset-pages/' + row.ownerKey + '/' + row.page + '/' + row.version + '.json');

export function reserveDatasetPage(tx, db, row, now) {
  const { page, version, destination: { team } } = row;
  tx.set(jobRef(db, row), { page, version, team, expiresAt: now + reservation });
}

export function recallDatasetPage(tx, team, { page, version }, now) {
  tx.set(jobRef(team.firestore, { page, version }), { page, version, team: team.id, expiresAt: now, retire: true });
}

export function retireDatasetPages(tx, team, now) {
  tx.set(team.firestore.doc(queue + '/team_' + team.id), { retiredTeam: team.id, expiresAt: now });
}

async function retireNext(db, job, now) {
  await db.runTransaction(async tx => {
    const data = (await tx.get(job)).data();
    if (!data || data.expiresAt > now) return;
    let query = db.collection(queue).where('team', '==', data.retiredTeam).orderBy('__name__').limit(40);
    if (data.after) query = query.startAfter(data.after);
    const { docs } = await tx.get(query);
    for (const doc of docs) tx.update(doc.ref, { retire: true, expiresAt: now, failures: 0 });
    if (docs.length < 40) tx.delete(job);
    else tx.update(job, { after: docs.at(-1).id, expiresAt: now, failures: 0 });
  });
}

// Periodically revalidate active pages too. Revoking the underlying dataset share
// can retire the page even when its own chat message has never been recalled.
async function stillPublished(tx, db, row) {
  const root = db.doc('teams/' + row.destination.team);
  const thread = root.collection('conversations').doc(row.destination.conversation);
  const dataset = db.doc('datasetV2/' + row.dataset);
  const [team, chat, meta, grant, message] = await tx.getAll(root, thread, dataset, dataset.collection('grants').doc(row.via),
    thread.collection('messages').doc(row.message));
  if (team.get('state') !== 'active' || !chat.exists || chat.get('kind') === 'archivedChannel' ||
      !meta.exists || meta.get('deleted') || grant.get('status') !== 'active' ||
      message.get('resourceGrant') !== row.grant || message.get('recalled')) return false;
  const source = await tx.get(thread.collection('messages').doc(grant.get('message')));
  return source.get('resourceGrant') === row.via && !source.get('recalled');
}

async function reclaim(db, bucket, item, now) {
  const { team, page, version } = item.data();
  const ref = storedPage(db, page, version);
  const quota = db.doc('datasetPageQuotas/' + team);
  const claim = await db.runTransaction(async tx => {
    const [job, snapshot] = await tx.getAll(item.ref, ref);
    if (!job.exists || job.get('expiresAt') > now) return;
    const row = snapshot.data();
    if (!row || row.status === 'retired') { tx.delete(item.ref); return; }
    if (row.destination.team !== team || !Number.isSafeInteger(row.bytes) || row.bytes < 0) throw new Error('Invalid page reservation');
    if (!job.get('retire') && row.status === 'active' && await stillPublished(tx, db, row)) {
      tx.update(item.ref, { expiresAt: now + recheck, failures: 0 });
      return;
    }
    if (row.status !== 'deleting') tx.update(ref, { status: 'deleting' });
    return row;
  });
  if (!claim) return;
  // The deleting state fences publication and reader writes before object removal.
  await pageFile(bucket, claim).delete({ ignoreNotFound: true });
  await db.runTransaction(async tx => {
    const [current, usage] = await tx.getAll(ref, quota);
    if (current.get('status') !== 'deleting') return;
    const states = (await tx.get(ref.collection('readerStates').select().limit(81))).docs;
    for (const state of states.slice(0, 80)) tx.delete(state.ref);
    if (states.length > 80) return;
    const bytes = usage.get('bytes');
    if (!Number.isSafeInteger(bytes) || bytes < claim.bytes) throw new Error('Invalid page quota');
    tx.set(quota, { bytes: bytes - claim.bytes });
    tx.set(ref, { uid: claim.uid, status: 'retired' });
    tx.delete(item.ref);
  });
}

// A recall, publication or another sweep may already have replaced this exact job.
// Only defer the version read by the queue scan, even when expiresAt did not change.
async function deferFailed(item, now) {
  const failures = (item.get('failures') ?? 0) + 1;
  const delay = Math.min(6 * 60 * 60_000, 10 * 60_000 * 2 ** Math.min(failures - 1, 6));
  try {
    await item.ref.update({ failures, expiresAt: now + delay }, { lastUpdateTime: item.updateTime });
    return failures;
  } catch (error) {
    // Firestore NOT_FOUND / FAILED_PRECONDITION mean a newer mutation won.
    if (error.code !== 5 && error.code !== 9) throw error;
    return 0;
  }
}

export async function sweepDatasetPages(db, bucket, now) {
  const deadline = Date.now() + 180_000;
  const query = db.collection(queue).where('expiresAt', '<=', now).orderBy('expiresAt').limit(40);
  const failures = [];
  let cursor, repeated = 0;
  for (let page = 0; page < 5 && Date.now() < deadline; page++) {
    const due = await (cursor ? query.startAfter(cursor) : query).get();
    await pooled(due.docs, async item => {
      if (Date.now() >= deadline) return;
      try {
        if (item.get('retiredTeam')) await retireNext(db, item.ref, now);
        else await reclaim(db, bucket, item, now);
      } catch (error) {
        failures.push(error);
        try { if (await deferFailed(item, now) >= 3) repeated++; }
        catch (retryError) { failures.push(retryError); }
      }
    }, 4);
    if (due.docs.length < 40) break;
    cursor = due.docs.at(-1);
  }
  if (failures.length) throw new AggregateError(failures,
    repeated ? `Dataset page cleanup failed (${repeated} jobs failed at least three times)` : 'Dataset page cleanup failed');
}
