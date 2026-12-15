import assert from 'node:assert/strict';
import test from 'node:test';
import { teamsTransport } from '../../../packages/teams/index.js';
import {
  openVisualization, prepareVisualizationPackage, uploadVisualizationParts, type VisualizationUpload,
} from '../../../packages/teams/visualization-transfer.js';

const octets = 'application/octet-stream';
const scope = { teamId: 'team_demo', conversationId: 'channel_demo', generation: 1 };
const card = { message: 'viz_test', version: 'a'.repeat(64) };

test('negotiated parts skip the outer Base64 and still verify size and digest', async () => {
  const bundle = { title: 'Chart', html: '<p>Orders</p>', assets: {
    'chart.png': { mime: 'image/png', data: Buffer.alloc(3 * 1024 * 1024).toString('base64') },
  } };
  const transfer = await prepareVisualizationPackage(bundle);
  const parts = new Map<number, ArrayBuffer>();
  let truncate = false, corrupt = false;
  const send = teamsTransport('https://fixture.test', async () => 'fixture', async (url, init) => {
    const headers = new Headers(init?.headers);
    assert.equal(url, 'https://fixture.test/v1/teams/visualizations');
    assert.equal(headers.get('Authorization'), 'Bearer fixture');
    assert.equal(init?.redirect, 'error');
    assert.ok(init?.signal);
    if (headers.get('Content-Type') === octets) {
      const locator = JSON.parse(headers.get('X-Lingxi-Visualization-Part')!);
      assert.deepEqual(locator, { ...scope, ...card, action: 'putPart', index: locator.index });
      assert.ok(init?.body instanceof ArrayBuffer);
      parts.set(locator.index, init.body);
      return Response.json({ ok: true });
    }
    const body = JSON.parse(String(init?.body));
    if (body.action === 'publish') return Response.json({ ...scope, ...card, status: 'uploading', missing: [0, 1, 2] },
      { headers: { 'Accept-Post': 'application/json, ' + octets } });
    if (body.action === 'open') return Response.json({ package: transfer.package, state: {} });
    assert.equal(body.action, 'readPart');
    assert.equal(headers.get('Accept'), octets + ', application/json');
    const data = parts.get(body.index)!.slice();
    if (corrupt) new Uint8Array(data)[0] ^= 1;
    return new Response(truncate ? data.slice(1) : data, { headers: { 'Content-Type': octets } });
  }, { binaryVisualizationParts: true });
  const request = <T>(body: Record<string, unknown>, signal?: AbortSignal) =>
    send<T>('/visualizations', { ...scope, ...body }, signal);
  const plan = await request<VisualizationUpload>({ action: 'publish', stage: 'prepare' });
  await uploadVisualizationParts(request, transfer, plan);
  assert.equal(parts.size, 3);
  assert.equal([...parts.values()].reduce((size, data) => size + data.byteLength, 0), 4_194_317);
  assert.deepEqual((await openVisualization(request)).bundle, bundle);
  truncate = true;
  await assert.rejects(openVisualization(request), /INVALID_DATA/);
  truncate = false;
  corrupt = true;
  await assert.rejects(openVisualization(request), /INVALID_DATA/);
});

test('legacy servers and clients keep JSON part transfers', async () => {
  const bundle = { title: 'Chart', html: '订单', assets: {} };
  const transfer = await prepareVisualizationPackage(bundle);
  for (const binaryVisualizationParts of [false, true]) {
    const send = teamsTransport('', async () => 'fixture', async (_url, init) => {
      assert.equal(new Headers(init?.headers).get('Content-Type'), 'application/json');
      const body = JSON.parse(String(init?.body));
      if (body.action === 'publish') return Response.json({ ...scope, ...card, status: 'uploading', missing: [0] },
        { headers: binaryVisualizationParts ? {} : { 'Accept-Post': octets } });
      if (body.action === 'open') return Response.json({ package: transfer.package, state: {} });
      const data = Buffer.from(bundle.html).toString('base64');
      if (body.action === 'putPart') { assert.equal(body.data, data); return Response.json({ ok: true }); }
      assert.equal(body.action, 'readPart');
      return Response.json({ data });
    }, { binaryVisualizationParts });
    const request = <T>(body: Record<string, unknown>, signal?: AbortSignal) => send<T>('/visualizations', body, signal);
    const plan = await request<VisualizationUpload>({ action: 'publish', stage: 'prepare' });
    await uploadVisualizationParts(request, transfer, plan);
    assert.deepEqual((await openVisualization(request)).bundle, bundle);
  }
});
