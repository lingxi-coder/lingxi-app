import assert from 'node:assert/strict';
import { createElement } from 'react';
import type { TeamsApi } from '../../../packages/teams/index';
import type { TeamConversation } from '../../../packages/teams/messages';
import { loadTeamsModule } from './support/loadTeamsModule';
import { classes, mount, scenario, textOf, withDom } from './support/workspacePage';

// The Datasets workspace on Dataset v2: the provider list, the records of the selected dataset, and creating one.
const { DatasetsWorkspace } = loadTeamsModule<typeof import('../../../packages/teams/DatasetsWorkspace')>('DatasetsWorkspace');
const { DatasetShareForm } = loadTeamsModule<typeof import('../../../packages/teams/DatasetConversation')>('DatasetConversation');

const still = { subscribe: () => () => {}, getSnapshot: () => 0 };
type Req = { protocol: number; dataset: string; operation?: string; command: Record<string, any> };

const schema = (title: string) => ({
  type: 'object', title, additionalProperties: false, required: ['qty'],
  properties: { qty: { type: 'integer', title: 'Quantity' }, note: { type: 'string' } },
});
const described = (dataset: string) => ({ reference: { kind: 'dataset', dataset }, schemaVersion: 2, schema: schema(dataset === 'orders' ? 'Orders' : 'Notes'),
  access: 'edit', canManage: true, canShare: true });
const row = (record: string, revision: number, value: Record<string, unknown>) => ({
  reference: { kind: 'record', dataset: 'orders', record, revision, schemaVersion: 2 }, value, partition: 'main', archived: false });

function fake() {
  const asked: Req[] = [];
  const api = {
    watchMessages: () => () => {},
    detail: async () => ({ members: [] }),
    datasets: async (request: Req) => {
      asked.push(request);
      const { action, after } = request.command;
      switch (action) {
        case 'discover': return { resources: ['orders', 'notes'].map(dataset => ({ reference: { kind: 'dataset', dataset }, via: null, access: 'edit', canShare: true })), cursor: null };
        case 'describe': return described(request.dataset);
        case 'list': return after ? { records: [row('r3', 1, { qty: 3 })], cursor: null }
          : { records: [row('r1', 1, { qty: 1, note: 'a' }), row('r2', 4, { qty: 2 })], cursor: 'page-2' };
        case 'latest': return row(request.command.record, request.command.record === 'r1' ? 1 : 4, request.command.record === 'r1' ? { qty: 1, note: 'a' } : { qty: 2 });
        case 'create': return { reference: { kind: 'dataset', dataset: request.dataset }, schemaVersion: 1 };
        default: return { reference: { kind: 'record' } };
      }
    },
  } as unknown as TeamsApi;
  return { api, asked, actions: () => asked.map(request => request.command.action) };
}
const workspace = (api: TeamsApi) => () => createElement(DatasetsWorkspace, { api, uid: 'u1', teams: [], locale: 'en' });
const forms = (page: Awaited<ReturnType<typeof mount>>, name: string) => page.find(node => node.type === 'form' && classes(node).includes(name));

scenario('continuing a Dataset share retains the Channel mode and admission confirmed by the sender', async context => {
  withDom(context);
  const submissions: Record<string, unknown>[] = [];
  const api = { datasets: async (body: Record<string, any>) => {
    if (body.command?.action === 'describe') return described('orders');
    if (body.command?.action === 'audience') return { audience: { u1: 1 }, audienceDigest: 'original' };
    assert.equal(body.action, 'share');
    submissions.push(body);
    return { status: 'building' };
  } } as unknown as TeamsApi;
  const resource = { reference: { kind: 'dataset' as const, dataset: 'orders' }, access: 'edit' as const, canShare: true };
  const destination = { team: 'team', conversation: 'channel' };
  let room: TeamConversation = { id: 'channel', kind: 'channel', title: 'Reports', participants: ['user:u1'],
    lastSeq: 0, lastChangeSeq: 0, lastReadSeq: 0, channelMemberGenerations: { 'user:u1': 1 } };
  let notify: () => void = () => {};
  const store = { getSnapshot: () => room, subscribe: (listener: () => void) => { notify = listener; return () => {}; } };
  const page = await mount(store, conversation => createElement(DatasetShareForm, {
    api, resource, destination, generation: 7, channel: { uid: 'u1', conversation }, locale: 'en', participantName: uid => uid, onPublished() {},
  }));
  await page.submit();
  assert.deepEqual([submissions[0]?.channelMode, submissions[0]?.channelGeneration], ['chat', 1]);
  room = { ...room, posting: { mode: 'posts', senders: 'all', selected: [], replies: 'all' }, channelMemberGenerations: { 'user:u1': 3 } };
  await page.during(notify);
  await page.submit();
  assert.deepEqual(submissions[1], submissions[0]);
  await page.unmount();
});

