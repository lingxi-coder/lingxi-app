import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { createElement, type ReactElement } from 'react';
import type { TeamsApi } from '../../../packages/teams';
import type { SurfaceRequest, SurfaceValue } from '../../../packages/teams/VisualizationSurface';
import type { TeamVisualization } from '../../../packages/teams/visualization';
import { prepareVisualizationPackage } from '../../../packages/teams/visualization-transfer';
import { until } from './support/fakeTeams';
import { loadTeamsModule } from './support/loadTeamsModule';
import { hostNode, reactTestRenderer, scenario, withDom, textOf } from './support/workspacePage';

const { VisualizationMessage } = loadTeamsModule<typeof import('../../../packages/teams/VisualizationMessage')>('VisualizationMessage');
const { VisualizationComposer } = loadTeamsModule<typeof import('../../../packages/teams/VisualizationComposer')>('VisualizationComposer');
const { VisualizationSurface } = loadTeamsModule<typeof import('../../../packages/teams/VisualizationSurface')>('VisualizationSurface');
const { create, act } = reactTestRenderer();
const guest = (revision: number) => ({ revision, access: 'live', canInsert: false });
const page = (revision: number) => ({ changed: true, schemaVersion: 1, access: 'live', cursors: [String(revision)], data: { revision } });

