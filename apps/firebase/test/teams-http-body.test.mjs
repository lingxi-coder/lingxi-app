import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTeamsHandler, teamsHttpRequest } from '../src/teams.mjs';

const client = 'https://client.fixture.invalid';
const endpoint = path => new URL(path, 'https://api.fixture.invalid');
const headers = { Authorization: 'Bearer fixture-token', Origin: client };

function fixture() {
  const calls = [];
  const apply = async (uid, body) => {
    calls.push({ uid, body });
    return { uid, body };
  };
  const store = { execute: (user, body) => apply(user.uid, body) };
  const options = { store, friends: store, origins: [client], verifyToken: async () => ({ uid: 'fixture-user' }) };
  const teams = createTeamsHandler(options);
  const inbox = createTeamsHandler({ ...options, inbox: { execute: apply } });
  return { calls, teams, inbox };
}

function bodyStream(path, limit, requestHeaders = headers) {
  let reads = 0, cancelled = false;
  const body = new ReadableStream({
    pull(controller) {
      if (++reads === 1) controller.enqueue(new Uint8Array(limit + 4).fill(32));
      else controller.close();
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const request = new Request(endpoint(path), { method: 'POST', headers: requestHeaders, body, duplex: 'half' });
  return { request, state: () => ({ reads, cancelled }) };
}

test('Teams and Inbox accept JSON at the existing decoded size limits', async () => {
  const { calls, teams, inbox } = fixture();
  const body = { action: 'fixture' };
  for (const [handle, path, limit] of [
    [teams, '/v1/teams', 16384], [teams, '/v1/friends', 16384], [inbox, '/v1/inbox', 32768],
  ]) {
    const bytes = Buffer.from('\ufeff' + JSON.stringify(body).padEnd(limit));
    const result = await handle(teamsHttpRequest(endpoint(path), 'POST', { ...headers, 'Content-Length': bytes.length }, bytes));
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('Access-Control-Allow-Origin'), client);
    assert.deepEqual(await result.json(), { uid: 'fixture-user', body });

    const over = await handle(teamsHttpRequest(endpoint(path), 'POST', headers, Buffer.from(JSON.stringify(body).padEnd(limit + 1))));
    assert.equal(over.status, 413);
    assert.deepEqual(await over.json(), { error: { code: 'REQUEST_TOO_LARGE' } });
  }
  assert.equal(calls.length, 3);
});

test('the ordinary POST limits stop reading oversized streams', async () => {
  const { calls, teams, inbox } = fixture();
  for (const [handle, path, limit] of [
    [teams, '/v1/teams', 16384], [teams, '/v1/friends', 16384], [teams, '/v1/services', 16384], [inbox, '/v1/inbox', 32768],
  ]) {
    const { request, state } = bodyStream(path, limit);
    const result = await handle(request);
    assert.equal(result.status, 413);
    assert.equal(result.headers.get('Access-Control-Allow-Origin'), client);
    assert.deepEqual(await result.json(), { error: { code: 'REQUEST_TOO_LARGE' } });
    assert.deepEqual(state(), { reads: 1, cancelled: true });
  }
  assert.deepEqual(calls, []);
});

test('authentication and CORS preflights still run before reading ordinary POST bodies', async () => {
  const { calls, teams, inbox } = fixture();
  for (const [handle, path, limit] of [[teams, '/v1/teams', 16384], [inbox, '/v1/inbox', 32768]]) {
    const unsigned = bodyStream(path, limit, { Origin: client });
    const denied = await handle(unsigned.request);
    assert.equal(denied.status, 401);
    assert.equal(denied.headers.get('Access-Control-Allow-Origin'), client);
    assert.deepEqual(await denied.json(), { error: { code: 'SIGN_IN_REQUIRED' } });
    assert.deepEqual(unsigned.state(), { reads: 0, cancelled: false });

    const preflight = await handle(teamsHttpRequest(endpoint(path), 'OPTIONS', { Origin: client }));
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), client);
  }
  assert.deepEqual(calls, []);
});

