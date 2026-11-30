import type { Firestore } from 'firebase/firestore';
import type { NotificationBadgeChange, NotificationBadgeSnapshot } from './contracts.js';

/** Each account has sixteen dirty stamps and sixteen badge shards. Rows are served through the authorized list endpoint. */
export function watchInbox(
  sdk: typeof import('firebase/firestore'),
  db: Firestore,
  uid: string,
  dirty: () => void,
  badge: (count: number) => void,
  error: (e: Error) => void,
  messageBadge?: (count: number | undefined) => void,
  connection?: (online: boolean) => void,
): () => void {
  const source = (name: string) => sdk.query(sdk.collection(db, 'users', uid, name), sdk.limit(16));
  const fail = (value: { code: string }) => error(new Error(value.code));
  const stopSignals = sdk.onSnapshot(
    source('inboxSignals'),
    { includeMetadataChanges: !!connection },
    (snap) => {
      const online = !snap.metadata.fromCache;
      connection?.(online);
      if (online) dirty();
    },
    fail,
  );
  const stopBadges = sdk.onSnapshot(
    source('inboxBadges'),
    { includeMetadataChanges: !!messageBadge },
    (snap) => {
      badge(snap.docs.reduce((sum, doc) => sum + Math.max(0, Number(doc.data().count) || 0), 0));
      if (messageBadge && !snap.metadata.fromCache) {
        const ready = snap.docs.some(doc => doc.id === '0' && doc.data().messageUnreadReady === true);
        messageBadge(ready
          ? snap.docs.reduce((sum, doc) => sum + (Number(doc.data().messageUnreadCount) || 0), 0)
          : undefined);
      }
    },
    fail,
  );
  return () => {
    stopSignals();
    stopBadges();
  };
}

export function watchNotifications(
  sdk: typeof import('firebase/firestore'),
  db: Firestore,
  uid: string,
  change: (snapshot: NotificationBadgeSnapshot) => void,
  error: (error: Error) => void = () => {},
): () => void {
  let confirmed = false;
  return sdk.onSnapshot(sdk.collection(db, 'users', uid, 'notificationBadges'),
    { includeMetadataChanges: true },
    snapshot => {
      if (snapshot.metadata.fromCache) {
        if (confirmed) {
          confirmed = false;
          error(new Error('INBOX_OFFLINE'));
        }
        return;
      }
      if (snapshot.metadata.hasPendingWrites) return;
      confirmed = true;
      const shards: NotificationBadgeSnapshot['shards'] = {};
      let count = 0;
      for (const doc of snapshot.docs) {
        const data = doc.data();
        count += Math.max(0, Number(data.count) || 0);
        const changes = Array.isArray(data.changes) ? data.changes.filter((value): value is NotificationBadgeChange =>
          typeof value?.id === 'string' && /^[0-9a-f]{64}$/u.test(value.id) &&
          (value.state === 'changed' || value.state === 'seen' || value.state === 'removed')
        ) : undefined;
        shards[doc.id] = { revision: Number(data.revision) || 0, changes };
      }
      change({ count, shards });
    },
    value => error(new Error(value.code)),
  );
}
