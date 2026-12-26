import assert from 'node:assert/strict';
import test from 'node:test';
import { hashFile } from '@lingxi/bridge-client/remote';

test('OPFS recovers stale offsets and evicts only inactive verified copies', async context => {
  const original = ['navigator', 'onmessage', 'postMessage'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  context.after(() => {
    for (const [key, value] of original) {
      if (value) Object.defineProperty(globalThis, key, value);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const entries = new Map<string, Uint8Array<ArrayBuffer>>();
  const locks = new Set<string>();
  const flush: string[] = [];
  const scope = 'b'.repeat(64);
  const folder = {
    kind: 'directory', name: 'rc-files-' + scope,
    async *values() { for (const key of entries.keys()) yield await this.getFileHandle(key); },
    async getFileHandle(name: string, opts?: { create: boolean }) {
      if (!entries.has(name)) {
        if (!opts?.create) throw Error('missing');
        entries.set(name, new Uint8Array());
      }
      const bytes = () => entries.get(name)!;
      return {
        name, kind: 'file',
        getFile: async () => new File([bytes()], name),
        async createSyncAccessHandle() {
          if (locks.has(name)) throw Error('busy');
          locks.add(name);
          return {
            getSize: () => bytes().length,
            close() { locks.delete(name); },
            flush() { flush.push(name); },
            truncate(size: number) { entries.set(name, bytes().slice(0, size)); },
            read(target: Uint8Array, { at }: { at: number }) {
              const source = bytes().subarray(at, at + target.length);
              target.set(source);
              return source.length;
            },
            write(source: Uint8Array, { at }: { at: number }) {
              const saved = new Uint8Array(Math.max(bytes().length, at + source.length));
              saved.set(bytes());
              saved.set(source, at);
              entries.set(name, saved);
              return source.length;
            },
          };
        },
      };
    },
    async removeEntry(name: string) {
      if (locks.has(name) || !entries.delete(name)) throw Error('busy or missing');
    },
  };
  const root = { async *values() { yield folder; }, getDirectoryHandle: async () => folder };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { storage: { getDirectory: async () => root } } });
  let answer!: (result: { result?: unknown; error?: string }) => void;
  Object.defineProperty(globalThis, 'postMessage', { configurable: true, value: (value: { result?: unknown; error?: string }) => answer(value) });
  await import('../src/remote/fileWorker');
  const receive: (event: MessageEvent) => void = globalThis.onmessage!;
  async function run(t: string, options: object = {}) {
    const response = await new Promise<{ result?: unknown; error?: string }>(resolve => {
      answer = resolve;
      receive(new MessageEvent('message', { data: { t, ...options } }));
    });
    if (response.error) throw Error(response.error);
    return response.result;
  }
  const bytes = new Uint8Array(65536).fill(42);
  const sha256 = await hashFile({ size: bytes.length, read: async (at, len) => bytes.slice(at, at + len) });
  const id = (i: number) => i.toString(16).padStart(32, '0');
  const open = (i: number, size = bytes.length) => run('open', { scope, offer: { session_id: 'test', transfer_id: id(i), sha256, name: 'file', size } });
  const save = (offset = 0, chunk = bytes) => run('checkpoint', { offset, bytes: chunk });
  const finish = async () => { assert.equal((await run('finish') as File).size, bytes.length); await run('close'); };
  assert.equal(await open(1), 0);
  await save(0, bytes.slice(0, 20));
  await run('close');
  assert.equal(await open(1), 20);
  await save(20, bytes.slice(20));
  await finish();
  assert.equal(await open(1), bytes.length);
  await run('close');
  entries.set(id(1), bytes.slice(0, 12));
  flush.length = 0;
  assert.equal(await open(1), 0);
  assert.deepEqual(flush, [id(1) + '.offset', id(1)]);
  await save();
  await finish();
  assert.equal(await open(1, 10), 0);
  await run('cancel');
  assert.equal(entries.size, 0);
  await open(2);
  await save(0, new Uint8Array(bytes.length));
  flush.length = 0;
  await assert.rejects(run('finish'), /checksum mismatch/);
  assert.deepEqual(flush, [id(2) + '.offset', id(2)]);
  assert.equal(await open(2), 0);
  await save();
  await run('close'); // All bytes, still unverified.
  await open(3);
  await save(0, bytes.slice(0, 12));
  await run('close');
  for (const i of [4, 5, 6, 7]) {
    await open(i);
    await save();
    await finish();
  }
  const timestamp = (i: number, hours: number) => new DataView(entries.get(id(i) + '.offset')!.buffer)
    .setBigUint64(12, BigInt(Date.now() - hours * 3600000));
  timestamp(4, 3);
  timestamp(5, 2);
  timestamp(6, 72);
  locks.add(id(6) + '.offset');
  await open(8, 512 * 1024 * 1024 - 3 * bytes.length);
  await run('cancel');
  assert.equal(entries.has(id(4)), false, 'oldest eligible copy reclaimed first');
  for (const i of [2, 3, 5, 6, 7]) assert.ok(entries.has(id(i)));
  locks.clear();
  timestamp(5, 180);
  timestamp(6, 180);
  assert.equal(await open(6), bytes.length, 'active transfer protected despite expiry');
  await finish();
  assert.equal(entries.has(id(5)), false);
  assert.ok(entries.has(id(7)));
  assert.equal(await open(3), 12);
  await run('cancel');
  assert.equal(await open(2), bytes.length);
  await finish();
  assert.equal(locks.size, 0);
});
