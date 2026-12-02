import { digest, emptyRow, makeKey } from './inbox-model.mjs';
import { expireHeldReply, visibleHeldReply } from './held-replies.mjs';
import { access, captureTiming, channelNotificationAdmission, conversationNotice, owner } from './inbox-store.mjs';
import { runNotificationTransaction, markNotificationSeen, notifications, prepareNotifications, retireNotification } from './notifications.mjs';
import { SharedBotsStore, ownerOf } from './shared-bots.mjs';

export const becameHeld = (before, after) => after?.state === 'awaiting_approval' && before?.state !== 'awaiting_approval';

export async function heldReplyAllowed(tx, acl, task, uid, now) {
  if (!task?.heldAt || task.maintainer?.uid !== uid || task.maintainer.generation !== acl.generation ||
      task.conversationId !== acl.thread.id) return false;
  const bot = (await tx.get(acl.root.collection('sharedBots').doc(task.sharedBotId))).data();
  if (!ownerOf(bot, task.maintainer) || bot.identity.state !== 'published' || bot.identity.revision !== task.botRevision) return false;
  if (task.state !== 'awaiting_approval') return true;
  const draft = (await tx.get(acl.root.collection('heldReplies').doc(task.taskId))).data();
  const store = new SharedBotsStore(acl.root.firestore);
  return Boolean(await visibleHeldReply(store, tx, acl.root, task, bot, draft, uid, now));
}

/** Projects only approval metadata. The maintainer reads the draft through the Teams API. */
export class HeldReplyJobs {
  constructor({ db, enqueue, clock = Date.now, notificationsStartAt = 0 }) {
    Object.assign(this, { db, enqueue, clock, notificationsStartAt });
  }
  async held(teamId, taskId, heldTask) {
    const { db } = this, now = this.clock();
    const taskDoc = db.doc(`teams/${teamId}/tasks/${taskId}`);
    const initial = heldTask ?? (await taskDoc.get()).data();
    if (!initial?.maintainer || !initial.heldAt) return;
    const { uid, generation } = initial.maintainer;
    const ref = { kind: 'team', sourceId: teamId, conversationId: initial.conversationId, generation };
    const account = owner(db, uid);
    const deadline = await runNotificationTransaction(db, async tx => {
      const [taskSnap, acl] = await Promise.all([tx.get(taskDoc), access(tx, db, uid, ref)]);
      const task = taskSnap.data();
      const admission = await channelNotificationAdmission(tx, account, makeKey(ref), acl);
      if (admission && initial.messageSeq <= admission.baseline) return null;
      const notice = conversationNotice(account, emptyRow(ref), {
        id: `held:${taskId}:${initial.heldAt}`, kind: 'approval', at: initial.heldAt, cursor: initial.messageSeq ?? 0, taskId
      }, admission);
      const doc = await tx.get(notifications(account).doc(notice.id));
      const pending = task?.heldAt === initial.heldAt && task.state === 'awaiting_approval';
      if (!acl || acl.generation !== generation || !(await heldReplyAllowed(tx, acl, task, uid, now))) {
        retireNotification(tx, account, doc);
        return pending ? task.deadline : null;
      }
      if (!pending) {
        const result = { approved: 'approved', rejected: 'declined' }[task.approval?.decision] ?? 'unavailable';
        markNotificationSeen(tx, account, doc, now, result);
        return null;
      }
      if (task.deadline > now) {
        const write = await prepareNotifications(tx, account, [{
          ...notice, heldReply: true, actionUntil: task.deadline, title: acl.chat.title || 'Conversation',
          sourceLabel: acl.scope.name || '', timing: await captureTiming(tx, account, now)
        }], now, this.notificationsStartAt);
        write();
      }
      return task.deadline;
    });
    if (deadline) await this.enqueue({ type: 'heldReply', teamId, taskId }, digest('heldReply', teamId, taskId, deadline),
      Math.max(1, Math.ceil((deadline - now) / 1000) + 1));
  }
  expire(job) { return expireHeldReply(this.db, this.clock, job); }
}
