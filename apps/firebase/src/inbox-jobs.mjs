import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { runReadBatch } from './inbox-batch.mjs';
import { projectTask } from './inbox-tasks.mjs';
import { owner, pooled, source } from './inbox-store.mjs';
import { digest, makeKey } from './inbox-model.mjs';
import { expirePendingNotifications, notificationExpiry } from './notifications.mjs';

export const inboxBootstrapID = 'bootstrap-v2';
const sweepPageSize = 200;
const sweepPageBudget = 20;
const sweepTimeBudget = 240_000;
const foldLease = 10 * 60_000;
const maxFoldPasses = 4;

const commitVersion = time => time ? time.seconds * 1_000_000 + Math.floor(time.nanoseconds / 1000) : 0;

export class InboxJobs {
  constructor(store, delivery, enqueue, held, rounds) {
    this.store = store;
    this.delivery = delivery;
    this.enqueue = enqueue;
    this.held = held;
    this.rounds = rounds;
  }
  foldLease(ref) {
    return this.store.db.collection('inboxFoldJobs').doc(digest(makeKey(ref)));
  }

  async dispatchFold(ref, job) {
    await this.enqueue({ type: 'fold', ref, ticket: job.ticket, pass: job.pass },
      digest('fold', makeKey(ref), job.ticket, job.pass));
    const lease = this.foldLease(ref);
    await this.store.db.runTransaction(async tx => {
      const current = (await tx.get(lease)).data();
      if (current?.ticket === job.ticket && current.pass === job.pass && !current.worker && !current.dispatched)
        tx.update(lease, { dispatched: true });
    });
  }

  async wake(ref, sourceVersion = 0) {
    const { db } = this.store, lease = this.foldLease(ref);
    const job = await db.runTransaction(async tx => {
      const current = (await tx.get(lease)).data(), now = this.store.clock();
      const completedThrough = current?.completedThrough ?? 0;
      if (sourceVersion && sourceVersion <= completedThrough) return null;
      if (current?.ticket && current.expiresAt > now) return current.worker || current.dispatched ? null : current;
      const pending = { ticket: randomUUID(), pass: 0, expiresAt: now + foldLease, completedThrough };
      tx.set(lease, pending);
      return pending;
    });
    if (job) await this.dispatchFold(ref, job);
  }

  async conversation(ref, before, after, updateTime) {
    const members = new Set(after?.memberUids);
    const removed = (before?.memberUids ?? []).filter(uid => !members.has(uid));
    const botPolicyChanged = before && after && (
      !isDeepStrictEqual(before.executionPolicy, after.executionPolicy) ||
      !isDeepStrictEqual(before.autoReply?.targets, after.autoReply?.targets) ||
      !isDeepStrictEqual(before.participants?.filter(id => id.startsWith('shared_bot:')),
        after.participants?.filter(id => id.startsWith('shared_bot:'))));
    await Promise.all([pooled(removed, uid => this.store.fold(uid, ref, undefined, undefined, true)),
      botPolicyChanged && pooled([...members], uid => this.store.pruneNotificationSource(uid, ref)),
      after && this.wake(ref, commitVersion(updateTime))]);
  }

  async botNotificationPolicy({ kind, sourceId, botId, eventId, after }) {
    const { db } = this.store;
    const root = source(db, '_', { kind, sourceId });
    const query = root.collection('tasks').where('sharedBotId', '==', botId).orderBy('__name__');
    const page = await (after ? query.startAfter(after) : query).limit(32)
      .select('conversationId', 'requester', 'maintainer').get();
    const affected = new Map();
    for (const doc of page.docs) {
      const task = doc.data();
      if (!task.conversationId) continue;
      const ref = { kind, sourceId, conversationId: task.conversationId };
      for (const uid of [task.requester?.uid, task.maintainer?.uid].filter(Boolean))
        affected.set(uid + ':' + task.conversationId, { uid, ref });
    }
    await pooled([...affected.values()], ({ uid, ref }) => this.store.pruneNotificationSource(uid, ref));
    if (page.size === 32) {
      const next = page.docs.at(-1).id;
      await this.enqueue({ type: 'botNotificationPolicy', kind, sourceId, botId, eventId, after: next },
        digest('botNotificationPolicy', eventId, next));
    }
  }

