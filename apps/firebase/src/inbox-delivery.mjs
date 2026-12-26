import { randomUUID } from 'node:crypto';
import { batchDocumentReads } from './firestore-document-reads.mjs';
import { DAY, deliveryTime, alertEnabled, digest, emptyRow, millis, splitKey } from './inbox-model.mjs';
import { taskAllowed, taskFailureVersion } from './inbox-tasks.mjs';
import { buildPushMessage } from './push.mjs';
import { captureTiming, noticeAdmissionMatches, noticeData, noticeSource, owner } from './inbox-store.mjs';
import { pooled } from './async-work.mjs';
import { runNotificationTransaction, isNotification, notificationChanged, notificationCount, notifications, notificationVersion, retireNotification } from './notifications.mjs';
import { heldReplyAllowed } from './held-reply-jobs.mjs';
import { pendingInvitationOffer } from './invitation-offers.mjs';

export function eligible(event, row, now) {
  if (
    !row ||
    row.ref.generation !== event.generation ||
    row.archived ||
    !alertEnabled(row.notificationMode, event.kind) ||
    millis(event.deliverUntil) <= now ||
    millis(event.retainUntil) <= now ||
    event.seenAt !== null
  )
    return false;
  if (event.kind === 'input' || event.kind === 'approval') {
    if (event.heldReply) return millis(event.actionUntil) > now;
    const observed =
      event.pendingActionRevision > 0 &&
      (row.pendingReadRevision ?? 0) >= event.pendingActionRevision &&
      (row.pendingReadThrough ?? -1) >= event.through;
    if (observed || row.pendingActionCount === 0) return false;
    if (event.taskId) return true; // The current Team wait is checked below.
    return event.result === 'pending' && Boolean(event.assistantActionId &&
      row.assistantPendingActions?.some(action => action.id === event.assistantActionId && action.kind === event.kind));
  }
  if (
    event.failureRevision !== undefined &&
    (row.state !== 'failed' || row.failureRevision !== event.failureRevision)
  )
    return false;
  if (event.failureRevision !== undefined && row.failureReadRevision === event.failureRevision) return false;
  if (
    event.kind === 'completion' &&
    row.completionId &&
    row.completionId !== event.id &&
    row.completionAt >= event.lastActivityAt &&
    row.completionAt <= event.lastActivityAt + 5000
  )
    return false;
  return true;
}
const deliveryLeaseMs = 60_000;
const foregroundGraceMs = 15_000;
const historyLimit = 1000;
const retentionPageSize = 40;
const safeTarget = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(id);

function foregroundDeliveryTime(event, presence, now) {
  if (presence?.foreground && presence.key === event.key && presence.generation === event.generation &&
      millis(presence.expiresAt) > now)
    return event.lastActivityAt + foregroundGraceMs;
  return 0;
}