scenario('the workspace lists LingXi Cloud datasets by title and opens the first one', async context => {
  withDom(context);
  const { api, asked, actions } = fake();
  const page = await mount(still, workspace(api));
  assert.deepEqual(asked[0], { protocol: 5, dataset: '', command: { action: 'discover', scope: { kind: 'mine' }, limit: 25 } });
  assert.match(page.text(), /LingXi Cloud/u);
  const items = page.byClass('tw-dsw-item');
  assert.deepEqual(items.map(textOf), ['Orders', 'Notes']);
  assert.equal(items[0].props['aria-current'], 'page');
  assert.ok(actions().includes('list'), 'the records of the first dataset are listed');
  const list = asked.find(request => request.command.action === 'list')!;
  assert.deepEqual([list.dataset, list.command.limit], ['orders', 25]);
  // Field titles name the columns; the stored ID stays the key.
  assert.deepEqual(page.find(node => node.type === 'th' && node.props.scope === 'col').map(textOf).slice(0, 3), ['ID', 'Quantity', 'note']);
  assert.equal(asked.filter(request => request.dataset === 'orders' && request.command.action === 'describe').length, 1);
});

scenario('a failed dataset read offers one retry, then opens records when the metadata arrives', async context => {
  withDom(context);
  const { api: base, actions } = fake();
  let reads = 0;
  let finishRetry!: (result: ReturnType<typeof described>) => void;
  const api = { ...base, datasets: async (request: Req) => {
    if (request.command.action !== 'describe' || request.dataset !== 'orders') return base.datasets!(request);
    if (++reads === 1) throw new Error('DATA_UNAVAILABLE');
    return new Promise<ReturnType<typeof described>>(resolve => { finishRetry = resolve; });
  } } as unknown as TeamsApi;
  const page = await mount(still, workspace(api));
  assert.equal(reads, 1, 'the list does not independently open the selected dataset');
  assert.match(page.text(), /Could not open this dataset/u);
  assert.equal(page.find(node => node.props.role === 'tab').length, 0);
  assert.equal(page.has('Delete'), false);

  await page.click(page.button('Retry'));
  assert.match(page.text(), /Opening dataset/u);
  assert.equal(page.button('Retry').props['aria-disabled'], true);
  await page.click(page.button('Retry'));
  assert.equal(reads, 2, 'one metadata request stays in flight during retry');

  await page.during(() => finishRetry(described('orders')));
  assert.equal(page.has('Retry'), false);
  assert.equal(page.button('Records').props['aria-selected'], true);
  assert.equal(textOf(page.byClass('tw-dsw-item')[0]), 'Orders');
  assert.ok(actions().includes('list'));
});

scenario('a host without the dataset service shows no workspace', async context => {
  withDom(context);
  const page = await mount(still, workspace({} as TeamsApi));
  assert.equal(page.text(), '');
});