  async fold({ ref, ticket, pass }) {
    if (!ticket) return this.wake(ref);
    const { db } = this.store, lease = this.foldLease(ref);
    const thread = source(db, '_', ref).collection('conversations').doc(ref.conversationId);
    const worker = randomUUID();
    const claimed = await db.runTransaction(async tx => {
      const [job, head] = await tx.getAll(lease, thread);
      const current = job.data();
      if (current?.ticket !== ticket) return null;
      // A retry of the previous pass recovers a continuation whose enqueue was interrupted.
      if (current.pass !== pass)
        return !current.worker && !current.dispatched && current.pass > pass ? { continuation: current } : null;
      const now = this.store.clock();
      // A duplicate must leave the task retryable while the owner is still running.
      if (current.worker && current.expiresAt > now) throw new Error('INBOX_FOLD_IN_PROGRESS');
      tx.update(lease, { worker, expiresAt: now + foldLease });
      return { head };
    });
    if (!claimed) return;
    if (claimed.continuation) return this.dispatchFold(ref, claimed.continuation);
    try {
      let head = claimed.head;
      for (let i = 0; i < maxFoldPasses; i++) {
        const more = await this.store.fanout(ref, [], head);
        const next = await db.runTransaction(async tx => {
          const [job, latest] = await tx.getAll(lease, thread);
          const current = job.data();
          if (current?.ticket !== ticket || current.pass !== pass || current.worker !== worker) return null;
          const advanced = head.updateTime
            ? !latest.updateTime?.isEqual(head.updateTime) : latest.exists;
          if (!more && !advanced) {
            tx.set(lease, { completedThrough: Math.max(current.completedThrough, commitVersion(head.updateTime)) });
            return null;
          }
          if (i + 1 < maxFoldPasses) return { head: latest };
          const continuation = { ticket, pass: pass + 1, expiresAt: this.store.clock() + foldLease,
            completedThrough: current.completedThrough };
          tx.set(lease, continuation);
          return { continuation };
        });
        if (!next) return;
        if (next.continuation) return await this.dispatchFold(ref, next.continuation);
        head = next.head;
      }
    } catch (error) {
      await db.runTransaction(async tx => {
        const current = (await tx.get(lease)).data();
        if (current?.ticket === ticket && current.pass === pass && current.worker === worker)
          tx.update(lease, { worker: null });
      });
      throw error;
    }
  }
  async queueNotificationSweep(sweep, cutoff, continuation = 0) {
    const payload = { type: 'notificationSweep', sweep, cutoff, continuation };
    return this.enqueue(payload, digest('notificationSweep', sweep, cutoff, continuation), continuation ? 2 : 0);
  }
  async notificationSweep({ sweep, cutoff, continuation }) {
    const expire = sweep === 'history' ? notificationExpiry : expirePendingNotifications;
    const deadline = this.store.clock() + sweepTimeBudget;
    let pages = 0, scanned = 0, processed = 0, oldestAt = null, more;
    do {
      const page = await expire(this.store.db, cutoff, sweepPageSize);
      pages++;
      scanned += page.scanned;
      processed += page.processed;
      oldestAt ??= page.oldestAt;
      more = page.scanned === sweepPageSize;
    } while (more && pages < sweepPageBudget && this.store.clock() < deadline);
    if (more) await this.queueNotificationSweep(sweep, cutoff, continuation + 1);
    return { sweep, cutoff, continuation, pages, scanned, processed, oldestAt, continued: more };
  }
  async bootstrap(uid) {
    const doc = owner(this.store.db, uid).collection('inboxJobs').doc(inboxBootstrapID);
    try {
      await doc.create({ state: 'queued' });
    } catch (e) {
      if (e.code !== 6 && e.code !== 'already-exists') throw e;
    }
  }
  async run(p) {
    if (p.type === 'messageUnreadBackfill') {
      if (await this.store.backfillMessageUnread(p.uid)) await this.enqueue(p);
      return;
    }
    if (p.type === 'readBatch') return runReadBatch(this.store, p.uid, p.id, this.enqueue);
    if (p.type === 'reconcile') return this.store.reconcileOwner(p.uid, p.kind, p.sourceId, p.after);
    if (p.type === 'scanMembers' || p.type === 'scanConversations') {
      const root = this.store.db.collection(p.kind === 'service' ? 'services' : 'teams').doc(p.sourceId);
      const members = p.type === 'scanMembers';
      let query = members
        ? root.collection('members')
        : root.collection('conversations').where('memberUids', 'array-contains', p.uid);
      query = query.orderBy('__name__');
      if (p.after) query = query.startAfter(p.after);
      const page = await query.limit(32).select().get();
      await pooled(page.docs, d =>
        members
          ? this.enqueue({ type: 'reconcile', kind: p.kind, sourceId: p.sourceId, uid: d.id })
          : this.wake({ kind: p.kind, sourceId: p.sourceId, conversationId: d.id })
      );
      if (page.size === 32) await this.enqueue({ ...p, after: page.docs.at(-1).id });
      return;
    }
    if (p.type === 'task') return projectTask(this.store, p, this.enqueue);
    if (p.type === 'botNotificationPolicy') return this.botNotificationPolicy(p);
    // The time of a reply held for its Bot's maintainer is up (`held-reply-jobs.mjs`).
    if (p.type === 'heldReply') return this.held.expire(p);
    // A reply round's bids or its winners' time to start are up (`reply-round-jobs.mjs`).
    if (p.type === 'replyRound') return this.rounds.settle(p);
    if (p.type === 'notificationDeliver') return this.delivery.deliver(p);
    if (p.type === 'notificationRetention') return this.delivery.retain(p.uid);
    if (p.type === 'fold') return this.fold(p);
    if (p.type === 'bootstrap') {
      const db = this.store.db,
        job = owner(db, p.uid).collection('inboxJobs').doc(p.jobId ?? 'bootstrap');
      const check = (await job.get()).data();
      if (!check || check.state === 'done') return;
      const tasks = check.phase === 'tasks';
      let q = tasks
        ? db.collectionGroup('tasks').where('requester.uid', '==', p.uid)
        : db.collectionGroup('conversations').where('memberUids', 'array-contains', p.uid);
      q = q.orderBy('__name__');
      if (check.after) q = q.startAfter(db.doc(check.after));
      const page = await q.limit(16).get();
      await pooled(page.docs, async d => {
        const [scope, sourceId, , id] = d.ref.path.split('/');
        if (!['teams', 'services'].includes(scope)) return;
        const kind = scope === 'teams' ? 'team' : 'service';
        if (tasks) {
          const task = d.data();
          if (
            task.state === 'waiting' ||
            ['failed', 'authorization_required', 'needs_reconciliation', 'interrupted'].includes(task.state)
          )
            await projectTask(
              this.store,
              {
                uid: p.uid,
                ref: { kind, sourceId, conversationId: task.conversationId, generation: task.requester.generation },
                taskId: id
              },
              this.enqueue
            );
        } else {
          const ref = { kind, sourceId, conversationId: id };
          if (await this.store.fold(p.uid, ref)) await this.wake(ref);
        }
      });
      const more = page.size === 16;
      const needsTasks = !tasks && !more && (p.jobId !== inboxBootstrapID ||
        (await job.parent.doc('bootstrap').get()).data()?.state !== 'done');
      await db.runTransaction(async tx => {
        const current = (await tx.get(job)).data();
        if (current.state === 'done' || current.after !== check.after || current.phase !== check.phase) return;
        tx.set(
          job,
          more
            ? { state: 'queued', phase: tasks ? 'tasks' : 'conversations', after: page.docs.at(-1).ref.path }
            : needsTasks
              ? { state: 'queued', phase: 'tasks' }
              : { state: 'done' }
        );
      });
      if (more || needsTasks) await this.enqueue(p);
    }
  }
}
