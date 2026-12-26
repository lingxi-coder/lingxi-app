import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import type { ClientCommand } from '@lingxi/bridge-client';
import { DataToolBridge } from '../src/main/dataToolBridge.js';
import { cloudAgentData, AgentDataError, operationId, parseAgentCall, runAgentCall, type AgentDataCall, type AgentDataPlane } from '../src/main/teams/agentData.js';

const contract = JSON.parse(readFileSync(new URL('../../../packages/teams/agent-tools.json', import.meta.url), 'utf8')) as {
  vectors: Array<{ tool: string; input: Record<string, unknown>; valid: boolean; principal?: string; command?: unknown }>;
};
const agent = { kind: 'session', id: 'session-1' } as const;

/** The runtime's request: a tool's input with the tool's action, as `tool-data` serializes it. */
function request(tool: string, input: Record<string, unknown>): Record<string, unknown> {
  return tool === 'DataQuery' ? { action: 'query', ...input } : input;
}

function plane(overrides: Partial<AgentDataPlane> = {}): { sent: Array<Record<string, unknown>>; data: AgentDataPlane } {
  const sent: Array<Record<string, unknown>> = [];
  const providers = [{ provider: 'pg-shop', plane: 'cloud' }, { provider: 'mac-db', plane: 'desktop' }];
  const data: AgentDataPlane = {
    async gateway<T>(body: Record<string, unknown>): Promise<T> {
      sent.push(body);
      const command = body.command as { action: string };
      if (command.action === 'listProviders') return { providers } as T;
      if (command.action === 'describe') {
        const live = body.dataset === 'cloud-live' ? 'pg-shop' : body.dataset === 'mac-live' ? 'mac-db' : undefined;
        return (live ? { mode: 'live', backing: { kind: 'table', provider: live } } : { mode: 'stored' }) as T;
      }
      return { ok: true } as T;
    },
    holds: async provider => provider === 'mac-db',
    discover: async () => ({ namespaces: [{ name: 'public', tables: [] }, { name: 'other', tables: [] }] }) as never,
    describeTable: async (_provider, namespace, table) => ({ namespace, table, columns: [] }) as never,
    hostQuery: async () => ({ authorizedDigest: 'a'.repeat(43), rows: [{ id: 1 }, { id: 2 }], truncated: false }) as never,
    ...overrides,
  };
  return { sent, data };
}

const call = (tool: string, input: Record<string, unknown>): AgentDataCall =>
  parseAgentCall(JSON.stringify({ request: request(tool, input), agent, callId: 'toolu_1' }));

test('the owner parse admits every valid owner vector and no Bot request', () => {
  for (const vector of contract.vectors.filter(vector => vector.valid)) {
    const bot = vector.principal === 'bot';
    const json = JSON.stringify({ request: request(vector.tool, vector.input), agent: bot ? { kind: 'bot', id: 'task-1' } : agent, callId: 'toolu_1' });
    if (bot) assert.throws(() => parseAgentCall(json), AgentDataError, JSON.stringify(vector));
    else assert.doesNotThrow(() => parseAgentCall(json), JSON.stringify(vector));
  }
  const review = { action: 'openReportReview', dataset: 'weekly', release: 'r1', group: 'Monday' };
  assert.throws(() => parseAgentCall(JSON.stringify({ request: review, agent, callId: 'c' })), AgentDataError, 'reviews go through the Team host');
  assert.throws(() => parseAgentCall(JSON.stringify({ request: { action: 'providers' }, agent: { kind: 'bot', id: 'b' }, callId: 'c' })), AgentDataError);
  assert.throws(() => parseAgentCall('{'), AgentDataError);
});

test('each statically mapped owner vector reaches the Data API as the contract command', async () => {
  for (const vector of contract.vectors.filter(vector => vector.valid && vector.command && vector.principal === undefined)) {
    const { sent, data } = plane();
    await runAgentCall(data, call(vector.tool, vector.input));
    assert.deepEqual(sent.at(-1)!.command, vector.command, JSON.stringify(vector));
  }
});

test('tables and tables of a desktop provider are answered by the host that holds it', async () => {
  const { sent, data } = plane();
  assert.deepEqual(await runAgentCall(data, call('DataCatalog', { action: 'tables', provider: 'mac-db', namespace: 'public' })),
    { namespaces: [{ name: 'public', tables: [] }] });
  assert.deepEqual(await runAgentCall(data, call('DataCatalog', { action: 'describeTable', provider: 'mac-db', namespace: 'public', table: 'orders' })),
    { namespace: 'public', table: 'orders', columns: [] });
  await runAgentCall(data, call('DataCatalog', { action: 'tables', provider: 'pg-shop' }));
  assert.deepEqual(sent.at(-1)!.command, { action: 'discoverProvider', provider: 'pg-shop' });
  const elsewhere = plane({ holds: async () => false });
  await assert.rejects(runAgentCall(elsewhere.data, call('DataCatalog', { action: 'tables', provider: 'mac-db' })), { code: 'PROVIDER_ELSEWHERE' });
  await assert.rejects(runAgentCall(data, call('DataCatalog', { action: 'tables', provider: 'missing' })), { code: 'PROVIDER_NOT_FOUND' });
});