scenario('records page forward by cursor and an edit sends only the changed fields with the expected revision', async context => {
  withDom(context);
  const { api, asked } = fake();
  const page = await mount(still, workspace(api));
  await page.click(page.button('Next page'));
  const second = asked.filter(request => request.command.action === 'list').at(-1)!;
  assert.equal(second.command.after, 'page-2');
  assert.ok(page.has('Previous page'));
  await page.click(page.button('Previous page'));
  assert.equal(asked.filter(request => request.command.action === 'list').at(-1)!.command.after, undefined);

  await page.click(page.byLabel('Edit record r2')[0]);
  assert.equal(asked.filter(request => request.command.action === 'latest').at(-1)!.command.record, 'r2');
  const quantity = page.find(node => node.type === 'input' && node.props.value === '2')[0];
  await page.type(quantity, '5');
  await page.submit(forms(page, 'tw-form')[0]);
  const patch = asked.find(request => request.command.action === 'patch')!;
  assert.deepEqual(patch.command, { action: 'patch', record: 'r2', expectedRevision: 4, schemaVersion: 2, partition: 'main', changes: { qty: 5 } });
  assert.match(patch.operation ?? '', /^op_[0-9a-f]{32}$/u);
});

scenario('a failed next page preserves the current records and retries the same cursor', async context => {
  withDom(context);
  const { api: base } = fake();
  const cursors: string[] = [];
  const api = { ...base, datasets: async (request: Req) => {
    if (request.command.action === 'list' && request.command.after) {
      cursors.push(request.command.after);
      if (cursors.length === 1) throw new Error('DATA_UNAVAILABLE');
    }
    return base.datasets!(request);
  } } as unknown as TeamsApi;
  const page = await mount(still, workspace(api));
  await page.click(page.button('Next page'));
  assert.match(page.text(), /Could not load records/u);
  assert.equal(page.button('Previous page').props.disabled, true);
  assert.deepEqual(page.byClass('tw-dsw-id').map(textOf), ['r1', 'r2']);

  await page.click(page.button('Retry'));
  assert.deepEqual(cursors, ['page-2', 'page-2']);
  assert.deepEqual(page.byClass('tw-dsw-id').map(textOf), ['r3']);
  await page.click(page.button('Previous page'));
  assert.deepEqual(page.byClass('tw-dsw-id').map(textOf), ['r1', 'r2']);
});

scenario('a record is added with put at revision 0 and its schema version', async context => {
  withDom(context);
  const { api, asked } = fake();
  const page = await mount(still, workspace(api));
  await page.click(page.button('Add record'));
  const quantity = page.find(node => node.type === 'input' && node.props.value === '')[0];
  await page.type(quantity, '7');
  await page.submit(forms(page, 'tw-form')[0]);
  const put = asked.find(request => request.command.action === 'put')!;
  assert.deepEqual({ ...put.command, record: 'x' }, { action: 'put', record: 'x', expectedRevision: 0, schemaVersion: 2, partition: 'main', value: { qty: 7 } });
  assert.match(put.command.record, /^rec_[0-9a-f]{32}$/u);
});

scenario('a dataset is created from fields with a v2 schema and an operation ID', async context => {
  withDom(context);
  const { api, asked } = fake();
  const page = await mount(still, workspace(api));
  await page.click(page.oneByClass('personal-dataset-primary'));
  const form = forms(page, 'tw-dsw-create')[0];
  const [name] = page.find(node => node.type === 'input' && node.props.maxLength === 80 && node.props['aria-label'] === undefined);
  await page.type(name, 'Prices');
  await page.type(page.oneByLabel('Field name 1'), 'Unit price');
  await page.during(() => page.find(node => node.type === 'select' && node.props['aria-label'] === 'Type 1')[0].props.onChange({ currentTarget: { value: 'number' } }));
  await page.check(page.find(node => node.type === 'input' && node.props.type === 'checkbox')[0]);
  await page.submit(form);
  const create = asked.find(request => request.command.action === 'create')!;
  assert.deepEqual(create.command, { action: 'create', schema: {
    type: 'object', title: 'Prices', additionalProperties: false,
    properties: { Unit_price: { type: 'number', title: 'Unit price' } }, required: ['Unit_price'] } });
  assert.match(create.dataset, /^ds_[0-9a-f]{32}$/u);
  assert.match(create.operation ?? '', /^imp_[0-9a-f]{32}_c$/u);
});

