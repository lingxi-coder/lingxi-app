import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { batchBody, FirebaseTelemetry, TelemetryUploads, wireEvent } from '../src/main/firebaseTelemetry.js';
import { DesktopTelemetry } from '../src/main/telemetry.js';
import { resolveDesktopTelemetry } from '../src/main/telemetryPolicy.js';

// One event sliced from an isolated 2.1.348 POST with a fake key and a local mock API.
test('2.1.348 input event and v2 batch are byte-identical for fixed inputs', () => {
  const raw = readFileSync(new URL('./fixtures/claude-2.1.348-input.json', import.meta.url));
  const d = JSON.parse(raw.toString()).events[0].event_data;
  const decode = (value: string) => JSON.parse(Buffer.from(value, 'base64').toString());
  const event = wireEvent('tengu_input_prompt', decode(d.additional_metadata), {
    timestamp: d.client_timestamp, model: d.model, session: d.session_id, betas: d.betas,
    env: d.env, client: d.client_type, interactive: d.is_interactive, process: decode(d.process),
    id: d.event_id, device: d.device_id,
  });
  assert.deepEqual(Buffer.from(batchBody([event])), raw);
});

test('account switch and revocation discard pending data', async t => {
  const send = t.mock.method(globalThis, 'fetch', async () => new Response());
  let epoch = 1;
  const client = new FirebaseTelemetry({ epoch: () => epoch, token: async () => 'example' }, '1.0.0');
  const turn = client.begin(3)!;
  epoch++;
  turn.finish('completed');
  client.begin(4)!.finish('error');
  const pending = client.flush();
  client.disable();
  await pending;
  assert.equal(client.snapshot().revoked, 4);
  assert.equal(send.mock.callCount(), 0);
});

test('Desktop default sends only safe metrics, retries identical bytes and ignores collector headers', async t => {
  const old = process.env.LINGXI_FIREBASE_TELEMETRY;
  t.after(() => {
    if (old === undefined) delete process.env.LINGXI_FIREBASE_TELEMETRY;
    else process.env.LINGXI_FIREBASE_TELEMETRY = old;
  });
  const bodies: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://us-central1-lingxi-5e4b2.cloudfunctions.net/telemetryApi/api/event_logging/v2/batch');
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer example');
    bodies.push(String(init.body));
    return new Response('', { status: bodies.length === 1 ? 503 : 200 });
  });
  for (const enabled of ['0', undefined]) {
    if (enabled === undefined) delete process.env.LINGXI_FIREBASE_TELEMETRY;
    else process.env.LINGXI_FIREBASE_TELEMETRY = enabled;
    const config = resolveDesktopTelemetry({ LINGXI_FIREBASE_TELEMETRY: enabled, OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=private' });
    let exports = 0;
    const desktop = new DesktopTelemetry(config, '1.0.0', {
      export: (_, done) => { exports++; done({ code: 0 }); }, shutdown: async () => {},
    }, new TelemetryUploads({ epoch: () => 1, token: async () => 'example' }, '1.0.0', () => {}));
    desktop.beginTurn(1, 42);
    desktop.onEvent({ type: 'text_delta', text: 'private' } as never);
    desktop.endTurn('completed');
    await desktop.forceFlush();
    await desktop.shutdown();
    assert.equal(exports, 0);
    assert.equal(bodies.length, enabled === undefined ? 2 : 0);
  }
  assert.equal(bodies[0], bodies[1]);
  const fields = JSON.parse(bodies[0]).events.map((e: any) =>
    JSON.parse(Buffer.from(e.event_data.additional_metadata, 'base64').toString()));
  assert.equal(fields[0].prompt_length, 42);
  assert.equal(fields[0].cc_prompt_id, fields[1].cc_prompt_id);
  assert.equal(fields[1].outcome, 'completed');
  assert.equal(typeof fields[1].first_token_ms, 'number');
  assert.doesNotMatch(JSON.stringify(fields) + bodies[0], /private|example/);
});

const account = { epoch: () => 1, token: async () => 'mock' };

test('coalesce nearby turns, preserve pairs and bound bursts with loss accounting', async t => {
  const sizes: number[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    sizes.push(JSON.parse(String(init.body)).events.length);
    return new Response(null, { status: 200 });
  });
  const client = new FirebaseTelemetry(account, '1.0.0');
  for (let i = 0; i < 15; i++) client.begin(10)!.finish('completed');
  assert.deepEqual(sizes, []);
  client.begin(10)!.finish('completed');
  await client.flush();
  assert.deepEqual(sizes, [32]);
  sizes.length = 0;
  for (let i = 0; i < 80; i++) client.begin(10)!.finish('completed');
  await client.flush();
  assert.deepEqual(sizes, [32, 32, 32, 32, 32]);
  for (let i = 0; i < 150; i++) client.begin(10)!.finish('completed');
  await client.flush();
  const counts = client.snapshot();
  assert.equal(counts.peak, 256);
  assert.equal(counts.overflow, 12);
  assert.equal(counts.generated, counts.acknowledged + counts.overflow);
  assert.equal(counts.queued + counts.inFlight, 0);
});

