import assert from 'node:assert/strict';
import test from 'node:test';
import { memoryHistory, openHistory, recoverableHistory, type AgentChat } from '../src/chat/agent/history';

test('new and v1 databases use only summary index keys and invalidate on a cross-tab update', async context => {
  for (const name of ['IDBKeyRange', 'BroadcastChannel']) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    context.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  let changed!: (e: { data: string }) => void;
  Object.defineProperty(globalThis, 'IDBKeyRange', { configurable: true, value: { bound: (a: unknown, b: unknown) => [a, b] } });
  Object.defineProperty(globalThis, 'BroadcastChannel', { configurable: true, value: class {
    addEventListener(_: string, handler: typeof changed) { changed = handler; }
    postMessage() {}
  } });
  for (const oldVersion of [0, 1]) {
    let reads = 0, created = false;
    const indexes = new Map<string, string[]>();
    const store = {
      createIndex(name: string, keys: string[]) { indexes.set(name, keys); },
      index(name: string) {
        assert.equal(name, 'summaries');
        return {
          openKeyCursor(range: unknown) {
            reads++;
            assert.deepEqual(range, [['a', -Infinity], ['a', Infinity]]);
            const keys = [['a', 2, 'A', 'one'], ['a', 2, 'B', 'two'], ['a', 5, 'C', 'three']];
            const request: any = {};
            const next = () => queueMicrotask(() => {
              const key = keys.shift();
              request.result = key && { key, continue: next, get value() { return assert.fail('read body'); } };
              request.onsuccess();
            });
            next();
            return request;
          },
        };
      },
    };
    const transaction = () => ({ objectStore: () => store });
    const factory = { open(_: string, version: number) {
      assert.equal(version, 2);
      const request: any = { result: { createObjectStore() { created = true; return store; }, transaction }, transaction: transaction() };
      queueMicrotask(() => { request.onupgradeneeded({ oldVersion }); request.onsuccess(); });
      return request;
    } } as unknown as IDBFactory;
    const history = await openHistory(factory);
    assert.equal(created, oldVersion === 0);
    assert.equal(indexes.has('byUser'), oldVersion === 0);
    assert.deepEqual(indexes.get('summaries'), ['uid', 'updatedAt', 'id', 'title']);
    assert.deepEqual((await history.list('a')).map(row => row.id), ['C', 'A', 'B']);
    changed({ data: 'b' });
    await history.list('a');
    assert.equal(reads, 1);
    changed({ data: 'a' });
    await history.list('a');
    assert.equal(reads, 2);
  }
});


test('recovering a write cannot replace a newer revision and account overlays are independent', async () => {
  const durable = memoryHistory();
  const chat: AgentChat = { uid: 'a', id: 'x', title: 'first', updatedAt: 1, createdAt: 1, messages: [] };
  await durable.put(chat);
  let blocked = true;
  const history = recoverableHistory({ ...durable, persistent: true, async put(value, expected) {
    if (blocked) throw new Error('full');
    const previous = await durable.get(value.uid, value.id);
    if (expected !== (previous?.historyVersion ?? String(previous?.updatedAt))) throw new Error('changed');
    await durable.put(value);
  } });
  await history.get('a', 'x');
  await assert.rejects(history.put({ ...chat, title: 'unsaved' }), /full/);
  await assert.rejects(history.put({ ...chat, title: 'latest' }), /full/);
  assert.deepEqual(await history.list('b'), []);
  assert.equal((await history.list('a'))[0]?.title, 'latest');
  blocked = false;
  await durable.put({ ...chat, historyVersion: 'new tab', title: 'newer saved version' });
  await assert.rejects(history.retry('a', 'x'), /changed/);
  assert.equal((await durable.get('a', 'x'))?.title, 'newer saved version');
  assert.equal((await history.get('a', 'x'))?.title, 'latest');
});

test('a closed history connection is reopened once for concurrent reads', async context => {
  const channel = Object.getOwnPropertyDescriptor(globalThis, 'BroadcastChannel');
  context.after(() => { if (channel) Object.defineProperty(globalThis, 'BroadcastChannel', channel); });
  Object.defineProperty(globalThis, 'BroadcastChannel', { configurable: true, value: undefined });
  let opened = 0;
  let current: any;
  const factory = { open() {
    const request: any = {};
    const generation = ++opened;
    current = request.result = {
      transaction() {
        if (generation === 1) throw new DOMException('closed', 'InvalidStateError');
        return { objectStore: () => ({ get() {
          const read: any = { result: undefined };
          queueMicrotask(() => read.onsuccess());
          return read;
        } }) };
      },
    };
    queueMicrotask(() => request.onsuccess());
    return request;
  } } as unknown as IDBFactory;
  const history = await openHistory(factory);
  await Promise.all([history.get('a','one'), history.get('a','two')]);
  assert.equal(opened, 2);
  current.onclose();
  await history.get('a','one');
  assert.equal(opened, 3);
});
