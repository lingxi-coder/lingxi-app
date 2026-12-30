import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { DataToolBridge } from '../src/main/dataToolBridge.js';
import { DecisionToolBridge } from '../src/main/decisionToolBridge.js';
import { ToolRequestFence } from '../src/main/toolRequestFence.js';
import { toolRequestId as ordered } from './support/tool-request-id.js';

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

const invalidIds = [
  ordered(0),
  '00000000-0010-4000-8000-000000000001',
  '00000000-0010-8000-7000-000000000001',
  'ffffffff-ffff-8000-c000-000000000001',
  'ffffffff-ffff-8000-b000-00000000000g',
  '------------------------------------',
  ordered(0xabcd).toUpperCase(),
  ordered(100) + '\n',
  ordered(100).slice(1),
];

test('only canonical UUIDv8 IDs advance the full 48-bit sequence', () => {
  const fence = new ToolRequestFence();
  for (const id of [...invalidIds, null, undefined, [ordered(100)]]) assert.equal(fence.accept(id), false, JSON.stringify(id));
  assert.equal(fence.accept(ordered(1)), true);
  assert.equal(fence.accept(ordered(0xffff)), true);
  assert.equal(fence.accept(ordered(0x10000)), true);
  assert.equal(fence.accept(ordered(0xffff)), false);
  assert.equal(fence.accept(ordered(0x10000).replace('8000-8000', '8fff-bfff')), false);
  assert.equal(fence.accept('ffffffff-ffff-8abc-bdef-123456789abc'), true);
  assert.equal(fence.accept(ordered(0xffffffffffff)), false);
  assert.equal(fence.accept(ordered(1)), false);
  assert.equal(new ToolRequestFence().accept(ordered(1)), true);
});

for (const tool of ['data', 'decision'] as const) test(tool + ' rejects malformed and reordered requests without executing or replying', async () => {
  let calls = 0;
  const replies: unknown[] = [];
  const serve = async () => { calls++; return {} as never; };
  const data = new DataToolBridge({ agent: serve }, command => replies.push(command));
  const decision = new DecisionToolBridge({ evaluateTool: serve, isConfigured: async () => true, onConfigurationChanged: () => () => {} }, command => replies.push(command));
  const request = (request_id: string) => {
    if (tool === 'data') data.handle({ type: 'data_request', request_id, timeout_ms: 10000, call_json: JSON.stringify({ request: { action: 'providers' }, agent: { kind: 'session', id: 's' }, callId: 'c' }) });
    else decision.handle({ type: 'decision_request', request_id, timeout_ms: 10000, input_json: '{}' });
  };
  for (const id of invalidIds) request(id);
  request(ordered(3));
  request(ordered(1));
  request(ordered(3).replace('8000-8000', '8fde-bfff'));
  request(ordered(4));
  await setImmediate();
  assert.equal(calls, 2);
  assert.equal(replies.length, 2);
  data.dispose();
  decision.dispose();
});
