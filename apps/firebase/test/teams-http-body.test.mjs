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
