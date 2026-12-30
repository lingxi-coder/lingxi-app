import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { telemetryDocument, telemetryHandler, telemetryQuota } from '../src/telemetry.mjs';

function request(extra = {}) {
  const fields = { cc_prompt_id: randomUUID(), prompt_index: 1, prompt_length: 5, prompt_source: 'desktop', ...extra };
  const body = { events: [{ event_type: 'ClaudeCodeInternalEvent', event_data: {
    event_name: 'tengu_input_prompt', client_timestamp: new Date().toISOString(), event_id: randomUUID(),
    device_id: 'private', process: 'private', env: { platform: 'darwin', arch: 'arm64', version: '1.0.0', shell: 'private' },
    additional_metadata: Buffer.from(JSON.stringify(fields)).toString('base64'),
  } }] };
  return { method: 'POST', path: '/api/event_logging/v2/batch', body, rawBody: Buffer.from(JSON.stringify(body)),
    is: () => true, get: () => 'Bearer example' };
}
const response = { sendStatus: code => code, status: code => ({ json: body => ({ code, ...body }) }) };
const verify = async () => ({ uid: 'private' });

function reactionRequest(extra = {}) {
  const body = { response_id: randomUUID(), revision: 1, rating: 'good', platform: 'web', ...extra };
  return { ...request(), path: '/v1/telemetry/reaction', body, rawBody: Buffer.from(JSON.stringify(body)) };
}

test('reaction revisions carry only approved dimensions and deduplicate per account', async () => {
  const stored = new Map();
  const handle = telemetryHandler(async uid => ({ uid }), async (id, events) => {
    if (stored.has(id)) throw Object.assign(new Error(), { code: 6 });
    stored.set(id, events);
  });
  for (const platform of ['android', 'ios', 'desktop', 'web']) {
    const response_id = randomUUID();
    const req = reactionRequest({ response_id, platform });
    const before = Date.now();
    const first = await handle(req, response);
    assert.equal(first.code, 200);
    assert.equal(first.accepted, 1);
    const [{ timestamp }] = stored.get(first.id);
    assert.ok(Date.parse(timestamp) >= before && Date.parse(timestamp) <= Date.now());
    assert.deepEqual(stored.get(first.id), [{ name: 'assistant_response_reaction', timestamp, ...req.body }]);
    assert.deepEqual(await handle(reactionRequest({ response_id: response_id.toUpperCase(), platform }), response), first);
    assert.notEqual((await handle({ ...req, get: () => 'Bearer another' }, response)).id, first.id);
    for (const [revision, rating] of [[3, 'none'], [2, 'bad']]) {
      const receipt = await handle(reactionRequest({ response_id, revision, rating, platform }), response);
      assert.equal(stored.get(receipt.id)[0].rating, rating);
    }
  }
  assert.equal(stored.size, 16);
});

test('reactions require authorization, quota and a strict payload without content', async () => {
  const handle = telemetryHandler(verify, assert.fail);
  const req = reactionRequest();
  assert.equal(await handle({ ...req, get: () => undefined }, response), 401);
  assert.equal(await handle({ ...req, method: 'GET' }, response), 405);
  assert.equal(await handle({ ...req, is: () => false }, response), 415);
  assert.equal(await handle({ ...req, rawBody: Buffer.alloc(1025) }, response), 413);
  assert.equal(await handle({ ...req, path: '/api/event_logging/v2/batch' }, response), 400);
  assert.equal(await handle({ ...request(), path: req.path }, response), 400);
  for (const extra of [
    { text: 'private' }, { message_id: randomUUID() }, { timestamp: new Date().toISOString() },
    { response_id: 'f4d1433b-aa56-11ef-97ef-2123c37fa206' }, { response_id: 'sensitive' },
    { revision: 0 }, { revision: 1.5 }, { revision: 2147483648 }, { revision: '1' },
    { platform: 'unknown' }, { rating: 'free-form' },
  ]) assert.equal(await handle(reactionRequest(extra), response), 400);
  const limited = telemetryHandler(verify, assert.fail, async uid => { assert.equal(uid, 'private'); return 5; });
  assert.equal(await limited(req, { ...response, set: (name, value) => {
    assert.equal(name, 'Retry-After');
    assert.equal(value, '5');
  } }), 429);
});

test('Hosting routes the reaction endpoint to telemetry before the catalog catch-all', async () => {
  const { readFileSync } = await import('node:fs');
  const { hosting } = JSON.parse(readFileSync(new URL('../../../firebase.json', import.meta.url), 'utf8'));
  const index = hosting.rewrites.findIndex(rule => rule.source === '/v1/telemetry/reaction');
  assert.ok(index >= 0 && index < hosting.rewrites.findIndex(rule => rule.source === '/v1/**'));
  assert.deepEqual(hosting.rewrites[index].function, { functionId: 'telemetryApi', region: 'us-central1' });
});