test('queries carry the Agent label; a desktop live query is recorded by digest and row count', async () => {
  const { sent, data } = plane();
  const query = { where: { field: 'status', op: 'eq', value: 'paid' }, limit: 10 };
  await runAgentCall(data, call('DataQuery', { dataset: 'orders', query }));
  assert.deepEqual(sent.at(-1), { dataset: 'orders', agent, command: { action: 'query', query } });
  await runAgentCall(data, call('DataQuery', { dataset: 'cloud-live', query }));
  assert.deepEqual(sent.at(-1), { dataset: 'cloud-live', agent, command: { action: 'queryLive', query } });
  const page = await runAgentCall(data, call('DataQuery', { dataset: 'mac-live', query }));
  assert.deepEqual(page, { rows: [{ id: 1 }, { id: 2 }], truncated: false });
  assert.deepEqual(sent.at(-1), { dataset: 'mac-live', agent, command: { action: 'agentAudit', digest: 'a'.repeat(43), rows: 2 } });
});

test('a write uses an operation derived from the tool call, so a repeated delivery is applied once', async () => {
  const { sent, data } = plane();
  const input = contract.vectors.find(vector => vector.tool === 'DataWrite' && vector.valid && vector.principal === undefined)!.input;
  await runAgentCall(data, call('DataWrite', input));
  await runAgentCall(data, call('DataWrite', input));
  assert.equal(sent[0]!.operation, operationId('toolu_1'));
  assert.equal(sent[0]!.operation, sent[1]!.operation);
  assert.match(String(sent[0]!.operation), /^[A-Za-z0-9_-]{1,64}$/u);
  assert.deepEqual(sent[0]!.agent, agent);
});

function bridge(agentCall: (call: AgentDataCall) => Promise<unknown>) {
  const sent: ClientCommand[] = [];
  const tools = new DataToolBridge({ agent: agentCall }, command => sent.push(command));
  const replies = () => sent.map(command => JSON.parse((command as { result_json: string }).result_json));
  return { sent, tools, replies };
}
const ID = '00000000-0000-4000-8000-000000000001';
const event = (id = ID, timeout_ms = 60_000) => ({ type: 'data_request', request_id: id, timeout_ms,
  call_json: JSON.stringify({ request: { action: 'providers' }, agent, callId: 'c' }) }) as never;
const settle = () => new Promise(resolve => setTimeout(resolve, 5));

test('the bridge answers once per request, refuses with codes only and drops duplicates', async () => {
  const ok = bridge(async () => ({ providers: [] }));
  ok.tools.handle(event());
  ok.tools.handle(event());
  await settle();
  assert.deepEqual(ok.replies(), [{ result: { providers: [] } }]);
  assert.equal((ok.sent[0] as { request_id: string }).request_id, ID);

  const refused = bridge(async () => { throw Object.assign(new Error('secret detail'), { code: 'PROVIDER_CREDENTIAL' }); });
  refused.tools.handle(event());
  const unknown = bridge(async () => { throw new Error('a message with a password'); });
  unknown.tools.handle(event());
  const large = bridge(async () => ({ text: 'x'.repeat(70_000) }));
  large.tools.handle(event());
  const invalid = bridge(async () => ({}));
  invalid.tools.handle(event(ID, 0));
  invalid.tools.handle({ ...event('not-an-id') } as never);
  await settle();
  assert.deepEqual(refused.replies(), [{ error: { code: 'PROVIDER_CREDENTIAL' } }]);
  assert.deepEqual(unknown.replies(), [{ error: { code: 'DATA_UNAVAILABLE' } }]);
  assert.deepEqual(large.replies(), [{ error: { code: 'DATA_CAPACITY' } }]);
  assert.deepEqual(invalid.replies(), [{ error: { code: 'INVALID_DATA_REQUEST' } }]);
});

test('a cancelled or disposed call is never answered, and a timed-out one answers DATA_TIMEOUT', async () => {
  const never = () => new Promise<never>(() => {});
  const cancelled = bridge(never);
  cancelled.tools.handle(event());
  cancelled.tools.handle({ type: 'data_cancel', request_id: ID } as never);
  await settle();
  assert.deepEqual(cancelled.sent, []);

  const disposed = bridge(never);
  disposed.tools.handle(event());
  disposed.tools.dispose();
  disposed.tools.handle(event('00000000-0000-4000-8000-000000000002'));
  await settle();
  assert.deepEqual(disposed.sent, []);

  const slow = bridge(never);
  slow.tools.handle(event(ID, 1));
  await settle();
  assert.deepEqual(slow.replies(), [{ error: { code: 'DATA_TIMEOUT' } }]);
});

