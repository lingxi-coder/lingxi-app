import { runReadBatch } from './inbox-batch.mjs';
import { projectTask } from './inbox-tasks.mjs';
import { owner, pooled } from './inbox-store.mjs';
import { digest } from './inbox-model.mjs';
import { expirePendingNotifications, notificationExpiry } from './notifications.mjs';

export const inboxBootstrapID = 'bootstrap-v2';
const sweepPageSize = 200;
const sweepPageBudget = 20;
const sweepTimeBudget = 240_000;

export class InboxJobs {
  constructor(store, delivery, enqueue, held, rounds) {
    this.store = store;
    this.delivery = delivery;
    this.enqueue = enqueue;
    this.held = held;
    this.rounds = rounds;
  }
  async wake(ref, commitSecond) {
    const now = this.store.clock();
    const bucket = Number.isInteger(commitSecond) ? commitSecond : Math.floor(now / 1000);
    // The fold reads the canonical ledger after the bucket closes. A late event
    // or retry can reuse its task ID because the commit was already visible.
    const delay = Math.max(1, Math.ceil(((bucket + 1) * 1000 - now) / 1000));
    return this.enqueue({ type: 'fold', ref }, digest('fold', ref, bucket), delay);
  }
  async conversation(ref, before, after, commitSecond) {
    const removed = (before?.memberUids ?? []).filter(uid => !after?.memberUids?.includes(uid));
    await pooled(removed, uid => this.store.fold(uid, ref));
    await this.wake(ref, commitSecond);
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
    // The time of a reply held for its Bot's maintainer is up (`held-reply-jobs.mjs`).
    if (p.type === 'heldReply') return this.held.expire(p);
    // A reply round's bids or its winners' time to start are up (`reply-round-jobs.mjs`).
    if (p.type === 'replyRound') return this.rounds.settle(p);
    if (p.type === 'notificationDeliver') return this.delivery.deliver(p);
    if (p.type === 'notificationRetention') return this.delivery.retain(p.uid);
    if (p.type === 'fold') {
      if (await this.store.fanout(p.ref)) await this.enqueue(p);
      return;
    }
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
