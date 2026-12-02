import type { InboxMutation, InboxPage } from './contracts.js';

export interface QueuedIntent {
  id: string;
  command: InboxMutation;
  /** Local dependency between queued preference patches, never part of the request. */
  preferenceDependsOn?: string | null;
  preferenceBaseRevision?: number;
}
export interface ClaimedIntent extends QueuedIntent {
  lease: { owner: string; until: number };
}
export type PreferenceCommand = Extract<InboxMutation, { action: 'preferences' }>;
export type PreferenceIntent = QueuedIntent & { command: PreferenceCommand };
export type OutboxResult =
  | { action: 'acknowledge' | 'release' | 'discardPreferences' }
  | { action: 'replace'; intents: readonly QueuedIntent[] };

type InboxCache = { page: InboxPage; verifiedAt: number };
export interface InboxMetadata {
  exposure?: { revision: number; ranges: Array<[number, number]> };
  batch?: { jobId: string; startedAt: number };
  cache?: InboxCache;
  scopedCache?: Partial<Record<'messages' | 'assistant', InboxCache>>;
}
export interface InboxOutbox {
  count(uid: string): Promise<number>;
  preferences(uid: string): Promise<PreferenceCommand[]>;
  preferenceIntents(uid: string): Promise<PreferenceIntent[]>;
  admit(uid: string, intents: readonly QueuedIntent[]): Promise<number>;
  admitPreference(uid: string, intent: { id: string; command: PreferenceCommand }, observedRevision?: number): Promise<{ pending: number; expected: number }>;
  claim(uid: string, owner: string): Promise<{ pending: number; intent?: ClaimedIntent; busyUntil?: number }>;
  finish(uid: string, claim: ClaimedIntent, outcome: OutboxResult): Promise<number>;
}
export interface InboxStorage {
  read<T>(uid: string, select: (state: Readonly<InboxMetadata>) => T): Promise<T>;
  update<T>(uid: string, reduce: (state: InboxMetadata) => T, shouldWrite?: (result: T) => boolean): Promise<T>;
  outbox: InboxOutbox;
}

const MAX_ITEMS = 10_000, MAX_BYTES = 16 * 1024 * 1024, LEASE_MS = 30_000;
const encoder = new TextEncoder();
type StoredIntent = QueuedIntent & {
  uid: string;
  sequence: number;
  part: number;
  bytes: number;
  lease?: ClaimedIntent['lease'];
  preferenceKey?: string;
  preferenceGeneration?: number;
};
type OutboxState = { count: number; bytes: number; nextSequence: number };
type StoredMetadata = InboxMetadata & { version: 2 };
type LegacyRecord = InboxMetadata & { version: 1; queue: Array<QueuedIntent & { lease?: ClaimedIntent['lease'] }> };

const emptyOutbox = (): OutboxState => ({ count: 0, bytes: 0, nextSequence: 1 });
const prefix = (key: IDBValidKey[]) => IDBKeyRange.bound(key, [...key, []]);
const preferenceKey = (uid: string, command: PreferenceCommand) => [uid, command.key, command.generation];

/** Keep the first operation identity and the highest cursor for adjacent, unleased reads with identical guards. */
export function mergeQueuedRead(tail: (QueuedIntent & { lease?: ClaimedIntent['lease'] }) | undefined, next: QueuedIntent) {
  const a = tail?.command, b = next.command;
  if (!tail || tail.lease || a?.action !== 'markRead' || b.action !== 'markRead'
    || a.key !== b.key || a.generation !== b.generation || a.manualUnreadRevision !== b.manualUnreadRevision
    || a.preserveManualUnread !== b.preserveManualUnread || a.observedFailureRevision !== b.observedFailureRevision
    || a.observedPendingActionRevision !== b.observedPendingActionRevision) return undefined;
  return b.through <= a.through ? a : { ...a, through: b.through };
}

export const nextPreferenceRevision = (requested: number | undefined, predecessor: PreferenceCommand | undefined) =>
  Math.max(requested ?? 0, predecessor ? (predecessor.expectedPreferencesRevision ?? 0) + 1 : 0);

export function queuedPreference(intent: { id: string; command: PreferenceCommand }, previous: QueuedIntent | undefined,
  observedRevision = intent.command.expectedPreferencesRevision ?? 0) {
  const predecessor = previous?.command.action === 'preferences' ? previous.command : undefined;
  const depends = previous && predecessor && observedRevision <= (previous.preferenceBaseRevision ?? predecessor.expectedPreferencesRevision ?? 0);
  const expected = nextPreferenceRevision(intent.command.expectedPreferencesRevision, depends ? predecessor : undefined);
  return {
    id: intent.id,
    command: { ...intent.command, expectedPreferencesRevision: expected },
    preferenceDependsOn: depends ? previous.id : null,
    preferenceBaseRevision: observedRevision,
  };
}