test('at most eight calls run at once', async () => {
  const busy = bridge(() => new Promise<never>(() => {}));
  for (let i = 0; i < 9; i++) busy.tools.handle(event(`00000000-0000-4000-8000-00000000001${i}`));
  await settle();
  assert.deepEqual(busy.replies(), [{ error: { code: 'DATA_BUSY' } }]);
  busy.tools.dispose();
});

test('cloud-only owner plane retains stored reads, writes and cloud tables without a provider host', async () => {
  const { sent, data } = plane();
  const owner = { uid: 'owner', epoch: 7 };
  let current = owner;
  const cloud = cloudAgentData({
    hostContext: () => current,
    assertHostContext(context) { if (current !== context) throw new Error('STALE_ACCOUNT'); },
    datasets(uid, body) { assert.equal(uid, owner.uid); return data.gateway(body as never); },
  });
  assert.deepEqual(await cloud.agent(call('DataCatalog', { action: 'providers' })), { providers: [{ provider: 'pg-shop', plane: 'cloud' }] });
  await cloud.agent(call('DataQuery', { dataset: 'orders', query: {} }));
  assert.equal((sent.at(-1)!.command as any).action, 'query');
  await cloud.agent(call('DataQuery', { dataset: 'cloud-live', query: {} }));
  assert.equal((sent.at(-1)!.command as any).action, 'queryLive');
  const input = contract.vectors.find(vector => vector.tool === 'DataWrite' && vector.valid && vector.principal === undefined)!.input;
  await cloud.agent(call('DataWrite', input));
  assert.equal(sent.at(-1)!.operation, operationId('toolu_1'));
  await assert.rejects(cloud.agent(call('DataQuery', { dataset: 'mac-live', query: {} })), { code: 'PROVIDER_ELSEWHERE' });
  await assert.rejects(cloud.agent(call('DataCatalog', { action: 'tables', provider: 'mac-db' })), { code: 'PROVIDER_ELSEWHERE' });
  assert.ok(!sent.some(body => (body.command as any).action === 'agentAudit'));
  const stale = cloud.agent(call('DataQuery', { dataset: 'orders', query: {} }));
  current = { ...owner, epoch: 8 };
  await assert.rejects(stale, /STALE_ACCOUNT/);
});

test('abandoned requests retain their execution slots until the host actually stops', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const mode of ['cancel', 'timeout']) {
    const signals: AbortSignal[] = [];
    const replies: string[] = [];
    const gate = Promise.withResolvers<void>();
    const tools = new DataToolBridge({ async agent(_, signal) {
      signals.push(signal);
      await gate.promise;
      return { providers: [] };
    } }, response => replies.push(JSON.parse((response as { result_json: string }).result_json).error?.code ?? 'success'));
    const id = (index: number) => '00000000-0000-4000-8000-' + String(index).padStart(12, '0');
    for (let i = 0; i < 8; ++i) {
      tools.handle(event(id(i), 10));
      if (mode === 'cancel') tools.handle({ type: 'data_cancel', request_id: id(i) });
    }
    t.mock.timers.tick(10);
    await new Promise(resolve => setImmediate(resolve));
    for (let i = 8; i < 24; ++i) tools.handle(event(id(i), 10));
    assert.equal(signals.length, 8);
    assert.ok(signals.every(signal => signal.aborted));
    assert.equal(replies.filter(code => code === 'DATA_BUSY').length, 16);
    gate.resolve();
    await new Promise(resolve => setImmediate(resolve));
    tools.handle(event(id(24)));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(signals.length, 9);
    assert.equal(replies.filter(code => code === 'success').length, 1);
    assert.equal(replies.filter(code => code === 'DATA_TIMEOUT').length, mode === 'timeout' ? 8 : 0);
    tools.dispose();
  }
});

test('cloud data reads propagate cancellation and stop before a second query, writes keep their operation id', async () => {
  const reads = new AbortController();
  const requests: { body: Record<string, unknown>; signal?: AbortSignal }[] = [];
  const cloud = cloudAgentData({
    hostContext: () => ({ uid: 'owner', epoch: 1 }),
    assertHostContext() {},
    async datasets<T>(_uid: string, body: Record<string, unknown>, signal?: AbortSignal) {
      requests.push({ body, signal });
      reads.abort();
      return { mode: 'stored' } as T;
    },
  });
  await assert.rejects(cloud.agent(call('DataQuery', { dataset: 'orders', query: {} }), reads.signal), { name: 'AbortError' });
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.signal, reads.signal);
  const input = contract.vectors.find(vector => vector.tool === 'DataWrite' && vector.valid && vector.principal === undefined)!.input;
  await cloud.agent(call('DataWrite', input), new AbortController().signal);
  assert.equal(requests[1]!.signal, undefined);
  assert.equal(requests[1]!.body.operation, operationId('toolu_1'));
});
