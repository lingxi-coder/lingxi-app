import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createDatasetAgentTurn } from '../src/dataset-agent-turn.mjs';
import { createLlmHandler } from '../src/llm-api.mjs';
import { VaultError } from '../src/llm-vault.mjs';

const chat = { providerId: 'test-provider', model: 'test-model', messages: [{ role: 'user', content: 'Create a stock table' }] };
const createCall = { id: 'same-provider-id', name: 'dataset_create', arguments: {
  title: 'Stock', fields: [{ id: 'qty', label: 'Quantity', type: 'integer' }],
} };
const putCall = dataset => ({ id: 'same-provider-id', name: 'DataWrite', arguments: { action: 'put', dataset, record: 'a',
  expectedRevision: 0, schemaVersion: 1, partition: 'west', value: { qty: 9 } } });
const queryCall = dataset => ({ id: 'same-provider-id', name: 'DataQuery', arguments: { dataset, query: { where: { field: '_record', op: 'eq', value: 'a' } } } });
const toolRound = (...calls) => ({ type: 'toolRound', assistant: { role: 'assistant' }, calls });
function driver({ failFirstPut = false, rejectRead = false, attachmentAllowed = true, mixed = false, beforeRead } = {}) {
  const states = new Map(), effects = new Map(), attempts = [];
  const turns = { async update(uid, id, change) {
    const key = JSON.stringify([uid, id]);
    const next = change(structuredClone(states.get(key) ?? null));
    if (next) states.set(key, structuredClone(next));
    return next;
  } };
  let failed = false;
  const versions = [], prompts = [];
  async function model(uid, input) {
    versions.push(input.providerRevision);
    prompts.push(input.system);
    const rounds = input.rounds;
    async function* events() {
      const get = index => rounds[index]?.results['same-provider-id'];
      if (!rounds.length) yield toolRound(createCall);
      else if (rounds.length === 1) {
        const dataset = get(0).reference.dataset;
        yield mixed ? toolRound({ ...queryCall(dataset), id: 'early-read' }, putCall(dataset)) : toolRound(putCall(dataset));
      }
      else if (rounds.length === 2) yield toolRound(queryCall(get(0).reference.dataset));
      else {
        assert.deepEqual(get(2), rejectRead ? { error: 'DATA_ACCESS_REQUIRED' } : { rows: [{ _record: 'a', qty: 9 }], truncated: false });
        yield { type: 'delta', text: rejectRead ? 'Access removed' : 'Recorded 9' };
        yield { type: 'done' };
      }
    }
    return { provider: { revision: 7 }, events: events() };
  }
  async function data(uid, token, body, signal) {
    assert.equal(token, 'test-token');
    attempts.push(body);
    const { action } = body.command;
    if (action === 'describe') return { reference: { kind: 'dataset', dataset: body.dataset }, mode: 'stored', canManage: attachmentAllowed };
    if (action === 'query') {
      await beforeRead?.(signal);
      if (rejectRead) throw new VaultError(403, 'DATA_ACCESS_REQUIRED');
      return { rows: [{ _record: 'a', qty: 9 }], truncated: false };
    }
    if (!effects.has(body.operation)) {
      const output = action === 'create' ? { reference: { kind: 'dataset', dataset: body.dataset }, schemaVersion: 1 } :
        { reference: { kind: 'record', dataset: body.dataset, record: body.command.record, schemaVersion: 1, revision: 1 } };
      effects.set(body.operation, output);
    }
    if (failFirstPut && action === 'put' && !failed) {
      failed = true;
      throw new VaultError(503, 'DATA_UNAVAILABLE');
    }
    return effects.get(body.operation);
  }
  const handle = createDatasetAgentTurn({ turns, model, data });
  const id = randomUUID();
  const send = (action, rest = {}, uid = 'test-user', signal) => handle(uid, 'test-token', { action, id, ...rest }, signal);
  return { send, effects, attempts, states, versions, prompts };
}