test('deadline includes token refresh, permanent rejection and retry exhaustion are distinct', async t => {
  const stalled = new FirebaseTelemetry({ epoch: () => 1, token: () => new Promise(() => {}) }, '1.0.0', undefined, 30);
  const keepAlive = setTimeout(() => {}, 2000);
  t.after(() => clearTimeout(keepAlive));
  stalled.begin(7)!.finish('error');
  await stalled.flush();
  assert.equal(stalled.snapshot().timedOut, 2);
  let status = 401;
  const send = t.mock.method(globalThis, 'fetch', async () => new Response(null, {status}));
  const client = new FirebaseTelemetry(account, '1.0.0');
  client.begin(3)!.finish('completed');
  await client.flush();
  assert.equal(client.snapshot().rejected, 2);
  status = 503;
  client.begin(3)!.finish('completed');
  await client.flush();
  assert.equal(client.snapshot().exhausted, 2);
  assert.equal(send.mock.callCount(), 3);
});

test('Retry-After gates later requests and a revocation interrupts cooldown', async t => {
  const send = t.mock.method(globalThis, 'fetch', async () =>
    new Response(null, { status: 429, headers: { 'Retry-After': '30' } }));
  const client = new FirebaseTelemetry(account, '1.0.0', undefined, 50);
  client.begin(3)!.finish('completed');
  const pending = client.flush();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(client.snapshot().timedOut, 0);
  client.begin(4)!.finish('completed');
  assert.equal(client.snapshot().queued, 2);
  client.disable();
  await pending;
  assert.equal(send.mock.callCount(), 1);
  assert.equal(client.snapshot().revoked, 4);
});

test('bridge restart leaves upload alive, shared revocation cancels it and emits counters only', async t => {
  const old = process.env.LINGXI_FIREBASE_TELEMETRY;
  process.env.LINGXI_FIREBASE_TELEMETRY = '1';
  t.after(() => {
    if (old === undefined) delete process.env.LINGXI_FIREBASE_TELEMETRY;
    else process.env.LINGXI_FIREBASE_TELEMETRY = old;
  });
  let signal: AbortSignal | undefined;
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  t.mock.method(globalThis, 'fetch', (_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
    signal = init.signal!;
    signal.addEventListener('abort', () => reject(Error('cancelled')));
    started();
  }));
  const reports: object[] = [];
  const pool = new TelemetryUploads(account, '1.0.0', counts => reports.push(counts));
  const desktop = new DesktopTelemetry(resolveDesktopTelemetry({ LINGXI_ENABLE_TELEMETRY: 'true' }),
    '1.0.0', { export: (_, done) => done({ code: 0 }), shutdown: async () => {} }, pool);
  desktop.beginTurn(1, 18);
  desktop.endTurn('completed');
  const pending = pool.acquire()!.flush();
  await ready;
  await desktop.shutdown();
  assert.equal(signal?.aborted, false);
  await pool.close(true);
  await pending;
  assert.equal(signal?.aborted, true);
  assert.ok(reports.length > 0);
  assert.ok(reports.every(report => Object.values(report).every(Number.isInteger)));
});

test('partial batch dispatches on timer and cancellation discards a queued batch', async t => {
  const send = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 200 }));
  const client = new FirebaseTelemetry(account, '1.0.0');
  client.begin(6)!.finish('completed');
  assert.equal(send.mock.callCount(), 0);
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(send.mock.callCount(), 1);
  client.begin(7)!.finish('completed');
  client.disable();
  await client.flush();
  assert.equal(send.mock.callCount(), 1);
  assert.equal(client.snapshot().revoked, 2);
});

test('a short Retry-After delays retries without changing the body', async t => {
  const bodies: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    bodies.push(String(init.body));
    return bodies.length === 1
      ? new Response(null, { status: 429, headers: { 'Retry-After': '1' } })
      : new Response(null, { status: 200 });
  });
  const client = new FirebaseTelemetry(account, '1.0.0');
  const start = performance.now();
  client.begin(12)!.finish('completed');
  await client.flush();
  assert.ok(performance.now() - start >= 990);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0], bodies[1]);
  assert.equal(client.snapshot().acknowledged, 2);
});

test('long cooldown retains unsent batches and reuses the initial payload', async t => {
  const bodies: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    bodies.push(String(init.body));
    return bodies.length === 1
      ? new Response(null, { status: 429, headers: { 'Retry-After': '1' } })
      : new Response(null, { status: 200 });
  });
  const client = new FirebaseTelemetry(account, '1.0.0', undefined, 250);
  for (let i = 0; i < 48; i++) client.begin(1)!.finish('completed');
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(client.snapshot().queued, 64);
  assert.equal(client.snapshot().inFlight, 32);
  await client.flush();
  assert.equal(bodies.length, 4);
  assert.equal(bodies[0], bodies[1]);
  assert.equal(client.snapshot().acknowledged, 96);
  assert.equal(client.snapshot().timedOut, 0);
});

test('compact shutdown batch retains 2.1.348 wire order', () => {
  const raw = readFileSync(new URL('./fixtures/claude-2.1.348-compact.json', import.meta.url));
  const events = JSON.parse(raw.toString()).events.map(({event_data:d}: any) =>
    wireEvent(d.event_name, JSON.parse(Buffer.from(d.additional_metadata, 'base64').toString()), {
      timestamp:d.client_timestamp, model:d.model, session:d.session_id, env:d.env,
      client:d.client_type, interactive:d.is_interactive, id:d.event_id, device:d.device_id, compact:true,
    }));
  assert.deepEqual(Buffer.from(batchBody(events)),raw);
});

test('a stale waiting pair expires as a unit without consuming a request', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const send = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 200 }));
  const client = new FirebaseTelemetry(account, '1.0.0');
  client.begin(1)!.finish('completed');
  now += 301000;
  await client.flush();
  assert.equal(client.snapshot().expired, 2);
  assert.equal(client.snapshot().queued, 0);
  assert.equal(send.mock.callCount(), 0);
});
