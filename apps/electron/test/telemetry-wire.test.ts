import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { DesktopTelemetry } from '../src/main/telemetry.js';
import { resolveDesktopTelemetry } from '../src/main/telemetryPolicy.js';

test('the actual Node OTLP exporter sends the host root as HTTP protobuf, including chunked transport', async () => {
  const receipts: Array<{ path?: string; encoding?: string; contentType?: string; body: Buffer }> = [];
  const receiver = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    receipts.push({ path: request.url, encoding: request.headers['transfer-encoding'],
      contentType: request.headers['content-type'], body: Buffer.concat(chunks) });
    response.writeHead(200, { 'Content-Type': 'application/x-protobuf', 'Content-Length': '0' });
    response.end();
  });
  await new Promise<void>((resolve, reject) => {
    receiver.once('error', reject);
    receiver.listen(0, '127.0.0.1', resolve);
  });
  const address = receiver.address();
  assert.ok(address && typeof address === 'object');
  const telemetry = new DesktopTelemetry(resolveDesktopTelemetry({
    LINGXI_ENABLE_TELEMETRY: 'true', OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${address.port}/otel`,
  }), 'wire-test');
  try {
    const parent = telemetry.beginTurn(1)!;
    telemetry.onEvent({ type: 'turn_started', turn_id: 1 });
    telemetry.onEvent({ type: 'text_delta', text: 'PRIVATE_RESPONSE_CANARY_WIRE' });
    telemetry.onEvent({ type: 'turn_ended', outcome: { type: 'end_turn' }, cost: {} } as never);
    await telemetry.forceFlush();
    assert.equal(receipts.length, 1, 'a real SDK span must reach the HTTP receiver');
    const receipt = receipts[0]!;
    assert.equal(receipt.path, '/otel/v1/traces');
    assert.equal(receipt.contentType, 'application/x-protobuf');
    assert.equal(receipt.encoding, 'chunked', 'the receiver must decode chunks, not assume Content-Length');
    assert.ok(receipt.body.includes(Buffer.from('lingxi.desktop.request')));
    assert.ok(receipt.body.includes(Buffer.from(parent.traceparent.split('-')[1]!, 'hex')));
    assert.ok(receipt.body.includes(Buffer.from(parent.traceparent.split('-')[2]!, 'hex')));
    assert.equal(receipt.body.includes(Buffer.from('PRIVATE_RESPONSE_CANARY_WIRE')), false);
    telemetry.disable();
    await telemetry.shutdown();
    assert.equal(telemetry.beginTurn(2), undefined);
    await telemetry.forceFlush();
    assert.equal(receipts.length, 1, 'revocation prevents any later host request');
  } finally {
    await telemetry.shutdown();
    receiver.closeAllConnections();
    await new Promise<void>((resolve, reject) => receiver.close(error => error ? reject(error) : resolve()));
  }
});

test('SDK cannot merge credentials from a different collector into a saved destination', async t => {
  const received: string[] = [];
  const listen = async () => {
    const server = createServer((req, res) => {
      received.push(req.headers.authorization ?? 'absent');
      req.resume();
      res.writeHead(200, { 'content-type': 'application/x-protobuf' });
      res.end();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    return 'http://127.0.0.1:' + address.port;
  };
  const a = await listen(), b = await listen();
  const env = { OTEL_EXPORTER_OTLP_ENDPOINT: a, OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=synthetic' };
  for (const [key,value] of Object.entries(env)) {
    const old = process.env[key];
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    process.env[key] = value;
  }
  for (const endpoint of [a,b]) {
    const telemetry = new DesktopTelemetry(resolveDesktopTelemetry(process.env, {telemetryEnabled:true, telemetryEndpoint:endpoint}));
    telemetry.beginTurn(1);
    telemetry.endTurn('completed');
    await telemetry.shutdown();
  }
  assert.deepEqual(received, ['synthetic']);
});
