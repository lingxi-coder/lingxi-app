import assert from 'node:assert/strict';
import test from 'node:test';
import {
  openVisualization, prepareVisualizationPackage, uploadVisualizationParts, visualizationPartBytes,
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

test('visualization reads two authorized parts at a time and places reversed responses by offset', { timeout: 5000 }, async () => {
  const bundle = { title: 'Chart', html: 'a'.repeat(visualizationPartBytes - 1) + '订' + 'b'.repeat(visualizationPartBytes), assets: {} };
  const transfer = await prepareVisualizationPackage(bundle);
  const completed: number[] = [];
  let releaseFirst!: () => void;
  const second = new Promise<void>(resolve => { releaseFirst = resolve; });
  let active = 0, peak = 0;
  const result = await openVisualization(async <T>(body: Record<string, unknown>, signal?: AbortSignal) => {
    if (body.action === 'open') return { package: transfer.package, state: 'ready' } as T;
    assert.equal(body.action, 'readPart');
    assert.ok(signal && !signal.aborted);
    peak = Math.max(peak, ++active);
    const index = Number(body.index);
    if (index === 0) await second;
    if (index === 2) assert.deepEqual(completed, [1, 0]);
    const data = Buffer.from(await transfer.readPart(index)).toString('base64');
    completed.push(index);
    active--;
    if (index === 1) releaseFirst();
    return { data } as T;
  });
  assert.equal(peak, 2);
  assert.deepEqual(completed, [1, 0, 2]);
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