scenario('the New dataset dialog fills the fields from the latest reply\'s schema, and offers it only when one parses', async context => {
  withDom(context);
  const { api, asked } = fake();
  const draft = JSON.stringify({ type: 'object', title: 'Tasks', required: ['title'],
    properties: { title: { type: 'string' }, done: { type: 'boolean' }, tags: { type: 'array', items: { type: 'string' } } } });
  const page = await mount(still, () => createElement(DatasetsWorkspace, { api, uid: 'u1', teams: [], locale: 'en', schemaDraft: draft }));
  await page.click(page.oneByClass('personal-dataset-primary'));
  await page.click(page.button('Use the schema from the latest reply'));
  await page.submit(forms(page, 'tw-dsw-create')[0]);
  const create = asked.find(request => request.command.action === 'create')!;
  assert.deepEqual(create.command, { action: 'create', schema: {
    type: 'object', title: 'Tasks', additionalProperties: false, required: ['title'],
    properties: { title: { type: 'string' }, done: { type: 'boolean' }, tags: { type: 'array', items: { type: 'string' } } } } });

  const plain = await mount(still, workspace(fake().api));
  await plain.click(plain.oneByClass('personal-dataset-primary'));
  assert.equal(plain.has('Use the schema from the latest reply'), false);
  const unusable = await mount(still, () => createElement(DatasetsWorkspace, { api: fake().api, uid: 'u1', teams: [], locale: 'en', schemaDraft: '{"type":"object","properties":{}}' }));
  await unusable.click(unusable.oneByClass('personal-dataset-primary'));
  assert.equal(unusable.has('Use the schema from the latest reply'), false);
});

scenario('a breaking structure change is previewed over every page, begun with the plan digest, then advanced to the end', async context => {
  withDom(context);
  const { api: base, asked } = fake();
  let advances = 0;
  const api = { ...base, datasets: async (request: Req) => {
    const { action, after } = request.command;
    if (action === 'previewMigration') {
      asked.push(request);
      return after ? { planDigest: 'a'.repeat(64), valid: 5, invalidRecords: [], next: null } : { planDigest: 'a'.repeat(64), valid: 12, invalidRecords: [], next: 'r12' };
    }
    if (action === 'beginMigration') { asked.push(request); return { migration: 'm1', state: 'building' }; }
    if (action === 'advanceMigration') { asked.push(request); return ++advances < 3 ? { state: 'building', records: advances * 12 } : { state: 'published', records: 29 }; }
    return base.datasets!(request);
  } } as unknown as TeamsApi;
  const page = await mount(still, workspace(api));
  await page.click(page.find(node => node.type === 'button' && node.props.role === 'tab' && textOf(node) === 'Structure')[0]);
  // Remove the optional `note` field: dropping a field rewrites the records.
  await page.click(page.byLabel('Remove field note')[0]);
  await page.click(page.button('Check records'));
  const previews = asked.filter(request => request.command.action === 'previewMigration');
  assert.equal(previews.length, 2, 'every page of the preview is read');
  assert.equal(previews[1]!.command.after, 'r12');
  assert.deepEqual(previews[0]!.command.mapping, { rename: {}, defaults: {}, drop: ['note'] });
  assert.match(page.text(), /17 records can be updated/u);
  await page.click(page.button('Update structure'));
  const begin = asked.find(request => request.command.action === 'beginMigration')!;
  assert.equal(begin.command.planDigest, 'a'.repeat(64));
  assert.equal(begin.command.expectedVersion, 2);
  assert.match(begin.operation ?? '', /^mig_aaaaaaaaaaaaaaaaaaaaaaaa_[0-9a-f]{12}$/u);
  assert.equal(advances, 3);
  assert.deepEqual(asked.filter(request => request.command.action === 'advanceMigration').map(request => request.command.migration), ['m1', 'm1', 'm1']);
  assert.match(page.text(), /Structure updated\. 29 records rewritten/u);
});

scenario('a compatible change, a new optional field, is applied as a schema version without a migration', async context => {
  withDom(context);
  const { api, asked } = fake();
  const page = await mount(still, workspace(api));
  await page.click(page.find(node => node.type === 'button' && node.props.role === 'tab' && textOf(node) === 'Structure')[0]);
  await page.click(page.button('Add field'));
  await page.type(page.oneByLabel('Field name 3'), 'Due date');
  await page.click(page.button('Apply'));
  const change = asked.find(request => request.command.action === 'schema')!;
  assert.equal(change.command.expectedVersion, 2);
  assert.deepEqual(Object.keys(change.command.schema.properties).sort(), ['Due_date', 'note', 'qty']);
  assert.deepEqual(change.command.schema.required, ['qty']);
  assert.equal(asked.some(request => request.command.action === 'previewMigration'), false);
});

