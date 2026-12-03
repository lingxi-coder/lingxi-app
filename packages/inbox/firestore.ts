import type { InboxWatch } from './controller.js';
import type { Firestore, QuerySnapshot } from 'firebase/firestore';
import type { InboxRowChange, InboxSignalSnapshot, NotificationBadgeChange, NotificationBadgeSnapshot } from './contracts.js';
import { listenWithRetry } from '../teams/firestore-listener.mjs';

type InboxFirestore = Pick<typeof import('firebase/firestore'), 'collection' | 'limit' | 'onSnapshot' | 'query'>;

/** Each account has sixteen dirty stamps and sixteen badge shards. Rows are served through the authorized list endpoint. */
export function watchInbox(
  sdk: InboxFirestore,
  db: Firestore,
  uid: string,
  dirty: (signals?: InboxSignalSnapshot) => void,
  badge: (count: number) => void,
  error: (e: Error) => void,
  messageBadge?: (count: number | undefined) => void,
  connection?: (online: boolean) => void,
): () => void {
  const source = (name: string) => sdk.query(sdk.collection(db, 'users', uid, name), sdk.limit(16));
  const fail = (value: { code: string }) => error(new Error(value.code));
  const signalsQuery = source('inboxSignals');
  const badgesQuery = source('inboxBadges');
  let signalsOnline = false, badgeFailed = false;
  let reportedOnline: boolean | undefined;
  const reportConnection = () => {
    const online = signalsOnline && !badgeFailed;
    if (online !== reportedOnline) { reportedOnline = online; connection?.(online); }
  };
  const stopSignals = listenWithRetry<QuerySnapshot>(
    (next, failed) => sdk.onSnapshot(signalsQuery, { includeMetadataChanges: true }, next, failed),
    (snap, recovered) => {
      signalsOnline = !snap.metadata.fromCache && !snap.metadata.hasPendingWrites;
      reportConnection();
      if (!signalsOnline) return;
      const signals: InboxSignalSnapshot = {};
      for (const doc of snap.docs) {
        const { revision, historyFloor, changes, assistantRevision } = doc.data();
        if (Number.isSafeInteger(revision) && revision >= 0)
          signals[doc.id] = { revision,
            ...(Number.isSafeInteger(historyFloor) && historyFloor >= 0 ? { historyFloor } : {}),
            ...(Array.isArray(changes) && changes.every((change): change is InboxRowChange =>
              typeof change?.key === 'string' && Number.isSafeInteger(change.revision)) ? { changes } : {}),
            ...(Number.isSafeInteger(assistantRevision) && assistantRevision >= 0 ? { assistantRevision } : {}),
          };
      }
      if (recovered) dirty();
      dirty(signals);
    },
    failure => { signalsOnline = false; reportConnection(); fail(failure); },
  );
  const stopBadges = listenWithRetry<QuerySnapshot>(
    (next, failed) => sdk.onSnapshot(badgesQuery, { includeMetadataChanges: true }, next, failed),
    (snap, recovered) => {
      badge(snap.docs.reduce((sum, doc) => sum + Math.max(0, Number(doc.data().count) || 0), 0));
      if (messageBadge && !snap.metadata.fromCache) {
        const ready = snap.docs.some(doc => doc.id === '0' && doc.data().privateChatUnreadReady === true);
        messageBadge(ready
          ? snap.docs.reduce((sum, doc) => sum + (Number(doc.data().privateChatUnreadCount) || 0), 0)
          : undefined);
      }
      if (recovered) { badgeFailed = false; reportConnection(); dirty(); }
    },
    failure => { badgeFailed = true; reportConnection(); fail(failure); },
  );
  return () => {
    stopSignals();
    stopBadges();
  };
}

/** Replay the latest account snapshots to new views while using one Firestore listener per query. */
export function shareInboxWatch(watch: InboxWatch): InboxWatch {
  type View = Parameters<InboxWatch>;
  const views = new Set<View>();
  let stop: (() => void) | undefined;
  let signals: InboxSignalSnapshot | undefined;
  let badge: number | undefined, messageBadge: number | undefined, connection: boolean | undefined;
  let heardMessageBadge = false, failure: Error | undefined;
  return (...view) => {
    views.add(view);
    if (!stop) {
      stop = watch(
        value => {
          if (value) { signals = value; if (connection) failure = undefined; }
          for (const listener of views) listener[0](value);
        },
        value => { badge = value; for (const listener of views) listener[1](value); },
        error => { failure = error; for (const listener of views) listener[2](error); },
        value => {
          messageBadge = value;
          heardMessageBadge = true;
          for (const listener of views) listener[3]?.(value);
        },
        online => {
          connection = online;
          if (online) failure = undefined;
          for (const listener of views) listener[4]?.(online);
        },
      );
    } else {
      if (connection !== undefined) view[4]?.(connection);
      if (signals) view[0](signals);
      if (badge !== undefined) view[1](badge);
      if (heardMessageBadge) view[3]?.(messageBadge);
      if (failure) view[2](failure);
    }
    return () => {
      views.delete(view);
      if (!views.size) {
        stop?.();
        stop = undefined;
        signals = undefined;
        badge = messageBadge = undefined;
        connection = undefined;
        failure = undefined;
        heardMessageBadge = false;
      }
    };
  };
}

export function watchNotifications(
  sdk: Pick<InboxFirestore, 'collection' | 'onSnapshot'>,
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
