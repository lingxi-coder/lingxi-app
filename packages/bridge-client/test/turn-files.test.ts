import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BridgeClient } from '../src/client.js';

test('turn control transmits only owner, snapshot, complete IDs and direction and validates partial results', async () => {
  const client = new BridgeClient();
  const transport = client as unknown as { ws: unknown; onMessage(data: Buffer): void };
  let result: unknown = { turnAction: 'partial', paths: ['check.ts'] };
  transport.ws = { readyState: 1, send(json: string) {
    const { payload } = JSON.parse(json);
    assert.equal(payload.method, 'desktop_turn_files');
    assert.deepEqual(payload.params, { session_id: 'session', snapshot: 'snapshot', ids: ['1', '2'], action: 'undo' });
    transport.onMessage(Buffer.from(JSON.stringify({ type: 'response', payload: { id: payload.id, result } })));
  } };
  const run = () => client.turnFiles('session', 'snapshot', ['1', '2'], 'undo');
  assert.deepEqual(await run(), result);
  result = { turnAction: 'partial', paths: [] };
  await assert.rejects(run(), /Invalid turn file response/);
  result = { turnAction: 'redo' };
  assert.deepEqual(await run(), result);
});
