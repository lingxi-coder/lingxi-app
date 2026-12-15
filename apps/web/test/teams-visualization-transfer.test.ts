import assert from 'node:assert/strict';
import test from 'node:test';
import {
  forgetVisualization, openVisualization, prepareVisualizationPackage, uploadVisualizationParts, visualizationPartBytes,
} from '../../../packages/teams/visualization-transfer.js';

test('visualization chunks preserve a UTF-8 character across the part boundary and keep packaged assets separate', async () => {
  const html = '<p>' + ' '.repeat(visualizationPartBytes - 4) + '订单</p>';
  const bundle = { title: 'Orders', html, assets: { 'style.css': { mime: 'text/css', data: 'cCB7IGNvbG9yOiByZWQgfQ==' } } };
  const transfer = await prepareVisualizationPackage(bundle);
  assert.equal(transfer.package.parts.length, 2);
  const parts = new Map<number, string>();
  const request = async <T>(body: Record<string, unknown>): Promise<T> => {
    if (body.action === 'putPart') {
      parts.set(Number(body.index), String(body.data));
      return { ok: true } as T;
    }
    if (body.action === 'open') return { package: transfer.package, state: { version: 0 } } as T;
    assert.equal(body.action, 'readPart');
    return { data: parts.get(Number(body.index)) } as T;
  };
  await uploadVisualizationParts(request, transfer, {
    status: 'uploading', teamId: 'team', conversationId: 'orders', generation: 1,
    message: 'viz_test', version: 'a'.repeat(64), missing: [0, 1],
  });
  assert.deepEqual(await openVisualization(request), { bundle, state: { version: 0 } });
});

test('uploads at most two parts, refills a free slot and cancels siblings on failure', { timeout: 5000 }, async () => {
  const transfer = await prepareVisualizationPackage({ title: 'Upload', html: 'x'.repeat(2 * visualizationPartBytes + 1) });
  const plan = { status: 'uploading' as const, teamId: 't', conversationId: 'c', generation: 1,
    message: 'm', version: 'v', missing: [0, 1, 2] };
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  let running = 0, peak = 0;
  let start!: () => void;
  const bothStarted = new Promise<void>(resolve => { start = resolve; });
  const completed: number[] = [];
  await uploadVisualizationParts(async <T>(body: Record<string, unknown>) => {
    peak = Math.max(peak, ++running);
    if (running === 2) start();
    await bothStarted;
    if (body.index === 0) await slow;
    if (body.index === 2) release();
    completed.push(Number(body.index));
    running--;
    return {} as T;
  }, transfer, plan);
  assert.equal(peak, 2);
  assert.deepEqual(completed, [1, 2, 0]);
  const sent: number[] = [];
  let cancelled = false;
  const request = async <T>(body: Record<string, unknown>, signal?: AbortSignal) => {
    sent.push(Number(body.index));
    if (sent.length > 1) throw new Error('failed');
    await new Promise<void>(resolve => signal!.addEventListener('abort', () => { cancelled = true; resolve(); }));
    return {} as T;
  };
  await assert.rejects(uploadVisualizationParts(request, transfer, { ...plan, missing: [1, 1] }), /INVALID_DATA/);
  assert.equal(sent.length, 0);
  await assert.rejects(uploadVisualizationParts(request, transfer, plan), /failed/);
  assert.ok(cancelled);
  assert.deepEqual(sent.sort(), [0, 1]);
});

