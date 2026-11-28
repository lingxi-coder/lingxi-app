// D0: what `/v1/teams/data` still serves (Data sources and reports) and what answers like an unknown command now.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createLingxiDataGateway } from '../src/lingxi-data.mjs';
import { createProductDataListener } from '../src/lingxi-data-product.mjs';

const scope = { kind: 'team', teamId: 'team_trim01', conversationId: 'chat_trim01', generation: 1 };
const reference = { dataset: 'orders', record: 'order-1', revision: 1, schemaVersion: 1 };
const hash = 'a'.repeat(64);
const proof = { teamId: 'team_trim01', generation: 1, deploymentId: 'deployment_01', hostId: 'host_0001', accountEpoch: 1,
  taskId: 'task_0001', permitId: 'permit_01', expectedLastChangeSeq: 1 };

function request(path, body, headers = {}, method = 'POST') {
  const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))];
  return { url: path, method, headers: { authorization: 'Bearer fixture', ...headers }, async *iterator() { yield* chunks; } };
}
function response() {
  const result = { headers: {}, body: '' };
  return Object.assign(result, {
    setHeader(name, value) { result.headers[name] = value; },
    writeHead(status, headers) { result.status = status; Object.assign(result.headers, headers); },
    end(value) { result.body = value; },
    json() { return JSON.parse(result.body); },
  });
}
async function call(listener, path, body, headers, method) {
  const res = response();
  await listener(request(path, body, headers, method), res);
  return res;
}
const forbidden = name => new Proxy({}, { get: (_, key) => () => { throw new Error(`${name}.${String(key)} must not be reached`); } });

test('every removed plain-dataset command is refused like an unknown one, and reaches no module', async () => {
  const listener = createProductDataListener({ verifyToken: async () => ({ uid: 'owner' }),
    gateway: createLingxiDataGateway({ db: forbidden('db') }), botRecords: forbidden('botRecords'), preview: forbidden('preview'), sources: forbidden('sources') });
  const personal = { kind: 'personal' };
  const removed = [
    { scope, command: { action: 'describe', dataset: 'orders' } },
    { scope, command: { action: 'get', reference } },
    { scope, command: { action: 'latest', dataset: 'orders', record: 'order-1' } },
    { scope, command: { action: 'list', dataset: 'orders' } },
    { scope, command: { action: 'events', dataset: 'orders', after: 0 } },
    { scope, operation: 'op-1', command: { action: 'put', dataset: 'orders', record: 'order-1', expectedRevision: 0, schemaVersion: 1, value: {} } },
    { scope, operation: 'op-1', command: { action: 'setView', dataset: 'orders', view: 'v', expectedEpoch: 1, definition: null } },
    { scope: personal, operation: 'op-1', command: { action: 'create', schema: {} } },
    { scope: personal, operation: 'op-1', command: { action: 'schema', dataset: 'orders', expectedEpoch: 1, schema: {} } },
    { scope: personal, command: { action: 'datasets' } },
    { scope, command: { action: 'previewAudience', editors: [] } },
    { scope, operation: 'op-1', command: { action: 'createTeam', schema: {}, editors: [], audienceRevision: hash } },
    { scope, operation: 'op-1', command: { action: 'publishPersonal', dataset: 'orders', schemaVersion: 1, sourceEpoch: 1, records: [reference], editors: [], audienceRevision: hash } },
    { scope, command: { action: 'templateViews', dataset: 'orders' } },
    { scope, command: { action: 'setTemplateView', dataset: 'orders', view: 'v', schemaVersion: 1, expectedVersion: 0, definition: null } },
    { scope, command: { action: 'dataAutomation', dataset: 'orders' } },
    { action: 'setBotDataAccess', scope, dataset: 'orders', sharedBotId: 'sharedbot_01', expectedVersion: 0, access: 'edit' },
    { action: 'setDataRule', scope, dataset: 'orders', rule: 'rule', expectedVersion: 0, config: null },
    { action: 'botDataHandoff', ...proof, accessVersion: 1, sharedBotId: 'sharedbot_02', reference, stepId: 'step_0001' },
  ];
  for (const body of removed) {
    const answer = await call(listener, '/v1/product-data', body);
    assert.equal(answer.status, 400, JSON.stringify(body).slice(0, 90));
    assert.deepEqual(answer.json(), { error: { code: 'INVALID_DATA_REQUEST' } });
  }
  // A new report cannot read a plain dataset any more: only a Data source is an origin.
  const plan = { parent: null, audienceRevision: hash, readers: [{ uid: 'owner', partitions: '*' }], bots: [],
    spec: { title: 'T', partition: 'p', group: 'g', metric: { kind: 'count' } } };
  for (const origin of [{ kind: 'team', dataset: 'orders', epoch: 1 }, { kind: 'personal', dataset: 'orders', epoch: 1 }]) {
    const answer = await call(listener, '/v1/product-data', { scope, command: { action: 'prepareReport', dataset: 'orders', plan: { ...plan, origin } } });
    assert.equal(answer.status, 400);
  }
});