scenario('a CSV file is inferred, then created and imported row by row with idempotent operation IDs', async context => {
  withDom(context);
  const { api, asked } = fake();
  const page = await mount(still, workspace(api));
  await page.click(page.oneByClass('personal-dataset-primary'));
  await page.during(() => page.find(node => node.type === 'input' && node.props.name === 'source' && node.props.value === 'csv')[0].props.onChange({}));
  const csv = 'Item,Qty,Paid\r\n"Tea, green",3,true\r\nCoffee,12,false\r\n';
  const file = { name: 'sales.csv', size: csv.length, text: async () => csv };
  await page.during(() => page.find(node => node.type === 'input' && node.props.type === 'file')[0].props.onChange({ currentTarget: { files: [file] } }));
  assert.match(page.text(), /2 rows will be imported/u);
  await page.submit(forms(page, 'tw-dsw-create')[0]);
  const create = asked.find(request => request.command.action === 'create')!;
  assert.deepEqual(create.command.schema, { type: 'object', title: 'sales', additionalProperties: false,
    properties: { Item: { type: 'string' }, Qty: { type: 'integer' }, Paid: { type: 'boolean' } }, required: ['Item', 'Qty', 'Paid'] });
  const puts = asked.filter(request => request.command.action === 'put');
  assert.equal(puts.length, 2);
  assert.deepEqual(puts.map(request => request.command.value), [{ Item: 'Tea, green', Qty: 3, Paid: true }, { Item: 'Coffee', Qty: 12, Paid: false }]);
  assert.deepEqual(puts.map(request => request.command.record), ['row-000001', 'row-000002']);
  assert.deepEqual(puts.map(request => request.dataset), [create.dataset, create.dataset]);
  const token = /^imp_([0-9a-f]{32})_c$/u.exec(create.operation ?? '')![1];
  assert.deepEqual(puts.map(request => request.operation), [`imp_${token}_1`, `imp_${token}_2`]);
  assert.ok(puts.every(request => request.command.expectedRevision === 0 && request.command.schemaVersion === 1));
});

async function csvForm(api: TeamsApi, size: number) {
  const page = await mount(still, workspace(api));
  await page.click(page.oneByClass('personal-dataset-primary'));
  await page.during(() => page.find(node => node.type === 'input' && node.props.name === 'source' && node.props.value === 'csv')[0].props.onChange({}));
  const choose = async (count: number) => {
    const csv = 'Qty,Item\n' + Array.from({ length: count }, (_, index) => (index + 1) + ',Tea\n').join('');
    const file = { name: 'items.csv', size: csv.length, text: async () => csv };
    await page.during(() => page.find(node => node.type === 'input' && node.props.type === 'file')[0].props.onChange({ currentTarget: { files: [file] } }));
  };
  await choose(size);
  return { page, choose, submit: () => page.submit(forms(page, 'tw-dsw-create')[0]) };
}

scenario('CSV retry waits for concurrent confirmations and only sends unconfirmed original row IDs', async context => {
  withDom(context);
  const { api: base, actions } = fake();
  const puts: Req[] = [];
  const confirmed = new Set<number>();
  let release!: () => void;
  let attempt = 1;
  const api = { ...base, datasets: async (request: Req) => {
    if (request.command.action !== 'put') return base.datasets!(request);
    puts.push(request);
    const position = request.command.value.Qty;
    if (attempt === 1 && position === 2) await new Promise<void>(resolve => { release = resolve; });
    if ((attempt === 1 && position === 1) || (attempt === 2 && position === 100)) throw new Error('DATA_UNAVAILABLE');
    confirmed.add(position);
    return {};
  } } as unknown as TeamsApi;
  const { page, submit } = await csvForm(api, 100);
  await submit();
  assert.equal(page.has('Retry'), false, 'an in-flight row still holds the form lock');
  await page.during(release);
  assert.ok(confirmed.has(2) && confirmed.has(3));
  assert.equal(page.find(node => node.type === 'progress')[0].props.value, confirmed.size);
  const original = new Set(confirmed);
  const first = puts.length;
  attempt++;
  await submit();
  assert.ok(puts.slice(first).every(request => !original.has(request.command.value.Qty)));
  assert.deepEqual(puts[first], puts[0], 'the failed first row uses the same operation on retry');
  assert.equal(page.find(node => node.type === 'progress')[0].props.value, 99);
  assert.equal(puts.length, 101);
  attempt++;
  await submit();
  assert.equal(puts.length, 102);
  assert.deepEqual(puts[101], puts[100], 'the tail failure retries only the last row');
  assert.equal(actions().filter(action => action === 'create').length, 1);
  assert.equal(confirmed.size, 100);
  await page.unmount();
});

