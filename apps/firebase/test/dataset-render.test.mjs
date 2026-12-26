import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { createRenderer } from '../../dataset-renderer/supervisor.mjs';
import { createDatasetRender } from '../src/dataset-render.mjs';

const resource = { page: 'orders', version: 'a'.repeat(64) };
const owner = { uid: 'reader-one' };
const otherReader = { uid: 'reader-two' };
const frame = { png: 'test-frame', accessibility: [] };

function fixture(t, workerFrame = frame, { actions = {}, getApprovals, capacity, stopWorker } = {}) {
  const secret = randomBytes(32).toString('base64url');
  const view = { tenant: 'orders-team', title: 'Orders', actions, bundle: { html: '<p>Orders</p>', assets: {}, actions: {} }, state: null };
  let active = true;
  let onFrame = () => {};
  let stopped = 0;
  let now = 0;
  const requests = [];
  function authorize() {
    if (!active) throw Object.assign(new Error('DATA_ACCESS_REQUIRED'), { status: 403 });
    return view;
  }
  const supervisor = createRenderer({ secret, capacity, clock: () => now, worker: () => ({
    async request(request) {
      requests.push(request);
      onFrame();
      return typeof workerFrame === 'function' ? workerFrame(request) : workerFrame;
    },
    stop() { stopped++; return stopWorker?.(); },
  }) });
  t.after(() => supervisor.dispose());
  const approvals = {
    where() { return this; },
    limit() { return this; },
    async get() { return getApprovals?.() ?? { docs: [] }; },
  };
  const run = createDatasetRender({
    origin: 'https://renderer.example',
    secret,
    pages: { openForRenderer: authorize, verifyRenderer: authorize, execute: async () => ({ value: 3 }) },
    db: { collection: () => approvals },
    fetchRequest: (url, options) => supervisor.fetch(new Request(url, options)),
  });
  return {
    mount: () => run(owner, 'viewer-token', { action: 'mount', ...resource, dimensions: { width: 620, height: 480 } }),
    run: (user, request) => run(user, 'viewer-token', { ...resource, ...request }),
    revoke: () => { active = false; },
    afterFrame: hook => { onFrame = hook; },
    advance: milliseconds => { now += milliseconds; },
    stopped: () => stopped,
    requests,
  };
}

test('only the verified mount returns the server title and never takes it from a worker frame', async t => {
  const render = fixture(t, { ...frame, title: 'untrusted' });
  const mounted = await render.mount();
  assert.equal(mounted.title, 'Orders');
  const next = await render.run(owner, { action: 'refresh', session: mounted.session });
  assert.equal(Object.hasOwn(next, 'title'), false);
  await render.run(owner, { action: 'close', session: mounted.session });
  render.afterFrame(render.revoke);
  await assert.rejects(render.mount(), { status: 403 });
});

test('the next render request after revocation stops the scoped worker', async t => {
  const render = fixture(t);
  const { session } = await render.mount();
  await assert.rejects(render.run(otherReader, { action: 'refresh', session }), { status: 410 });
  render.revoke();
  await assert.rejects(render.run(otherReader, { action: 'close', session }), { status: 410 });
  await assert.rejects(render.run(owner, { action: 'close', session, page: 'another-page' }), { status: 410 });
  await assert.rejects(render.run(owner, { action: 'refresh', session }), { status: 403 });
  assert.equal(render.stopped(), 1);
  await assert.rejects(render.run(owner, { action: 'close', session }), { status: 410 });
});

test('reader can close a worker after losing page access', async t => {
  const render = fixture(t);
  const { session } = await render.mount();
  render.revoke();
  assert.deepEqual(await render.run(owner, { action: 'close', session }), { closed: true });
  assert.equal(render.stopped(), 1);
});

test('access revoked while rendering discards the frame and releases the worker', async t => {
  const render = fixture(t);
  const { session } = await render.mount();
  render.afterFrame(render.revoke);
  await assert.rejects(render.run(owner, { action: 'refresh', session }), { status: 403 });
  assert.equal(render.stopped(), 1);
});

test('two workers per reader and expired sessions release capacity', async t => {
  const render = fixture(t);
  const { session } = await render.mount();
  await render.mount();
  await assert.rejects(render.mount(), { status: 429 });
  render.advance(5 * 60_000 + 1);
  await assert.rejects(render.run(owner, { action: 'refresh', session }), { status: 410 });
  assert.equal(render.stopped(), 2);
  await render.mount();
});

test('selected text is returned only in response to an authorized explicit request', async t => {
  const render = fixture(t, { ...frame, selectedText: 'private report total' });
  const mounted = await render.mount();
  assert.equal(mounted.selectedText, undefined);
  const { session } = mounted;
  assert.equal((await render.run(owner, { action: 'refresh', session })).selectedText, undefined);
  const copy = { action: 'input', session, event: { kind: 'selection' } };
  await assert.rejects(render.run(otherReader, copy), { status: 410 });
  assert.equal((await render.run(owner, copy)).selectedText, 'private report total');
  render.revoke();
  await assert.rejects(render.run(owner, copy), { status: 403 });
});

