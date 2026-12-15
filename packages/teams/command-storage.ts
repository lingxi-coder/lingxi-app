import { pendingCommands, type PendingCommands, type CommandStorage, type MessageScope } from './messages.js';

const journal = 'commands';
/** Pending HTTP commands and bounded acceptance metadata. Accepted message bodies belong to Firestore. */
export function indexedDbCommandStorage(): CommandStorage {
  const listeners = new Set<{ key: string; callback: () => void }>();
  const accounts = new Set<{ prefix: string; callback: (key: string) => void }>();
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
  const open = () => opening ??= new Promise((resolve, reject) => {
    let abandoned = false;
    const request = indexedDB.open('lingxi-team-messages', 4);
    request.onupgradeneeded = () => {
      // Add only the current journal. Leave pre-existing stores untouched.
      request.result.createObjectStore(journal);
    };
    request.onsuccess = () => { if (abandoned) { request.result.close(); return; } request.result.onversionchange = () => { request.result.close(); opening = undefined; }; resolve(request.result); };
    request.onerror = () => { opening = undefined; reject(request.error); };
    request.onblocked = () => { abandoned = true; opening = undefined; reject(new Error('STORAGE_BLOCKED')); };
  });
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
  }, onAccountChanged(uid, callback) {
    listen();
    const account = { prefix: prefixFor(uid), callback };
    accounts.add(account);
    return () => { accounts.delete(account); stopIfUnowned(); };
  }, async pendingScopes(uid) {
    const db = await open(), accountPrefix = prefixFor(uid);
    return new Promise<MessageScope[]>((resolve, reject) => {
      const transaction = db.transaction(journal, 'readonly');
      const records = transaction.objectStore(journal);
      const scopes: MessageScope[] = [];
      const read = records.openCursor(IDBKeyRange.bound(accountPrefix, accountPrefix + '\uffff'));
      read.onsuccess = () => {
        const cursor = read.result;
        if (!cursor) return;
        const command: PendingCommands = cursor.value;
        if (command.uid === uid && (command.outbox.some(item => !item.error) ||
            (command.creation && !command.creation.error) || command.cancellations?.length)) {
          scopes.push({ teamId: command.teamId, generation: command.generation });
        }
        cursor.continue();
      };
      transaction.oncomplete = () => resolve(scopes);
      transaction.onabort = transaction.onerror = () => reject(transaction.error ?? new Error('STORAGE_FAILED'));
    });
  }, async load(key) {
    const db = await open();
    return new Promise<PendingCommands | undefined>((resolve, reject) => {
      const transaction = db.transaction(journal, 'readonly');
      const records = transaction.objectStore(journal);
      const read = records.get(key);
      transaction.oncomplete = () => resolve(read.result);
      transaction.onabort = transaction.onerror = () => reject(transaction.error ?? new Error('STORAGE_FAILED'));
    });
  }, async update(key, reduce) {
    const db = await open();
    return new Promise<PendingCommands>((resolve, reject) => {
      const transaction = db.transaction(journal, 'readwrite');
      const records = transaction.objectStore(journal);
      let result: PendingCommands;
      let changed = false;
      const read = records.get(key);
      read.onsuccess = () => {
        try {
          result = pendingCommands(reduce(read.result));
          changed = JSON.stringify(result) !== JSON.stringify(read.result);
          if (changed) records.put(result, key);
        } catch (error) { transaction.abort(); reject(error); }
      };
      transaction.oncomplete = () => {
        if (changed) {
          if (typeof BroadcastChannel !== 'undefined') { const sender = channel ?? new BroadcastChannel('lingxi-team-commands'); sender.postMessage(key); if (!channel) sender.close(); }
          notify(key);
        }
        resolve(result);
      };
      transaction.onabort = transaction.onerror = () => reject(transaction.error ?? new Error('STORAGE_FAILED'));
    });
  } };
}