/** Walk a row's FIFO preferences once, retaining patches based on an independent observation. */
export function rejectedPreferences(head: QueuedIntent) {
  const rejected = new Set([head.id]);
  let previous = head.id;
  return (item: QueuedIntent) => {
    // Legacy queue entries have no dependency metadata.
    const dependsOn = item.preferenceDependsOn === undefined ? previous : item.preferenceDependsOn;
    previous = item.id;
    if (dependsOn && rejected.has(dependsOn)) rejected.add(item.id);
    return rejected.has(item.id);
  };
}

function entry(uid: string, sequence: number, intent: QueuedIntent, part = 0): StoredIntent {
  const { id, command, preferenceDependsOn, preferenceBaseRevision } = intent;
  // Each entry contributes its encoded payload and one separator to the queue budget. Leases are independent metadata.
  return {
    id, command, uid, sequence, part, bytes: encoder.encode(JSON.stringify({ id, command })).length + 1,
    ...(command.action === 'preferences' ? { preferenceKey: command.key, preferenceGeneration: command.generation,
      preferenceDependsOn, preferenceBaseRevision } : {}),
  };
}

let database: Promise<IDBDatabase> | undefined;
function openDatabase(): Promise<IDBDatabase> {
  if (database) return database;
  // Keep the original database and migrate the pending records in its exclusive upgrade transaction.
  const open = indexedDB.open('lingxi-inbox-v1', 2);
  let blocked = false;
  database = new Promise((resolve, reject) => {
    open.onupgradeneeded = event => {
      const db = open.result;
      const rows = db.createObjectStore('outbox', { keyPath: ['uid', 'sequence', 'part'] });
      rows.createIndex('preferences', ['uid', 'preferenceKey', 'preferenceGeneration', 'sequence']);
      const queues = db.createObjectStore('outboxState');
      if (event.oldVersion === 0) {
        db.createObjectStore('accounts');
        return;
      }
      const accounts = open.transaction!.objectStore('accounts');
      const scan = accounts.openCursor();
      scan.onsuccess = () => {
        const cursor = scan.result;
        if (!cursor) return;
        const old = cursor.value as LegacyRecord;
        const uid = cursor.primaryKey;
        if (typeof uid === 'string' && old?.version === 1 && Array.isArray(old.queue)) {
          const { queue, ...metadata } = old;
          const state = emptyOutbox();
          for (const intent of queue) {
            const row = entry(uid, state.nextSequence++, intent);
            if (intent.lease) row.lease = intent.lease;
            rows.add(row);
            state.count++;
            state.bytes += row.bytes;
          }
          if (state.count) queues.add(state, uid);
          cursor.update({ ...metadata, version: 2 });
        }
        cursor.continue();
      };
    };
    open.onblocked = () => { blocked = true; reject(new Error('INBOX_STORAGE_FAILED')); };
    open.onerror = () => { database = undefined; reject(open.error); };
    open.onsuccess = () => {
      const db = open.result;
      if (blocked) { db.close(); database = undefined; return; }
      db.onversionchange = () => { db.close(); database = undefined; };
      db.onclose = () => { database = undefined; };
      resolve(db);
    };
  });
  return database;
}

type Listen = <T>(request: IDBRequest<T>, apply: (value: T) => void) => void;
async function transact<T>(stores: string[], mode: IDBTransactionMode,
  run: (tx: IDBTransaction, listen: Listen, send: (value: T) => void) => void): Promise<T> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    let result: T, failure: unknown;
    const guard = (work: () => void) => {
      try { work(); } catch (error) { failure = error; tx.abort(); }
    };
    const listen: Listen = (request, apply) => {
      request.onsuccess = () => guard(() => apply(request.result));
    };
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(failure ?? tx.error ?? new Error('INBOX_STORAGE_FAILED'));
    guard(() => run(tx, listen, value => { result = value; }));
  });
}

function metadata<T>(uid: string, mode: IDBTransactionMode, apply: (record: InboxMetadata) => T, shouldWrite?: (result: T) => boolean) {
  return transact<T>(['accounts'], mode, (tx, listen, send) => {
    const accounts = tx.objectStore('accounts');
    listen(accounts.get(uid), (stored: StoredMetadata | undefined) => {
      if (stored && stored.version !== 2) throw new Error('INBOX_STORAGE_INVALID');
      const record = stored ?? {};
      const result = apply(record);
      if (mode === 'readwrite' && (!shouldWrite || shouldWrite(result))) accounts.put({ ...record, version: 2 }, uid);
      send(result);
    });
  });
}

function changeOutbox<T>(uid: string,
  run: (rows: IDBObjectStore, state: OutboxState, listen: Listen, save: () => void, send: (value: T) => void) => void) {
  return transact<T>(['outbox', 'outboxState'], 'readwrite', (tx, listen, send) => {
    const states = tx.objectStore('outboxState');
    listen(states.get(uid), (saved: OutboxState | undefined) => {
      const state = saved ?? emptyOutbox();
      const save = () => { if (state.count) states.put(state, uid); else states.delete(uid); };
      run(tx.objectStore('outbox'), state, listen, save, send);
    });
  });
}

