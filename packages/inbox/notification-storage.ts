import { INBOX_PAGE_SIZE, type InboxCursor, type InboxNotice, type NotificationCount, type NotificationReceiptPageRequest } from './contracts.js';

export type ReceiptPageIntent = NotificationReceiptPageRequest & { id: string };
export type NotificationIntent =
  | ReceiptPageIntent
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
  legacyCount?: boolean;
  pagedSessionReceipts?: boolean;
  localCount: number;
  localSessions?: NotificationCount['localSessions'];
  cloudSessions?: NotificationCount['cloudSessions'];
  countAt: number;
  countUnverifiedIds?: string[];
  confirmingIds?: string[];
  revisions?: Record<string, number>;
  invalidated?: { id: string; local: boolean }[];
}

export interface NotificationCachePatch {
  metadata: Omit<NotificationCache, 'rows'>;
  upsert: CachedNotification[];
  remove: string[];
}

export interface NotificationStorage {
  read(uid: string): Promise<{ cache?: NotificationCache; queue: NotificationIntent[] }>;
  cache(uid: string, patch?: NotificationCachePatch): Promise<void>;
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
    const open = indexedDB.open('lingxi-notifications-v2', 2);
    let blocked = false;
    open.onblocked = () => {
      blocked = true;
      reject(new Error('NOTIFICATION_STORAGE_FAILED'));
    };
    open.onupgradeneeded = () => {
      const db = open.result;
      if (db.objectStoreNames.contains('cache')) db.deleteObjectStore('cache');
      db.createObjectStore('cache');
      db.createObjectStore('rows', { keyPath: ['uid', 'id'] }).createIndex('uid', 'uid');
      if (!db.objectStoreNames.contains('outbox')) {
        db.createObjectStore('outbox', { keyPath: ['uid', 'id'] }).createIndex('uid', 'uid');
        db.createObjectStore('leases');
      }
    };
    open.onsuccess = () => {
      if (blocked) {
        open.result.close();
        database = undefined;
        return;
      }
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
  read: uid => transact(['cache', 'rows', 'outbox'], 'readonly', (tx, send) => {
    const result: { cache?: NotificationCache; queue: NotificationIntent[] } = { cache: undefined, queue: [] };
    const cache = tx.objectStore('cache').get(uid);
    const rows = tx.objectStore('rows').index('uid').getAll(uid);
    rows.onsuccess = () => {
      if (cache.result) result.cache = { ...cache.result, rows: rows.result.map(entry => entry.row) };
    };
    const outbox = tx.objectStore('outbox').index('uid').getAll(uid);
    outbox.onsuccess = () => { result.queue = outbox.result; };
    send(result);
  }),
  cache: (uid, patch) => transact(['cache', 'rows'], 'readwrite', tx => {
    const cache = tx.objectStore('cache'), rows = tx.objectStore('rows');
    if (patch) {
      for (const id of patch.remove) rows.delete([uid, id]);
      for (const row of patch.upsert) rows.put({ uid, id: row.item.id, row });
      cache.put(patch.metadata, uid);
    } else {
      cache.delete(uid);
      const keys = rows.index('uid').openKeyCursor(IDBKeyRange.only(uid));
      keys.onsuccess = () => {
        const cursor = keys.result;
        if (cursor) {
          rows.delete(cursor.primaryKey);
          cursor.continue();
        }
      };
    }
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
