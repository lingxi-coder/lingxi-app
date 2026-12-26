import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { indexedDbCommandStorage } from '../../../packages/teams/command-storage';
import { emptyProjection, pendingCommands, projectionKey, type PendingCommands } from '../../../packages/teams/messages';

const scope = { teamId: 'test-team', generation: 7 };
const uid = 'account';
const key = projectionKey(uid, scope);
const cancelled = [{ commandId: 'command1', uploadId: 'upload1' }];

function fixture(context: TestContext) {
  const journal = new Map<string, PendingCommands>();
  const index = new Set<string>();
  const connections: any[] = [];
  let upgraded = false, historyVisits = 0, keyReads = 0;
  const request = (result: unknown) => {
    const read: any = { result };
    queueMicrotask(() => read.onsuccess?.());
    return read;
  };
  const store = {
    get: (key: string) => request(structuredClone(journal.get(key))),
    put: (value: PendingCommands, key: string) => journal.set(key, structuredClone(value)),
    openCursor() {
      assert.equal(upgraded, false, 'only the upgrade may visit old commands');
      const cursor: any = {};
      const rows = journal.entries();
      const next = () => queueMicrotask(() => {
        const row = rows.next();
        if (!row.done) historyVisits++;
        cursor.result = row.done ? null : { key: row.value[0], value: row.value[1], continue: next };
        cursor.onsuccess();
      });
      next();
      return cursor;
    },
  };
  const delivery = {
    put: (_: number, key: string) => index.add(key),
    delete: (key: string) => index.delete(key),
    getAllKeys([lo, hi]: string[]) {
      const keys = [...index].filter(value => value >= lo! && value <= hi!);
      keyReads += keys.length;
      return request(keys);
    },
  };
  const factory = { open(_: string, version: number) {
    assert.equal(version, 5);
    const db = {
      closed: false,
      close() { this.closed = true; },
      createObjectStore(name: string) { assert.equal(name, 'pending-scopes'); return delivery; },
      objectStoreNames: { contains: (name: string) => name === 'commands' },
      transaction(names: string | string[], mode: string) {
        if (db.closed) throw new DOMException('closed', 'InvalidStateError');
        if (mode === 'readwrite') assert.deepEqual(names, ['commands', 'pending-scopes']);
        const tx: any = {
          objectStore: (name: string) => name === 'commands' ? store : delivery,
          abort() { this.aborted = true; queueMicrotask(() => this.onabort()); },
        };
        setImmediate(() => { if (!tx.aborted) tx.oncomplete(); });
        return tx;
      },
    };
    connections.push(db);
    const opening: any = { result: db, transaction: { objectStore: () => store } };
    queueMicrotask(() => {
      if (!upgraded) opening.onupgradeneeded();
      setImmediate(() => { upgraded = true; opening.onsuccess(); });
    });
    return opening;
  } };
  for (const [name, value] of Object.entries({ indexedDB: factory, IDBKeyRange: { bound: (lo: string, hi: string) => [lo, hi] }, BroadcastChannel: undefined })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    context.after(() => { if (previous) Object.defineProperty(globalThis, name, previous); else Reflect.deleteProperty(globalThis, name); });
  }
  const storage = indexedDbCommandStorage();
  context.after(() => storage.close?.());
  return { storage, connections, journal, visits: () => ({ historyVisits, keyReads }) };
}

test('v4 migration indexes only deliverable scopes and does not scan receipts on subsequent discovery', async context => {
  const { storage, journal, visits } = fixture(context);
  for (let i = 0; i < 200; i++) {
    const item = pendingCommands(emptyProjection(uid, { teamId: 'past-' + i, generation: 1 }));
    item.accepted = [{ changeId: 'done', conversationId: 'chat', acceptedAt: Date.now() }];
    journal.set(projectionKey(uid, item), item);
  }
  const other = { ...scope, generation: 8 };
  journal.set(key, { ...emptyProjection(uid, scope), cancellations: cancelled });
  journal.set(projectionKey(uid, other), { ...emptyProjection(uid, other), outbox: [{ error: 'refused' } as never] });
  journal.set(projectionKey('other', scope), { ...emptyProjection('other', scope), cancellations: cancelled });
  assert.deepEqual(await storage.pendingScopes!(uid), [scope]);
  assert.deepEqual(visits(), { historyVisits: 203, keyReads: 1 });
  await storage.update(key, old => ({ ...old!, cancellations: [] }));
  for (let i = 0; i < 4; i++) assert.deepEqual(await storage.pendingScopes!(uid), []);
  assert.deepEqual(visits(), { historyVisits: 203, keyReads: 1 });
  assert.equal((await storage.load(projectionKey(uid, other)))!.outbox[0]!.error, 'refused');
  await storage.update(projectionKey(uid, other), old => ({ ...old!, outbox: [{ command: {} } as never] }));
  assert.deepEqual(await storage.pendingScopes!(uid), [other]);
  await storage.update(key, old => ({ ...old!, creation: { command: {} } as never }));
  assert.deepEqual(await storage.pendingScopes!(uid), [other, scope]);
  assert.deepEqual(await storage.pendingScopes!('other'), [scope]);
});

test('forced closes, delayed close events and concurrent operations reopen once without replaying a reducer', async context => {
  const { storage, connections } = fixture(context);
  let wakes = 0, reductions = 0;
  const stop = storage.onAccountChanged!(uid, () => {}, () => { wakes++; });
  await storage.load(key);
  const first = connections[0];
  first.close();
  const readAll = () => Promise.all([storage.load(key), storage.pendingScopes!(uid),
    storage.update(key, () => { reductions++; return emptyProjection(uid, scope); })]);
  await readAll();
  assert.equal(connections.length, 2);
  const second = connections[1];
  first.onclose();
  first.onversionchange();
  await storage.load(key);
  assert.equal(connections.length, 2);
  const prior = wakes;
  second.close(); second.onclose();
  assert.equal(wakes, prior + 1);
  await readAll();
  assert.equal(connections.length, 3);
  assert.equal(reductions, 2);
  await assert.rejects(storage.update(key, () => { reductions++; throw new DOMException('after start', 'InvalidStateError'); }), /after start/);
  assert.equal(reductions, 3);
  assert.equal(connections.length, 3);
  stop();
});
