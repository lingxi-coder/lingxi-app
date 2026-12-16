import {test} from 'node:test';
import assert from 'node:assert/strict';
import {FirebaseTelemetry} from '../../apps/electron/src/main/firebaseTelemetry.ts';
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