test('capacity is shared across readers and remains reserved until cleanup completes', async t => {
  let release;
  const removing = new Promise(resolve => { release = resolve; });
  t.after(release);
  const render = fixture(t, frame, { capacity: 1, stopWorker: () => removing });
  const dimensions = { width: 620, height: 480 };
  const opened = await render.mount();
  await assert.rejects(render.run(otherReader, { action: 'mount', dimensions }), { status: 429 });
  const closing = render.run(owner, { action: 'close', session: opened.session });
  while (!render.stopped()) await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(render.run(otherReader, { action: 'mount', dimensions }), { status: 429 });
  release();
  await closing;
  assert.ok((await render.run(otherReader, { action: 'mount', dimensions })).session);
});

test('failed mount releases the worker before returning the error', async t => {
  const failure = new Error('approvals unavailable');
  const render = fixture(t, frame, { getApprovals: () => { throw failure; } });
  await assert.rejects(render.mount(), failure);
  assert.equal(render.stopped(), 1);
});

test('render action outcomes drain without intermediate captures', async t => {
  const options = { actions: { total: { mode: 'latestRecord' } } };
  const render = fixture(t, request => {
    if (request.action === 'mount') return { actions: [
      { id: 'action-1', alias: 'total' }, { id: 'action-2', alias: 'total' },
    ] };
    if (request.action === 'result') return { actions: [] };
    return frame;
  }, options);
  assert.equal((await render.mount()).png, frame.png);
  assert.deepEqual(render.requests.map(({ action, actionsOnly, deferFrame }) => [action, !!actionsOnly, !!deferFrame]), [
    ['mount', false, true], ['result', true, false], ['result', true, false], ['frame', false, true],
  ]);
});