scenario('changing the CSV or a field discards the previous attempt and progress', async context => {
  withDom(context);
  const { api: base } = fake();
  const puts: Req[] = [];
  const api = { ...base, datasets: async (request: Req) => {
    if (request.command.action !== 'put') return base.datasets!(request);
    puts.push(request);
    if (request.command.record === 'row-000003') throw new Error('DATA_UNAVAILABLE');
    return {};
  } } as unknown as TeamsApi;
  const { page, choose, submit } = await csvForm(api, 3);
  await submit();
  await page.type(page.oneByLabel('Field name 1'), 'Count');
  assert.equal(page.find(node => node.type === 'progress').length, 0);
  await submit();
  await choose(2);
  assert.equal(page.find(node => node.type === 'progress').length, 0);
  await submit();
  const firstRows = puts.filter(request => request.command.record === 'row-000001');
  assert.equal(new Set(firstRows.map(request => request.dataset)).size, 3);
  assert.equal(new Set(firstRows.map(request => request.operation)).size, 3);
  assert.equal(puts.length, 8);
  await page.unmount();
});

scenario('workspace offers eligible channels and directs Bot shares only to supported destinations', async () => {
  const { eligibleDestination } = loadTeamsModule<typeof import('../../../packages/teams/DatasetDestination')>('DatasetDestination');
  const channel: TeamConversation = { id: 'updates', kind: 'channel', title: 'Updates', participants: ['user:u1'],
    lastReadSeq: 0, lastSeq: 1, lastChangeSeq: 1, channelMemberGenerations: { 'user:u1': 3 } };
  assert.equal(eligibleDestination(channel, 'u1', false), true);
  assert.equal(eligibleDestination({ ...channel, channelMemberGenerations: {} }, 'u1', true), false);
  const dm: TeamConversation = { ...channel, kind: 'bot_dm', participants: ['user:u1', 'shared_bot:bot1'] };
  assert.equal(eligibleDestination(dm, 'u1', true), true);
  assert.equal(eligibleDestination(dm, 'u1', false), false);
});

function migrationStorage() {
  const storage = new Map<string, string>();
  Object.defineProperty(window, 'localStorage', { value: {
    getItem: (key: string) => storage.get(key), setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  } });
  return storage;
}

async function startMigration(api: TeamsApi) {
  const page = await mount(still, workspace(api));
  const tab = (title: string) => page.find(node => node.type === 'button' && node.props.role === 'tab' && textOf(node) === title)[0];
  await page.click(tab('Structure'));
  await page.click(page.byLabel('Remove field note')[0]);
  await page.click(page.button('Check records'));
  await page.click(page.button('Update structure'));
  return { page, tab };
}

scenario('a rejected migration start clears the stale preview and refreshes the editable schema', async context => {
  withDom(context);
  const storage = migrationStorage();
  const { api: base } = fake();
  let starts = 0;
  const api = { ...base, datasets: async (request: Req) => {
    switch (request.command.action) {
      case 'describe': if (starts) return { ...described('orders'), schema: schema('Updated orders'), schemaVersion: 3 }; break;
      case 'previewMigration': return { planDigest: 'b'.repeat(64), valid: 10, invalidRecords: [], next: null };
      case 'beginMigration': starts++; throw new Error('DATA_CONFLICT');
    }
    return base.datasets!(request);
  } } as unknown as TeamsApi;
  const { page, tab } = await startMigration(api);
  assert.equal(storage.size, 0);
  assert.equal(page.has('Continue'), false);
  assert.equal(page.has('Update structure'), false);
  assert.equal(page.oneByLabel('Field name 2').props.disabled, false);
  assert.equal(page.find(node => node.type === 'input' && node.props.value === 'Updated orders').length, 1);
  await page.click(tab('Records'));
  await page.click(tab('Structure'));
  assert.equal(page.has('Continue'), false);
  assert.equal(starts, 1);
  await page.unmount();
});

