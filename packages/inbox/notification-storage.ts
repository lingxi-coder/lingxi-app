import { INBOX_PAGE_SIZE, type InboxCursor, type InboxNotice } from './contracts.js';

export type NotificationIntent =
  | { id: string; action: 'notificationSeen'; noticeId: string }
  | { id: string; action: 'notificationObserved'; key: string; generation: number; messageId: string };

export interface CachedNotification {
  item: InboxNotice;
  verifiedAt: number;
  local?: boolean;
}

export interface NotificationCache {
  rows: CachedNotification[];
  next?: InboxCursor | null;
  paged: boolean;
  cloudCount: number;
  localCount: number;
  countAt: number;
  countUnverifiedIds?: string[];
  revisions?: Record<string, number>;
  invalidated?: { id: string; local: boolean }[];
}

export interface NotificationStorage {
  read(uid: string): Promise<{ cache?: NotificationCache; queue: NotificationIntent[] }>;
  cache(uid: string, value?: NotificationCache): Promise<void>;
  admit(uid: string, intents: readonly NotificationIntent[]): Promise<void>;
  claim(uid: string, owner: string): Promise<{ items?: NotificationIntent[]; until?: number }>;
  finish(uid: string, owner: string, consumed?: readonly string[]): Promise<void>;
}

const leaseDuration = 45_000;
let database: Promise<IDBDatabase> | undefined;
let oldDatabaseDeletionStarted = false;

function openDatabase() {
  // An old tab may hold the old database open. Its deletion must never gate startup.
  if (!oldDatabaseDeletionStarted) {
    const deletion = indexedDB.deleteDatabase('lingxi-notifications');
    oldDatabaseDeletionStarted = true;
    deletion.onerror = () => { oldDatabaseDeletionStarted = false; };
  }
  return (database ??= new Promise((resolve, reject) => {
    const open = indexedDB.open('lingxi-notifications-v2', 1);
    open.onupgradeneeded = () => {
      const db = open.result;
      db.createObjectStore('cache');
      db.createObjectStore('outbox', { keyPath: ['uid', 'id'] }).createIndex('uid', 'uid');
      db.createObjectStore('leases');
    };
    open.onsuccess = () => {
      open.result.onversionchange = () => {
        open.result.close();
        database = undefined;
      };
      resolve(open.result);
    };
    open.onerror = () => { database = undefined; reject(open.error); };
  }));
}

async function transact<T>(
  names: string[],
  mode: IDBTransactionMode,
  run: (tx: IDBTransaction, result: (value: T) => void) => void,
): Promise<T> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(names, mode);
    let result: T;
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(tx.error ?? new Error('NOTIFICATION_STORAGE_FAILED'));
    run(tx, value => { result = value; });
  });
}

export const browserNotificationStorage: NotificationStorage = {
  read: uid => transact(['cache', 'outbox'], 'readonly', (tx, send) => {
    const result: { cache?: NotificationCache; queue: NotificationIntent[] } = { queue: [] };
    const cache = tx.objectStore('cache').get(uid);
    cache.onsuccess = () => { result.cache = cache.result; };
    const outbox = tx.objectStore('outbox').index('uid').getAll(uid);
    outbox.onsuccess = () => { result.queue = outbox.result; };
    send(result);
  }),
  cache: (uid, value) => transact(['cache'], 'readwrite', tx => {
    const store = tx.objectStore('cache');
    if (value) store.put(value, uid);
    else store.delete(uid);
  }),
  admit: (uid, intents) => transact(['outbox'], 'readwrite', tx => {
    const store = tx.objectStore('outbox');
    for (const intent of intents) store.put({ ...intent, uid });
  }),
  claim: (uid, owner) => transact(['outbox', 'leases'], 'readwrite', (tx, send) => {
    const leases = tx.objectStore('leases'), lease = leases.get(uid);
    lease.onsuccess = () => {
      const now = Date.now();
      if (lease.result?.owner !== owner && lease.result?.until > now) {
        send({ until: lease.result.until });
        return;
      }
      const queue = tx.objectStore('outbox').index('uid').getAll(uid, INBOX_PAGE_SIZE);
      queue.onsuccess = () => {
        const items: NotificationIntent[] = queue.result;
        if (items.length) leases.put({ owner, until: now + leaseDuration }, uid);
        send({ items });
      };
    };
  }),
  finish: (uid, owner, consumed = []) => transact(['outbox', 'leases'], 'readwrite', tx => {
    const leases = tx.objectStore('leases'), lease = leases.get(uid);
    lease.onsuccess = () => {
      if (lease.result?.owner !== owner) return;
      const queue = tx.objectStore('outbox');
      for (const id of consumed) queue.delete([uid, id]);
      leases.delete(uid);
    };
  }),
};
