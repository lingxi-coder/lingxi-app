import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { createElement, type ReactElement } from 'react';
import type { TeamsApi } from '../../../packages/teams';
import type { SurfaceRequest, SurfaceValue } from '../../../packages/teams/VisualizationSurface';
import type { TeamVisualization } from '../../../packages/teams/visualization';
import { prepareVisualizationPackage } from '../../../packages/teams/visualization-transfer';
import { until } from './support/fakeTeams';
import { loadTeamsModule } from './support/loadTeamsModule';
import { hostNode, reactTestRenderer, scenario, withDom } from './support/workspacePage';

const { VisualizationMessage } = loadTeamsModule<typeof import('../../../packages/teams/VisualizationMessage')>('VisualizationMessage');
const { VisualizationComposer } = loadTeamsModule<typeof import('../../../packages/teams/VisualizationComposer')>('VisualizationComposer');
const { VisualizationSurface } = loadTeamsModule<typeof import('../../../packages/teams/VisualizationSurface')>('VisualizationSurface');
const { create, act } = reactTestRenderer();
const page = (revision: number) => ({ changed: true, schemaVersion: 1, access: 'live', cursors: [String(revision)], data: { revision } });

async function mountCard(context: TestContext, hidden = false) {
  withDom(context);
  const host = new EventTarget(), tab = new EventTarget();
  const timers = new Set<number>();
  let timer = 0;
  Object.assign(window, {
    addEventListener: host.addEventListener.bind(host), removeEventListener: host.removeEventListener.bind(host),
    matchMedia: () => new EventTarget(), setInterval: () => 1, clearInterval() {},
    setTimeout: () => { timers.add(++timer); return timer; }, clearTimeout: (id: number) => timers.delete(id),
  });
  Object.assign(document, { hidden, addEventListener: tab.addEventListener.bind(tab), removeEventListener: tab.removeEventListener.bind(tab) });
  const visibility = (hidden: boolean) => {
    Object.assign(document, { hidden });
    tab.dispatchEvent(new Event('visibilitychange'));
  };
  const messages: SurfaceValue[] = [];
  const frames: object[] = [];
  let port!: MessagePort;
  const createNodeMock = (element: ReactElement) => {
    if (element.type !== 'iframe') return hostNode();
    const contentWindow = {
      postMessage(_message: unknown, _origin: string, ports: MessagePort[]) {
        port = ports[0];
        port.onmessage = event => messages.push(event.data);
        port.postMessage({ type: 'ready' });
      },
    };
    return { contentWindow, set src(_value: string) {
      frames.push(contentWindow);
      host.dispatchEvent(Object.assign(new Event('message'), { origin: 'null', source: contentWindow, data: { type: 'teamVisualizationReady' } }));
    } };
  };
  const transfer = await prepareVisualizationPackage({ title: 'Stock', html: '<p>Stock</p>' });
  const calls: string[] = [];
  const pending: { action: string; signal: AbortSignal; deliver(value: unknown): void }[] = [];
  let state = { version: 1 };
  const api = { async datasets({ request }: Record<string, unknown>, signal: AbortSignal) {
    const body = request as { action: string; request: { action: string }; expected: number };
    calls.push(body.action);
    switch (body.action) {
      case 'open': return { package: transfer.package, state };
      case 'readPart': return { data: Buffer.from(await transfer.readPart(0)).toString('base64') };
      case 'state': assert.equal(body.expected, state.version); state = { version: state.version + 1 }; return state;
      case 'data': return new Promise(resolve => pending.push({ action: body.request.action, signal, deliver: resolve }));
      case 'checkBatch': return { active: [true] };
      default: assert.fail('unexpected request ' + body.action);
    }
  } } as TeamsApi;
  const visualization: TeamVisualization = {
    title: 'Stock', reference: { kind: 'pageVersion', page: 'viz_1', version: 'a'.repeat(64) },
    bindings: [{ alias: 'stock', mode: 'live', reference: { kind: 'dataset', dataset: 'items' }, grant: 'grant_1' }],
  };
  const props = { api, scope: { teamId: 'team', conversationId: 'room', generation: 1 }, visualization, online: true, locale: 'en' };
  const card = () => createElement(VisualizationMessage, { ...props, visualization: structuredClone(visualization) });
  let tree!: ReturnType<typeof create>;
  context.after(async () => { await act(() => tree?.unmount()); port?.close(); });
  const render = async (expectedFrames: number) => {
    await act(() => { if (tree) tree.update(card()); else tree = create(card(), { createNodeMock }); });
    await act(async () => until(() => messages.filter(message => message.type === 'initialize').length >= expectedFrames, 'frame initialization'));
    assert.equal(frames.length, expectedFrames);
  };
  await render(1);
  const send = (action: string, subscription = 1) => {
    const message: SurfaceRequest = { type: 'request', action, subscription, alias: 'stock', id: 1, expected: 1, state: {} };
    return tree.root.findByType(VisualizationSurface).props.request(message) as Promise<unknown>;
  };
  return { props, calls, pending, send, render, messages, timers, visibility, port };
}