test('only approved dimensions reach storage and exact retries are idempotent', async () => {
  const stored = new Map();
  const handle = telemetryHandler(verify, async (id, events) => {
    if (stored.has(id)) throw Object.assign(new Error(), { code: 6 });
    stored.set(id, events);
  });
  const req = request();
  const first = await handle(req, response);
  assert.equal(first.code, 200);
  assert.equal(first.accepted, 1);
  assert.deepEqual(await handle(req, response), first);
  assert.equal(stored.size, 1);
  assert.doesNotMatch(JSON.stringify(stored.get(first.id)), /private|device_id|process|shell/);
});

test('reject unauthenticated, oversized and invalid requests without a write', async () => {
  const handle = telemetryHandler(verify, () => assert.fail());
  assert.equal(await handle({ ...request(), get: () => undefined }, response), 401);
  assert.equal(await handle({ ...request(), rawBody: Buffer.alloc(65537) }, response), 413);
  assert.equal(await handle(request({ prompt: 'private' }), response), 400);
  assert.equal(await handle(request({ prompt_length: -1 }), response), 400);
  assert.equal(await handle({ ...request(), path: '/' }, response), 404);
  assert.equal(await telemetryHandler(async () => { throw Error(); }, () => assert.fail())(request(), response), 401);
  assert.equal(await telemetryHandler(verify, async () => { throw Error(); })(request(), response), 503);
});

test('expire only new batches at 30 days after server receipt', () => {
  const doc = telemetryDocument([], 1000);
  assert.equal(+doc.expiresAt - +doc.receivedAt, 30 * 86400000);
});

test('transient verification and quota failures never write, throttled clients get delay', async () => {
  const unavailable = async () => { throw Object.assign(Error(), { code: 'app/network-error' }); };
  assert.equal(await telemetryHandler(unavailable, assert.fail)(request(), response), 503);
  assert.equal(await telemetryHandler(verify, assert.fail, unavailable)(request(), response), 503);
  let delay;
  const res = { ...response, set: (key, value) => { assert.equal(key, 'Retry-After'); delay = value; } };
  assert.equal(await telemetryHandler(verify, assert.fail, async () => 12)(request(), res), 429);
  assert.equal(delay, '12');
});

test('share minute quota across instances, coalesce concurrent reservations, isolate accounts', async () => {
  let now = 1000;
  const docs = new Map();
  let transactions = 0;
  const db = { collection: () => ({ doc: id => id }), runTransaction: async fn => {
    transactions++;
    return fn({ get: key => ({ data: () => docs.get(key) }), set: (key, doc) => docs.set(key, doc) });
  } };
  const a = telemetryQuota(db, () => now);
  const b = telemetryQuota(db, () => now);
  for (const quota of [a, b]) {
    const delays = await Promise.all(Array.from({ length: 60 }, () => quota('test')));
    assert.ok(delays.every(d => d === 0));
  }
  assert.equal(transactions, 6);
  assert.equal(await a('test'), 59);
  assert.equal(await a('other'), 0);
  now += 60000;
  assert.equal(await a('test'), 0);
  assert.equal(docs.size, 3);
});

test('cap ingress before verification, reset next second and return Retry-After', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const auth = t.mock.fn(verify);
  const save = t.mock.fn(async () => {});
  const handle = telemetryHandler(auth, save);
  const req = request();
  for (let n = 0; n < 100; n++) assert.equal((await handle(req, response)).code, 200);
  const headers = {};
  assert.equal(await handle(req, { ...response, set: (k, v) => { headers[k] = v; } }), 429);
  assert.equal(headers['Retry-After'], '1');
  assert.equal(auth.mock.callCount(), 100);
  assert.equal(save.mock.callCount(), 100);
  now += 1000;
  assert.equal((await handle(req, response)).code, 200);
});

test('default database exemptions match telemetry document and quota expiry', async () => {
  const { readFileSync } = await import('node:fs');
  const read = name => JSON.parse(readFileSync(new URL('../../../' + name, import.meta.url), 'utf8'));
  const config = read('firebase.json').firestore.find(item => item.database === '(default)');
  const overrides = read(config.indexes).fieldOverrides;
  for (const collectionGroup of ['telemetryBatches', 'telemetryQuota']) {
    const field = overrides.find(item => item.collectionGroup === collectionGroup && item.fieldPath === 'expiresAt');
    assert.equal(field.ttl, true);
    assert.deepEqual(field.indexes, []);
  }
  assert.deepEqual(overrides.find(item => item.collectionGroup === 'telemetryBatches' && item.fieldPath === 'events').indexes, []);
});

test('accept known initiators without permitting names or arbitrary sources', async () => {
  const saved = [];
  const handle = telemetryHandler(verify, async (_, events) => saved.push(events[0].prompt_source));
  for (const prompt_source of ['desktop','device','scheduled','bot']) {
    assert.equal((await handle(request({ prompt_source }), response)).code, 200);
  }
  assert.deepEqual(saved, ['desktop','device','scheduled','bot']);
  assert.equal(await handle(request({ prompt_source: 'private name' }), response), 400);
  assert.equal(await handle(request({ deviceName: 'private name' }), response), 400);
});
