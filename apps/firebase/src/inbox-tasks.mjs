import { SharedBotsStore } from './shared-bots.mjs';
import { batchDocumentReads } from './firestore-document-reads.mjs';
import { capped, digest, makeKey, millis } from './inbox-model.mjs';
import { access, admissionRow, channelNotificationAdmission, conversationNotice, captureTiming, owner, prepareInboxRow } from './inbox-store.mjs';
import { runNotificationTransaction, markNotificationSeen, notificationId, notifications, prepareNotifications, retireNotification,
  taskNotificationEvent } from './notifications.mjs';

export async function taskAllowed(tx, db, acl, task, uid) {
  if (!task?.maintainer?.uid || task.requester?.uid !== uid || task.requester.generation !== acl.generation)
    return false;
  if (task.optional && acl.chat.kind !== 'bot_dm' && !task.replyId) return false;
  const [bot, maintainer] = await tx.getAll(
    acl.root.collection('sharedBots').doc(task.sharedBotId),
    acl.root.collection('members').doc(task.maintainer.uid)
  );
  const ledger = new SharedBotsStore(db);
  if (
    !bot.exists ||
    maintainer.data()?.generation !== task.maintainer.generation ||
    !ledger.requesterAuthorized(bot.data(), task)
  )
    return false;
  try {
    await ledger.validateTask(tx, acl.root, task);
    return true;
  } catch (e) {
    if (e.status === 403) return false;
    throw e;
  }
}
const failures = new Set(['failed', 'authorization_required', 'needs_reconciliation', 'interrupted']);
export const bootstrapTaskStates = ['waiting', ...failures];
export function taskFailureVersion(task) {
  return failures.has(task?.state) ? `${task.state}:${task.epoch ?? 0}:${millis(task.finishedAt ?? task.createdAt)}` : null;
}
export async function projectTask(store, { uid, ref, taskId }, enqueue) {
  const { db } = store,
    now = store.clock(),
    account = owner(db, uid),
    doc = account.collection('inbox').doc(makeKey(ref));
  const expires = await runNotificationTransaction(db, async tx => {
    const reader = batchDocumentReads(tx);
    const [acl, beforeDoc] = await Promise.all([access(reader, db, uid, ref), reader.get(doc)]);
    if (!acl || acl.generation !== ref.generation) return null;
    const [taskDoc, admission] = await Promise.all([
      reader.get(acl.root.collection('tasks').doc(taskId)),
      channelNotificationAdmission(reader, account, doc.id, acl)
    ]);
    const task = taskDoc.data();
    if (task && (task.conversationId !== acl.thread.id || (admission && task.messageSeq <= admission.baseline))) return null;
    const epoch = admission?.floor ? `${acl.generation}-${admission.floor}` : String(acl.generation);
    const marks = doc.collection('epochs').doc(epoch).collection('inboxTaskMarks');
    const marker = marks.doc(taskId);
    const [markerDoc, live] = await Promise.all([reader.get(marker), taskAllowed(reader, db, acl, task, uid)]);
    const previous = markerDoc.data();
    const wait =
      // A task that waits for another Bot's reply waits for no person: nothing is asked of anyone.
      live && task.state === 'waiting' && task.deadline > now && task.currentWaitKind !== 'delegation'
        ? (await reader.get(acl.root.collection('waits').doc(task.currentWaitId))).data()
        : null;
    const failureVersion = live ? taskFailureVersion(task) : null;
    let kind;
    if (wait?.state === 'pending') kind = wait.kind === 'tool_approval' ? 'approval' : 'input';
    else if (failureVersion) kind = 'failure';
    else if (live && task.state === 'completed' && task.replyId) kind = 'completion';
    const revision = kind === 'approval' || kind === 'input' ? task.currentWaitId : (failureVersion ?? kind ?? 'closed');
    if (previous?.revision === revision || (!kind && !previous))
      return wait?.state === 'pending' ? task.deadline : null;
    const before = beforeDoc.data();
    const row = before?.ref.generation === acl.generation ? { ...before }
      : admissionRow({ ...ref, generation: acl.generation }, admission);
    const [pending, failed] = await Promise.all([
      tx.get(marks.where('pendingUntil', '>', now).limit(101)),
      tx.get(marks.where('kind', '==', 'failure').limit(2))
    ]);
    const other = pending.docs.filter(d => d.id !== taskId),
      approval = kind === 'approval' || other.some(d => d.data().kind === 'approval');
    row.pendingActionCount = capped(other.length + Number(wait?.state === 'pending'));
    if (['approval', 'input'].includes(kind) || ['approval', 'input'].includes(previous?.kind)) {
      row.pendingActionRevision = (row.pendingActionRevision ?? 0) + 1;
      row.pendingActionAt = millis(wait?.createdAt ?? now);
    }
    const hasFailure = kind === 'failure' || failed.docs.some(d => d.id !== taskId);
    row.state = row.pendingActionCount
      ? approval
        ? 'waiting_for_approval'
        : 'waiting_for_input'
      : hasFailure
        ? 'failed'
        : 'idle';
    delete row.attentionKind;
    if (hasFailure) row.attentionKind = 'failure';
    const mid = wait?.messageId ?? task?.replyId;
    const m = mid ? (await reader.get(acl.thread.collection('messages').doc(mid))).data() : null;
    const cursor = m?.seq ?? task?.messageSeq ?? row.sourceCursor;
    let writeNotice, handled, result;
    const revoked = !live && previous
      ? await tx.get(notifications(account).doc(notificationId(account, row.key, acl.generation, 0,
        taskNotificationEvent(taskId, previous.revision), admission?.floor)))
      : null;
    if (live && ['approval', 'input'].includes(previous?.kind)) {
      const closedWait = (await reader.get(acl.root.collection('waits').doc(previous.revision))).data();
      if (closedWait && (closedWait.state !== 'pending' || millis(previous.pendingUntil) <= now)) {
        result = { approve: 'approved', deny: 'declined' }[closedWait.decision] ??
          (closedWait.state === 'resolved' ? 'processed' : 'unavailable');
        if (result) handled = await tx.get(notifications(account).doc(notificationId(account, row.key,
          acl.generation, 0, taskNotificationEvent(taskId, previous.revision), admission?.floor)));
      }
    }
    if (kind) {
      const at = failureVersion ? task.finishedAt ?? task.createdAt
        : wait?.createdAt ?? task.deliveredAt ?? task.finishedAt ?? task.createdAt;
      const notice = conversationNotice(account, { ...row, title: row.title || acl.chat.title, sourceLabel: row.sourceLabel || acl.scope.name }, {
          kind,
          timing: await captureTiming(tx, account, now),
          cursor,
          taskId,
          ...(failureVersion ? { taskFailureVersion: failureVersion } : {}),
          ...(mid ? { messageId: mid } : {}),
          waitId: task.currentWaitId ?? null,
          id: taskNotificationEvent(taskId, revision),
          at: millis(at)
        }, admission);
      if (notice.kind === 'completion') {
        row.completionId = notice.id;
        row.completionAt = notice.lastActivityAt;
      }
      writeNotice = await prepareNotifications(tx, account, [notice], now, store.notificationsStartAt);
    }
    const write = await prepareInboxRow(tx, account, doc, before, row, now);
    if (handled?.data()?.result === 'pending') markNotificationSeen(tx, account, handled, now, result);
    if (revoked) retireNotification(tx, account, revoked);
    writeNotice?.();
    if (kind) tx.set(marker, { revision, kind, pendingUntil: wait ? task.deadline : 0 });
    else tx.delete(marker);
    write();
    return wait ? task.deadline : null;
  });
  if (expires)
    await enqueue(
      { type: 'task', uid, ref, taskId },
      digest('expiry', uid, ref, taskId, expires),
      Math.max(1, Math.ceil((expires - now) / 1000))
    );
}