scenario('equivalent bindings preserve the frame and watches, real changes reauthorize before initialization', async context => {
  const { props, calls, pending, send, render, messages } = await mountCard(context);
  assert.deepEqual(await send('state'), { version: 2 });
  const watching = send('watch');
  pending[0].deliver(page(1));
  await watching;
  props.visualization.bindings[0].reference = { dataset: 'items', kind: 'dataset' };
  await render(1);
  assert.deepEqual(calls, ['open', 'readPart', 'state', 'data', 'data']);
  assert.equal(pending[1].signal.aborted, false);
  props.locale = 'ja';
  await render(2);
  assert.equal(pending[1].signal.aborted, true);
  props.visualization.bindings[0].grant = 'grant_2';
  await render(3);
  props.visualization.bindings[0].alias = 'orders';
  await render(4);
  assert.deepEqual(calls.slice(5), ['open', 'open', 'open']);
  const frames = messages.filter(message => message.type === 'initialize').map(message => message.value as { aliases: string[]; state: unknown });
  assert.deepEqual(frames.map(frame => frame.state), [{ version: 1 }, { version: 2 }, { version: 2 }, { version: 2 }]);
  assert.deepEqual(frames[3].aliases, ['orders']);
  props.scope.conversationId = 'other';
  await render(5);
  props.api = { ...props.api };
  await render(6);
  assert.deepEqual(calls.slice(8), ['open', 'readPart', 'open', 'readPart']);
});

scenario('concurrent watches share readiness and return the latest page, ignoring cancelled first reads', async context => {
  const { send, pending } = await mountCard(context);
  const first = send('watch'), duplicate = send('watch');
  assert.deepEqual(pending.map(request => request.action), ['read']);
  pending[0].deliver(page(1));
  assert.deepEqual(await Promise.all([first, duplicate]), [page(1).data, page(1).data]);
  pending[1].deliver(page(2));
  await until(() => pending.length === 3, 'second poll');
  assert.deepEqual(await send('watch'), page(2).data);
  assert.equal(pending.length, 3);
  const stale = send('watch', 2);
  assert.ok(pending[2].signal.aborted);
  await send('unwatch', 2);
  assert.ok(pending[3].signal.aborted);
  const latest = send('watch', 3);
  pending[3].deliver(page(3));
  await assert.rejects(stale, /DATA_CANCELLED/);
  pending[4].deliver(page(4));
  assert.deepEqual(await latest, page(4).data);
  assert.deepEqual(await send('watch', 3), page(4).data);
});

