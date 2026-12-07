import { Timestamp } from 'firebase-admin/firestore';
import { pooled, waitForWork } from './async-work.mjs';
import { commitVersion, inboxBootstrapTask } from './inbox-jobs.mjs';
import { digest, inboxRecoveryDelayMs } from './inbox-model.mjs';

const pageSize = 32;
const sourcePageSize = 64;
const sourceGraceMs = 60_000;
const legacyUserJobs = { bootstrap: 'legacyBootstrap', readBatch: 'legacyReadBatch' };
const deadlineFields = { replyBids: 'deadlineAt', replyStart: 'startBy', heldReply: 'expiresAt' };

function enqueuePage(enqueue, work, cutoff, after = null) {
  return enqueue({ type: 'inboxRecovery', work, cutoff, after }, digest('inboxRecovery', work, cutoff, after));
}

export async function scheduleInboxRecovery(enqueue, cutoff) {
  if (!Number.isSafeInteger(cutoff)) throw new Error('Invalid Inbox recovery schedule time');
  const work = ['botDeadlines'];
  if (Math.floor(cutoff / 60_000) % 5 === 0) work.push('fold', 'source', 'bootstrap', 'readBatch');
  await waitForWork(work.map(task => enqueuePage(enqueue, task, cutoff)));
}

function openUserJobs(db, work) {
  return work === 'readBatch'
    ? db.collectionGroup('inboxReadBatches').where('state', 'in', ['queued', 'running'])
    : db.collectionGroup('inboxJobs').where('state', '==', 'queued');
}

function jobPayload(doc, work) {
  const user = doc.ref.parent.parent;
  if (user?.parent.path !== 'users') return null;
  return work === 'readBatch' ? { type: 'readBatch', uid: user.id, id: doc.id } : inboxBootstrapTask(user.id, doc.id);
}

async function resumeUserJob(jobs, payload, path, cutoff) {
  // Use a new name after one idle period even if Cloud Tasks retains the old ID.
  await jobs.enqueue(payload, digest('recoverUserInboxJob', path, Math.floor(cutoff / inboxRecoveryDelayMs)));
}

function userRecoveryProgress(db, work) {
  return db.doc(`inboxMaintenance/${legacyUserJobs[work]}RecoveryTimes`);
}

async function advanceCheckpoint(db, previous, next) {
  return db.runTransaction(async tx => {
    const current = await tx.get(previous.ref);
    if (current.exists !== previous.exists ||
        (current.exists && !current.updateTime.isEqual(previous.updateTime))) return false;
    tx.set(previous.ref, next);
    return true;
  });
}

async function recoverUserJobs(jobs, { work, cutoff, after }) {
  const { db } = jobs.store;
  const cursor = Array.isArray(after) ? after : null;
  const query = openUserJobs(db, work).where('recoveryAt', '<=', cutoff)
    .orderBy('recoveryAt').orderBy('__name__').select('recoveryAt').limit(pageSize);
  const page = await (cursor ? query.startAfter(cursor[0], db.doc(cursor[1])) : query).get();
  let resumed = 0;
  await pooled(page.docs, async doc => {
    const payload = jobPayload(doc, work);
    if (!payload) return;
    await resumeUserJob(jobs, payload, doc.ref.path, cutoff);
    resumed++;
  });
  if (page.size === pageSize) {
    const last = page.docs.at(-1);
    await enqueuePage(jobs.enqueue, work, cutoff, [last.get('recoveryAt'), last.ref.path]);
  }
  if (!cursor && !(await userRecoveryProgress(db, work).get()).data()?.done)
    await enqueuePage(jobs.enqueue, legacyUserJobs[work], cutoff);
  return { work, scanned: page.size, resumed };
}

