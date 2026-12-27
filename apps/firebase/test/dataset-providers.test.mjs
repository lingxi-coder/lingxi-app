import assert from 'node:assert/strict';
import test from 'node:test';
import { createDatasetGateway } from '../src/dataset-product.mjs';
import { DATA_CONTRACT_SHA256, DATA_PROTOCOL_VERSION } from '../src/dataset-resource.mjs';
import { createTeamsHandler, datasetBodyLimit } from '../src/teams.mjs';

const hostKey = 'B'.repeat(87);
const provider = { provider: 'orders_db', kind: 'postgres', name: 'Orders', plane: 'desktop', hostKey, device: 'Mac', capabilities: { catalog: true, query: true, aggregate: true, snapshot: false, write: false } };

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

test('the product speaks Dataset protocol 5', () => {
  assert.equal(DATA_PROTOCOL_VERSION, 5);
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
    calls.map(body => ['/v2/auth-v1/datasets', 'Bearer owner-token', body]));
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
      // A real pending fetch keeps the event loop alive. AbortSignal.timeout alone does not.
      await new Promise((_, reject) => {
        const guard = setTimeout(() => reject(new Error('liveHost did not abort')), 2_000);
        const abort = () => { clearTimeout(guard); reject(init.signal.reason); };
        if (init.signal.aborted) abort();
        else init.signal.addEventListener('abort', abort, { once: true });
      });
    });
    await assert.rejects(gateway.command('owner', command('liveHost', { provider: 'orders_db' })), { name: 'TimeoutError' });
  } finally { AbortSignal.timeout = original; }
});

const secret = 'HUNTER2-s3cret/with+odd="chars"';
const cloudProvider = { provider: 'orders_cloud', kind: 'postgres', plane: 'cloud', name: 'Orders', secret,
  connection: { host: 'db.example.com', port: 5432, database: 'app', user: 'reader' } };