test('a transient cleanup error preserves the worker handle and retries without over-admitting', async t => {
  let attempts = 0;
  const render = fixture(t, frame, { capacity: 1, stopWorker: async () => {
    if (++attempts === 1) throw new Error('temporary fixture failure');
  } });
  const mounted = await render.mount();
  await assert.rejects(render.run(owner, { action: 'close', session: mounted.session }), { status: 503 });
  await assert.rejects(render.mount(), { status: 429 });
  render.advance(5000);
  await assert.rejects(render.mount(), { status: 429 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 2);
  assert.ok((await render.mount()).session);
});

test('renderer actions beyond a batch are retained for the next request', async t => {
  const action = id => ({ id: 'action-' + id, alias: 'total' });
  let deferred = [];
  const settled = [];
  const render = fixture(t, request => {
    if (request.action === 'mount') return { actions: [action(1)] };
    if (request.action === 'result') {
      settled.push(request.id);
      const id = Number(request.id.slice('action-'.length));
      return { actions: id < 33 ? [action(id + 1)] : [] };
    }
    if (request.captureOnly) {
      deferred.push(...(request.deferredActions ?? []));
      return frame;
    }
    if (!deferred.length) return frame;
    const actions = deferred;
    deferred = [];
    return { actions };
  }, { actions: { total: { mode: 'latestRecord' } } });
  const { session, moreActions } = await render.mount();
  assert.equal(moreActions, true);
  assert.equal(settled.length, 32);
  await render.run(owner, { action: 'refresh', session });
  assert.equal(settled.at(-1), 'action-33');
  assert.equal(settled.length, 33);
});

test('renderer and gateway agree on the approval deadline and confirm committed operations across sessions', async t => {
  const secret = randomBytes(32).toString('base64url');
  const started = Date.now();
  let now = started;
  t.mock.method(Date, 'now', () => now);
  const values = new Map();
  const doc = path => ({
    id: path.split('/').at(-1), path,
    async get() { return { data: () => values.get(path) }; },
  });
  const save = (ref, fields) => {
    const row = { ...values.get(ref.path), ...fields };
    if (row.expiresAt instanceof Date) {
      const milliseconds = row.expiresAt.getTime();
      row.expiresAt = { toMillis: () => milliseconds };
    }
    values.set(ref.path, row);
  };
  const db = {
    doc,
    collection: path => ({
      doc: id => doc(path + '/' + id),
      where() { return this; }, limit() { return this; },
      async get() {
        return { docs: [...values.entries()].filter(([key, row]) => key.startsWith(path + '/') && row.status === 'pending')
          .map(([key, row]) => ({ id: doc(key).id, data: () => row })) };
      },
    }),
    runTransaction: work => work({ get: ref => ref.get(), create: save, set: save, update: save }),
  };
  const actions = { change: { mode: 'putRecord', record: 'one', fields: ['qty'] } };
  const view = { tenant: 'orders-team', actions, bundle: { html: '<p>Orders</p>', assets: {}, actions }, state: null };
  let sequence = 0;
  const calls = [];
  const answers = [];
  const renderer = createRenderer({ secret, worker: () => {
    const index = ++sequence;
    return {
      async request(request) {
        if (request.action === 'mount') {
          assert.equal(request.approvalMs, 300_000);
          const intent = { id: 'action', alias: 'change', operation: 'op' + index, expiresAt: now + request.approvalMs };
          return { ...frame, actions: [index === 4 ? { ...intent, kind: 'receipt', operation: 'op2' } : intent] };
        }
        if (request.action === 'executing') return { executing: true };
        if (request.action === 'result') answers.push(request.result);
        return frame;
      },
      stop() {},
    };
  } });
  t.after(() => renderer.dispose());
  const run = createDatasetRender({ origin: 'https://renderer.example', secret, db,
    pages: { openForRenderer: () => view, verifyRenderer: () => view,
      executeApprovedAction: async (_user, _token, intent) => { calls.push(intent.operation); return { written: true }; } },
    fetchRequest: (url, options) => renderer.fetch(new Request(url, options)) });
  const send = request => run(owner, 'viewer-token', { ...resource, ...request });
  for (const wait of [34_000, 36_000, 300_001]) {
    const opened = await send({ action: 'mount', dimensions: { width: 620, height: 480 } });
    const session = opened.session;
    assert.equal(opened.approvals[0].expiresAt, now + 300_000);
    now += wait;
    const decision = send({ action: 'approve', session, id: 'action' });
    if (wait > 300_000) await assert.rejects(decision, { status: 409, code: 'RENDER_APPROVAL_CHANGED' });
    else await decision;
    const closing = send({ action: 'close', session });
    if (wait > 300_000) await assert.rejects(closing, { status: 410, code: 'RENDER_GONE' });
    else await closing;
  }
  assert.deepEqual(calls, ['op1', 'op2']);
  await send({ action: 'mount', dimensions: { width: 620, height: 480 } });
  assert.deepEqual(answers.at(-1), { operation: 'op2', status: 'committed' });
});

function openRequest() {
  return new Request('https://renderer.example/open', { method: 'POST', body: JSON.stringify({
    owner: 'a'.repeat(64), scope: 'b'.repeat(64), tenant: 'c'.repeat(64), dimensions: { width: 620, height: 480 },
    bundle: { html: '<p>Orders</p>', assets: {}, actions: {} },
  }) });
}

test('renderer shutdown rejects pending authorization, body reads, mounts and new requests', async () => {
  for (const stage of ['authorize', 'body', 'mount']) {
    let resume, started;
    const ready = new Promise(resolve => { started = resolve; });
    const blocked = new Promise(resolve => { resume = resolve; });
    async function gate(at, value) {
      if (at === stage) { started(); await blocked; }
      return value;
    }
    let launched = 0, stopped = 0;
    const renderer = createRenderer({ authorize: () => gate('authorize', true), worker: () => {
      launched++;
      return { request: () => gate('mount', frame), stop() { stopped++; } };
    } });
    const request = openRequest();
    const text = request.text.bind(request);
    request.text = () => gate('body', text());
    const inflight = renderer.fetch(request);
    await ready;
    const shutdown = renderer.dispose();
    assert.equal(renderer.dispose(), shutdown);
    assert.equal((await renderer.fetch(openRequest())).status, 503);
    resume();
    assert.equal((await inflight).status, 503);
    await shutdown;
    assert.equal(launched, stage === 'mount' ? 1 : 0);
    assert.equal(stopped, launched);
  }
});

test('renderer shutdown retries transient failures and rejects persistent failures and stalled stops within budget', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  for (const mode of ['transient', 'fails', 'stalls']) {
    let attempts = 0;
    const renderer = createRenderer({ authorize: async () => true, worker: () => ({
      request: async () => frame,
      stop() {
        attempts++;
        if (mode === 'stalls') return new Promise(() => {});
        if (mode === 'fails' || attempts === 1) throw new Error('cleanup failed');
      },
    }) });
    assert.equal((await renderer.fetch(openRequest())).status, 200);
    const shutdown = renderer.dispose();
    const done = mode === 'transient' ? shutdown : assert.rejects(shutdown, /failed to remove 1 worker/);
    await settle();
    t.mock.timers.tick(100);
    await settle();
    assert.equal(attempts, mode === 'stalls' ? 1 : 2);
    t.mock.timers.tick(7900);
    await done;
    const total = attempts;
    t.mock.timers.tick(8000);
    await settle();
    assert.equal(attempts, total);
  }
});