async function mountCard(context: TestContext, hidden = false, mode: 'edit' | 'live' = 'live') {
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
  const pending: { action: string; signal: AbortSignal; operation?: string; request: unknown; deliver(value: unknown): void; fail(error: Error): void }[] = [];
  let state = { version: 1 };
  const api = { async datasets({ request }: Record<string, unknown>, signal: AbortSignal) {
    const body = request as { action: string; request: { action: string }; expected: number; operation?: string };
    calls.push(body.action);
    switch (body.action) {
      case 'open': return { package: transfer.package, state };
      case 'readPart': return { data: Buffer.from(await transfer.readPart(0)).toString('base64') };
      case 'state': assert.equal(body.expected, state.version); state = { version: state.version + 1 }; return state;
      case 'data': return new Promise((resolve, reject) => pending.push({ action: body.request.action, signal, deliver: resolve, fail: reject, request: body.request, operation: body.operation }));
      case 'checkBatch': return { active: [true] };
      default: assert.fail('unexpected request ' + body.action);
    }
  } } as TeamsApi;
  const visualization: TeamVisualization = {
    title: 'Stock', reference: { kind: 'pageVersion', page: 'viz_1', version: 'a'.repeat(64) },
    bindings: [{ alias: 'stock', mode, reference: { kind: 'dataset', dataset: 'items' }, grant: 'grant_1' }],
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
  const send = (action: string, subscription = 1, changes?: unknown) => {
    const message: SurfaceRequest = { type: 'request', action, subscription, changes, alias: 'stock', id: 1, expected: 1, state: {} };
    return tree.root.findByType(VisualizationSurface).props.request(message) as Promise<unknown>;
  };
  const click = (name: string, trusted = true) => tree.root.find((node: any) => node.type === 'button' && textOf(node) === name).props.onClick({ isTrusted: trusted });
  return { props, calls, pending, send, render, messages, timers, visibility, port, tree, click };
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
  assert.deepEqual(await Promise.all([first, duplicate]), [guest(1), guest(1)]);
  pending[1].deliver(page(2));
  await until(() => pending.length === 3, 'second poll');
  assert.deepEqual(await send('watch'), guest(2));
  assert.equal(pending.length, 3);
  const stale = send('watch', 2);
  assert.ok(pending[2].signal.aborted);
  await send('unwatch', 2);
  assert.ok(pending[3].signal.aborted);
  const latest = send('watch', 3);
  pending[3].deliver(page(3));
  await assert.rejects(stale, /DATA_CANCELLED/);
  pending[4].deliver(page(4));
  assert.deepEqual(await latest, guest(4));
  assert.deepEqual(await send('watch', 3), guest(4));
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
  assert.deepEqual(await Promise.all([first, duplicate]), [guest(2), guest(2)]);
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

const editable = (revision: number, amount: number) => ({ access: 'edit', canInsert: true, schemaVersion: 3, partitions: ['personal'],
  data: { records: [{ reference: { record: 'lunch', revision, schemaVersion: 3 }, value: { amount }, partition: 'personal', archived: false }] } });

scenario('inserts are host-owned, never automatic or duplicated, and an ambiguous response retains the exact operation', async context => {
  const { pending, send, click, tree } = await mountCard(context, false, 'edit');
  const draft = { changes: { amount: 18 }, schemaVersion: 42, operation: 'guest-operation' };
  const result = send('insert', 1, draft);
  draft.changes.amount = 300;
  await act(async () => pending[0].deliver(editable(1, 32)));
  assert.equal(tree.root.findAllByType('dialog').length, 0);
  assert.match(textOf(tree.root), /18/u);
  assert.equal(pending.length, 1);
  await assert.rejects(send('patch', 1, { record: 'lunch', changes: { amount: 35 }, expectedRevision: 1 }), /DATA_BUSY/u);
  await act(() => click('Save', false));
  assert.equal(pending.length, 1);
  await act(() => { click('Save'); click('Save'); });
  assert.equal(pending.length, 2);
  assert.deepEqual(pending[1].request, { action: 'insert', value: { amount: 18 }, partition: 'personal', schemaVersion: 3 });
  assert.notEqual(pending[1].operation, 'guest-operation');
  await act(async () => pending[1].fail(new Error('DATA_UNAVAILABLE')));
  assert.match(textOf(tree.root), /18/u);
  await act(() => click('Retry'));
  assert.equal(pending[2].operation, pending[1].operation);
  assert.deepEqual(pending[2].request, pending[1].request);
  await act(async () => pending[2].deliver({ revision: 1 }));
  assert.deepEqual(await result, { revision: 1 });
});

scenario('patch conflicts re-read the row and keep its draft until the next explicit Save', async context => {
  const { pending, send, click, tree } = await mountCard(context, false, 'edit');
  const result = send('patch', 1, { record: 'lunch', changes: { amount: 35 }, expectedRevision: 2 });
  await act(async () => pending[0].deliver(editable(2, 32)));
  await act(() => click('Save'));
  assert.deepEqual(pending[1].request, { action: 'patch', record: 'lunch', changes: { amount: 35 }, partition: 'personal', expectedRevision: 2, schemaVersion: 3 });
  await act(async () => pending[1].fail(new Error('DATA_CONFLICT')));
  assert.deepEqual(pending[2].request, { action: 'read', record: 'lunch' });
  await act(async () => pending[2].deliver(editable(3, 33)));
  assert.equal(pending.length, 3);
  assert.match(textOf(tree.root), /33 → 35/u);
  await act(() => click('Save'));
  assert.notEqual(pending[3].operation, pending[1].operation);
  assert.equal((pending[3].request as { expectedRevision: number }).expectedRevision, 3);
  await act(async () => pending[3].deliver({ revision: 4 }));
  assert.deepEqual(await result, { revision: 4 });
});

scenario('read-only bindings, disabled local actions and cancelled drafts cannot submit', async context => {
  const { pending, send, click, tree } = await mountCard(context, false, 'edit');
  for (const changes of [{ access: 'live' }, { access: 'live', requiresLocalApp: true }]) {
    const denied = assert.rejects(send('insert', 1, { changes: { amount: 18 } }), /DATA_READ_ONLY/u);
    await act(async () => { pending.at(-1)!.deliver({ ...editable(1, 32), ...changes }); await denied; });
  }
  assert.match(textOf(tree.root), /local app/u);
  const cancelled = assert.rejects(send('patch', 1, { record: 'lunch', changes: { amount: 35 }, expectedRevision: 1 }), /DATA_CANCELLED/u);
  await act(async () => pending.at(-1)!.deliver(editable(1, 32)));
  await act(() => click('Cancel'));
  await cancelled;
  assert.deepEqual(pending.map(p => p.action), ['read', 'read', 'read']);
});

scenario('revoking the exact grant immediately clears its visible frame and rejects an open draft without writing', async context => {
  const { invalidateVisualizationGrant } = loadTeamsModule<typeof import('../../../packages/teams/visualization')>('visualization');
  const { pending, send, tree, props } = await mountCard(context, false, 'edit');
  const cancelled = assert.rejects(send('insert', 1, { changes: { amount: 18 } }), /DATA_CANCELLED/u);
  await act(async () => pending[0].deliver(editable(1, 32)));
  await act(() => invalidateVisualizationGrant(props.api, props.scope, 'other'));
  assert.equal(tree.root.findAllByType('iframe').length, 1);
  await act(() => invalidateVisualizationGrant(props.api, props.scope, 'grant_1'));
  await cancelled;
  assert.equal(tree.root.findAllByType('iframe').length, 0);
  assert.doesNotMatch(textOf(tree.root), /18/u);
  assert.deepEqual(pending.map(request => request.action), ['read']);
});

const formFields = [
  { id: 'amount', label: 'Amount', type: 'number' },
  { id: 'item', label: 'Item', type: 'string' },
  { id: 'quantity', label: 'Quantity', type: 'integer' },
  { id: 'paid', label: 'Paid', type: 'boolean' },
];
function editableForm(revision = 1, amount = 32, item = 'Lunch') {
  const page = editable(revision, amount);
  return { ...page, formFields, partitions: ['default'], data: { records: [{ ...page.data.records[0], partition: 'default',
    value: { item, amount, quantity: 1, paid: true } }] } };
}

scenario('host form opens directly with empty required fields, validates scalar types, and only a trusted Save can insert', async context => {
  const { pending, send, click, tree } = await mountCard(context, false, 'edit');
  const result = send('form', 1, { partition: 'default' });
  assert.deepEqual(pending[0].request, { action: 'read' });
  await act(async () => pending[0].deliver(editableForm()));
  assert.equal(tree.root.findAllByType('dialog').length, 0);
  assert.doesNotMatch(textOf(tree.root), /Review/u);
  const fields = () => [...tree.root.findAllByType('input'), ...tree.root.findAllByType('select')];
  const save = () => tree.root.find((node: any) => node.type === 'button' && textOf(node) === 'Save');
  assert.deepEqual(fields().map(field => field.props.value), ['', '', '', '']);
  assert.ok(fields().every(field => field.props.required));
  const set = async (index: number, value: string) => act(() => fields()[index].props.onChange({ currentTarget: { value } }));
  await set(0, '18.5');
  await set(1, 'Coffee');
  await set(2, '1.2');
  await set(3, 'false');
  assert.equal(save().props.disabled, true);
  await act(() => click('Save'));
  assert.equal(pending.length, 1);
  await set(2, '2');
  assert.equal(save().props.disabled, false);
  await act(() => click('Save', false));
  assert.equal(pending.length, 1);
  await act(() => { click('Save'); click('Save'); });
  assert.equal(pending.length, 2);
  assert.deepEqual(pending[1].request, { action: 'insert', schemaVersion: 3, partition: 'default',
    value: { amount: 18.5, item: 'Coffee', quantity: 2, paid: false } });
  await act(async () => pending[1].fail(new Error('DATA_UNAVAILABLE')));
  assert.ok(fields().every(field => field.props.disabled));
  assert.equal(fields()[1].props.value, 'Coffee');
  await act(() => click('Retry'));
  assert.deepEqual(pending[2].request, pending[1].request);
  assert.equal(pending[2].operation, pending[1].operation);
  await act(async () => pending[2].deliver({ revision: 1 }));
  assert.deepEqual(await result, { revision: 1 });
});

scenario('host form preserves touched fields through a conflict and follows latest untouched fields, then patches only changes', async context => {
  const { pending, send, click, tree } = await mountCard(context, false, 'edit');
  const result = send('form', 1, { record: 'lunch', expectedRevision: 1 });
  assert.deepEqual(pending[0].request, { action: 'read', record: 'lunch' });
  await act(async () => pending[0].deliver(editableForm()));
  const inputs = () => tree.root.findAllByType('input');
  assert.equal(inputs()[0].props.value, '32');
  assert.equal(inputs()[1].props.value, 'Lunch');
  await act(() => click('Save'));
  assert.equal(pending.length, 1);
  await act(() => inputs()[0].props.onChange({ currentTarget: { value: '35' } }));
  await act(() => click('Save'));
  assert.deepEqual(pending[1].request, { action: 'patch', schemaVersion: 3, record: 'lunch', partition: 'default',
    expectedRevision: 1, changes: { amount: 35 } });
  await act(async () => pending[1].fail(new Error('DATA_CONFLICT')));
  await act(async () => pending[2].deliver(editableForm(2, 33, 'Dinner')));
  assert.equal(inputs()[0].props.value, '35');
  assert.equal(inputs()[1].props.value, 'Dinner');
  assert.match(textOf(tree.root), /Current value · 33/u);
  assert.equal(pending.length, 3);
  await act(() => inputs()[0].props.onChange({ currentTarget: { value: '36' } }));
  await act(() => click('Save'));
  assert.deepEqual(pending[3].request, { action: 'patch', schemaVersion: 3, record: 'lunch', partition: 'default',
    expectedRevision: 2, changes: { amount: 36 } });
  assert.notEqual(pending[1].operation, pending[3].operation);
  await act(async () => pending[3].deliver({ revision: 3 }));
  assert.deepEqual(await result, { revision: 3 });
});

scenario('host forms reject injected data, untrusted schema, app-owned actions and missing metadata', async context => {
  const { pending, send, tree } = await mountCard(context, false, 'edit');
  for (const options of [{ partition: 'default', changes: { amount: 1 } }, { partition: 'other' }, { record: 'lunch' },
    { record: 'lunch', expectedRevision: 1, formFields }]) {
    await assert.rejects(send('form', 1, options), /INVALID_DATA_REQUEST/u);
  }
  assert.equal(pending.length, 0);
  for (const fields of [undefined, [], [...formFields, formFields[0]], [{ id: 'other', label: 'Other', type: 'array' }], Array(33).fill(formFields[0])]) {
    const denied = assert.rejects(send('form', 1, { partition: 'default' }), /DATA_READ_ONLY|INVALID_DATA_REQUEST/u);
    await act(async () => { pending.at(-1)!.deliver({ ...editableForm(), formFields: fields }); await denied; });
  }
  const app = assert.rejects(send('form', 1, { record: 'lunch', expectedRevision: 1 }), /DATA_READ_ONLY/u);
  await act(async () => { pending.at(-1)!.deliver({ ...editableForm(), requiresLocalApp: true }); await app; });
  assert.equal(tree.root.findAllByType('input').length, 0);
  assert.ok(pending.every(entry => entry.action === 'read'));
});

scenario('custom inserts require an explicit choice even when one of several partitions is default', async () => {
  const { parseDraft, prepareDraft, formTarget } =
    loadTeamsModule<typeof import('../../../packages/teams/visualization-draft')>('visualization-draft');
  const draft = parseDraft('insert', 'orders', 'db', { changes: { amount: 1 } });
  for (const partitions of [['east', 'west'], ['default', 'west']]) {
    const data = { ...editable(1, 12), access: 'edit' as const, partitions };
    assert.throws(() => prepareDraft(draft, data), /INVALID_DATA_REQUEST/u);
    assert.equal(prepareDraft({ ...draft, partition: 'west' }, data).request.partition, 'west');
    assert.throws(() => prepareDraft({ ...draft, partition: 'outside' }, data), /DATA_ACCESS_REQUIRED/u);
  }
  assert.throws(() => formTarget('records', 'db', { partition: 'east' }), /INVALID_DATA_REQUEST/u);
  assert.equal(formTarget('records', 'db', { partition: 'default' }).partition, 'default');
});
