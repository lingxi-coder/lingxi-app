import assert from 'node:assert/strict';
import test from 'node:test';
import { createDatasetGateway } from '../src/dataset-product.mjs';
import { DATA_CONTRACT_SHA256, DATA_PROTOCOL_VERSION } from '../src/dataset-resource.mjs';
import { createTeamsHandler } from '../src/teams.mjs';

const hostKey = 'B'.repeat(87);
const provider = { provider: 'orders_db', kind: 'postgres', name: 'Orders', hostKey, device: 'Mac', capabilities: { catalog: true, query: true, aggregate: true, snapshot: false, write: false } };

/** A stand-in Core: it records each request and answers with `reply(token, body)`; the contract check always matches. */
function fixture(reply) {
  const requests = [];
  const gateway = createDatasetGateway('https://core.test', async (url, init) => {
    if (url.pathname === '/v2/contract') return Response.json({ protocol: DATA_PROTOCOL_VERSION, contractSha256: DATA_CONTRACT_SHA256 });
    const body = JSON.parse(init.body);
    requests.push({ path: url.pathname, authorization: init.headers.Authorization, body, timeout: init.signal });
    return reply(init.headers.Authorization.slice('Bearer '.length), body);
  });
  const handle = createTeamsHandler({ store: { db: {} }, datasetCommand: gateway.command, datasets: gateway.datasets,
    verifyToken: async () => assert.fail('Core authenticates a forwarded command') });
  const send = (token, body) => handle(new Request('https://gateway.test/v1/teams/datasets', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: JSON.stringify(body) }));
  return { requests, send };
}
const command = (action, fields = {}, operation) => ({ protocol: DATA_PROTOCOL_VERSION, dataset: '', ...(operation ? { operation } : {}), command: { action, ...fields } });

test('the product speaks Dataset protocol 3', () => {
  assert.equal(DATA_PROTOCOL_VERSION, 3);
  assert.match(DATA_CONTRACT_SHA256, /^[a-f0-9]{64}$/u);
});

test('provider commands reach Core unchanged, with the caller token, a datasetless request and the operation ID', async () => {
  const { requests, send } = fixture(() => Response.json({ ok: true }));
  const calls = [command('registerProvider', provider, 'register-1'), command('updateProvider', { provider: 'orders_db', expectedVersion: 1, enabled: false }, 'update-1'),
    command('removeProvider', { provider: 'orders_db' }, 'remove-1'), command('listProviders')];
  for (const body of calls) {
    const answer = await send('owner-token', body);
    assert.equal(answer.status, 200);
    assert.deepEqual(await answer.json(), { ok: true });
  }
  assert.deepEqual(requests.map(({ path, authorization, body }) => [path, authorization, body]),
    calls.map(body => ['/v2/datasets', 'Bearer owner-token', body]));
  for (const { body } of requests) assert.equal(body.via, undefined);
});

test('registerProvider keeps its operation ID across a replay and a provider list is answered per caller', async () => {
  const registered = new Map();
  const { requests, send } = fixture((token, body) => {
    const { action, provider: id } = body.command;
    if (action === 'registerProvider') {
      const key = token + ':' + body.operation;
      if (!registered.has(key)) registered.set(key, { provider: id, version: 1 });
      return Response.json(registered.get(key));
    }
    return Response.json({ providers: [...registered.keys()].filter(key => key.startsWith(token + ':')).map(key => registered.get(key)) });
  });
  const first = await (await send('owner', command('registerProvider', provider, 'register-1'))).json();
  const replay = await (await send('owner', command('registerProvider', provider, 'register-1'))).json();
  assert.deepEqual(replay, first);
  assert.equal(requests.filter(({ body }) => body.operation === 'register-1').length, 2);
  assert.deepEqual((await (await send('owner', command('listProviders'))).json()).providers, [first]);
  assert.deepEqual((await (await send('stranger', command('listProviders'))).json()).providers, [], 'a list holds only the caller token’s providers');
});

test('openLive keeps Core’s refusals: a non-member is 403, an offline host 503 with its own code', async () => {
  const { send } = fixture((token, body) => {
    assert.equal(body.dataset, 'orders');
    if (token === 'outsider') return Response.json({ error: 'permission denied' }, { status: 403 });
    if (token === 'offline') return Response.json({ error: 'PROVIDER_OFFLINE' }, { status: 503 });
    if (token === 'changed') return Response.json({ error: 'LIVE_GRANT_CHANGED' }, { status: 409 });
    return Response.json({ id: body.command.id, expires: 1 });
  });
  const open = token => send(token, { ...command('openLive', { id: 'session_01', requesterKey: 'k'.repeat(87), offer: 'o'.repeat(64) }), dataset: 'orders', via: 'grant_01' });
  assert.equal((await open('member')).status, 200);
  const outsider = await open('outsider');
  assert.deepEqual([outsider.status, await outsider.json()], [403, { error: { code: 'DATA_ACCESS_REQUIRED' } }]);
  const offline = await open('offline');
  assert.deepEqual([offline.status, await offline.json()], [503, { error: { code: 'PROVIDER_OFFLINE' } }]);
  const changed = await open('changed');
  assert.deepEqual([changed.status, await changed.json()], [409, { error: { code: 'LIVE_GRANT_CHANGED' } }]);
});

test('only liveHost may wait longer than a command: 25 s, above its 20 s long poll', async () => {
  const timeouts = [];
  const original = AbortSignal.timeout;
  AbortSignal.timeout = ms => { timeouts.push(ms); return original.call(AbortSignal, ms); };
  try {
    const { send } = fixture(() => Response.json({ sessions: [] }));
    for (const body of [command('liveHost', { provider: 'orders_db', waitMs: 20000 }), command('liveStatus', { id: 'session_01' }),
      command('liveAnswer', { id: 'session_01', body: 'a'.repeat(64) }), command('liveClose', { id: 'session_01' }), command('listProviders')]) {
      assert.equal((await send('owner', body)).status, 200);
    }
  } finally { AbortSignal.timeout = original; }
  // The contract check is 5 s and runs once for the minute; then one timeout per command.
  assert.deepEqual(timeouts, [5000, 25000, 30000, 30000, 30000, 30000]);
});

test('a liveHost Core never answers is cut at its own 25 s budget, not left hanging', async () => {
  const original = AbortSignal.timeout;
  AbortSignal.timeout = ms => original.call(AbortSignal, ms === 25000 ? 20 : ms);
  try {
    const gateway = createDatasetGateway('https://core.test', async (url, init) => {
      if (url.pathname === '/v2/contract') return Response.json({ protocol: DATA_PROTOCOL_VERSION, contractSha256: DATA_CONTRACT_SHA256 });
      await new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
    });
    await assert.rejects(gateway.command('owner', command('liveHost', { provider: 'orders_db' })), { name: 'TimeoutError' });
  } finally { AbortSignal.timeout = original; }
});
