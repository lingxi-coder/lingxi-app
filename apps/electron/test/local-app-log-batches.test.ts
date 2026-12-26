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

test('slow log storage pauses child streams, keeps the bounded write window, and drains in order', async () => {
  const { PassThrough } = await import('node:stream');
  const { runtime, store, log, writes, serialized } = fixture();
  const internals = runtime as unknown as {
    captureLog(stream: InstanceType<typeof PassThrough>, consume: (data: string) => void): void;
    logWrites: Set<Promise<void>>; logBytes: number;
  };
  const stream = new PassThrough();
  internals.captureLog(stream, log);
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  store.appendLog = async (_id, run, text) => { writes.push({ run, text }); await barrier; };
  for (let i = 0; i < 100; i++) stream.write(String(i).padEnd(8192, 'x'));
  assert.equal(stream.isPaused(), true);
  assert.ok(internals.logWrites.size <= 8);
  assert.ok(internals.logBytes <= 600 * 1024);
  const done = new Promise<void>(resolve => stream.once('end', resolve));
  stream.end();
  release();
  await done;
  await runtime.dispose();
  assert.equal(internals.logWrites.size, 0);
  assert.equal(internals.logBytes, 0);
  assert.equal(runtime.logs('app').length, 100);
  assert.equal(writes.map(w => w.text).join(''), serialized());
});

test('pure logs leave the library alone and only the selected viewer requests incremental logs', async () => {
  const { watchLocalAppLogs } = await import('../src/renderer/bridge/localAppRefresh');
  const { runtime, log, run } = fixture();
  let changes = 0, notices = 0;
  const calls: (number | undefined)[] = [];
  const internal = runtime as any;
  internal.changed = () => { changes++; };
  let latest = runtime.logs('app');
  const stop = watchLocalAppLogs({
    logs: async (id, after) => { calls.push(after); return runtime.logs(id, after); },
    onLogChanged: listener => { internal.options.onLog = listener; return () => { internal.options.onLog = undefined; }; },
  }, 'app', lines => { latest = lines; notices++; }, assert.fail);
  const tick = () => new Promise<void>(resolve => setImmediate(resolve));
  log('opened'); await tick();
  internal.options.onLog({ appId: 'another', runId: 'run', sequence: 9 });
  await tick();
  assert.equal(calls.length, 1);
  for (let i = 0; i < 1000; i++) log(String(i));
  await tick();
  assert.equal(changes, 0);
  assert.equal(notices, 2);
  assert.deepEqual(calls, [undefined, 1]);
  assert.deepEqual(latest, runtime.logs('app'));
  assert.equal(latest.length, 500);
  run.id = 'next-run'; log('restarted'); await tick();
  assert.equal(calls.at(-1), undefined);
  assert.equal(latest.at(-1)?.text, 'restarted');
  stop(); await runtime.dispose();
});

test('workspace refresh allows only one read at a time and keeps a trailing request', async () => {
  const { coalescedRefresh } = await import('../src/renderer/bridge/localAppRefresh');
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  let calls = 0, active = 0, peak = 0;
  const refresh = coalescedRefresh(async () => {
    calls++; peak = Math.max(peak, ++active);
    await barrier; active--;
  });
  const first = refresh(); await Promise.resolve();
  for (let i = 0; i < 100; i++) void refresh();
  release(); await first;
  assert.equal(calls, 2);
  assert.equal(peak, 1);
});

test('a trailing refresh retains the selection that scheduled it', async () => {
  const { coalescedRefresh } = await import('../src/renderer/bridge/localAppRefresh');
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  let owner = 1;
  const seen: number[] = [];
  const refresh = coalescedRefresh(async requested => { seen.push(requested); await barrier; }, () => owner);
  const first = refresh(); await Promise.resolve();
  void refresh();
  owner++;
  release(); await first;
  assert.deepEqual(seen, [1, 1]);
});