test('refresh at capacity preserves other accounts and moves the new window to the end', async () => {
  const { heartbeatLimiter } = await import('../src/teams.mjs');
  let now = 0;
  const allow = heartbeatLimiter(2, () => now);
  assert.ok(allow('a'));
  now = 100;
  for (let i = 0; i < 8; i++) assert.ok(allow('b'));
  now = 30000;
  for (let i = 0; i < 8; i++) assert.ok(allow('a'));
  assert.equal(allow('b'), false);
  now = 30100;
  assert.ok(allow('c'));
  assert.equal(allow('a'), false);
  assert.ok(allow('b'));
});

test('refreshing an older key before reaching capacity preserves its budget on a second account rollover', async () => {
  const { heartbeatLimiter } = await import('../src/teams.mjs');
  let now = 0;
  const allow = heartbeatLimiter(3, () => now);
  assert.ok(allow('a'));
  now = 100;
  assert.ok(allow('b'));
  now = 30000;
  for (let i = 0; i < 8; i++) assert.ok(allow('a'));
  assert.ok(allow('c'));
  now = 30100;
  assert.ok(allow('b'));
  assert.equal(allow('a'), false);
});

test('transient verification failures do not authorize writes and a subsequent heartbeat recovers', async () => {
  const cases = [
    ['app/network-error', 503], ['auth/internal-error', 503], ['auth/too-many-requests', 503],
    ['auth/id-token-revoked', 401], ['auth/user-disabled', 401], ['unexpected', 401],
  ];
  let code, writes = 0;
  const handler = createTeamsHandler({
    presenceOnly: true, store: { heartbeat: async () => { writes++; return { now: 100 }; } },
    verifyToken: async () => { if (code) throw Object.assign(new Error('failure'), { code }); return { uid: 'user' }; },
  });
  const beat = () => handler(new Request(endpoint('/v1/teams/presence'), { method: 'POST', headers: { Authorization: 'Bearer fixture' }, body: '{}' }));
  for (const [failure, expected] of cases) {
    code = failure;
    const response = await beat();
    assert.equal(response.status, expected);
    assert.equal((await response.json()).error.code, expected === 503 ? 'SERVICE_UNAVAILABLE' : 'INVALID_SESSION');
  }
  assert.equal(writes, 0);
  code = undefined;
  assert.equal((await beat()).status, 200);
  assert.equal(writes, 1);
});

test('dedicated presence endpoint precedes the wildcard and time indexes always start with the shard', async () => {
  const { readFileSync } = await import('node:fs');
  const read = path => JSON.parse(readFileSync(new URL('../../../' + path, import.meta.url), 'utf8'));
  const config = read('firebase.json');
  const rewrites = config.hosting.rewrites;
  const route = rewrites.findIndex(r => r.source === '/v1/teams/presence');
  assert.ok(route >= 0 && route < rewrites.findIndex(r => r.source === '/v1/teams/**'));
  assert.equal(rewrites[route].function.functionId, 'teamsPresenceApi');
  const indexes = read('infra/firebase/firestore.teams.indexes.json');
  const privateOnly = row => row.collectionGroup === 'teamPresence';
  const override = (group, field) => indexes.fieldOverrides.find(r => r.collectionGroup === group && r.fieldPath === field);
  assert.ok(override('deployments','presenceKey').indexes.some(i => i.queryScope === 'COLLECTION_GROUP' && i.order === 'ASCENDING'));
  for (const group of ['signals', 'changes']) {
    assert.equal(override(group,'presenceExpiresAt').ttl, true);
    assert.deepEqual(override(group,'hints').indexes, []);
    const ids = override(group,'botIds') ?? override(group,'*');
    assert.ok(!ids || ids.indexes.some(i => i.queryScope === 'COLLECTION' && i.arrayConfig === 'CONTAINS'));
  }
  assert.equal(override('retired','expiresAt').ttl, true);
  for (const field of ['indexAt','membershipAt','indexVersion','teamIds']) assert.deepEqual(override('teamPresence',field).indexes, []);
  for (const group of ['botHostFollowups','botHostProgress','presenceRepairs']) assert.deepEqual(override(group,'*').indexes, []);
  for (const [group, fields] of [['botHostPresence', ['*']], ['deployments', ['order', 'healthUntil', 'onlineUntil', 'checkedAt']]]) {
    for (const field of fields) assert.deepEqual(indexes.fieldOverrides.find(r => r.collectionGroup === group && r.fieldPath === field)?.indexes, []);
  }
  assert.deepEqual(indexes.indexes.filter(privateOnly).map(i => i.fields.map(f => f.fieldPath)),
    [['shard', 'dueAt'], ['shard', 'purgeAt']]);
  for (const field of ['renewedAt', 'dueAt', 'purgeAt', 'shard', 'online']) {
    assert.deepEqual(indexes.fieldOverrides.find(r => privateOnly(r) && r.fieldPath === field)?.indexes, []);
  }
});