function admitEntries(rows: IDBObjectStore, state: OutboxState, uid: string, intents: readonly QueuedIntent[], tail?: StoredIntent) {
  let changed = false;
  for (const intent of intents) {
    const merged = mergeQueuedRead(tail, intent);
    if (tail && merged === tail.command) continue;
    const next = tail && merged
      ? entry(uid, tail.sequence, { id: tail.id, command: merged }, tail.part)
      : entry(uid, state.nextSequence++, intent);
    state.bytes += next.bytes - (tail && merged ? tail.bytes : 0);
    if (!merged) state.count++;
    // An exception rolls back every earlier insertion in this admission.
    if (state.count > MAX_ITEMS || state.bytes + 1 > MAX_BYTES) throw new Error('INBOX_OUTBOX_FULL');
    if (merged) rows.put(next);
    else rows.add(next);
    tail = next;
    changed = true;
  }
  return changed;
}

const preferenceIntents = (uid: string) => transact<PreferenceIntent[]>(['outbox'], 'readonly', (tx, listen, send) => {
  listen(tx.objectStore('outbox').index('preferences').getAll(prefix([uid])), (rows: StoredIntent[]) => {
    send(rows.flatMap(({ id, command, preferenceDependsOn, preferenceBaseRevision }) => command.action === 'preferences'
      ? [{ id, command, preferenceDependsOn, preferenceBaseRevision }] : []));
  });
});

const outbox: InboxOutbox = {
  count: uid => transact(['outboxState'], 'readonly', (tx, listen, send) => {
    listen(tx.objectStore('outboxState').get(uid), (saved: OutboxState | undefined) => send(saved?.count ?? 0));
  }),
  preferences: async uid => (await preferenceIntents(uid)).map(intent => intent.command),
  preferenceIntents,
  admit: (uid, intents) => intents.length ? changeOutbox(uid, (rows, state, listen, save, send) => {
    const append = (tail?: StoredIntent) => {
      if (admitEntries(rows, state, uid, intents, tail)) save();
      send(state.count);
    };
    if (state.count) listen(rows.openCursor(prefix([uid]), 'prev'), cursor => append(cursor?.value));
    else append();
  }) : outbox.count(uid),
  admitPreference: (uid, intent, observedRevision) => changeOutbox(uid, (rows, state, listen, save, send) => {
    listen(rows.index('preferences').openCursor(prefix(preferenceKey(uid, intent.command)), 'prev'), cursor => {
      const predecessor: StoredIntent | undefined = cursor?.value;
      const queued = queuedPreference(intent, predecessor, observedRevision);
      admitEntries(rows, state, uid, [queued]);
      save();
      send({ pending: state.count, expected: queued.command.expectedPreferencesRevision });
    });
  }),
  claim: (uid, owner) => changeOutbox(uid, (rows, state, listen, _save, send) => {
    if (!state.count) { send({ pending: 0 }); return; }
    listen(rows.openCursor(prefix([uid])), cursor => {
      if (!cursor) throw new Error('INBOX_STORAGE_INVALID');
      const row: StoredIntent = cursor.value;
      const now = Date.now();
      if (row.lease && row.lease.owner !== owner && row.lease.until > now) {
        send({ pending: state.count, busyUntil: row.lease.until });
        return;
      }
      const lease = { owner, until: now + LEASE_MS };
      cursor.update({ ...row, lease });
      send({ pending: state.count, intent: { id: row.id, command: row.command, lease } });
    });
  }),
  finish: (uid, claim, outcome) => changeOutbox(uid, (rows, state, listen, save, send) => {
    if (!state.count) { send(0); return; }
    listen(rows.openCursor(prefix([uid])), cursor => {
      const row: StoredIntent | undefined = cursor?.value;
      if (!cursor || !row || row.id !== claim.id || row.lease?.owner !== claim.lease.owner || row.lease.until !== claim.lease.until) {
        send(state.count);
        return;
      }
      if (outcome.action === 'release') {
        delete row.lease;
        cursor.update(row);
        send(state.count);
        return;
      }
      const remove = (current: IDBCursorWithValue) => {
        const stored: StoredIntent = current.value;
        state.count--;
        state.bytes -= stored.bytes;
        current.delete();
      };
      const finish = () => { save(); send(state.count); };
      if (outcome.action === 'discardPreferences' && row.command.action === 'preferences') {
        const reject = rejectedPreferences(row);
        listen(rows.index('preferences').openCursor(prefix(preferenceKey(uid, row.command))), candidate => {
          if (!candidate) { finish(); return; }
          if (reject(candidate.value)) remove(candidate);
          candidate.continue();
        });
        return;
      }
      remove(cursor);
      if (outcome.action === 'replace') {
        // Rejected bulk reads keep their original FIFO position ahead of concurrently admitted intents.
        for (const [index, intent] of outcome.intents.entries()) {
          const part = entry(uid, row.sequence, intent, index + 1);
          rows.add(part);
          state.count++;
          state.bytes += part.bytes;
        }
      }
      finish();
    });
  }),
};

export const browserInboxStorage: InboxStorage = {
  read: (uid, select) => metadata(uid, 'readonly', select),
  update: (uid, reduce, shouldWrite) => metadata(uid, 'readwrite', reduce, shouldWrite),
  outbox,
};
