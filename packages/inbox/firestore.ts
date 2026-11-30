import type { Firestore } from 'firebase/firestore';

/** Each account has sixteen dirty stamps and sixteen badge shards. Rows are served through the authorized list endpoint. */
export function watchInbox(
  sdk: typeof import('firebase/firestore'),
  db: Firestore,
  uid: string,
  dirty: () => void,
  badge: (count: number) => void,
  error: (e: Error) => void,
  messageBadge?: (count: number | undefined) => void,
): () => void {
  const source = (name: string) => sdk.query(sdk.collection(db, 'users', uid, name), sdk.limit(16));
  const fail = (value: { code: string }) => error(new Error(value.code));
  const stopSignals = sdk.onSnapshot(
    source('inboxSignals'),
    (snap) => {
      if (!snap.metadata.fromCache) dirty();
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
  change: () => void,
  error: (error: Error) => void = () => {},
): () => void {
  return sdk.onSnapshot(sdk.collection(db, 'users', uid, 'notificationBadges'),
    { includeMetadataChanges: true },
    snapshot => { if (!snapshot.metadata.fromCache) change(); },
    value => error(new Error(value.code)),
  );
}
