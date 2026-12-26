import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BridgeClient, TurnFileUnconfirmedError } from '../src/client.js';
import { validTurnFileKeys } from '../src/turnFiles.js';

const snapshot = 'b8b00575-1199-41ae-a48b-63bb944c878d';
const key = { snapshot, ids: ['1', '2'] };
function fixture() {
  const client = new BridgeClient();
  const transport = client as unknown as { ws: unknown; onMessage(data: Buffer): void };
  const sent: Array<{ id: number; params: Record<string, unknown> }> = [];
  const socket = {
    readyState: 1,
    send(json: string) {
      const { payload } = JSON.parse(json);
      assert.equal(payload.method, 'desktop_turn_files');
      sent.push(payload);
    },
    terminate() { this.readyState = 3; },
  };
  transport.ws = socket;
  const reply = (result: unknown) => {
    const id = sent.at(-1)!.id;
    transport.onMessage(Buffer.from(JSON.stringify({ type: 'response', payload: { id, result } })));
  };
  return { client, sent, socket, reply };
}

test('turn requests transmit only snapshot authority and validate partial results', async () => {
  const { client, sent, reply } = fixture();
  function run(result: unknown) {
    const pending = client.turnFiles('session', snapshot, key.ids, 'undo');
    const { operation_id, ...params } = sent.at(-1)!.params;
    assert.match(String(operation_id), /^[\da-f-]{36}$/);
    assert.deepEqual(params, { session_id: 'session', ...key, action: 'undo' });
    reply(result);
    return pending;
  }
  const partial = { turnAction: 'partial', paths: ['check.ts'] };
  assert.deepEqual(await run(partial), partial);
  await assert.rejects(run({ turnAction: 'partial', paths: [] }), /Invalid turn file response/);
  assert.deepEqual(await run({ turnAction: 'redo' }), { turnAction: 'redo' });
});

test('one lost write response probes only the original receipt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { client, sent, reply } = fixture();
  let warnings = 0;
  const pending = client.turnFiles('session', snapshot, key.ids, 'undo', () => { warnings++; });
  t.mock.timers.tick(30_000);
  await Promise.resolve();
  assert.equal(warnings, 1);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].params, { ...sent[0].params, action: 'state' });
  reply({ turnAction: 'redo' });
  assert.deepEqual(await pending, { turnAction: 'redo' });
});

test('missing receipt retires the writer socket and signals the host to drain', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { client, sent, socket } = fixture();
  const pending = client.turnFiles('session', snapshot, key.ids, 'redo');
  t.mock.timers.tick(30_000);
  await Promise.resolve();
  t.mock.timers.tick(30_000);
  await assert.rejects(pending, TurnFileUnconfirmedError);
  assert.equal(socket.readyState, 3);
  assert.deepEqual(sent.map(frame => frame.params.action), ['redo', 'state']);
});

test('batch requests enforce the combined UTF-8 budget before sending and validate each result', async () => {
  const { client, sent, reply } = fixture();
  const max = { snapshot, ids: Array(512).fill('a'.repeat(512)) };
  assert.ok(validTurnFileKeys([max]));
  const unicode = '中'.repeat(170) + 'é';
  assert.ok(validTurnFileKeys([{ snapshot, ids: [unicode, 'plain', unicode] }]));
  assert.equal(validTurnFileKeys([{ snapshot, ids: [unicode + 'x'] }]), false);
  for (const entries of [[], Array(17).fill(key), [max, key], [{ snapshot, ids: ['中'.repeat(171)] }],
    [{ snapshot, ids: Array(4097).fill('a') }], [{ snapshot, ids: [''] }]]) {
    await assert.rejects(client.turnFileStates('session', entries), /Invalid snapshot keys/);
  }
  assert.equal(sent.length, 0);
  const entry = { ...key, action: 'undo', path: 'ignored' };
  const pending = client.turnFileStates('session', [entry, key]);
  assert.deepEqual(sent[0].params, { session_id: 'session', entries: [key, key] });
  reply([{ turnAction: 'undo' }, { turnAction: 'unavailable' }]);
  assert.deepEqual(await pending, [{ turnAction: 'undo' }, { turnAction: 'unavailable' }]);
  const bad = client.turnFileStates('session', [key]);
  reply([{ turnAction: 'partial', paths: [] }]);
  await assert.rejects(bad, /Invalid turn file response/);
});

test('a local failure sending the receipt probe cannot release an unconfirmed writer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { client, sent, socket } = fixture();
  const pending = client.turnFiles('session', snapshot, key.ids, 'undo');
  socket.send = () => { throw new Error('unwritable socket'); };
  t.mock.timers.tick(30_000);
  await assert.rejects(pending, TurnFileUnconfirmedError);
  assert.equal(socket.readyState, 3);
  assert.equal(sent.length, 1);
});
