import { mount, scenario, withDom } from './support/workspacePage';
import { botCard, conversation } from './support/fakeTeams';
import type { TeamsSnapshot, TeamsWorkspace } from '../../../packages/teams/workspace';
import './support/remoteSharedUi';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { createRequire } from 'node:module';
import type { TeamsApi } from '../../../packages/teams/index';
import type { VaultProvider } from '../../../packages/llm-vault/contracts';
import type { LlmClient } from '../src/chat/agent/client';
import { loadTeamsModule } from './support/loadTeamsModule';

Object.defineProperty(globalThis, '__LINGXI_INTERNAL_BUILD__', { value: false, configurable: true });
const { teamsFeatures, teamsFeaturesFor } = await import('../../../packages/teams/releaseFeatures');
const { allowDatasetRequest, allowOpenRoute, allowRemoteMethod } = await import('../src/teams/release');
const { LocalAppsController } = await import('../src/remote/appsController');
const { AgentHost, useModelServices } = await import('../src/chat/agent/AgentPane');
const { memoryHistory } = await import('../src/chat/agent/history');
const { LlmError } = await import('../src/chat/agent/client');
const { DatasetsWorkspace } = loadTeamsModule<typeof import('../../../packages/teams/DatasetsWorkspace')>('DatasetsWorkspace');
const { create, act } = createRequire(import.meta.url)('react-test-renderer');

test('public builds refuse management, old application routes and direct RPC actions while keeping Bot Market and remote services', async () => {
  assert.deepEqual(teamsFeatures, { localApps: false, localProviders: false, datasetManagement: false, cloudDatasets: true });
  const internal = teamsFeaturesFor(true);
  for (const route of ['apps/example', 'settings/datasets', 'settings/data-providers', 'market/app1']) {
    assert.equal(allowOpenRoute(route), false);
    assert.equal(allowOpenRoute(route, internal), true);
  }
  for (const route of ['market/bot/travel-helper', 'team/bot', 'settings/providers', 'team/chat']) assert.ok(allowOpenRoute(route));
  for (const method of ['apps.list', 'apps.open']) {
    assert.equal(allowRemoteMethod(method), false);
    assert.equal(allowRemoteMethod(method, internal), true);
  }
  assert.ok(allowRemoteMethod('decision.get'));
  assert.ok(allowRemoteMethod('bot.desktop'));
  const controller = new LocalAppsController({ get state(): never { throw new Error('connected'); }, request: async () => { throw new Error('called'); }, subscribe: () => { throw new Error('subscribed'); } });
  controller.activate();
  await controller.refresh();
  await controller.open('example', () => { throw new Error('opened'); });
  const api = { datasets: () => { throw new Error('queried global catalog'); } } as unknown as TeamsApi;
  const tree = create(createElement(DatasetsWorkspace, { api, uid: 'user', teams: [], locale: 'en' }));
  assert.equal(tree.toJSON(), null);
  for (const action of ['registerProvider', 'removeProvider', 'create', 'list', 'put', 'queryLive']) {
    assert.equal(allowDatasetRequest({ command: { action } }), false);
    assert.equal(allowDatasetRequest({ command: { action } }, internal), true);
  }
  for (const body of [{ action: 'teamVisualization' }, { action: 'conversationData' }, { action: 'page', request: { action: 'describe' } },
    { command: { action: 'discover' } }, { command: { action: 'list' }, via: 'grant' }]) assert.ok(allowDatasetRequest(body));
});

const flush = async () => act(async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); });
const provider = { id: 'deepseek', webUsable: true, defaultModel: 'test', models: [{ id: 'test', name: 'Test' }] } as VaultProvider;
async function send(text: string, failure?: string) {
  const calls: string[] = [];
  const client: LlmClient = {
    async upsertProvider() { throw new Error('unexpected provider write'); },
    async deleteProvider() { throw new Error('unexpected provider deletion'); },
    async testProvider() { throw new Error('unexpected provider test'); },
    listProviders: async () => [provider],
    async datasetTurn({ action, id }) {
      calls.push(action);
      if (failure) throw new LlmError(failure);
      return { id, state: 'approval', answer: '', approval: 'approve1', calls: [{ id: 'call1', name: 'dataset_create', arguments: { title: 'Expenses' } }] };
    },
    async streamChat() { calls.push('stream'); return { type: 'done', reason: 'stop' }; },
  };
  const history = memoryHistory();
  const Host = () => createElement(AgentHost, { uid: 'owner', name: 'Owner', locale: 'en', target: { kind: 'home' }, client, history,
    models: useModelServices(client), onAgentChats() {}, open() {} });
  let tree: any;
  act(() => { tree = create(createElement(Host)); });
  await flush();
  assert.doesNotMatch(JSON.stringify(tree.toJSON()), /"Dataset"/u);
  act(() => tree.root.findByType('textarea').props.onChange({ target: { value: text } }));
  act(() => tree.root.findByProps({ 'aria-label': 'Send' }).props.onClick());
  await flush();
  const json = JSON.stringify(tree.toJSON());
  act(() => tree.unmount());
  return { json, calls };
}

test('public personal chat offers a write proposal without a picker or toggle and preserves ordinary streaming', async () => {
  const task = await send('午餐 32 元，帮我记账并画一张本月开销图');
  assert.deepEqual(task.calls, ['start']);
  assert.match(task.json, /Expenses/u);
  assert.match(task.json, /Approve/u);
  assert.deepEqual((await send('Say hello')).calls, ['stream']);
  assert.deepEqual((await send('create a dataset', 'NOT_FOUND')).calls, ['start', 'stream']);
  assert.deepEqual((await send('create a dataset', 'NETWORK')).calls, ['start']);
});

scenario('resetting dataset scope in a public client cannot lift app restrictions on an older Bot host', async context => {
  withDom(context);
  const { BotScopeDialog } = loadTeamsModule<typeof import('../../../packages/teams/BotScopeDialog')>('BotScopeDialog');
  const bot = botCard({ scope: { localApps: [{ id: 'app', name: 'Older app' }], datasets: [{ dataset: 'expenses', write: false, reportReview: false }] } });
  const group = conversation('group-test', { kind: 'group', participants: ['user:alice', 'shared_bot:' + bot.sharedBotId],
    botScopes: { [bot.sharedBotId]: { revision: 3, localApps: [], datasets: [] } } });
  const snapshot = { uid: 'alice', bots: [bot] } as TeamsSnapshot;
  const requests: unknown[] = [];
  const workspace = { api: { messages: async (command: { payload: { scope: unknown } }) => { requests.push(command.payload.scope); } },
    async run(action: () => Promise<void>) { await action(); return true; } } as unknown as TeamsWorkspace;
  const page = await mount({ subscribe: () => () => {}, getSnapshot: () => 0 }, () => createElement(BotScopeDialog,
    { workspace, snapshot, conversation: group, locale: 'en', scope: { teamId: 'team-test', generation: 1 }, onClose() {} }));
  assert.doesNotMatch(page.text(), /Older app|Local Apps/u);
  await page.click(page.button('Allow everything shared'));
  assert.deepEqual(requests, [{ localApps: [] }]);
  await page.unmount();
});
