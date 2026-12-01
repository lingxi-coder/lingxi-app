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

// Firestore can retry the callback. Accumulate only within the current attempt,
// then write one atomic count/revision transform per affected account and shard.
const attempts = new WeakMap();

export async function runNotificationTransaction(db, work, options, onCommit) {
  let retries = -1;
  const { value, metrics } = await db.runTransaction(async tx => {
    retries++;
    const metrics = {
      notificationReads: 0, notificationWrites: 0, notificationReceiptReads: 0,
      notificationReceiptWrites: 0, notificationBadgeWrites: 0, notificationPresenceReads: 0
    };
    const shards = new Map();
    attempts.set(tx, shards);
    try {
      const value = await work(tx, metrics);
      for (const { ref, delta, changes } of shards.values()) {
        tx.set(ref, {
          count: FieldValue.increment(delta), revision: FieldValue.increment(1),
          changes: [...changes.values()]
        }, { merge: true });
      }
      metrics.notificationBadgeWrites = shards.size;
      return { value, metrics };
    } finally {
      attempts.delete(tx);
    }
  }, options);
  onCommit?.({ ...metrics, transactionRetries: retries });
  return value;
}

export function notificationChanged(tx, account, key, id, state, delta = 0, seenAt) {
  const ref = account.collection('notificationBadges').doc(shard(key));
  const shards = attempts.get(tx);
  let bucket = shards.get(ref.path);
  if (!bucket) {
    bucket = { ref, delta: 0, changes: new Map() };
    shards.set(ref.path, bucket);
  }
  bucket.delta += delta;
  const previous = bucket.changes.get(id);
  bucket.changes.set(id, { id, state, ...(seenAt !== undefined && !previous ? { seenAt } : {}) });
}

export async function notificationCount(tx, account) {
  const shards = await tx.get(account.collection('notificationBadges').select('count'));
  return shards.docs.reduce((sum, doc) => sum + Math.max(0, doc.data().count ?? 0), 0);
}

// Transaction callers prepare all reads before applying any writes. A receipt
// fences replay even after history retention removes the corresponding notice.
export async function prepareNotifications(tx, account, events, now, startAt, metrics) {
  const fresh = events.filter(event => event.lastActivityAt >= startAt &&
    event.lastActivityAt >= now - 30 * DAY && event.lastActivityAt <= now + 60_000);
  const marks = fresh.length ? await tx.getAll(...fresh.map(event => receipts(account).doc(event.id))) : [];
  if (metrics) metrics.notificationReceiptReads += marks.length;
  return () => fresh.forEach((event, index) => {
    const mark = marks[index];
    if (mark.data()?.admitted) return;
    const seenAt = mark.data()?.seenAt ?? null;
    tx.create(notifications(account).doc(event.id), { notificationVersion, ...event, seenAt, retained: false });
    tx.set(mark.ref, { admitted: true, seenAt, expiresAt: new Date(event.lastActivityAt + 31 * DAY) });
    notificationChanged(tx, account, event.key, event.id, 'changed', Number(seenAt === null));
    if (metrics) {
      metrics.notificationWrites++;
      metrics.notificationReceiptWrites++;
    }
  });
}

export function markNotificationSeen(tx, account, doc, now, result) {
  const event = doc.data();
  if (!isNotification(event)) return;
  const first = event.seenAt === null;
  if (!first && (!result || event.result === result)) return;
  tx.update(doc.ref, { ...(first ? { seenAt: now } : {}), ...(result ? { result } : {}) });
  notificationChanged(tx, account, event.key, doc.id, 'seen', first ? -1 : 0, result ? undefined : now);
}

export function retireNotification(tx, account, doc) {
  const event = doc.data();
  if (!isNotification(event)) return;
  tx.delete(doc.ref);
  notificationChanged(tx, account, event.key, doc.id, 'removed', event.seenAt === null ? -1 : 0);
}

export async function prepareObservedMessages(tx, account, key, generation, events, now) {
  if (!events.length) return () => {};
  const ids = events.map(event => notificationId(account, key, generation, 0, event.id));
  const docs = await tx.getAll(...ids.map(id => notifications(account).doc(id)));
  const preobserved = ids.filter((id, i) => !docs[i].exists && events[i].admissible);
  const marks = preobserved.length ? await tx.getAll(...preobserved.map(id => receipts(account).doc(id))) : [];
  const missing = new Set(marks.filter(doc => !doc.exists).map(doc => doc.id));
  return () => events.forEach((event, i) => {
    if (isNotification(docs[i].data())) markNotificationSeen(tx, account, docs[i], now);
    else if (missing.has(ids[i]))
      tx.create(receipts(account).doc(ids[i]), { seenAt: now, expiresAt: new Date(event.at + 31 * DAY) });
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

async function expirePage(db, query, deadline, apply, limit) {
  const page = await query.orderBy(deadline).limit(limit).get();
  const oldestAt = page.empty ? null : millis(page.docs[0].data()[deadline]);
  const processed = page.empty ? 0 : await runNotificationTransaction(db, async tx => {
    const docs = await tx.getAll(...page.docs.map(doc => doc.ref));
    let processed = 0;
    for (const doc of docs) if (apply(tx, doc)) processed++;
    return processed;
  });
  return { scanned: page.size, processed, oldestAt };
}

export function notificationExpiry(db, now, limit = 200) {
  const query = db.collectionGroup('inboxNotices')
    .where('notificationVersion', '==', notificationVersion).where('retainUntil', '<=', new Date(now));
  return expirePage(db, query, 'retainUntil', (tx, doc) => {
    if (!isNotification(doc.data()) || millis(doc.data().retainUntil) > now) return false;
    retireNotification(tx, doc.ref.parent.parent, doc);
    return true;
  }, limit);
}

export function expirePendingNotifications(db, now, limit = 200) {
  const query = db.collectionGroup('inboxNotices')
    .where('notificationVersion', '==', notificationVersion)
    .where('result', '==', 'pending').where('actionUntil', '<=', now);
  return expirePage(db, query, 'actionUntil', (tx, doc) => {
    const event = doc.data();
    if (!isNotification(event) || event.result !== 'pending' || millis(event.actionUntil) > now) return false;
    markNotificationSeen(tx, doc.ref.parent.parent, doc, now, 'unavailable');
    return true;
  }, limit);
}
