import { pendingCommands, projectionKey, type PendingCommands, type CommandStorage, type MessageScope } from './messages.js';

const journal = 'commands';
const deliverable = 'pending-scopes';

// Only keys are used for discovery. The journal keeps failed commands and receipts as before.
function hasWork(command: PendingCommands) {
  return command.outbox.some(item => item && !item.error) || (command.creation && !command.creation.error) || !!command.cancellations?.length;
}

/** Pending HTTP commands and bounded acceptance metadata. Accepted message bodies belong to Firestore. */
export function indexedDbCommandStorage(): CommandStorage {
  const listeners = new Set<{ key: string; callback: () => void }>();
  const accounts = new Set<{ prefix: string; callback: (key: string) => void; disconnected?: () => void }>();
  let channel: BroadcastChannel | undefined;
  function notify(key: string): void {
    for (const listener of listeners) if (listener.key === key) listener.callback();
    for (const account of accounts) if (key.startsWith(account.prefix)) account.callback(key);
  }
  const prefixFor = (uid: string) => JSON.stringify([uid]).slice(0, -1) + ',';
  function listen() {
    if (!channel && typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel('lingxi-team-commands');
      channel.onmessage = event => { if (typeof event.data === 'string') notify(event.data); };
    }
  }
  let opening: Promise<IDBDatabase> | undefined;
  function invalidate(connection: Promise<IDBDatabase>) {
    if (opening !== connection) return false;
    opening = undefined;
    return true;
  }
  function wakeAccounts() {
    for (const account of accounts) account.disconnected?.();
  }
  function open() {
    if (opening) return opening;
    const connection = new Promise<IDBDatabase>((resolve, reject) => {
      let abandoned = false;
      const request = indexedDB.open('lingxi-team-messages', 5);
      request.onupgradeneeded = () => {
        const db = request.result;
        const index = db.createObjectStore(deliverable);
        // Do not recreate the v4 journal or touch the older stores. Upgrade is atomic.
        if (!db.objectStoreNames.contains(journal)) {
          db.createObjectStore(journal);
          return;
        }
        const scan = request.transaction!.objectStore(journal).openCursor();
        scan.onsuccess = () => {
          const cursor = scan.result;
          if (!cursor) return;
          const command: PendingCommands = cursor.value;
          if (command && Array.isArray(command.outbox) && cursor.key === projectionKey(command.uid, command) && hasWork(command)) {
            index.put(1, cursor.key);
          }
          cursor.continue();
        };
      };
      request.onsuccess = () => {
        const db = request.result;
        if (abandoned) { db.close(); return; }
        db.onclose = () => {
          if (invalidate(connection)) wakeAccounts();
        };
        db.onversionchange = () => { invalidate(connection); db.close(); };
        resolve(db);
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => { abandoned = true; reject(new Error('STORAGE_BLOCKED')); };
    });
    opening = connection;
    void connection.catch(() => invalidate(connection));
    return connection;
  }
  async function transact<T>(stores: string | string[], mode: IDBTransactionMode, run: (tx: IDBTransaction, abort: (error: unknown) => void) => () => T) {
    let rescan = false;
    for (let attempt = 0; ; attempt++) {
      const connection = open();
      const db = await connection;
      let tx: IDBTransaction;
      try {
        tx = db.transaction(stores, mode);
      } catch (error) {
        // Forced closure can precede onclose. Never repeat a reducer or an in-progress write.
        if (!(error instanceof DOMException && error.name === 'InvalidStateError')) throw error;
        rescan = invalidate(connection);
        if (attempt) throw error;
        continue;
      }
      if (rescan && stores !== deliverable) queueMicrotask(wakeAccounts);
      return new Promise<T>((resolve, reject) => {
        tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('STORAGE_FAILED'));
        let result: () => T;
        tx.oncomplete = () => {
          try { resolve(result()); } catch (error) { reject(error); }
        };
        const abort = (error: unknown) => { reject(error); tx.abort(); };
        try { result = run(tx, abort); } catch (error) { abort(error); }
      });
    }
  }
  function close() {
    channel?.close();
    channel = undefined;
    const previous = opening;
    opening = undefined;
    void previous?.then(db => db.close()).catch(() => undefined);
  }
  const stopIfUnowned = () => { if (!listeners.size && !accounts.size) close(); };
  return { close, onChanged(key, callback) {
    listen();
    const listener = { key, callback }; listeners.add(listener);
    return () => { listeners.delete(listener); stopIfUnowned(); };
  }, onAccountChanged(uid, callback, disconnected) {
    listen();
    const account = { prefix: prefixFor(uid), callback, disconnected };
    accounts.add(account);
    return () => { accounts.delete(account); stopIfUnowned(); };
  }, pendingScopes(uid) {
    return transact(deliverable, 'readonly', tx => {
      const prefix = prefixFor(uid);
      const read = tx.objectStore(deliverable).getAllKeys(IDBKeyRange.bound(prefix, prefix + '\uffff'));
      return () => read.result.map((key): MessageScope => {
        const [, teamId, generation] = JSON.parse(key as string);
        return { teamId, generation };
      });
    });
  }, load(key) {
    return transact<PendingCommands | undefined>(journal, 'readonly', tx => {
      const read = tx.objectStore(journal).get(key);
      return () => read.result;
    });
  }, update(key, reduce) {
    return transact([journal, deliverable], 'readwrite', (tx, abort) => {
      const records = tx.objectStore(journal);
      const index = tx.objectStore(deliverable);
      let result: PendingCommands;
      let changed = false;
      const read = records.get(key);
      read.onsuccess = () => {
        try {
          result = pendingCommands(reduce(read.result));
          if (projectionKey(result.uid, result) !== key) throw new Error('INVALID_COMMAND_SCOPE');
          changed = JSON.stringify(result) !== JSON.stringify(read.result);
          if (changed) {
            records.put(result, key);
            if (hasWork(result)) index.put(1, key);
            else index.delete(key);
          }
        } catch (error) { abort(error); }
      };
      return () => {
        if (changed) {
          if (typeof BroadcastChannel !== 'undefined') { const sender = channel ?? new BroadcastChannel('lingxi-team-commands'); sender.postMessage(key); if (!channel) sender.close(); }
          notify(key);
        }
        return result;
      };
    });
  } };
}