// Existing jobs have no indexed recovery time. Populate it in one pass over
// open jobs, with a persisted cursor that survives a dropped continuation.
async function recoverLegacyUserJobs(jobs, { work, cutoff }) {
  const { db } = jobs.store, kind = work === 'legacyReadBatch' ? 'readBatch' : 'bootstrap';
  const progress = await userRecoveryProgress(db, kind).get(), check = progress.data();
  if (check?.done) return { work, scanned: 0, resumed: 0 };
  let query = openUserJobs(db, kind).orderBy('__name__').select('recoveryAt').limit(pageSize);
  if (check?.after) query = query.startAfter(db.doc(check.after));
  const page = await query.get();
  let resumed = 0;
  await pooled(page.docs, async doc => {
    if (typeof doc.get('recoveryAt') === 'number') return;
    const payload = jobPayload(doc, kind);
    if (!payload) return;
    const due = await db.runTransaction(async tx => {
      const latest = await tx.get(doc.ref), job = latest.data();
      if (!(job?.state === 'queued' || (kind === 'readBatch' && job?.state === 'running'))) return null;
      if (typeof job.recoveryAt === 'number') return job.recoveryAt;
      const recoveryAt = latest.updateTime.toMillis() + inboxRecoveryDelayMs;
      tx.update(doc.ref, { recoveryAt });
      return recoveryAt;
    });
    if (due === null || due > cutoff) return;
    await resumeUserJob(jobs, payload, doc.ref.path, cutoff);
    resumed++;
  });
  const next = page.size === pageSize ? { after: page.docs.at(-1).ref.path } : { done: true };
  if (await advanceCheckpoint(db, progress, next) && next.after)
    await enqueuePage(jobs.enqueue, work, cutoff, next.after);
  return { work, scanned: page.size, resumed };
}

function chatRef(path) {
  const [collection, sourceId, group, conversationId, extra] = path.split('/');
  if (group !== 'conversations' || !conversationId || extra || !['teams', 'services'].includes(collection)) return null;
  return { kind: collection === 'teams' ? 'team' : 'service', sourceId, conversationId };
}

// Bootstrap once from conversation heads. Then tail immutable change receipts
// in commit-time order, including server writes whose Eventarc event never arrived.
async function recoverSources(jobs, { work, cutoff }) {
  const { db } = jobs.store;
  const progress = await db.doc('inboxMaintenance/sourceRecovery').get();
  const until = Timestamp.fromMillis(cutoff - sourceGraceMs);
  const check = progress.data() ?? { phase: 'heads', through: until };
  const heads = check.phase === 'heads';
  if (!heads && check.through.toMillis() >= until.toMillis()) return { work, scanned: 0, resumed: 0 };
  let query = heads
    ? db.collectionGroup('conversations').orderBy('__name__').select('lastChangeSeq')
    : db.collectionGroup('changes').where('at', '>', check.through).where('at', '<=', until)
      .orderBy('at').orderBy('__name__').select('at');
  if (check.after) query = heads ? query.startAfter(db.doc(check.after.path))
    : query.startAfter(check.after.at, db.doc(check.after.path));
  const page = await query.limit(sourcePageSize).get();
  const sources = new Map();
  for (const doc of page.docs) {
    const path = heads ? doc.ref.path : doc.ref.parent.parent?.path;
    const ref = path && chatRef(path);
    if (!ref || (heads && !(doc.get('lastChangeSeq') > 0))) continue;
    const version = commitVersion(doc.updateTime);
    if (!sources.has(path) || version > sources.get(path).version) sources.set(path, { ref, version });
  }
  let resumed = 0;
  await pooled([...sources.values()], async ({ ref, version }) => {
    if (await jobs.wake(ref, version)) resumed++;
  });

  const last = page.docs.at(-1);
  const next = page.size === sourcePageSize
    ? { ...check, after: { path: last.ref.path, ...(heads ? {} : { at: last.get('at') }) } }
    : { phase: 'changes', through: heads ? check.through : until };
  if (await advanceCheckpoint(db, progress, next) && (next.after || (heads && check.through.toMillis() < until.toMillis())))
    await enqueuePage(jobs.enqueue, work, cutoff, next.after?.path ?? 'changes');
  return { work, scanned: page.size, resumed };
}

async function recoverBotDeadlinePage(jobs, { work, cutoff, after }) {
  const { db } = jobs.store, deadline = deadlineFields[work], held = work === 'heldReply';
  const query = (held ? db.collectionGroup('heldReplies') : db.collectionGroup('replyRounds')
    .where('state', '==', work === 'replyBids' ? 'open' : 'resolved'))
    .where(deadline, '<=', cutoff).orderBy(deadline).orderBy('__name__').select(deadline).limit(pageSize);
  const page = await (after ? query.startAfter(after[0], db.doc(after[1])) : query).get();
  let resumed = 0;
  const failures = [];
  await pooled(page.docs, async doc => {
    const team = doc.ref.parent.parent;
    if (team?.parent.path !== 'teams') return;
    try {
      if (held) {
        if ((await jobs.held.expire({ teamId: team.id, taskId: doc.id })).ended) resumed++;
      } else {
        const phase = work === 'replyBids' ? 'bids' : 'start';
        if ((await jobs.rounds.settle({ teamId: team.id, roundId: doc.id, phase })).settled) resumed++;
      }
    } catch (error) {
      failures.push(error);
    }
  }, 4);
  if (page.size === pageSize) {
    const last = page.docs.at(-1);
    await enqueuePage(jobs.enqueue, work, cutoff, [last.get(deadline), last.ref.path]);
  }
  if (failures.length) throw failures[0];
  return { work, scanned: page.size, resumed };
}

