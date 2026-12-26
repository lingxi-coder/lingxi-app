import assert from 'node:assert/strict';
import test from 'node:test';
import { FileChannel, decodeFileFrame, encodeFileFrame, FILE_CHUNK_BYTES, FILE_HEADER_BYTES,
  type FileReceipt, type FragmentLink } from '@lingxi/bridge-client/remote';
import { browserFileSource, downloadFile } from '../src/remote/fileTransfer';
import type { ViewerConnection } from '../src/remote/viewerConnection';

function receipt(id: string, size: number): FileReceipt {
  return { transfer_id: id, ref: id, session_id: 'session', name: 'bytes.bin', size, sha256: '0'.repeat(64) };
}
const one = '11'.repeat(16), two = '22'.repeat(16);
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

for (const chunk of [FILE_CHUNK_BYTES, 73]) test('one source read per window at negotiated payload ' + chunk, async () => {
  const size = chunk * 16 * 2 + 19;
  const data = Uint8Array.from({ length: size }, (_, i) => i % 251);
  const file = browserFileSource(new Blob([data]));
  const calls: number[][] = [], checkpoints: number[] = [];
  const offer = receipt(one, size);
  let at = 7, authorizations = 0, wire!: (bytes: Uint8Array) => void;
  const channel = new FileChannel({
    maxFragmentBytes: chunk + FILE_HEADER_BYTES,
    onFragment(receive) { wire = receive; }, onClose() {}, close() {},
    sendFragment(frame) {
      const msg = decodeFileFrame(frame);
      assert.equal(msg.offset, at);
      assert.ok(msg.payload.length <= chunk);
      assert.deepEqual(msg.payload, data.subarray(at, at + msg.payload.length));
      at += msg.payload.length;
      if (msg.kind === 2) {
        checkpoints.push(at);
        wire(encodeFileFrame(1, one, at));
      }
    },
  });
  try {
    await channel.send(offer, { ...file, authorizeFrame() { authorizations++; },
      readWindow(offset, length) { calls.push([offset, length]); return file.readWindow!(offset, length); },
    }, { offer: async () => ({ offset: 7 }), commit: async () => offer, cancel: async () => {} });
    assert.deepEqual(calls, [[7, chunk * 16], [7 + chunk * 16, chunk * 16], [7 + chunk * 32, 12]]);
    assert.deepEqual(checkpoints, [7 + chunk * 16, 7 + chunk * 32, size]);
    assert.equal(authorizations, 33);
  } finally { channel.close(); }
});

test('revoked access after backpressure sends only the authorized prefix and drains that exact position', async () => {
  let allowed = true, writes = 0, cancelled = 0, wire!: (bytes: Uint8Array) => void;
  const channel = new FileChannel({
    maxFragmentBytes: FILE_HEADER_BYTES + 10, onFragment(receive) { wire = receive; }, onClose() {}, close() {},
    async whenWritable() { if (writes) allowed = false; },
    sendFragment(frame) {
      const msg = decodeFileFrame(frame);
      if (msg.kind === 3) { assert.equal(msg.offset, 10); wire(encodeFileFrame(4, one, 10)); }
      else writes++;
    },
  });
  try {
    const source = browserFileSource(new Blob([new Uint8Array(90)]));
    const offer = receipt(one, source.size);
    const control = { offer: async () => ({ offset: 0 }), commit: async () => offer, cancel: async () => { cancelled++; } };
    await assert.rejects(channel.send(offer, { ...source, authorizeFrame() { if (!allowed) throw Error('revoked'); } }, control), /revoked/);
    await assert.rejects(channel.send(offer, { ...source, readWindow: async () => new Uint8Array(4) }, control), /file changed/);
    assert.equal(writes, 1);
    assert.equal(cancelled, 2);
  } finally { channel.close(); }
});

