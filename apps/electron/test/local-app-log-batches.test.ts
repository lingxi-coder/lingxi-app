import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CoreLocalAppStore } from '../src/main/local-apps/coreStore';
import { LocalAppRuntime } from '../src/main/local-apps/runtime';

function fixture() {
  const store = new CoreLocalAppStore('/unused', {
    async request<T>(): Promise<T> { throw new Error('unexpected request'); },
    async dispose() {},
  });
  const writes: { run: string; text: string }[] = [];
  store.appendLog = async (_id, run, text) => { writes.push({ run, text }); };
  const runtime = new LocalAppRuntime(store, () => {});
  const run = {
    id: 'run', appId: 'app', operationId: 'preparation', controller: new AbortController(),
    children: new Set(), services: new Map(), phase: 'running',
    readiness: new Map([['server', { needle: 'ready', matched: false, stdout: '', stderr: '' }]]),
  };
  const internal = runtime as unknown as {
    invocations: Map<string, typeof run>;
    log(id: string, owner: typeof run, process: string, text: string, stream: string): void;
  };
  internal.invocations.set(run.appId, run);
  const log = (text: string, stream = 'stdout') => internal.log('app', run, 'server', text, stream);
  const serialized = () => runtime.logs('app').map(line => JSON.stringify(line)).join('');
  return { runtime, store, run, log, writes, serialized };
}

test('readiness and UI advance immediately while a burst reaches storage as one ordered batch', async t => {
  const { runtime, run, log, writes, serialized } = fixture();
  t.after(() => runtime.dispose());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  log('rea'); log('dy');
  for (let i = 0; i < 100; i++) log(String(i), i % 2 ? 'stdout' : 'stderr');
  assert.equal(run.readiness.get('server')?.matched, true);
  assert.equal(runtime.logs('app').length, 102);
  assert.equal(writes.length, 0);
  t.mock.timers.tick(25);
  assert.deepEqual(writes, [{ run: 'run', text: serialized() }]);
});

test('large batches flush early and shutdown drains the remaining bytes before closing', async () => {
  const { runtime, store, log, writes, serialized } = fixture();
  for (let i = 0; i < 8; i++) log('x'.repeat(8192));
  assert.equal(writes.length, 1);
  log('last');
  const order: string[] = [];
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  store.appendLog = async (_id, run, text) => { order.push('append'); writes.push({ run, text }); await barrier; };
  store.updateRun = async () => { order.push('update'); };
  const closing = runtime.dispose().then(() => { order.push('closed'); });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(order, ['append', 'update']);
  release();
  await closing;
  assert.deepEqual(order, ['append', 'update', 'closed']);
  assert.equal(writes.map(write => write.text).join(''), serialized());
});
