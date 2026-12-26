import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { DataToolBridge } from '../src/main/dataToolBridge.js';
import { DecisionToolBridge } from '../src/main/decisionToolBridge.js';
import { ToolRequestFence } from '../src/main/toolRequestFence.js';

const ordered = (n: number) => `00000000-${n.toString(16).padStart(4, '0')}-8000-8000-000000000000`;
for (const tool of ['data', 'decision'] as const) test(tool + ' admits over 4096 ordered calls without replaying old or cancelled requests', async () => {
  let calls = 0;
  const replies: string[] = [];
  const serve = async () => { calls++; return {} as never; };
  const send = (command: { request_id?: string }) => { replies.push(command.request_id!); };
  const data = new DataToolBridge({ agent: serve }, command => send(command as never));
  const decision = new DecisionToolBridge({ evaluateTool: serve, isConfigured: async () => true, onConfigurationChanged: () => () => {} }, command => send(command as never));
  const request = (n: number) => {
    const request_id = ordered(n);
    if (tool === 'data') data.handle({ type: 'data_request', request_id, timeout_ms: 10000, call_json: JSON.stringify({ request: { action: 'providers' }, agent: { kind: 'session', id: 's' }, callId: 'c' }) });
    else decision.handle({ type: 'decision_request', request_id, timeout_ms: 10000, input_json: '{}' });
  };
  for (let i = 1; i <= 4100; i++) { request(i); await setImmediate(); }
  assert.equal(calls, 4100);
  assert.equal(replies.length, 4100);
  request(1); request(4096); request(4100);
  assert.equal(calls, 4100);
  for (let i = 4101; i <= 4109; i++) request(i);
  assert.equal(calls, 4108);
  if (tool === 'data') data.handle({ type: 'data_cancel', request_id: ordered(4101) });
  else decision.handle({ type: 'decision_cancel', request_id: ordered(4101) });
  await setImmediate();
  assert.equal(replies.includes(ordered(4101)), false);
  request(4101); request(4109);
  assert.equal(calls, 4108);
  request(4112); await setImmediate();
  assert.equal(calls, 4109);
  data.dispose(); decision.dispose();
});
test('legacy request IDs retain the lifetime cap while UUIDv8 has an independent high water mark', () => {
  const fence = new ToolRequestFence();
  const old = (n: number) => ordered(n).replace('-8000-', '-4000-');
  for (let n = 1; n <= 4096; n++) assert.equal(fence.accept(old(n)), 'new');
  assert.equal(fence.accept(old(4097)), 'full');
  assert.equal(fence.accept(old(1)), 'duplicate');
  assert.equal(fence.accept(ordered(5000)), 'new');
  assert.equal(fence.accept(ordered(100)), 'duplicate');
  assert.equal(new ToolRequestFence().accept(ordered(1)), 'new');
});