function eligibleDevice(device, uid, revision, kind, now) {
  return device?.uid === uid && device.notificationsEnabled && device.fcmInstallationId &&
    (device.notificationBindingRevision ?? device.revision) <= revision && revision <= device.revision &&
    millis(device.expiresAt) > now && !device.disabledNotificationKinds?.includes(kind);
}
export async function authorizedTargets(tx, db, uid, acl, event, now) {
  const target = {};
  if (!acl.thread) return target;
  if (safeTarget(event.taskId)) {
    const task = noticeData(tx, await tx.get(acl.root.collection('tasks').doc(event.taskId)));
    if (event.heldReply) {
      if (!(await heldReplyAllowed(tx, acl, task, uid, now))) return target;
    } else if (
      !(await taskAllowed(tx, db, acl, task, uid)) ||
      (event.result === 'pending' && (task.state !== 'waiting' || task.currentWaitId !== event.waitId))
    )
      return target;
    target.taskId = event.taskId;
  }
  if (safeTarget(event.messageId)) {
    const m = noticeData(tx, await tx.get(acl.thread.collection('messages').doc(event.messageId)));
    if (m && !m.recalled) target.messageId = event.messageId;
  }
  return target;
}
export async function inspectNotice(tx, db, uid, event, now) {
  if (!isNotification(event) || event.seenAt !== null || millis(event.deliverUntil) <= now || millis(event.retainUntil) <= now)
    return false;
  const account = owner(db, uid);
  if (event.kind === 'invite') {
    return Boolean(await pendingInvitationOffer(tx, db, uid, event, now));
  }
  const ref = splitKey(event.key);
  const [acl, doc] = await Promise.all([
    noticeSource(tx, db, uid, ref),
    tx.get(account.collection('inbox').doc(event.key))
  ]);
  if (
    acl?.generation !== event.generation ||
    (ref.kind === 'assistant' &&
      (acl.conversationConsentRevision ?? 0) !== (event.conversationConsentRevision ?? 0)) ||
    !eligible(event, noticeData(tx, doc) ?? (event.heldReply ? emptyRow({ ...ref, generation: event.generation }) : null), now)
  )
    return false;
  if (!acl.thread) return true;
  if (!await noticeAdmissionMatches(tx, account, acl, event)) return false;
  if (event.messageId) {
    const message = noticeData(tx, await tx.get(acl.thread.collection('messages').doc(event.messageId)));
    if (!message || message.recalled || message.author?.uid === uid) return false;
    if (message.author?.kind === 'user' && !event.taskId) {
      const change = event.sourceEventId;
      const [sender, receipt] = await tx.getAll(
        acl.root.collection('members').doc(message.author.uid),
        acl.thread.collection('changes').doc(event.createChangeId ?? message.changeId)
      );
      const creation = noticeData(tx, receipt);
      if (
        !sender.exists ||
        !creation || creation.messageId !== change ||
        creation.operation !== 'create' ||
        noticeData(tx, sender).generation !== creation.generation ||
        !acl.chat.memberUids.includes(message.author.uid)
      )
        return false;
    }
  }
  if (event.taskId) {
    const task = noticeData(tx, await tx.get(acl.root.collection('tasks').doc(event.taskId)));
    if (event.heldReply)
      return task?.state === 'awaiting_approval' && task.deadline > now && await heldReplyAllowed(tx, acl, task, uid, now);
    if (
      !(await taskAllowed(tx, db, acl, task, uid)) ||
      (event.kind === 'failure' && (!event.taskFailureVersion || event.taskFailureVersion !== taskFailureVersion(task))) ||
      (['input', 'approval'].includes(event.kind) &&
        (task.state !== 'waiting' || task.currentWaitId !== event.waitId || task.deadline <= now))
    )
      return false;
  }
  return true;
}
export function notificationPushMessage(device, id, event, now, count) {
  const message = buildPushMessage(device, {
    title: 'LingXi',
    body: event.kind === 'invite' ? 'Team invitation' : 'Conversation update',
    route: 'notifications/' + id,
    ttlSeconds: Math.max(1, Math.min(3600, Math.floor((millis(event.deliverUntil) - now) / 1000))),
    collapseKey: 'notification:' + digest(event.key).slice(0, 32),
    data: { kind: 'notification', eventKind: event.kind, notificationId: id }
  }, now);
  if (count !== undefined) message.apns.payload.aps.badge = count;
  return message;
}

