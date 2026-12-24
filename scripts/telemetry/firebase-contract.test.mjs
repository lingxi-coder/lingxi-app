import {test} from 'node:test';
import assert from 'node:assert/strict';
import {FirebaseTelemetry, TelemetryUploads} from '../../apps/electron/src/main/firebaseTelemetry.ts';
import {telemetryHandler} from '../../apps/firebase/src/telemetry.mjs';

test('Desktop batches reach the Firebase handler with bounded source labels, deduplication and revocation', async t => {
  const stored = new Map();
  const handle = telemetryHandler(async token => {
    assert.equal(token, 'synthetic');
    return { uid: 'fixture' };
  }, async (id, events) => {
    if (stored.has(id)) throw Object.assign(Error(), {code: 6});
    stored.set(id, events);
  });
  const replies = [];
  const observed = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const body = JSON.parse(init.body);
    observed.push(body.events.map(event => event.event_data.is_interactive));
    const req = {
      method: init.method, path: new URL(url).pathname.replace(/^\/telemetryApi/, ''),
      is: type => init.headers['Content-Type'] === type,
      get: () => init.headers.Authorization, rawBody: Buffer.from(init.body), body,
    };
    await handle(req, {
      sendStatus: code => assert.fail('unexpected HTTP ' + code),
      status: code => ({json: value => { assert.equal(code, 200); replies.push(value); }}),
    });
    // Lose the first acknowledgement after the write.
    return new Response(null, {status: replies.length === 1 ? 503 : 200});
  });
  const client = new FirebaseTelemetry({epoch:()=>1,token:async()=>'synthetic'}, '1.0.0');
  const origins = ['desktop','device','scheduled','bot'];
  for (const origin of origins) client.begin(5, undefined, origin).finish('completed');
  assert.equal(client.begin(5, undefined, 'private device name'), undefined);
  await client.flush();
  assert.equal(client.snapshot().acknowledged,8);
  assert.equal(replies.length,2);
  assert.deepEqual(replies[0],replies[1]);
  assert.equal(stored.size,1);
  const rows = [...stored.values()][0];
  assert.deepEqual(rows.filter(e => e.prompt_source).map(e => e.prompt_source), origins);
  assert.deepEqual(observed[0], [true,true,true,true,false,false,false,false]);
  client.begin(1).finish('completed');
  client.disable();
  await client.flush();
  assert.equal(observed.length,2);
});

test('switching accounts after storage but before acknowledgement isolates both batches', {timeout: 5000}, async t => {
  const documents = new Map();
  const writes = [], requests = [], verified = [], issued = [];
  const savedA = Promise.withResolvers();
  let aSignal;
  let epoch = 1;
  const pool = new TelemetryUploads({
    epoch: () => epoch,
    token: async () => { issued.push(epoch); return 'fixture-' + epoch; },
  }, '1.0.0', () => {});
  t.after(() => pool.close(true));
  const handle = telemetryHandler(async token => {
    verified.push(token);
    return {uid: token};
  }, async (id, rows) => {
    writes.push(id);
    if (documents.has(id)) throw Object.assign(Error('duplicate'), {code: 6});
    documents.set(id, rows);
  });
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({token: init.headers.Authorization, body: init.body});
    let receipt;
    await handle({
      method: init.method, path: new URL(url).pathname.replace(/^\/telemetryApi/, ''),
      is: type => init.headers['Content-Type'] === type,
      get: () => init.headers.Authorization, rawBody: Buffer.from(init.body), body,
    }, {
      sendStatus: code => assert.fail('unexpected HTTP ' + code),
      status: code => ({json: value => { assert.equal(code, 200); receipt = value; }}),
    });
    assert.equal(receipt.accepted, 2);
    if (requests.length === 1) {
      aSignal = init.signal;
      savedA.resolve(receipt.id);
      return new Promise((_, reject) => init.signal.addEventListener('abort',
        () => reject(init.signal.reason), {once: true}));
    }
    return new Response(null, {status: 200});
  });
  const a = pool.acquire();
  a.begin(11).finish('completed');
  const flight = a.flush();
  const firstId = await savedA.promise;
  assert.equal(documents.get(firstId)[0].prompt_length, 11);
  epoch = 2;
  const closing = pool.close(true);
  assert.equal(aSignal.aborted, true);
  const b = pool.acquire();
  assert.notEqual(a, b);
  b.begin(22).finish('completed');
  await Promise.all([closing, flight, b.flush()]);
  assert.deepEqual(issued, [1, 2]);
  assert.deepEqual(verified, ['fixture-1', 'fixture-2']);
  assert.deepEqual(requests.map(r => r.token), ['Bearer fixture-1', 'Bearer fixture-2']);
  assert.notEqual(requests[0].body, requests[1].body);
  assert.equal(writes.length, 2);
  assert.equal(documents.size, 2);
  assert.equal(writes[0], firstId);
  assert.deepEqual(writes.map(id => documents.get(id)[0].prompt_length), [11, 22]);
  assert.equal(a.snapshot().revoked, 2);
  assert.equal(a.snapshot().acknowledged, 0);
  assert.equal(b.snapshot().acknowledged, 2);
});