for (const outcome of ['lost reply', 'unavailable', 'conflict on recovery'] as const) {
  scenario('a migration with an unknown start result recovers the same operation after ' + outcome, async context => {
    withDom(context);
    const storage = migrationStorage();
    const { api: base } = fake();
    const starts: Req[] = [], cancelled: string[] = [];
    const jobs = new Set<string>();
    const api = { ...base, datasets: async (request: Req) => {
      switch (request.command.action) {
        case 'previewMigration': return { planDigest: 'b'.repeat(64), valid: 10, invalidRecords: [], next: null };
        case 'beginMigration':
          starts.push(request);
          if (outcome === 'lost reply') jobs.add(request.operation!);
          if (starts.length === 1) throw new Error('DATA_UNAVAILABLE');
          if (outcome === 'conflict on recovery') throw new Error('DATA_CONFLICT');
          jobs.add(request.operation!);
          return { migration: 'known', state: 'building' };
        case 'cancelMigration': cancelled.push(request.command.migration); return { state: 'cancelled' };
        default: return base.datasets!(request);
      }
    } } as unknown as TeamsApi;
    const { page, tab } = await startMigration(api);
    assert.equal(storage.size, 1);
    await page.click(tab('Records'));
    await page.click(tab('Structure'));
    await page.click(page.button('Cancel'));
    assert.equal(starts.length, 2);
    assert.deepEqual(starts[1], starts[0]);
    assert.equal(jobs.size, outcome === 'conflict on recovery' ? 0 : 1);
    assert.deepEqual(cancelled, outcome === 'conflict on recovery' ? [] : ['known']);
    assert.equal(storage.size, 0);
    assert.equal(page.oneByLabel('Field name 1').props.disabled, false);
    await page.unmount();
  });
}

scenario('a late rejection cannot clear another window’s newer migration', async context => {
  withDom(context);
  const storage = migrationStorage();
  const { api: base } = fake();
  let rejectStart!: (error: Error) => void;
  const api = { ...base, datasets: async (request: Req) => {
    switch (request.command.action) {
      case 'previewMigration': return { planDigest: 'b'.repeat(64), valid: 10, invalidRecords: [], next: null };
      case 'beginMigration': return new Promise((_, reject) => { rejectStart = reject; });
      default: return base.datasets!(request);
    }
  } } as unknown as TeamsApi;
  const { page } = await startMigration(api);
  const [key, before] = [...storage.entries()][0]!;
  const newer = JSON.stringify({ ...JSON.parse(before), operation: 'newer', migration: 'running' });
  storage.set(key, newer);
  await page.during(() => rejectStart(new Error('DATA_CONFLICT')));
  assert.equal(storage.get(key), newer);
  assert.equal(page.has('Continue'), true);
  await page.unmount();
});

scenario('a conflict during advance keeps the active migration available for cancellation', async context => {
  withDom(context);
  const storage = migrationStorage();
  const { api: base } = fake();
  let starts = 0;
  const cancelled: string[] = [];
  const api = { ...base, datasets: async (request: Req) => {
    switch (request.command.action) {
      case 'previewMigration': return { planDigest: 'b'.repeat(64), valid: 10, invalidRecords: [], next: null };
      case 'beginMigration': starts++; return { migration: 'existing', state: 'building' };
      case 'advanceMigration': throw new Error('DATA_CONFLICT');
      case 'cancelMigration': cancelled.push(request.command.migration); return { state: 'cancelled' };
      default: return base.datasets!(request);
    }
  } } as unknown as TeamsApi;
  const { page } = await startMigration(api);
  assert.equal(storage.size, 1);
  await page.click(page.button('Continue'));
  assert.equal(storage.size, 1);
  await page.click(page.button('Cancel'));
  assert.equal(starts, 1);
  assert.deepEqual(cancelled, ['existing']);
  assert.equal(storage.size, 0);
  await page.unmount();
});