export class InboxDelivery {
  constructor({ db, pushStore, messaging, enqueue, clock = Date.now, observeUnknown = () => {} }) {
    Object.assign(this, { db, pushStore, messaging, enqueue, clock, observeUnknown });
  }
  async onNotice(uid, id) {
    const account = owner(this.db, uid),
      history = notifications(account);
    const now = this.clock(),
      notice = history.doc(id);
    // Freeze the fallback for this event. A device going idle or receiving a
    // push before the deadline does not shorten another device's waiting time.
    const event = await runNotificationTransaction(this.db, async tx => {
      const initial = (await tx.get(notice)).data();
      if (!isNotification(initial)) return null;
      if (initial.timing) return initial;
      const timing = await captureTiming(tx, account, now);
      tx.update(notice, { timing });
      notificationChanged(tx, account, initial.key, id, 'changed');
      return { ...initial, timing };
    });
    if (!event) return;
    const permitted =
      millis(event.deliverUntil) > now &&
      (await this.db.runTransaction(tx => inspectNotice(batchDocumentReads(tx), this.db, uid, event, now), { readOnly: true }));
    if (permitted) {
      const devices = await this.pushStore.active(uid);
      await pooled(devices, async device => {
        const due = deliveryTime(event, device.id);
        await this.enqueue(
          { type: 'notificationDeliver', uid, id, deviceId: device.id, revision: device.revision },
          digest(id, device.id),
          Math.max(0, Math.ceil((due - now) / 1000))
        );
      });
    }
    // All notices visible before this bucket closes can be drained together.
    const bucket = Math.floor(now / 5000);
    const delay = Math.max(1, Math.ceil(((bucket + 1) * 5000 - this.clock()) / 1000));
    await this.enqueue({ type: 'notificationRetention', uid }, digest('retention', uid, bucket), delay);
  }