test('presence is opt-in and bounded before authentication, with a precise cooldown for excess requests', async context => {
  context.mock.timers.enable({ apis: ['Date'], now: 100000 });
  let checks = 0, writes = 0;
  const options = { store: { heartbeat: async () => { writes++; return { now: Date.now() }; } },
    verifyToken: async () => { checks++; return { uid: 'user' }; } };
  const general = createTeamsHandler(options);
  const dedicated = createTeamsHandler({ ...options, presenceOnly: true });
  const post = (handler, body = '{}') => handler(new Request(endpoint('/v1/teams/presence'),
    { method: 'POST', headers: { Authorization: 'Bearer fixture' }, body }));
  assert.equal((await post(general)).status, 404);
  assert.equal((await post(dedicated, ' '.repeat(257))).status, 413);
  assert.equal(checks, 0);
  for (let i = 0; i < 8; i++) assert.equal((await post(dedicated)).status, 200);
  context.mock.timers.tick(7250);
  const response = await post(dedicated);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('Retry-After'), '23');
  assert.deepEqual(await response.json(), { error: { code: 'RATE_LIMITED', retryAfterMs: 22750 } });
  assert.equal(writes, 8);
  context.mock.timers.tick(22750);
  assert.equal((await post(dedicated)).status, 200);
});

test('presence authenticates every device but shares only same-UID in-flight writes and releases after failure', async () => {
  const calls = [];
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  let checks = 0;
  const handler = createTeamsHandler({ presenceOnly: true,
    verifyToken: async uid => { checks++; return { uid }; },
    store: { async heartbeat(uid) {
      calls.push(uid);
      if (uid === 'alice' && calls.length <= 2) { await pending; throw Error('temporary'); }
      return { now: 123, renewAfterMs: 40000 };
    } },
  });
  const post = uid => handler(new Request(endpoint('/v1/teams/presence'), {
    method: 'POST', headers: { Authorization: 'Bearer ' + uid }, body: '{}',
  }));
  const devices = [post('alice'), post('alice')];
  await new Promise(setImmediate);
  assert.equal((await post('bob')).status, 200);
  release();
  for (const response of await Promise.all(devices)) assert.ok(response.status >= 500);
  assert.deepEqual(calls, ['alice', 'bob']);
  assert.equal((await post('alice')).status, 200);
  assert.equal(checks, 4);
  assert.deepEqual(calls, ['alice', 'bob', 'alice']);
});

test('a short UID-scoped scheduling hint does not extend the lease or bypass authentication', async () => {
  let checks = 0, writes = 0, now = 100000;
  const store = { clock: () => now, heartbeat: async () => { writes++; return { now, renewAfterMs: 40000 }; } };
  const make = () => createTeamsHandler({ presenceOnly: true, store, verifyToken: async uid => { checks++; return { uid }; } });
  const first = make(), second = make();
  const post = async (handler, id) => (await handler(new Request(endpoint('/v1/teams/presence'),
    { method: 'POST', headers: { Authorization: 'Bearer ' + id }, body: '{}' }))).json();
  await post(first, 'alice');
  now += 1000;
  assert.equal((await post(first, 'alice')).renewAfterMs, 39000);
  assert.equal(writes, 1);
  await post(second, 'alice');
  await post(first, 'bob');
  now += 4000;
  await post(first, 'alice');
  assert.deepEqual([checks, writes], [5, 4]);
});
