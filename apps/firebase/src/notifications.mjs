import { FieldValue } from 'firebase-admin/firestore';
import { DAY, digest, millis, shard } from './inbox-model.mjs';

export const notificationVersion = 2;
export const notificationId = (account, key, generation, consent, event) =>
  digest('notification', account.id, key, generation, consent, event);
export const invitationKey = offerId => `invite:${offerId}`;
export const invitationId = (account, offerId, version) =>
  notificationId(account, invitationKey(offerId), 0, 0, version);
export const isNotification = data => data?.notificationVersion === notificationVersion;
export const notifications = account => account.collection('inboxNotices');
const receipts = account => account.collection('notificationReceipts');

export function notificationChanged(tx, account, key, delta = 0) {
  const id = shard(key);
  tx.set(account.collection('notificationBadges').doc(id), {
    revision: FieldValue.increment(1),
    count: FieldValue.increment(delta)
  }, { merge: true });
}

export async function notificationCount(tx, account) {
  const shards = await tx.get(account.collection('notificationBadges'));
  return shards.docs.reduce((sum, doc) => sum + Math.max(0, doc.data().count ?? 0), 0);
}

// Transaction callers prepare all reads before applying any writes. A receipt
// fences replay even after history retention removes the corresponding notice.
export async function prepareNotifications(tx, account, events, now, startAt) {
  const fresh = events.filter(event => event.lastActivityAt >= startAt &&
    event.lastActivityAt >= now - 30 * DAY && event.lastActivityAt <= now + 60_000);
  const marks = fresh.length ? await tx.getAll(...fresh.map(event => receipts(account).doc(event.id))) : [];
  return () => fresh.forEach((event, index) => {
    const mark = marks[index];
    if (mark.data()?.admitted) return;
    const seenAt = mark.data()?.seenAt ?? null;
    tx.create(notifications(account).doc(event.id), { notificationVersion, ...event, seenAt });
    tx.set(mark.ref, { admitted: true, seenAt, expiresAt: new Date(event.lastActivityAt + 31 * DAY) });
    notificationChanged(tx, account, event.key, Number(seenAt === null));
  });
}

export function markNotificationSeen(tx, account, doc, now, result) {
  const event = doc.data();
  if (!isNotification(event)) return;
  const first = event.seenAt === null;
  if (!first && (!result || event.result === result)) return;
  tx.update(doc.ref, { ...(first ? { seenAt: now } : {}), ...(result ? { result } : {}) });
  notificationChanged(tx, account, event.key, first ? -1 : 0);
}

export function retireNotification(tx, account, doc) {
  const event = doc.data();
  if (!isNotification(event)) return;
  tx.delete(doc.ref);
  notificationChanged(tx, account, event.key, event.seenAt === null ? -1 : 0);
}

export async function prepareObservedMessages(tx, account, key, generation, events, now) {
  if (!events.length) return () => {};
  const ids = events.map(event => notificationId(account, key, generation, 0, event.id));
  const docs = await tx.getAll(...ids.map(id => notifications(account).doc(id)), ...ids.map(id => receipts(account).doc(id)));
  return () => events.forEach((event, i) => {
    const doc = docs[i], mark = docs[i + ids.length];
    if (isNotification(doc.data())) markNotificationSeen(tx, account, doc, now);
    else if (!mark.exists) {
      tx.create(mark.ref, { seenAt: now, expiresAt: new Date(event.at + 31 * DAY) });
    }
  });
}

export function invitationNotice(account, offerId, offer, now) {
  return {
    id: invitationId(account, offerId, offer.version),
    key: invitationKey(offerId),
    kind: 'invite',
    offerId,
    offerVersion: offer.version,
    generation: 0,
    through: 0,
    title: offer.teamName,
    sourceLabel: offer.fromName,
    result: 'pending',
    lastActivityAt: now,
    actionUntil: millis(offer.expiresAt),
    retainUntil: new Date(now + 30 * DAY),
    deliverUntil: new Date(now + 3600_000)
  };
}

export async function notificationExpiry(db, now, limit = 200) {
  const page = await db.collectionGroup('inboxNotices')
    .where('notificationVersion', '==', notificationVersion)
    .where('retainUntil', '<=', new Date(now)).limit(limit).get();
  if (page.empty) return false;
  await db.runTransaction(async tx => {
    const docs = await tx.getAll(...page.docs.map(doc => doc.ref));
    for (const doc of docs) {
      if (doc.exists && millis(doc.data().retainUntil) <= now)
        retireNotification(tx, doc.ref.parent.parent, doc);
    }
  });
  return page.size === limit;
}

export async function expirePendingNotifications(db, now, limit = 200) {
  const page = await db.collectionGroup('inboxNotices')
    .where('notificationVersion', '==', notificationVersion)
    .where('result', '==', 'pending').where('actionUntil', '<=', now).limit(limit).get();
  if (page.empty) return false;
  await db.runTransaction(async tx => {
    const docs = await tx.getAll(...page.docs.map(doc => doc.ref));
    for (const doc of docs) {
      const event = doc.data();
      if (isNotification(event) && event.result === 'pending' && millis(event.actionUntil) <= now)
        markNotificationSeen(tx, doc.ref.parent.parent, doc, now, 'unavailable');
    }
  });
  return page.size === limit;
}
