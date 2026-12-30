import { toolRequestId } from './support/tool-request-id.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MessageBoxOptions } from 'electron';
import type { SessionRuntime } from '../src/main/bridge.js';
import { DataToolBridge } from '../src/main/dataToolBridge.js';
import { parseAgentCall, runAgentCall } from '../src/main/teams/agentData.js';
import { personalBotData } from '../src/main/teams/personalBotData.js';

const field = { id: 'amount', label: 'Amount', type: 'number' };
const create = { action: 'dataset_create', title: 'Expenses', fields: [field] };
const row = { dataset: 'expenses', record: 'lunch', partition: 'today', schemaVersion: 1 };
const put = { ...row, action: 'put', expectedRevision: 0, value: { amount: 32 } };
const patch = { ...row, action: 'patch', expectedRevision: 1, changes: { amount: 35 } };
const agent = { kind: 'session', id: 'session-1' };
const runtime = { sessionId: agent.id, appliedBotLaunchKey: 'bot-launch' } as SessionRuntime;
const call = (request: unknown, callId = 'tool-1', scope = agent) => parseAgentCall(JSON.stringify({ request, agent: scope, callId }));

function fixture() {
  const prompts: MessageBoxOptions[] = [];
  const mutations: any[] = [];
  const controller = new AbortController();
  const state = { foreground: true, revision: 1, accepted: true, bot: true, epoch: 1, afterAsk: () => {}, ordinary: 0, write: true };
  const host = personalBotData({
    ordinary: { async agent() { state.ordinary++; return 'ordinary'; } },
    teams: {
      hostContext: () => ({ uid: 'owner', epoch: state.epoch }),
      assertHostContext: context => { if (context.epoch !== state.epoch) throw new Error('STALE_ACCOUNT'); },
      async datasets<T>(uid: string, body: Record<string, any>): Promise<T> {
        assert.equal(uid, 'owner');
        if (body.command.action === 'describe') {
          return { reference: { kind: 'dataset', dataset: body.dataset }, mode: 'stored', access: 'edit', schema: { title: 'Expenses' } } as T;
        }
        mutations.push(body);
        return { reference: { kind: 'dataset', dataset: body.dataset } } as T;
      },
    },
    bot: () => state.bot ? { bot_id: 'bot-1', name: 'Ledger', revision: state.revision,
      scope: { localApps: [], datasets: [{ dataset: 'expenses', write: state.write, reportReview: false }] } } : undefined,
    foreground: () => state.foreground,
    zh: () => false,
    async confirm(input) { prompts.push(input); state.afterAsk(); return state.accepted; },
  });
  return { host, prompts, mutations, state, controller, invoke: (request: unknown, id?: string) => host.agent(call(request, id), controller.signal, runtime) };
}

test('personal create needs an explicit host confirmation for each call and only submits the schema displayed', async () => {
  const { invoke, prompts, mutations, state } = fixture();
  state.accepted = false;
  await assert.rejects(invoke(create), /DATA_CANCELLED/);
  assert.equal(mutations.length, 0);
  state.accepted = true;
  await invoke(create);
  await invoke(create);
  assert.equal(prompts.length, 3);
  assert.equal(prompts[1].defaultId, 0);
  assert.equal(prompts[1].cancelId, 0);
  assert.match(prompts[1].detail!, /Expenses.*Amount.*amount.*number/s);
  assert.deepEqual(mutations[0], mutations[1]);
  assert.deepEqual(mutations[0].command, { action: 'create', schema: { title: 'Expenses', type: 'object',
    additionalProperties: false, properties: { amount: { title: 'Amount', type: 'number' } }, required: ['amount'] } });
  assert.equal(mutations[0].dataset, mutations[0].operation);
  assert.equal(state.ordinary, 0);
});