/** Everything the process could print while `run` works: console output of every level and raw stdout and stderr writes. */
async function printed(run) {
  // Let node:test flush the previous test's report before intercepting stdout.
  await new Promise(resolve => setImmediate(resolve));
  const lines = [];
  const levels = ['log', 'info', 'warn', 'error', 'debug', 'trace'];
  const saved = Object.fromEntries(levels.map(level => [level, console[level]]));
  const stdout = process.stdout.write, stderr = process.stderr.write;
  const keep = (...args) => { lines.push(args.map(value => typeof value === 'string' ? value : JSON.stringify(value) ?? String(value)).join(' ')); };
  for (const level of levels) console[level] = keep;
  process.stdout.write = chunk => { lines.push(String(chunk)); return true; };
  process.stderr.write = chunk => { lines.push(String(chunk)); return true; };
  try { await run(); }
  finally {
    for (const level of levels) console[level] = saved[level];
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
  return lines.join('\n');
}

test('a registerProvider body with a secret reaches Core byte for byte and nothing is logged', async () => {
  const { requests, send } = fixture(() => Response.json({ provider: 'orders_cloud', version: 1, secretSet: true, hint: 'db.example.com' }));
  const body = command('registerProvider', cloudProvider, 'register-cloud-1');
  const log = await printed(async () => {
    const answer = await send('owner-token', body);
    assert.equal(answer.status, 200);
    assert.ok(!(await answer.text()).includes(secret), 'the secret is never echoed to the client');
  });
  assert.deepEqual(requests.map(({ path, authorization, body: sent }) => [path, authorization, sent]), [['/v2/auth-v1/datasets', 'Bearer owner-token', body]]);
  assert.equal(requests[0].body.command.secret, secret);
  assert.equal(log, '', 'a successful call prints nothing');
});

test('a failed registerProvider logs neither the request body nor Core’s reply, and the client sees only a code', async () => {
  const replies = {
    refused: () => Response.json({ error: 'PROVIDER_CREDENTIAL', detail: secret }, { status: 422 }),
    echo: () => new Response(`upstream said ${secret}`, { status: 500 }),
    html: () => new Response(`<html>${secret}</html>`, { status: 200, headers: { 'Content-Type': 'text/html' } }),
    unreachable: () => { throw new Error(`connect failed for ${secret}`); },
  };
  for (const [name, reply] of Object.entries(replies)) {
    const { send } = fixture(reply);
    let answer, text;
    const log = await printed(async () => {
      answer = await send('owner-token', command('registerProvider', cloudProvider, 'register-cloud-1'));
      text = await answer.text();
    });
    assert.ok(answer.status >= 400, name);
    assert.ok(!text.includes(secret), `${name}: the client reply carries no secret`);
    assert.ok(!log.includes(secret), `${name}: the log carries no secret`);
    assert.ok(!log.includes('db.example.com'), `${name}: the log carries no request field`);
  }
});

test('Core’s cloud provider refusals keep their own code and status', async () => {
  const faults = [[422, 'PROVIDER_ADDRESS'], [422, 'PROVIDER_CREDENTIAL'], [409, 'PROVIDER_DISABLED'], [400, 'PROVIDER_PLANE'], [429, 'PROVIDER_BUSY'],
    [409, 'USE_OPEN_LIVE'], [409, 'USE_QUERY_LIVE'], [409, 'USE_CAPTURE_REPORT'], [409, 'USE_PREPARE_CAPTURE'],
    [422, 'invalid_query'], [422, 'limit_exceeded'], [422, 'projection_exceeds_grant'], [422, 'unsupported_by_provider'],
    [422, 'partition_empty'], [422, 'scan_budget_exceeded'], [502, 'provider_unavailable']];
  for (const [status, code] of faults) {
    const { send } = fixture(() => Response.json({ error: code }, { status }));
    const answer = await send('member', { ...command('queryLive', { query: { select: ['id'] } }), dataset: 'orders', via: 'grant_01' });
    assert.deepEqual([answer.status, await answer.json()], [status, { error: { code } }], code);
  }
});

test('a 429 that is not a named refusal stays DATA_QUOTA, apart from the 4xx and 503 mapping', async () => {
  const outcomes = {};
  for (const [status, error] of [[429, 'rate'], [429, 'PROVIDER_BUSY'], [400, 'x'], [403, 'x'], [503, 'x'], [502, 'x']]) {
    const { send } = fixture(() => Response.json({ error }, { status }));
    const answer = await send('member', { ...command('queryLive', { query: {} }), dataset: 'orders' });
    outcomes[`${status} ${error}`] = [answer.status, (await answer.json()).error.code];
  }
  assert.deepEqual(outcomes, { '429 rate': [429, 'DATA_QUOTA'], '429 PROVIDER_BUSY': [429, 'PROVIDER_BUSY'], '400 x': [400, 'INVALID_DATA_REQUEST'],
    '403 x': [403, 'DATA_ACCESS_REQUIRED'], '503 x': [503, 'DATA_UNAVAILABLE'], '502 x': [502, 'DATA_UNAVAILABLE'] });
});

test('the request limit leaves room for the largest cloud secret and Core limits the same size', async () => {
  assert.equal(datasetBodyLimit('/v1/teams/datasets'), 131072);
  // A Mongo URI with several hosts or an objects key pair is a few KiB at most.
  const uri = 'mongodb://user:' + 'p'.repeat(2048) + '@' + Array.from({ length: 8 }, (_, n) => `h${n}.example.com:27017`).join(',') + '/db';
  assert.ok(Buffer.byteLength(JSON.stringify(command('registerProvider', { ...cloudProvider, kind: 'mongodb', secret: uri }, 'op'))) < datasetBodyLimit('/v1/teams/datasets') / 16);
  const { requests, send } = fixture(() => Response.json({ ok: true }));
  assert.equal((await send('owner', command('registerProvider', { ...cloudProvider, kind: 'mongodb', secret: uri }, 'op'))).status, 200);
  assert.equal(requests[0].body.command.secret, uri);
});

test('the cloud-plane commands are forwarded to /v2/auth-v1/datasets as they are, the capture one included', async () => {
  const { requests, send } = fixture(() => Response.json({ ok: true }));
  const calls = [command('checkProvider', { provider: 'orders_cloud' }), command('discoverProvider', { provider: 'orders_cloud', namespace: 'public' }),
    command('describeTable', { provider: 'orders_cloud', namespace: 'public', table: 'orders' }),
    { ...command('queryLive', { query: { select: ['id'] } }), dataset: 'orders', via: 'grant_01' },
    { ...command('captureReport', { plan: { provider: 'orders_cloud' } }, 'capture-1'), dataset: 'orders' }];
  for (const body of calls) assert.equal((await send('owner', body)).status, 200);
  assert.deepEqual(requests.map(({ path, body }) => [path, body]), calls.map(body => ['/v2/auth-v1/datasets', body]));
});
