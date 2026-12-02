import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { boundedResult, datasetAgentInput, datasetAgentTools, datasetAgentWrites, runDatasetAgentCall } from '../src/dataset-agent-tools.mjs';
import { DATA_PROTOCOL_VERSION } from '../src/dataset-resource.mjs';

const contract = JSON.parse(readFileSync(new URL('../../../packages/teams/agent-tools.json', import.meta.url), 'utf8'));
const owner = contract.vectors.filter(vector => vector.principal === undefined);
const turn = { id: 'turn-1', approval: 'approval-1' };

/** A Data API that answers every request, records it, and describes `orders` as a stored dataset. */
function recorder(answer = () => ({ ok: true })) {
  const sent = [];
  return { sent, data: async body => {
    sent.push(body);
    if (body.command.action === 'describe') return { mode: 'stored', reference: { kind: 'dataset', dataset: body.dataset } };
    return answer(body);
  } };
}

test('Web Chat accepts and refuses every owner contract vector as marked', () => {
  assert.ok(owner.length >= 20);
  for (const vector of owner) {
    const call = { id: 'c', name: vector.tool, arguments: vector.input };
    let valid = true;
    try { datasetAgentInput(call); } catch (error) { assert.equal(error.code, 'INVALID_TOOL_ARGUMENTS'); valid = false; }
    assert.equal(valid, vector.valid, JSON.stringify(vector));
  }
});

test('each statically mapped vector sends the contract command with the turn as its Agent label', async () => {
  for (const vector of owner.filter(vector => vector.valid && vector.command)) {
    const { sent, data } = recorder(body => body.command.action === 'put' || body.command.action === 'patch'
      ? { reference: { kind: 'record', dataset: body.dataset } } : { ok: true });
    await runDatasetAgentCall('user-1', turn, { id: 'c', name: vector.tool, arguments: vector.input }, data);
    const last = sent.at(-1);
    assert.equal(last.protocol, DATA_PROTOCOL_VERSION);
    assert.deepEqual(last.command, vector.command, JSON.stringify(vector));
    if (vector.tool === 'DataCatalog') assert.equal(last.agent, undefined);
    else assert.deepEqual(last.agent, { kind: 'chat', id: 'turn-1' });
    if (vector.tool === 'DataWrite') assert.match(last.operation, /^[a-f0-9]{64}$/u);
    else assert.equal(last.operation, undefined);
  }
});

test('the advertised schemas name exactly the contract fields an owner uses', () => {
  const tools = Object.fromEntries(datasetAgentTools.map(tool => [tool.name, tool]));
  assert.deepEqual(Object.keys(tools).sort(), ['DataCatalog', 'DataQuery', 'DataWrite', 'dataset_create']);
  const botOnly = { DataQuery: ['release'], DataWrite: ['release', 'group'] };
  for (const name of ['DataCatalog', 'DataQuery', 'DataWrite']) {
    const expected = Object.keys(contract.tools[name].input.properties).filter(key => !botOnly[name]?.includes(key));
    assert.deepEqual(Object.keys(tools[name].parameters.properties).sort(), expected.sort(), name);
  }
  assert.deepEqual(datasetAgentTools.filter(tool => datasetAgentWrites(tool)).map(tool => tool.name).sort(), ['DataWrite', 'dataset_create']);
});

test('a provider or live dataset on a Desktop answers DATA_PLANE_UNAVAILABLE without reaching it', async () => {
  const providers = [{ provider: 'pg-shop', plane: 'cloud' }, { provider: 'mac-files', plane: 'desktop' }];
  const data = async body => {
    if (body.command.action === 'listProviders') return { providers };
    if (body.command.action === 'describe') return { mode: 'live', backing: { kind: 'table', provider: body.dataset === 'cloud-live' ? 'pg-shop' : 'mac-files' } };
    return { rows: [], truncated: false, sent: body.command };
  };
  const call = (name, args) => runDatasetAgentCall('user-1', turn, { id: 'c', name, arguments: args }, data);
  await assert.rejects(call('DataCatalog', { action: 'tables', provider: 'mac-files' }), { code: 'DATA_PLANE_UNAVAILABLE' });
  await assert.rejects(call('DataCatalog', { action: 'describeTable', provider: 'mac-files', namespace: 'n', table: 't' }), { code: 'DATA_PLANE_UNAVAILABLE' });
  await assert.rejects(call('DataQuery', { dataset: 'mac-live', query: {} }), { code: 'DATA_PLANE_UNAVAILABLE' });
  await assert.rejects(call('DataCatalog', { action: 'tables', provider: 'missing' }), { code: 'PROVIDER_NOT_FOUND' });
  assert.deepEqual((await call('DataCatalog', { action: 'tables', provider: 'pg-shop', namespace: 'public' })).sent,
    { action: 'discoverProvider', provider: 'pg-shop', namespace: 'public' });
  assert.deepEqual((await call('DataQuery', { dataset: 'cloud-live', query: { limit: 5 } })).sent, { action: 'queryLive', query: { limit: 5 } });
});

test('a write retried from the same proposal reuses its operation; another proposal does not', async () => {
  const { sent, data } = recorder(body => ({ reference: { kind: 'record', dataset: body.dataset } }));
  const write = { id: 'c', name: 'DataWrite', arguments: owner.find(vector => vector.tool === 'DataWrite' && vector.valid).input };
  await runDatasetAgentCall('user-1', turn, write, data);
  await runDatasetAgentCall('user-1', turn, write, data);
  await runDatasetAgentCall('user-1', { ...turn, approval: 'approval-2' }, write, data);
  assert.equal(sent[0].operation, sent[1].operation);
  assert.notEqual(sent[1].operation, sent[2].operation);
});

test('a result larger than the contract limit is refused, not cut', () => {
  assert.equal(contract.limits.resultBytes, 65_536);
  assert.deepEqual(boundedResult({ rows: [{ text: 'x'.repeat(70_000) }] }), { error: 'DATA_CAPACITY' });
  assert.deepEqual(boundedResult({ rows: [] }), { rows: [] });
});