test('put and patch display table, target record, revision and changes before saving', async () => {
  const { invoke, prompts, mutations, state } = fixture();
  await invoke(put, 'first'); await invoke(patch, 'second');
  assert.match(prompts[0].detail!, /Expenses.*lunch.*v0.*amount.*32/s);
  assert.match(prompts[1].detail!, /Expenses.*lunch.*v1.*amount.*35/s);
  assert.equal(mutations[0].command.value.amount, 32);
  assert.equal(mutations[1].command.changes.amount, 35);
  assert.notEqual(mutations[0].operation, mutations[1].operation);
  assert.deepEqual(mutations[1].agent, agent);
  state.write = false;
  await assert.rejects(invoke(patch), /DATA_ACCESS_REQUIRED/);
  assert.equal(prompts.length, 2);
});

test('reject stale decisions, disconnected sessions and scheduled mutations without a write', async () => {
  for (const request of [create, put, patch]) {
    for (const change of ['account', 'bot', 'session', 'abort']) {
      const { invoke, state, mutations, controller } = fixture();
      state.afterAsk = () => {
        if (change === 'account') state.epoch++;
        if (change === 'bot') state.revision++;
        if (change === 'session') state.foreground = false;
        if (change === 'abort') controller.abort();
      };
      await assert.rejects(invoke(request), /STALE_ACCOUNT|DATA_ACCESS_REQUIRED|DATA_CANCELLED/);
      assert.equal(mutations.length, 0);
    }
    const { host, prompts, controller } = fixture();
    for (const scope of [{ ...agent, id: 'other' }, { ...agent, kind: 'task' }]) {
      await assert.rejects(host.agent(call(request, 'request', scope), controller.signal, runtime), /DATA_ACCESS_REQUIRED/);
    }
    assert.equal(prompts.length, 0);
  }
});

test('ordinary Chats keep existing permissions and cannot invoke personal Bot creation', async () => {
  const { host, prompts, state, controller } = fixture();
  state.bot = false;
  const chat = { sessionId: agent.id, appliedBotLaunchKey: null } as SessionRuntime;
  assert.equal(await host.agent(call(put), controller.signal, chat), 'ordinary');
  await assert.rejects(host.agent(call(create), controller.signal, chat), /DATA_ACCESS_REQUIRED/);
  await assert.rejects(host.agent(call(put), controller.signal, runtime), /DATA_ACCESS_REQUIRED/);
  await assert.rejects(runAgentCall({ gateway: async () => assert.fail() }, call(create)), /DATA_ACCESS_REQUIRED/);
  assert.equal(prompts.length, 0);
  assert.equal(state.ordinary, 1);
  for (const invalid of [{ ...create, team: 'team' }, { ...create, fields: [field, field] }, { ...create, fields: [{ ...field, id: '__proto__' }] }]) {
    assert.throws(() => call(invalid), /INVALID_DATA_REQUEST/);
  }
});

test('timeout invalidates a native confirmation still open on the authenticated data bridge', async () => {
  const { mutations, prompts } = fixture();
  let accept!: () => void;
  const pending = new Promise<void>(resolve => { accept = resolve; });
  const slow = personalBotData({
    ordinary: { agent: async () => assert.fail() }, foreground: () => true, zh: () => false,
    bot: () => ({ bot_id: 'bot', name: 'Bot', revision: 1, scope: { localApps: [], datasets: [] } }),
    teams: { hostContext: () => ({ uid: 'owner', epoch: 1 }), assertHostContext() {}, async datasets() { mutations.push(true); throw new Error('unexpected'); } },
    async confirm(options) { prompts.push(options); await pending; return true; },
  });
  const sent: any[] = [];
  const bridge = new DataToolBridge(slow, command => sent.push(command), runtime);
  bridge.handle({ type: 'data_request', timeout_ms: 2, request_id: toolRequestId(1), call_json: JSON.stringify(call(create)) });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(prompts[0].signal?.aborted);
  accept();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(mutations.length, 0);
  assert.equal(JSON.parse(sent[0].result_json).error.code, 'DATA_TIMEOUT');
  bridge.dispose();
});