scenario('a hidden tab defers the first-frame deadline, relays visibility and pauses polling without reloading', async context => {
  const { send, pending, messages, timers, visibility, port, calls } = await mountCard(context, true);
  await until(() => messages.length === 2, 'initial hidden state');
  assert.deepEqual(messages[1], { type: 'visibility', value: { hidden: true } });
  assert.equal(timers.size, 0);
  const first = send('watch');
  assert.equal(pending.length, 0);
  visibility(false);
  assert.equal(timers.size, 1);
  assert.equal(pending[0].action, 'read');
  pending[0].deliver(page(1));
  await first;
  assert.equal(pending[1].action, 'changes');
  visibility(true);
  assert.equal(timers.size, 0);
  assert.ok(pending[1].signal.aborted);
  visibility(false);
  assert.equal(pending[2].action, 'changes');
  await act(async () => { port.postMessage({ type: 'rendered' }); await until(() => timers.size === 0, 'first frame'); });
  await until(() => messages.length === 5, 'visibility updates');
  assert.deepEqual(messages.slice(2), [false, true, false].map(hidden => ({ type: 'visibility', value: { hidden } })));
  assert.equal(calls.filter(action => action === 'open').length, 1);
});

scenario('visibility pauses initial watch reads, preserves waiters and ignores stale replies', async context => {
  const { send, pending, visibility } = await mountCard(context);
  const first = send('watch');
  visibility(true);
  assert.ok(pending[0].signal.aborted);
  const duplicate = send('watch');
  assert.equal(pending.length, 1);
  visibility(false);
  visibility(false);
  assert.deepEqual(pending.map(entry => entry.action), ['read', 'read']);
  pending[0].deliver(page(1));
  pending[1].deliver(page(2));
  assert.deepEqual(await Promise.all([first, duplicate]), [page(2).data, page(2).data]);
  assert.deepEqual(pending.map(entry => entry.action), ['read', 'read', 'changes']);
  visibility(true);
  const cancelled = assert.rejects(send('watch', 2), /DATA_CANCELLED/);
  await send('unwatch', 2);
  await cancelled;
  visibility(false);
  assert.equal(pending.length, 3);
});

scenario('snapshot retries reuse the draft manifest, invalidate edits and verify uploaded bytes', async context => {
  withDom(context);
  const digest = context.mock.method(crypto.subtle, 'digest');
  const calls: string[] = [];
  let upload = false;
  const api = { async datasets({ request }: Record<string, unknown>) {
    const body = request as { action: string; stage?: string };
    if (body.action === 'audience') return { audience: {}, audienceDigest: 'digest' };
    calls.push(body.stage ?? body.action);
    if (body.stage === 'prepare') return upload ? { status: 'uploading', missing: [0], message: 'm', version: 'v' } : { status: 'building' };
    return { status: 'published' };
  } } as TeamsApi;
  const props = {
    api, scope: { teamId: 'team', conversationId: 'room', generation: 1 }, locale: 'en',
    source: { title: 'Stock', html: '<p>1</p>', assets: {} }, participantName: (id: string) => id,
    forward: { targets: [{ id: 'room', title: 'Room' }], close() {} },
  };
  let tree!: ReturnType<typeof create>;
  context.after(async () => { await act(() => tree?.unmount()); });
  await act(async () => { tree = create(createElement(VisualizationComposer, props), { createNodeMock: hostNode }); });
  const publish = async () => {
    const expected = calls.length + (upload ? 3 : 1);
    await act(async () => {
      tree.root.findByType('form').props.onSubmit({ preventDefault() {} });
      await until(() => calls.length === expected, 'publish draft');
    });
  };
  await publish();
  await publish();
  assert.equal(digest.mock.callCount(), 1);
  await act(() => tree.root.findByType('textarea').props.onChange({ target: { value: '<p>2</p>' } }));
  await publish();
  assert.equal(digest.mock.callCount(), 2);
  await act(() => tree.root.findByProps({ maxLength: 80 }).props.onChange({ target: { value: 'Orders' } }));
  await publish();
  assert.equal(digest.mock.callCount(), 3);
  props.source.assets = { 'data.js': { mime: 'text/javascript', data: 'eA==' } };
  await act(() => tree.update(createElement(VisualizationComposer, props)));
  await publish();
  assert.equal(digest.mock.callCount(), 4);
  upload = true;
  await publish();
  assert.equal(digest.mock.callCount(), 5);
  assert.deepEqual(calls.slice(-3), ['prepare', 'putPart', 'commit']);
});