test('the Bot data path takes only report reads and review cases', async () => {
  const seen = [];
  const botRecords = { offers: async (_uid, body) => { seen.push(body.action); return { datasets: [] }; },
    operate: async (_uid, body) => { seen.push(body.operation.action); return { ok: true }; } };
  const listener = createProductDataListener({ verifyToken: async () => ({ uid: 'owner' }), gateway: async () => ({}), botRecords });
  assert.equal((await call(listener, '/v1/product-data', { action: 'botDataOffers', ...proof })).status, 200);
  assert.equal((await call(listener, '/v1/product-data', { action: 'botDataOperation', ...proof, accessVersion: 1,
    operation: { action: 'getReport', dataset: 'orders', release: null } })).status, 200);
  assert.deepEqual(seen, ['botDataOffers', 'getReport']);
});

test('the adapter passes Dataset v2 paths to Core and nothing else', async () => {
  const calls = [];
  const core = async (path, init) => {
    calls.push({ path, method: init.method, headers: init.headers, body: init.body?.toString() });
    return new Response(JSON.stringify({ via: path }), { status: path.endsWith('contract') ? 200 : 202,
      headers: { 'content-type': 'application/json', 'x-lingxi-auth-version': '1', 'set-cookie': 'a=b', server: 'core' } });
  };
  const listener = createProductDataListener({ verifyToken: async () => { throw new Error('Core verifies v2 callers itself'); }, gateway: async () => ({}), core });
  const contract = await call(listener, '/v2/contract', undefined, { authorization: undefined }, 'GET');
  assert.equal(contract.status, 200);
  assert.deepEqual(contract.json(), { via: '/v2/contract' });
  const shared = await call(listener, '/v2/auth-v1/datasets?x=1', { command: 1 }, { authorization: 'Bearer user', 'content-type': 'application/json', cookie: 'secret', 'x-lingxi-task-token': 't' });
  assert.equal(shared.status, 202);
  assert.deepEqual(shared.headers, { 'Cache-Control': 'no-store', 'content-type': 'application/json', 'x-lingxi-auth-version': '1' });
  assert.deepEqual(calls[1], { path: '/v2/auth-v1/datasets', method: 'POST',
    headers: { authorization: 'Bearer user', 'content-type': 'application/json', 'x-lingxi-task-token': 't' }, body: '{"command":1}' });
  for (const path of ['/v2/../v1/data', '/v2/', '/v2/a/b/c', '/v1/data']) {
    assert.equal((await call(listener, path, {})).status, 404, path);
  }
  assert.equal((await call(listener, '/v2/datasets', {}, {}, 'DELETE')).status, 404);
  assert.equal(calls.length, 2);
  const none = createProductDataListener({ verifyToken: async () => ({ uid: 'owner' }), gateway: async () => ({}) });
  assert.equal((await call(none, '/v2/contract', undefined, {}, 'GET')).status, 404, 'no Core: no v2 path');
  const down = createProductDataListener({ verifyToken: async () => ({ uid: 'owner' }), gateway: async () => ({}), core: async () => { throw new Error('refused'); } });
  const lost = await call(down, '/v2/datasets', {});
  assert.deepEqual([lost.status, lost.json()], [503, { error: { code: 'DATA_UNAVAILABLE' } }]);
});