test('an attached personal Dataset is rechecked before the provider sees its identifier and cannot change on replay', async () => {
  const attachment = { kind: 'dataset', dataset: 'orders' };
  const permitted = driver();
  const allowed = await permitted.send('start', { chat, attachment });
  assert.equal(allowed.state, 'approval');
  assert.deepEqual(permitted.attempts.map(body => [body.dataset, body.command.action]), [['orders', 'describe']]);
  assert.match(permitted.prompts[0], /personal Dataset identified by "orders"/);
  assert.equal(permitted.effects.size, 0);
  await assert.rejects(permitted.send('start', { chat, attachment: { ...attachment, dataset: 'another' } }), { code: 'AGENT_TURN_CHANGED' });

  const unauthorized = driver({ attachmentAllowed: false });
  const denied = await unauthorized.send('start', { chat, attachment });
  assert.equal(denied.state, 'failed');
  assert.equal(denied.code, 'DATA_ACCESS_REQUIRED');
  assert.deepEqual(unauthorized.prompts, []);
});

test('writes wait for approval and survive a lost response once; the query runs without one', async () => {
  const { send, effects, attempts, states, versions } = driver({ failFirstPut: true });
  const first = await send('start', { chat });
  assert.equal(first.state, 'approval');
  assert.equal(effects.size, 0);
  await assert.rejects(send('get', {}, 'other-user'), { code: 'AGENT_TURN_GONE' });
  await assert.rejects(send('approve', { approval: randomUUID() }), { code: 'AGENT_PROPOSAL_CHANGED' });
  assert.deepEqual(await send('start', { chat }), first);
  assert.equal((await send('approve', { approval: first.approval })).state, 'ready');
  assert.equal((await send('approve', { approval: first.approval })).state, 'ready');
  const second = await send('advance');
  assert.notEqual(second.approval, first.approval);
  assert.deepEqual(second.calls.map(call => call.name), ['DataWrite']);
  assert.equal((await send('approve', { approval: second.approval })).state, 'executing');
  assert.equal((await send('advance')).state, 'ready');
  const puts = attempts.filter(attempt => attempt.command.action === 'put');
  assert.equal(puts.length, 2);
  assert.deepEqual(puts[0], puts[1]);
  assert.deepEqual(puts[0].agent, { kind: 'chat', id: first.id });
  assert.equal(effects.size, 2, 'one create and one write');
  assert.equal((await send('advance')).state, 'ready', 'the query round needs no approval');
  const stored = [...states.values()][0];
  assert.deepEqual(stored.rounds[2].results['same-provider-id'], { rows: [{ _record: 'a', qty: 9 }], truncated: false });
  assert.deepEqual(attempts.filter(attempt => attempt.command.action === 'query').map(attempt => attempt.agent), [{ kind: 'chat', id: first.id }]);
  assert.deepEqual(await send('advance'), { id: first.id, state: 'done', answer: 'Recorded 9' });
  assert.deepEqual(versions, [undefined, 7, 7, 7]);
});

for (const decision of ['cancel', 'deny']) {
  test(decision + ' before approval leaves no side effects and survives replay', async () => {
    const { send, attempts } = driver();
    const turn = await send('start', { chat });
    const result = await send(decision, decision === 'deny' ? { approval: turn.approval } : {});
    assert.equal(result.state, decision === 'deny' ? 'denied' : 'cancelled');
    assert.deepEqual(await send('approve', { approval: turn.approval }), result);
    assert.deepEqual(attempts, []);
  });
}

test('a refused query reaches the model as its error code', async () => {
  const { send } = driver({ rejectRead: true });
  let turn = await send('start', { chat });
  for (let i = 0; i < 2; i++) {
    assert.equal(turn.state, 'approval');
    assert.equal((await send('approve', { approval: turn.approval })).state, 'ready');
    turn = await send('advance');
  }
  assert.equal(turn.state, 'ready');
  turn = await send('advance');
  assert.equal(turn.state, 'done');
  assert.equal(turn.answer, 'Access removed');
});