  async retain(uid) {
    const account = owner(this.db, uid);
    const history = notifications(account).where('notificationVersion', '==', notificationVersion);
    const more = await runNotificationTransaction(this.db, async tx => {
      const now = this.clock();
      const live = await tx.get(history.where('retainUntil', '>', new Date(now))
        .limit(historyLimit + retentionPageSize).count());
      let excess = live.data().count - historyLimit;
      if (excess <= 0) return false;
      const page = await tx.get(history.orderBy('lastActivityAt').limit(retentionPageSize)
        .select('notificationVersion', 'key', 'seenAt', 'retainUntil'));
      for (const doc of page.docs) {
        if (millis(doc.data().retainUntil) > now) {
          if (excess === 0) break;
          excess--;
        }
        retireNotification(tx, account, doc);
      }
      // A page can also drain already-expired rows. The capped count leaves a
      // continuation when it may have omitted a larger overflow.
      return page.size === retentionPageSize &&
        (excess > 0 || live.data().count === historyLimit + retentionPageSize);
    });
    if (more) await this.enqueue({ type: 'notificationRetention', uid });
  }
  async deliver({ uid, id, deviceId, revision }) {
    const account = owner(this.db, uid),
      notice = notifications(account).doc(id);
    const attempt = account.collection('inboxDeliveryKeys').doc(digest(id, deviceId));
    const now = this.clock();
    const claimId = randomUUID();
    const event = await this.db.runTransaction(async tx => {
      const [e, record, presence] = await tx.getAll(
        notice,
        attempt,
        account.collection('inboxPresence').doc(deviceId)
      );
      const previous = record.data();
      if (previous?.state === 'sending') {
        if (previous.leaseUntil > now) return { deferredUntil: previous.leaseUntil };
        tx.update(attempt, { state: 'unknown' });
        return { unknown: true };
      }
      if (previous && previous.state !== 'retry' && !(previous.state === 'claimed' && previous.claimId))
        return null;
      if (!(await inspectNotice(batchDocumentReads(tx), this.db, uid, e.data(), now))) return null;
      const v = e.data();
      const due = Math.max(deliveryTime(v, deviceId), foregroundDeliveryTime(v, presence.data(), now),
        previous?.state === 'claimed' ? previous.leaseUntil : 0);
      if (due > now) return { deferredUntil: due };
      tx.set(attempt, {
        notificationVersion, state: 'claimed', claimId, at: now,
        leaseUntil: now + deliveryLeaseMs, expiresAt: new Date(now + 7 * DAY)
      });
      return v;
    });
    if (!event) return;
    if (event.unknown) {
      this.observeUnknown({ attempt: attempt.id });
      return;
    }
    const defer = due => this.enqueue(
      { type: 'notificationDeliver', uid, id, deviceId, revision },
      digest('deferred', id, deviceId, due),
      Math.max(1, Math.ceil((due - this.clock()) / 1000))
    );
    if (event.deferredUntil) return defer(event.deferredUntil);
    const registration = this.pushStore.device(deviceId);
    let device, message, sendUntil;
    try {
      device = (await registration.get()).data();
      const dispatch = await this.db.runTransaction(async tx => {
        const [claimDoc, liveDoc, current] = await tx.getAll(attempt, account.collection('inboxPresence').doc(deviceId), notice);
        const claim = claimDoc.data(), latest = current.data();
        const time = this.clock();
        if (claim?.claimId !== claimId || claim.state !== 'claimed') return null;
        if (claim.leaseUntil <= time) throw new Error('DELIVERY_LEASE_EXPIRED');
        if (!eligibleDevice(device, uid, revision, event.kind, time) ||
            !(await inspectNotice(batchDocumentReads(tx), this.db, uid, latest, time))) {
          tx.update(attempt, { state: 'skipped' });
          return null;
        }
        const deferredUntil = foregroundDeliveryTime(latest, liveDoc.data(), time);
        if (deferredUntil > time) {
          tx.update(attempt, { state: 'retry' });
          return { deferredUntil };
        }
        const count = device.platform === 'android' ? undefined : await notificationCount(tx, account);
        return { count, event: latest, leaseUntil: claim.leaseUntil, updateTime: claimDoc.updateTime };
      });
      if (!dispatch) return;
      if (dispatch.deferredUntil) return defer(dispatch.deferredUntil);

      // Keep the claim recoverable across the last cross-database read and
      // message preparation. The version check fences any newer claimant.
      device = (await registration.get()).data();
      const time = this.clock();
      if (dispatch.leaseUntil <= time) throw new Error('DELIVERY_LEASE_EXPIRED');
      const ifClaimStillOwned = { lastUpdateTime: dispatch.updateTime };
      sendUntil = Math.min(millis(dispatch.event.deliverUntil), millis(dispatch.event.retainUntil), millis(device?.expiresAt));
      if (!eligibleDevice(device, uid, revision, dispatch.event.kind, time) || sendUntil <= time) {
        await attempt.update({ state: 'skipped' }, ifClaimStillOwned);
        return;
      }
      message = notificationPushMessage(device, id, dispatch.event, time,
        device.platform === 'android' ? undefined : dispatch.count);
      // After this write the provider outcome may be unknown. Call FCM
      // immediately so every earlier interruption can reclaim the lease.
      await attempt.update({ state: 'sending' }, ifClaimStillOwned);
    } catch (error) {
      try {
        await this.db.runTransaction(async tx => {
          const live = (await tx.get(attempt)).data();
          if (live?.claimId === claimId && ['claimed', 'sending'].includes(live.state))
            tx.update(attempt, { state: 'retry' });
        });
      } catch {
        // A claim remains recoverable. An unacknowledged send fence is ambiguous.
      }
      throw error;
    }
    if (sendUntil <= this.clock()) {
      await attempt.update({ state: 'skipped' });
      return;
    }
    try {
      await this.messaging.send(message);
    } catch (error) {
      if (
        ['messaging/server-unavailable', 'messaging/quota-exceeded', 'messaging/message-rate-exceeded'].includes(
          error.code
        )
      ) {
        await attempt.update({ state: 'retry' });
        throw error;
      }
      if (
        ['messaging/registration-token-not-registered', 'messaging/invalid-registration-token'].includes(error.code)
      ) {
        let rotated;
        try {
          const latest = (await registration.get()).data();
          rotated = eligibleDevice(latest, uid, revision, message.data.eventKind, this.clock()) &&
            latest.fcmInstallationId !== device.fcmInstallationId;
          if (!rotated) await this.pushStore.invalidate({ id: deviceId, ...device });
        } catch (registrationError) {
          await attempt.update({ state: 'retry' });
          throw registrationError;
        }
        if (rotated) {
          await attempt.update({ state: 'retry' });
          throw error;
        }
      }
      await attempt.update({ state: 'failed' });
      return;
    }
    await attempt.update({ state: 'sent' });
  }
}
