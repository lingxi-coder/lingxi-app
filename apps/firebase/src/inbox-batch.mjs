import { FieldPath } from 'firebase-admin/firestore';
import { DAY, deny, digest, inboxCategory, inboxRecoveryDelayMs, isPrivateChatRow, millis, searchTitle, shard } from './inbox-model.mjs';
import { pooled } from './async-work.mjs';

const open = state => state === 'queued' || state === 'running';
const expired = (snapshot, now) => now - snapshot.createTime.toMillis() > 55 * 60000;
const view = (snapshot, now) => {
  const v = snapshot.data();
  return { jobId: snapshot.id, state: open(v.state) && expired(snapshot, now) ? 'expired' : v.state, processed: v.processed };
};
const jobRef = (db, uid, id) => db.collection('users').doc(uid).collection('inboxReadBatches').doc(id);
export async function startReadBatch(store, uid, p) {
  const doc = jobRef(store.db, uid, p.operationId),
    now = store.clock();
  const scope = {
    archived: p.archived === false && ['unread', 'attention'].includes(p.filter) ? null : (p.archived ?? null),
    filter: p.filter ?? 'all',
    category: p.category ?? null,
    prefix: searchTitle(p.searchPrefix ?? '')
  };
  const signature = digest(scope);
  return store.db.runTransaction(async tx => {
    const current = await tx.get(doc);
    if (current.exists) {
      if (current.data().signature !== signature) deny(409, 'OPERATION_CONFLICT');
      return view(current, now);
    }
    if (!p.requestedAt || p.requestedAt < now - 300000 || p.requestedAt > now + 60000)
      deny(409, 'BATCH_REQUEST_EXPIRED');
    const v = { state: 'queued', processed: 0, signature, scope, after: null,
      recoveryAt: now + inboxRecoveryDelayMs, expiresAt: new Date(now + 30 * DAY) };
    tx.create(doc, v);
    return { jobId: doc.id, state: v.state, processed: v.processed };
  });
}
export async function readBatchStatus(store, uid, id) {
  const doc = await jobRef(store.db, uid, id).get();
  if (!doc.exists || millis(doc.data().expiresAt) <= store.clock()) deny(404, 'INBOX_JOB_MISSING');
  return view(doc, store.clock());
}
// Writes to the same inboxSignal must run in order, including repeated reads
// of one key. On an unknown outcome stop issuing writes and drain active ones.
export async function forEachRead(entries, apply) {
  const groups = new Map();
  entries.forEach(({ key }, index) => {
    const id = shard(key);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(index);
  });
  let stopped = false;
  await pooled([...groups.values()], async group => {
    for (const index of group) {
      if (stopped) return;
      try {
        await apply(entries[index], index);
      } catch (error) {
        stopped = true;
        throw error;
      }
    }
  }, 6);
}

export async function runReadBatch(store, uid, id, enqueue) {
  const job = jobRef(store.db, uid, id),
    snap = await job.get(),
    v = snap.data();
  if (!v || !open(v.state)) return;
  const boundary = snap.createTime;
  if (expired(snap, store.clock())) {
    await store.db.runTransaction(async tx => {
      const c = (await tx.get(job)).data();
      if (c && open(c.state)) tx.update(job, { state: 'expired' });
    });
    return;
  }
  // Firestore's historical snapshot freezes membership generations, action
  // revisions and cursors even as earlier pages change under new live traffic.
  const page = await store.db.runTransaction(
    async tx => {
      let q = job.parent.parent.collection('inbox').where('isUnread', '==', true);
      if (v.scope.category) q = q.where('category', '==', inboxCategory(v.scope.category));
      q = q.orderBy(FieldPath.documentId());
      if (v.after) q = q.startAfter(v.after);
      return tx.get(q.limit(50));
    },
    { readOnly: true, readTime: boundary }
  );
  const targets = page.docs
    .map(d => d.data())
    .filter(
      r =>
        (v.scope.archived === null || r.archived === v.scope.archived) &&
        (v.scope.category === 'messages' ? isPrivateChatRow(r) : !v.scope.category || r.category === v.scope.category) &&
        (v.scope.filter !== 'attention' || r.needsAttention) &&
        (!v.scope.prefix || r.titleSort.startsWith(v.scope.prefix))
    );
  // Replay after a partial failure uses the same frozen cursor and manual revision.
  await forEachRead(targets, async row => {
    try {
      await store.mutate(uid, {
        action: 'markRead',
        key: row.key,
        generation: row.ref.generation,
        through: row.sourceCursor,
        manualUnreadRevision: row.manualUnreadRevision,
        observedPendingActionRevision: row.pendingActionRevision,
        observedFailureRevision: row.failureRevision
      });
    } catch (e) {
      if (![403, 404, 409, 410].includes(e.status)) throw e;
    }
  });
  const more = page.size === 50;
  await store.db.runTransaction(async tx => {
    const cur = (await tx.get(job)).data();
    if (!cur || cur.after !== v.after || !open(cur.state)) return;
    tx.update(job, {
      state: more ? 'running' : 'complete',
      after: page.docs.at(-1)?.id ?? cur.after,
      processed: cur.processed + targets.length,
      ...(more ? { recoveryAt: store.clock() + inboxRecoveryDelayMs } : {})
    });
  });
  if (more) await enqueue({ type: 'readBatch', uid, id },
    digest('readBatchPage', uid, id, page.docs.at(-1).id));
}