test('download flushes one transferable per window and other transfers can checkpoint while it is pending', { timeout: 4000 }, async context => {
  let feed!: (frame: Uint8Array) => void;
  const acknowledgements: string[] = [];
  const writes: { id: string; offset: number; bytes: Uint8Array }[] = [];
  const ready = new Map<string, () => void>();
  let release!: () => void;
  const link: FragmentLink = {
    onFragment(receive) { feed = receive; }, onClose() {}, close() {},
    sendFragment(frame) {
      const { kind, id, offset } = decodeFileFrame(frame);
      acknowledgements.push([id, kind, offset].join('/'));
      ready.get(id)!();
    },
  };
  const channel = new FileChannel(link);
  const connection = { fileSession: () => ({
    channel, scope: 'owner', request: (_name: string, { transfer_id }: { transfer_id: string }) =>
      new Promise<void>(resolve => { ready.set(transfer_id, resolve); }),
  }) } as unknown as ViewerConnection;
  class Worker {
    onmessage?: (e: { data: unknown }) => void;
    id = '';
    postMessage(input: { seq: number; t: string; offer?: FileReceipt; offset: number; bytes?: Uint8Array }, transfer: ArrayBuffer[]) {
      const { seq, t, offset, offer, bytes } = structuredClone(input, { transfer });
      const reply = (result?: unknown) => queueMicrotask(() => this.onmessage?.({ data: { seq, result } }));
      if (t === 'open') { this.id = offer!.transfer_id; reply(7); }
      else if (t === 'checkpoint') {
        assert.equal(input.bytes!.byteLength, 0);
        writes.push({ id: this.id, offset, bytes: bytes! });
        if (this.id === one) release = () => reply(offset + bytes!.length);
        else reply(offset + bytes!.length);
      } else reply();
    }
    terminate() {}
  }
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: Worker });
  context.after(() => {
    channel.close();
    if (prior) Object.defineProperty(globalThis, 'Worker', prior);
    else Reflect.deleteProperty(globalThis, 'Worker');
  });
  const downloads = Promise.all([downloadFile(connection, receipt(one, 23)), downloadFile(connection, receipt(two, 9))]);
  while (ready.size < 2) await tick();
  for (let i = 0; i < 16; i++) feed(encodeFileFrame(i === 15 ? 2 : 0, one, 7 + i, Uint8Array.of(i)));
  feed(encodeFileFrame(0, two, 7, Uint8Array.of(9, 8)));
  feed(encodeFileFrame(3, two, 9));
  await tick();
  assert.deepEqual(acknowledgements, [two + '/4/9']);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes.find(w => w.id === one)?.bytes, Uint8Array.from({ length: 16 }, (_, i) => i));
  assert.deepEqual(writes.find(w => w.id === two)?.bytes, Uint8Array.of(9, 8));
  release();
  await downloads;
  assert.deepEqual(acknowledgements, [two + '/4/9', one + '/1/23']);
});

test('the OPFS worker retries short writes, flushes data before the checkpoint, and rejects a gap', async context => {
  const before = ['postMessage', 'onmessage', 'navigator'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  const calls: string[] = [];
  let answer!: (value: { result?: number; error?: string }) => void;
  const dir = {
    getDirectoryHandle: async () => dir,
    async getFileHandle(name: string) {
      const kind = name.endsWith('.offset') ? 'meta' : 'data';
      return { createSyncAccessHandle: async () => ({
        getSize: () => 0, truncate() {}, close() {},
        write(chunk: Uint8Array, { at }: { at: number }) {
          calls.push(kind + ':' + at);
          return kind === 'meta' ? chunk.length : Math.min(chunk.length, 3);
        },
        flush() { calls.push('flush ' + kind); },
      }) };
    },
  };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { storage: { getDirectory: async () => dir } } });
  Object.defineProperty(globalThis, 'postMessage', { configurable: true, value: (value: { result: number }) => answer(value) });
  context.after(() => {
    for (const [key, descriptor] of before) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  await import('../src/remote/fileWorker');
  const receive: (event: MessageEvent) => void = globalThis.onmessage!;
  const request = (data: unknown) => new Promise<{ result?: number; error?: string }>(resolve => {
    answer = resolve;
    receive(new MessageEvent('message', { data }));
  });
  assert.equal((await request({ t: 'open', scope: '0'.repeat(64), offer: receipt(one, 11) })).result, 0);
  assert.equal((await request({ t: 'checkpoint', offset: 0, bytes: new Uint8Array(8) })).result, 8);
  assert.deepEqual(calls, ['data:0', 'data:3', 'data:6', 'flush data', 'meta:0', 'flush meta']);
  assert.match((await request({ t: 'checkpoint', offset: 9, bytes: Uint8Array.of(3) })).error!, /invalid file chunk/);
  assert.equal(calls.length, 6);
});