test('scroll cache requires a fresh authorized open, viewer state, matching manifest and mount', async t => {
  const slot = Symbol(), other = Symbol();
  t.after(() => { forgetVisualization(slot); forgetVisualization(other); });
  let reads = 0, opens = 0, denied = false;
  let prepared = await prepareVisualizationPackage({ title: 'A', html: 'abc' });
  const call = async <T>(request: Record<string, unknown>): Promise<T> => {
    if (request.action === 'open') {
      if (denied) throw new Error('DATA_ACCESS_REQUIRED');
      return { package: prepared.package, state: ++opens } as T;
    }
    reads++;
    return { data: Buffer.from(await prepared.readPart(0)).toString('base64') } as T;
  };
  await openVisualization(call, undefined, slot);
  assert.equal((await openVisualization(call, undefined, slot)).state, 2);
  assert.equal(reads, 1);
  await openVisualization(call, undefined, other);
  assert.equal(reads, 2);
  prepared = await prepareVisualizationPackage({ title: 'A', html: 'xyz' });
  assert.equal((await openVisualization(call, undefined, slot)).bundle.html, 'xyz');
  assert.equal(reads, 3);
  denied = true;
  await assert.rejects(openVisualization(call, undefined, slot), /DATA_ACCESS_REQUIRED/);
  forgetVisualization(slot);
  denied = false;
  await openVisualization(call, undefined, slot);
  assert.equal(reads, 4);
});

test('downloads at most two authorized parts, refills a free slot and places replies by offset', { timeout: 5000 }, async () => {
  const bundle = { title: 'Chart', html: 'a'.repeat(visualizationPartBytes - 1) + '订' + 'b'.repeat(visualizationPartBytes), assets: {} };
  const transfer = await prepareVisualizationPackage(bundle);
  const completed: number[] = [];
  let releaseFirst!: () => void;
  const third = new Promise<void>(resolve => { releaseFirst = resolve; });
  let active = 0, peak = 0;
  const result = await openVisualization(async <T>(body: Record<string, unknown>, signal?: AbortSignal) => {
    if (body.action === 'open') return { package: transfer.package, state: 'ready' } as T;
    assert.equal(body.action, 'readPart');
    assert.ok(signal && !signal.aborted);
    peak = Math.max(peak, ++active);
    const index = Number(body.index);
    if (index === 0) await third;
    if (index === 2) assert.deepEqual(completed, [1]);
    const data = Buffer.from(await transfer.readPart(index)).toString('base64');
    completed.push(index);
    active--;
    if (index === 2) releaseFirst();
    return { data } as T;
  });
  assert.equal(peak, 2);
  assert.deepEqual(completed, [1, 2, 0]);
  assert.deepEqual(result, { bundle, state: 'ready' });
});

test('a bad visualization digest cancels the other read and stops before later parts', async () => {
  const transfer = await prepareVisualizationPackage({ title: 'Chart', html: 'a'.repeat(visualizationPartBytes * 2 + 1), assets: {} });
  const started: number[] = [];
  let siblingAborted = false;
  await assert.rejects(openVisualization(async <T>(body: Record<string, unknown>, signal?: AbortSignal) => {
    if (body.action === 'open') return { package: transfer.package, state: {} } as T;
    const index = Number(body.index);
    started.push(index);
    if (index === 0) return new Promise<T>((_, reject) => {
      signal!.addEventListener('abort', () => { siblingAborted = true; reject(signal!.reason); }, { once: true });
    });
    return { data: Buffer.alloc(visualizationPartBytes).toString('base64') } as T;
  }), /INVALID_DATA/);
  assert.deepEqual(started, [0, 1]);
  assert.ok(siblingAborted);
});

test('leaving the visualization cancels metadata and all outstanding part requests', async () => {
  const transfer = await prepareVisualizationPackage({ title: 'Chart', html: 'x'.repeat(visualizationPartBytes + 1), assets: {} });
  const controller = new AbortController();
  const aborted: number[] = [];
  let starts = 0;
  const result = openVisualization(async <T>(body: Record<string, unknown>, signal?: AbortSignal) => {
    if (body.action === 'open') {
      assert.equal(signal, controller.signal);
      return { package: transfer.package, state: {} } as T;
    }
    assert.ok(signal);
    return new Promise<T>((_, reject) => {
      signal.addEventListener('abort', () => { aborted.push(Number(body.index)); reject(signal.reason); }, { once: true });
      if (++starts === 2) controller.abort(new Error('left the channel'));
    });
  }, controller.signal);
  await assert.rejects(result, /left the channel/);
  assert.deepEqual(aborted, [0, 1]);
  await assert.rejects(openVisualization(async () => { assert.fail('aborted before metadata'); }, controller.signal), /left the channel/);
});