test('a round with a read and a write shows only the write for approval and runs the read once', async () => {
  const { send, attempts } = driver({ mixed: true });
  let turn = await send('start', { chat });
  await send('approve', { approval: turn.approval });
  turn = await send('advance');
  assert.equal(turn.state, 'approval');
  assert.deepEqual(turn.calls.map(call => call.name), ['DataWrite']);
  assert.equal(attempts.filter(({ command }) => command.action === 'query').length, 1);
  assert.equal((await send('approve', { approval: turn.approval })).state, 'ready');
  assert.equal(attempts.filter(({ command }) => command.action === 'query').length, 1);
  assert.equal((await send('advance')).state, 'ready');
  assert.equal((await send('advance')).state, 'done');
});

test('cancelling during a query aborts it and releases the lease', async () => {
  let enter;
  const entered = new Promise(resolve => { enter = resolve; });
  let first = true;
  const { send, versions } = driver({ beforeRead: async signal => {
    if (!first) return;
    first = false;
    enter();
    signal.throwIfAborted();
    await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  } });
  let turn = await send('start', { chat });
  await send('approve', { approval: turn.approval });
  turn = await send('advance');
  assert.equal((await send('approve', { approval: turn.approval })).state, 'ready');
  const controller = new AbortController();
  const blocked = send('advance', {}, 'test-user', controller.signal);
  await entered;
  controller.abort();
  assert.equal((await blocked).state, 'generating');
  assert.equal(versions.length, 3);
  assert.equal((await send('advance')).state, 'ready', 'the interrupted round runs again');
  assert.equal(versions.length, 4);
  assert.equal((await send('advance')).state, 'done');
});

test('the agent route is opt-in and operates with the verified user token', async () => {
  const path = 'https://example.test/v1/llm/dataset-turn';
  const verifyToken = async token => { assert.equal(token, 'test-token'); return { uid: 'test-user' }; };
  const init = { method: 'POST', headers: { Authorization: 'Bearer test-token' }, body: JSON.stringify({ action: 'get', id: randomUUID() }) };
  const disabled = createLlmHandler({ vault: {}, verifyToken });
  assert.equal((await disabled(new Request(path, init))).status, 404);
  const enabled = createLlmHandler({ vault: {}, verifyToken, datasetTurn: async (uid, token, body) => {
    assert.equal(uid, 'test-user');
    assert.equal(token, 'test-token');
    assert.deepEqual(body, JSON.parse(init.body));
    return { state: 'approval' };
  } });
  assert.equal((await enabled(new Request(path, { ...init, headers: {} }))).status, 401);
  assert.deepEqual(await (await enabled(new Request(path, init))).json(), { state: 'approval' });
});

test('stream byte budget counts only text, including across split surrogate pairs and empty events', async () => {
  const prefix = '中'.repeat(10_920) + 'abcd';
  for (const parts of [[prefix, '😀'], [...prefix, '\uD83D', '', '\uDE00'], [prefix, '\uD83D', '\uDE00', 'x'],
    [prefix, '\uD83D', 'a'], [prefix, '\uD83D', 'aa'], [prefix, '\uDE00', 'ab']]) {
    let state;
    const turns = { async update(uid, id, change) { return state = change(state); } };
    async function* events() {
      for (const text of parts) {
        yield { type: 'delta', text };
        yield { type: 'usage' };
        yield { type: 'reasoning', text: 'ignored' };
      }
      yield { type: 'done' };
    }
    const run = createDatasetAgentTurn({ turns, model: async () => ({ events: events() }) });
    const result = await run('user', 'token', { action: 'start', id: randomUUID(), chat });
    const answer = parts.join('');
    if (Buffer.byteLength(answer) > 32768) assert.equal(result.code, 'AGENT_TURN_TOO_LARGE');
    else assert.deepEqual([result.state, result.answer], ['done', answer]);
  }
});
