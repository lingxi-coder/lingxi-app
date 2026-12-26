import assert from 'node:assert/strict';
import test from 'node:test';
import { createDatasetGateway } from '../src/dataset-product.mjs';
import { DATA_CONTRACT_SHA256, DATA_PROTOCOL_VERSION } from '../src/dataset-resource.mjs';
import { createPrivateDatasetFetch } from '../src/dataset-cloud-run.mjs';
import { LingxiDataError } from '../src/data-error.mjs';
import { createTeamsHandler } from '../src/teams.mjs';

test('managed Dataset transport preserves the application credential and pins the workload audience', async () => {
  const origin = 'https://test-replica.run.app';
  const audiences = [];
  const auth = { async getIdTokenClient(audience) {
    audiences.push(audience);
    return { async getRequestHeaders() { return new Headers({ Authorization: 'Bearer workload-fixture' }); } };
  } };
  const requests = [];
  const send = createPrivateDatasetFetch(origin, auth, async (url, init) => {
    requests.push({ url: url.href, headers: Object.fromEntries(init.headers), redirect: init.redirect });
    return new Response('{}');
  });
  await send(new URL('/v2/contract', origin));
  await send(new URL('/v2/datasets', origin), { headers: { Authorization: 'Bearer user-fixture' } });
  assert.deepEqual(audiences, [origin]);
  assert.deepEqual(requests[1].headers, { authorization: 'Bearer user-fixture', 'x-serverless-authorization': 'Bearer workload-fixture' });
  assert.equal(requests[1].redirect, 'error');
  await assert.rejects(send('https://other.run.app/v2/datasets'));
  assert.equal(requests.length, 2);
});

test('a Cloud Run refresh shares only the pending workload identity and tolerates a cancelled waiter', async () => {
  const origin = 'https://test-replica.run.app';
  let clients = 0, reads = 0, release;
  const auth = { async getIdTokenClient() {
    clients++;
    return { async getRequestHeaders() {
      reads++;
      if (reads === 2) await new Promise(resolve => { release = resolve; });
      if (reads === 3) throw new Error('refresh failed');
      return new Headers({ authorization: 'Bearer workload-' + reads });
    } };
  } };
  const sent = [];
  const send = createPrivateDatasetFetch(origin, auth, async (_, { headers }) => {
    sent.push([headers.get('authorization'), headers.get('x-serverless-authorization')]);
  });
  await Promise.all([send(origin), send(origin)]);
  assert.deepEqual([clients, reads], [1, 1]);
  sent.length = 0;
  const cancel = new AbortController();
  const abandoned = send(origin, { signal: cancel.signal });
  const peers = Array.from({ length: 8 }, (_, i) => send(origin, { headers: { authorization: 'user-' + i } }));
  cancel.abort();
  await assert.rejects(abandoned, { name: 'AbortError' });
  await assert.rejects(send('https://other.run.app'), /Unexpected/);
  release();
  await Promise.all(peers);
  assert.equal(reads, 2);
  assert.deepEqual(sent, peers.map((_, i) => ['user-' + i, 'Bearer workload-2']));
  await Promise.all([send(origin), send(origin)].map(call => assert.rejects(call, /refresh failed/)));
  await send(origin);
  assert.deepEqual([clients, reads, sent.length], [1, 4, 9]);
});

test('Core verifies direct Dataset commands while the product gateway verifies share and render', async () => {
  const events = [];
  const handle = createTeamsHandler({
    store: { db: {} },
    async verifyToken(token) {
      events.push(['product-auth', token]);
      return { uid: 'fixture-uid' };
    },
    async datasetCommand(token, body) {
      events.push(['core-auth', token, body.command.action]);
      if (token === 'revoked') throw new LingxiDataError(401, 'DATA_ACCESS_REQUIRED');
      return { forwarded: true };
    },
    async datasets(_db, user) {
      events.push(['share', user.uid]);
      return { shared: true };
    },
    async datasetRender(user) {
      events.push(['render', user.uid]);
      return { rendered: true };
    },
  });
  function request(body, token = 'active') {
    return handle(new Request('https://gateway.test/v1/teams/datasets', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: JSON.stringify(body),
    }));
  }
  assert.deepEqual(await (await request({ command: { action: 'list' } })).json(), { forwarded: true });
  assert.equal((await request({ command: { action: 'list' } }, 'revoked')).status, 401);
  assert.deepEqual(await (await request({ action: 'share' })).json(), { shared: true });
  assert.deepEqual(await (await request({ action: 'render' })).json(), { rendered: true });
  assert.deepEqual(events, [
    ['core-auth', 'active', 'list'], ['core-auth', 'revoked', 'list'],
    ['product-auth', 'active'], ['share', 'fixture-uid'],
    ['product-auth', 'active'], ['render', 'fixture-uid'],
  ]);
});

test('a missing authenticated Core route fails once without resubmitting a command', async () => {
  const paths = [];
  const gateway = createDatasetGateway('https://core.test', async url => {
    if (url.pathname === '/v2/contract') return Response.json({ protocol: DATA_PROTOCOL_VERSION, contractSha256: DATA_CONTRACT_SHA256 });
    paths.push(url.pathname);
    return new Response(null, { status: 404 });
  });
  await assert.rejects(gateway.command('active', {}), { status: 404 });
  await assert.rejects(gateway.browser('host', 'Bearer active', {}), { status: 404 });
  await assert.rejects(gateway.command('active', { command: { action: 'publishCapture' } }), { status: 404 });
  assert.deepEqual(paths, ['/v2/auth-v1/datasets', '/v2/auth-v1/dataset-browser-host', '/v2/auth-v1/report-captures']);
});

test('Dataset gateway requires the exact Core contract before forwarding', async () => {
  const paths = [];
  const gateway = createDatasetGateway('https://core.test', async url => {
    paths.push(url.pathname);
    return Response.json({ protocol: DATA_PROTOCOL_VERSION, contractSha256: '0'.repeat(64) });
  });
  await assert.rejects(gateway.command('fixture', { command: { action: 'describe' } }), { code: 'DATA_CONTRACT_MISMATCH' });
  assert.deepEqual(paths, ['/v2/contract']);
});

test('Dataset limits apply to bytes before JSON parsing', async () => {
  const handle = createTeamsHandler({ store: { db: {} }, datasets: async () => assert.fail(),
    verifyToken: async () => assert.fail() });
  const init = { method: 'POST', headers: { Authorization: 'Bearer active' }, body: 'x'.repeat(131073) };
  assert.equal((await handle(new Request('https://team.test/v1/teams/datasets', init))).status, 413);
  assert.equal((await handle(new Request('https://team.test/v1/teams/dataset-captures', init))).status, 400);
});

test('the gateway command passes the caller signal to the Core request', async () => {
  let upstream;
  const gateway = createDatasetGateway('https://core.test', async (url, init) => {
    if (url.pathname === '/v2/contract') return Response.json({ protocol: DATA_PROTOCOL_VERSION, contractSha256: DATA_CONTRACT_SHA256 });
    assert.equal(url.pathname, '/v2/auth-v1/datasets');
    upstream = init.signal;
    return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
  });
  const client = new AbortController();
  const pending = gateway.command('active', {}, client.signal);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(upstream.aborted, false);
  client.abort(new Error('client gone'));
  await assert.rejects(pending, { message: 'client gone' });
  assert.equal(upstream.aborted, true);
});