async function recoverBotDeadlines(jobs, { cutoff }) {
  const work = 'botDeadlines', result = { work, scanned: 0, resumed: 0 };
  await waitForWork(Object.keys(deadlineFields).map(async work => {
    const page = await recoverBotDeadlinePage(jobs, { work, cutoff });
    result.scanned += page.scanned;
    result.resumed += page.resumed;
  }));
  return result;
}

async function recoverFolds(jobs, { work, cutoff, after }) {
  const { db } = jobs.store;
  const query = db.collection('inboxFoldJobs').where('expiresAt', '<=', cutoff)
    .orderBy('expiresAt').orderBy('__name__').select('expiresAt', 'ref', 'ticket');
  const page = await (after ? query.startAfter(...after) : query).limit(pageSize).get();
  let resumed = 0, legacy = false;
  await pooled(page.docs, async doc => {
    const lease = doc.data();
    if (!lease.ticket) return;
    if (!lease.ref) { legacy = true; return; }
    if (jobs.foldLease(lease.ref).path === doc.ref.path && await jobs.wake(lease.ref, 0, lease.ticket)) resumed++;
  });
  if (legacy && !(await db.doc('inboxMaintenance/legacyFoldRecovery').get()).exists)
    await enqueuePage(jobs.enqueue, 'legacyFold', cutoff);
  if (page.size === pageSize) {
    const last = page.docs.at(-1);
    await enqueuePage(jobs.enqueue, work, cutoff, [last.get('expiresAt'), last.id]);
  }
  return { work, scanned: page.size, resumed };
}

// Leases deployed before recovery used only a hash. Scan the source paths
// once, on demand, to supply the missing references to still-pending leases.
async function restoreLegacyFoldRefs(jobs, { work, cutoff, after }) {
  const { db } = jobs.store, progress = db.doc('inboxMaintenance/legacyFoldRecovery');
  if ((await progress.get()).exists) return { work, scanned: 0, resumed: 0 };
  const query = db.collectionGroup('conversations').orderBy('__name__').select();
  const page = await (after ? query.startAfter(db.doc(after)) : query).limit(pageSize).get();
  const sources = page.docs.flatMap(doc => {
    const ref = chatRef(doc.ref.path);
    return ref ? [[jobs.foldLease(ref), ref]] : [];
  });
  const byPath = new Map(sources.map(([lease, ref]) => [lease.path, ref]));
  const leases = sources.length ? await db.getAll(...sources.map(([lease]) => lease)) : [];
  let resumed = 0;
  await pooled(leases, async (doc) => {
    const current = doc.data();
    if (!current?.ticket || current.ref) return;
    const ref = byPath.get(doc.ref.path);
    if (current.expiresAt <= cutoff) {
      if (await jobs.wake(ref, 0, current.ticket)) resumed++;
    } else {
      try { await doc.ref.update({ ref }, { lastUpdateTime: doc.updateTime }); }
      catch (error) { if (error.code !== 5 && error.code !== 9) throw error; }
    }
  });
  if (page.size === pageSize) await enqueuePage(jobs.enqueue, work, cutoff, page.docs.at(-1).ref.path);
  else await progress.set({ completedAt: new Date(cutoff) });
  return { work, scanned: page.size, resumed };
}

export function recoverInboxWork(jobs, payload) {
  switch (payload.work) {
    case 'source': return recoverSources(jobs, payload);
    case 'botDeadlines': return recoverBotDeadlines(jobs, payload);
    case 'replyBids':
    case 'replyStart':
    case 'heldReply': return recoverBotDeadlinePage(jobs, payload);
    case 'fold': return recoverFolds(jobs, payload);
    case 'bootstrap':
    case 'readBatch': return recoverUserJobs(jobs, payload);
    case 'legacyBootstrap':
    case 'legacyReadBatch': return recoverLegacyUserJobs(jobs, payload);
    case 'legacyFold': return restoreLegacyFoldRefs(jobs, payload);
    default: throw new Error('Unknown Inbox recovery work');
  }
}