scenario('leaving during a migration keeps its ID for direct server cancellation', async context => {
  withDom(context);
  const storage = migrationStorage();
  const { api: base } = fake();
  const operations: (string | undefined)[] = [];
  const cancelled: string[] = [];
  let release!: (reply: unknown) => void;
  const api = { ...base, datasets: async (request: Req) => {
    switch (request.command.action) {
      case 'previewMigration': return { planDigest: 'b'.repeat(64), valid: 10, invalidRecords: [], next: null };
      case 'beginMigration': operations.push(request.operation); return { migration: 'm', state: 'building' };
      case 'advanceMigration': return new Promise(resolve => { release = resolve; });
      case 'cancelMigration': cancelled.push(request.command.migration); return { state: 'cancelled' };
      default: return base.datasets!(request);
    }
  } } as unknown as TeamsApi;
  const { page, tab } = await startMigration(api);
  await page.click(tab('Records'));
  await page.during(() => release({ state: 'building' }));
  assert.equal(storage.size, 1);
  await page.click(tab('Structure'));
  assert.equal(page.has('Continue'), true);
  await page.click(page.button('Cancel'));
  assert.equal(operations.length, 1);
  assert.deepEqual(cancelled, ['m']);
  assert.equal(storage.size, 0);
});

scenario('workspace submits exactly one share to each selected channel, group or Bot', async context => {
  withDom(context);
  const { api: base } = fake();
  const submissions: Record<string, unknown>[] = [];
  const channel = { kind: 'channel', participants: ['user:u1'], channelMemberGenerations: { 'user:u1': 4 } };
  const conversations = [
    { ...channel, id: 'chat', title: 'Chat' },
    { ...channel, id: 'posts', title: 'Posts', posting: { mode: 'posts', senders: 'all', selected: [], replies: 'all' } },
    { id: 'group', title: 'Group', kind: 'group', participants: ['user:u1', 'user:u2'] },
    { id: 'bot', title: 'Bot', kind: 'bot_dm', participants: ['user:u1', 'shared_bot:reporter'] },
  ];
  const api = { ...base,
    watchMessages(scope: object, _id: string, next: (value: unknown) => void) {
      next({ ...scope, uid: 'u1', kind: 'directory', fromCache: false, conversations });
      return () => {};
    },
    datasets: async (body: Req & { action?: string }) => {
      if (body.action === 'share') { submissions.push(body); return { status: 'published' }; }
      if (body.command.action === 'audience') return { audience: { u1: 1 }, audienceDigest: 'digest' };
      return base.datasets!(body);
    },
  } as unknown as TeamsApi;
  const page = await mount(still, () => createElement(DatasetsWorkspace, { api, uid: 'u1', locale: 'en',
    teams: [{ id: 'team1', name: 'Sales', memberCount: 2, role: 'owner', generation: 7 }] }));
  await page.click(page.find(node => node.type === 'button' && node.props.role === 'tab' && textOf(node) === 'Share')[0]);
  const choose = (label: string, value: string) => page.during(() => page.find(node => node.type === 'select'
    && textOf(node.parent).startsWith(label))[0].props.onChange({ currentTarget: { value } }));
  await choose('Team', 'team1');
  for (const { id } of conversations) {
    await choose('Conversation', id);
    await page.submit();
  }
  assert.deepEqual(submissions.map(row => [row.destination, row.generation, row.channelGeneration, row.channelMode, row.sharedBot]), [
    [{ team: 'team1', conversation: 'chat' }, 7, 4, 'chat', undefined],
    [{ team: 'team1', conversation: 'posts' }, 7, 4, 'posts', undefined],
    [{ team: 'team1', conversation: 'group' }, 7, undefined, undefined, undefined],
    [{ team: 'team1', conversation: 'bot' }, 7, undefined, undefined, 'reporter'],
  ]);
});
