import assert from 'node:assert/strict';
import { createElement } from 'react';
import type { CatalogTable, DataQuery, ProviderRow, QueryPage } from '../../../packages/teams/data-providers';
import { PROVIDER_FORMS } from '../../../packages/teams/data-providers';
import type { TeamsApi } from '../../../packages/teams/index';
import { loadTeamsModule } from './support/loadTeamsModule';
import { classes, mount, scenario, textOf, withDom } from './support/workspacePage';

// The Datasets workspace with Data providers: the provider groups, tables, a new live dataset, a live dataset's records and sharing, a report,
// and what a host without the Desktop provider host (Web) shows instead.
const { DatasetsWorkspace } = loadTeamsModule<typeof import('../../../packages/teams/DatasetsWorkspace')>('DatasetsWorkspace');

const still = { subscribe: () => () => {}, getSnapshot: () => 0 };
type Req = { protocol: number; dataset: string; operation?: string; via?: string; command: Record<string, any> } & Record<string, any>;

const capabilities = (keyset = true) => ({ catalog: true, query: { aggregate: true, or: true, startsWith: true, keyset }, snapshot: false, write: null });
const provider = (id: string, patch: Partial<ProviderRow> = {}): ProviderRow => ({
  provider: id, plane: 'desktop', kind: 'postgres', name: id === 'p1' ? 'Warehouse' : 'Laptop files', device: 'Mac A', version: 3, registered: true, enabled: true, online: true,
  capabilities: capabilities(), mine: true, secretSet: true, ...patch,
});
const orders: CatalogTable = {
  name: 'orders', kind: 'table', key: ['id'],
  columns: [
    { name: 'id', shape: { type: 'integer' }, nullable: false, native: 'int4' },
    { name: 'region', shape: { type: 'string' }, nullable: false, native: 'text' },
    { name: 'status', shape: { type: 'string' }, nullable: false, native: 'text' },
    { name: 'total', shape: { type: 'number' }, nullable: true, native: 'numeric' },
  ],
};
const schema = {
  type: 'object', title: 'Orders live', additionalProperties: false, required: ['id', 'region', 'status'],
  properties: { id: { type: 'integer' }, region: { type: 'string' }, status: { type: 'string' }, total: { type: 'number' } },
};
const live = (patch: Record<string, unknown> = {}) => ({
  reference: { kind: 'dataset', dataset: 'live1' }, schemaVersion: 1, schema, access: 'live', canManage: true, canShare: true, mode: 'live',
  backing: { kind: 'table', provider: 'p1', namespace: 'main', table: 'orders', key: ['id'], partition: 'region' },
  provider: { id: 'p1', name: 'Warehouse', plane: 'desktop', online: true }, ...patch,
});
const stored = { reference: { kind: 'dataset', dataset: 'notes' }, schemaVersion: 1, schema: { type: 'object', title: 'Notes', additionalProperties: false, properties: { note: { type: 'string' } } },
  access: 'edit', canManage: true, canShare: true };
const pages: Record<string, QueryPage> = {
  first: { rows: [{ id: 1, region: 'north', status: 'paid', total: 10.5 }, { id: 2, region: 'north', status: 'open', total: null }], truncated: true, after: [2] },
  second: { rows: [{ id: 3, region: 'south', status: 'paid', total: 7 }], truncated: false },
};

interface Options {
  desktop?: boolean;
  /** Replaces the answer of one provider call. */
  providers?: Partial<Record<string, (input: any) => unknown>>;
  datasets?: (request: Req) => unknown;
  rows?: ProviderRow[];
}

function fake(options: Options = {}) {
  const asked: Req[] = [];
  const called: { name: string; input: unknown }[] = [];
  const answer = (name: string, input: unknown, fallback: () => unknown) => {
    called.push({ name, input });
    const own = options.providers?.[name];
    return Promise.resolve().then(() => own ? own(input) : fallback());
  };
  const rows = options.rows ?? [provider('p1'), provider('p2', { mine: false, kind: 'files' })];
  const added: ProviderRow[] = [];
  const conversations = [{ id: 'room1', kind: 'dm', title: 'Sales room', participants: ['user:u1', 'user:u2'] }];
  const api = {
    watchMessages: (_scope: unknown, _id: string, next: (snapshot: unknown) => void) => { next({ kind: 'directory', fromCache: false, conversations }); return () => {}; },
    detail: async () => ({ members: [{ uid: 'u1', displayName: 'Me' }, { uid: 'u2', displayName: 'Dana' }] }),
    datasets: async (request: Req) => {
      asked.push(request);
      const custom = options.datasets?.(request);
      if (custom !== undefined) return custom;
      switch (request.command.action) {
        case 'discover': return { cursor: null, resources: [
          { reference: { kind: 'dataset', dataset: 'notes' }, via: null, access: 'edit', canShare: true, mode: 'stored' },
          { reference: { kind: 'dataset', dataset: 'live1' }, via: null, access: 'live', canShare: true, mode: 'live', provider: { id: 'p1', name: 'Warehouse', plane: 'desktop', online: true } },
        ] };
        case 'describe': return request.dataset === 'live1' ? live() : stored;
        case 'list': return { records: [], cursor: null };
        case 'audience': return { audience: { u1: 1, u2: 1 }, audienceDigest: 'digest1' };
        default: return {};
      }
    },
    ...(options.desktop === false ? {} : { providers: {
      forms: () => answer('forms', undefined, () => ({ available: true, forms: PROVIDER_FORMS })),
      list: () => answer('list', undefined, () => ({ available: true, device: 'Mac A', providers: [...rows, ...added], rejected: [] })),
      pick: (kind: string) => answer('pick', kind, () => ({ pick: 'token1', path: '/Users/me/shop.sqlite' })),
      add: (input: unknown) => answer('add', input, () => { const row = provider('p3', { name: 'Shop', kind: 'sqlite', secretSet: undefined }); added.push(row); return row; }),
      update: (input: unknown) => answer('update', input, () => provider('p1')),
      remove: (input: unknown) => answer('remove', input, () => undefined),
      test: (input: unknown) => answer('test', input, () => ({ version: 'PostgreSQL 16', readOnly: true, capabilities: capabilities() })),
      discover: (input: unknown) => answer('discover', input, () => ({ namespaces: [{ name: 'main', tables: [orders] }] })),
      describeTable: (input: unknown) => answer('describeTable', input, () => ({ table: orders })),
      query: (input: { query: DataQuery }) => answer('query', input, () => input.query.after ? pages.second : pages.first),
      registerDataset: (input: unknown) => answer('registerDataset', input, () => ({ dataset: 'live2' })),
      capture: (input: unknown) => answer('capture', input, () => ({ payload: 'cGF5bG9hZA', signature: 'S'.repeat(86) })),
    } }),
  } as unknown as TeamsApi;
  return { api, asked, called, calls: (name: string) => called.filter(entry => entry.name === name).map(entry => entry.input as any) };
}

const workspace = (api: TeamsApi, teams: { id: string; name: string; memberCount: number; role: 'owner'; generation: number }[] = []) =>
  () => createElement(DatasetsWorkspace, { api, uid: 'u1', teams, locale: 'en' });
type Page = Awaited<ReturnType<typeof mount>>;
const items = (page: Page) => page.byClass('tw-dsw-item');
const item = (page: Page, title: string) => items(page).find(node => textOf(node) === title)!;
const tab = (page: Page, title: string) => page.find(node => node.type === 'button' && node.props.role === 'tab' && textOf(node) === title)[0];
const control = (page: Page, label: string) => page.oneByLabel(label);
const fieldOf = (page: Page, text: string) => page.find(node => node.type === 'label' && textOf(node).startsWith(text))[0];
const inputIn = (label: any, type = 'input') => label.findAll((node: any) => node.type === type)[0];

// ---------------------------------------------------------------------------------------------------- the sidebar

scenario('LingXi Cloud comes first, then each provider with its kind, state and live datasets; a provider from another Mac cannot be browsed', async context => {
  withDom(context);
  const { api, calls } = fake();
  const page = await mount(still, workspace(api));
  const headings = page.find(node => node.type === 'h3' && node.parent?.props.className !== 'personal-dataset-header').map(textOf);
  assert.deepEqual(headings.slice(0, 3), ['LingXi Cloud', 'Laptop filesFiles · On another computer', 'WarehousePostgreSQL · Online']);
  assert.deepEqual(items(page).map(textOf), ['Notes', 'Orders live'], 'the stored dataset under LingXi Cloud, the live one under its provider');
  const toggles = page.byClass('tw-dp-toggle');
  assert.deepEqual(toggles.map(node => node.props.disabled), [true, false], 'a provider added on another Mac is listed but has no tables to show');
  assert.equal(calls('discover').length, 0, 'tables are read when a provider is opened, not before');
  await page.click(toggles[1]);
  assert.deepEqual(calls('discover'), ['p1']);
  const tables = page.oneByClass('tw-dp-tables');
  assert.deepEqual(tables.findAll((node: any) => node.type === 'button').map(textOf), ['orders']);
});

scenario('a host without the provider host (Web) lists live datasets under their provider and offers nothing to add or browse', async context => {
  withDom(context);
  const { api, asked } = fake({ desktop: false });
  const page = await mount(still, workspace(api));
  assert.equal(page.has('Add provider'), false);
  assert.ok(page.byClass('tw-dp-toggle').every(node => node.props.disabled === true));
  assert.match(page.text(), /Warehouse/u);
  await page.click(item(page, 'Orders live'));
  assert.match(page.text(), /Open on LingXi Desktop/u);
  assert.match(page.text(), /read live from Warehouse/u);
  assert.equal(asked.some(request => request.command.action === 'list' && request.dataset === 'live1'), false, 'a live dataset has no stored rows to list');
});

// ---------------------------------------------------------------------------------------------------- providers

scenario('adding a provider shows the form of its kind, asks for the required fields, and sends the connection without echoing a secret back', async context => {
  withDom(context);
  const { api, calls } = fake();
  const page = await mount(still, workspace(api));
  await page.click(page.button('+Add provider'));
  const form = page.find(node => node.type === 'form' && classes(node).includes('tw-dp-form'))[0];
  await page.submit(form);
  assert.match(page.text(), /Fill in: Name/u);
  await page.type(inputIn(fieldOf(page, 'Name')), 'Shop');
  await page.submit(form);
  assert.match(page.text(), /Fill in: Host, Database, User/u);
  await page.type(inputIn(fieldOf(page, 'Host')), 'db.local');
  await page.type(inputIn(fieldOf(page, 'Database')), 'shop');
  await page.type(inputIn(fieldOf(page, 'User')), 'ro');
  const password = inputIn(fieldOf(page, 'Password'));
  assert.equal(password.props.type, 'password');
  assert.equal(password.props.value, '', 'a password is never pre-filled');
  await page.type(password, 'pw 1');
  await page.submit(form);
  assert.deepEqual(calls('add'), [{ name: 'Shop', connection: { kind: 'postgres', host: 'db.local', port: 5432, database: 'shop', user: 'ro', password: 'pw 1', tls: 'verify' } }]);
  assert.equal(calls('test').length, 1, 'the new provider is tested when its page opens');
  assert.match(page.text(), /The connection works \(PostgreSQL 16\)\. The account can only read\./u);
});

scenario('a file provider is chosen in the system dialog and shows its path; the connection carries only the token', async context => {
  withDom(context);
  const { api, calls } = fake();
  const page = await mount(still, workspace(api));
  await page.click(page.button('+Add provider'));
  const kind = page.find(node => node.type === 'select' && node.props.value === 'postgres')[0];
  await page.during(() => kind.props.onChange({ currentTarget: { value: 'sqlite' } }));
  await page.type(inputIn(fieldOf(page, 'Name')), 'Shop file');
  await page.click(page.button('Choose file…'));
  assert.deepEqual(calls('pick'), ['sqlite']);
  assert.match(page.text(), /\/Users\/me\/shop\.sqlite/u);
  await page.submit(page.find(node => node.type === 'form' && classes(node).includes('tw-dp-form'))[0]);
  assert.deepEqual(calls('add'), [{ name: 'Shop file', connection: { kind: 'sqlite', location: { pick: 'token1' } } }]);
});

scenario('editing says the credential is saved in the Keychain and keeps the connection unless it is replaced', async context => {
  withDom(context);
  const { api, calls } = fake();
  const page = await mount(still, workspace(api));
  await page.click(page.find(node => node.type === 'button' && classes(node).includes('tw-dp-head-item') && textOf(node).startsWith('Warehouse'))[0]);
  assert.match(page.text(), /Saved in Keychain/u);
  await page.click(page.button('Edit'));
  assert.match(page.text(), /Saved in Keychain\./u);
  await page.type(inputIn(fieldOf(page, 'Name')), 'Warehouse 2');
  await page.submit(page.find(node => node.type === 'form' && classes(node).includes('tw-dp-form'))[0]);
  assert.deepEqual(calls('update'), [{ provider: 'p1', expectedVersion: 3, name: 'Warehouse 2' }]);
});

scenario('removing a provider asks first, and a provider with live datasets says to delete them first', async context => {
  withDom(context);
  const failure = Object.assign(new Error('PROVIDER_IN_USE'), { code: 'PROVIDER_IN_USE' });
  const { api, calls } = fake({ providers: { remove: () => { throw failure; } } });
  const page = await mount(still, workspace(api));
  await page.click(page.find(node => node.type === 'button' && classes(node).includes('tw-dp-head-item') && textOf(node).startsWith('Warehouse'))[0]);
  await page.click(page.button('Remove'));
  assert.match(page.text(), /Remove Warehouse\?/u);
  assert.equal(calls('remove').length, 0, 'nothing is removed before the person confirms');
  const confirm = page.find(node => node.type === 'button' && classes(node).includes('tw-danger-btn') && textOf(node) === 'Remove').at(-1)!;
  await page.click(confirm);
  assert.deepEqual(calls('remove'), ['p1']);
  assert.match(page.text(), /Delete the live datasets that read through this provider first\./u);
});

// ---------------------------------------------------------------------------------------------------- tables

async function openTable(page: Page): Promise<void> {
  await page.click(page.oneByLabel('Show tables of Warehouse'));
  await page.click(page.oneByClass('tw-dp-tables').findAll((node: any) => node.type === 'button' && textOf(node) === 'orders')[0]);
}

scenario('a table shows its columns with type, nullability and key, and a records preview in key order with filter, sort and keyset paging', async context => {
  withDom(context);
  const { api, calls } = fake();
  const page = await mount(still, workspace(api));
  await openTable(page);
  assert.deepEqual(calls('describeTable'), [{ provider: 'p1', namespace: 'main', table: 'orders' }]);
  const columns = page.find(node => node.type === 'table')[0].findAll((node: any) => node.type === 'tr').map((row: any) => row.findAll((cell: any) => cell.type === 'th' || cell.type === 'td').map(textOf));
  assert.deepEqual(columns.slice(0, 3), [['Column', 'Type', 'Empty allowed', 'Key'], ['id', 'int4', 'No', '●'], ['region', 'text', 'No', '']]);
  assert.deepEqual(calls('query')[0], { target: 'table', provider: 'p1', namespace: 'main', table: 'orders', key: ['id'],
    query: { select: ['id', 'region', 'status', 'total'], orderBy: [{ field: 'id', dir: 'asc' }], limit: 25 } });
  assert.match(page.text(), /north/u);
  await page.click(page.button('Next page'));
  assert.deepEqual(calls('query')[1].query.after, [2]);
  assert.match(page.text(), /south/u);
  await page.click(page.button('Previous page'));
  assert.equal(calls('query')[2].query.after, undefined);

  // Filter by a prefix on a text column, then sort.
  const filter = page.oneByLabel('Filter');
  await page.during(() => control(page, 'Column').props.onChange({ currentTarget: { value: 'status' } }));
  await page.during(() => page.find(node => node.type === 'select' && node.props['aria-label'] === 'Comparison')[0].props.onChange({ currentTarget: { value: 'startsWith' } }));
  await page.type(control(page, 'Value'), 'pa');
  await page.submit(filter);
  assert.deepEqual(calls('query').at(-1).query.where, { field: 'status', op: 'startsWith', value: 'pa' });
  await page.during(() => page.find(node => node.type === 'select' && node.props['aria-label'] === 'Sort by')[0].props.onChange({ currentTarget: { value: 'total' } }));
  assert.deepEqual(calls('query').at(-1).query.orderBy, [{ field: 'total', dir: 'asc' }, { field: 'id', dir: 'asc' }]);
  assert.deepEqual(calls('query').at(-1).query.where, { field: 'status', op: 'startsWith', value: 'pa' }, 'the filter stays when the sort changes');
});

scenario('what the provider cannot do is hidden: no prefix match without startsWith, no paging without keyset', async context => {
  withDom(context);
  const rows = [provider('p1', { capabilities: { ...capabilities(false), query: { aggregate: false, or: false, startsWith: false, keyset: false } } })];
  const { api } = fake({ rows });
  const page = await mount(still, workspace(api));
  await openTable(page);
  const operators = page.find(node => node.type === 'select' && node.props['aria-label'] === 'Comparison')[0].findAll((node: any) => node.type === 'option').map(textOf);
  assert.deepEqual(operators, ['equals']);
  assert.equal(page.has('Next page'), false);
});

scenario('a table becomes a live dataset: key from the primary key, an optional text partition, the shown columns, then the new dataset opens', async context => {
  withDom(context);
  const { api, calls } = fake();
  const page = await mount(still, workspace(api));
  await openTable(page);
  await page.click(page.button('New live dataset'));
  const form = page.find(node => node.type === 'form' && classes(node).includes('tw-dp-register'))[0];
  const checked = (name: string) => form.findAll((node: any) => node.type === 'input' && node.props.type === 'checkbox').filter((node: any) => node.parent && textOf(node.parent).trim() === name);
  assert.deepEqual(checked('id').map((node: any) => node.props.checked), [true, true], 'id is shown and a key column');
  const partition = form.findAll((node: any) => node.type === 'select')[0];
  assert.deepEqual(partition.findAll((node: any) => node.type === 'option').map(textOf), ['None', 'region', 'status'], 'only text columns can partition');
  await page.during(() => partition.props.onChange({ currentTarget: { value: 'region' } }));
  await page.check(checked('total')[0], false);
  await page.submit(form);
  assert.deepEqual(calls('registerDataset'), [{ provider: 'p1', namespace: 'main', table: 'orders', key: ['id'], columns: ['id', 'region', 'status'], partition: 'region' }]);
  assert.equal(page.byClass('tw-dsw-detail').length, 1, 'the dataset page is open');
});

scenario('a key must be chosen from columns that are never empty', async context => {
  withDom(context);
  const keyless = { ...orders, key: [] };
  const { api, calls } = fake({ providers: { describeTable: () => ({ table: keyless }) } });
  const page = await mount(still, workspace(api));
  await openTable(page);
  await page.click(page.button('New live dataset'));
  await page.submit(page.find(node => node.type === 'form' && classes(node).includes('tw-dp-register'))[0]);
  assert.match(page.text(), /Choose at least one key column/u);
  assert.equal(calls('registerDataset').length, 0);
});

// ---------------------------------------------------------------------------------------------------- a live dataset

scenario('a live dataset reads its records through the provider: filter, sort and paging run there, and no stored row is listed', async context => {
  withDom(context);
  const { api, calls, asked } = fake();
  const page = await mount(still, workspace(api));
  await page.click(item(page, 'Orders live'));
  assert.deepEqual(calls('query')[0], { target: 'dataset', dataset: 'live1', query: { select: ['id', 'region', 'status', 'total'], orderBy: [{ field: 'id', dir: 'asc' }], limit: 25 } });
  assert.equal(asked.some(request => request.command.action === 'list' && request.dataset === 'live1'), false);
  await page.click(page.button('Next page'));
  assert.deepEqual(calls('query')[1].query.after, [2]);
  assert.deepEqual(page.find(node => node.type === 'button' && node.props.role === 'tab').map(textOf), ['Records', 'Structure', 'Activity', 'Share', 'Report'], 'no interactive pages for a live dataset');
});

scenario('an owner whose Mac is offline sees why, and can retry', async context => {
  withDom(context);
  let offline = true;
  const { api, calls } = fake({ providers: { query: () => { if (offline) throw Object.assign(new Error('OWNER_OFFLINE'), { code: 'OWNER_OFFLINE' }); return pages.first; } } });
  const page = await mount(still, workspace(api));
  await page.click(item(page, 'Orders live'));
  assert.match(page.text(), /The owner's Mac is offline\. Try again once it is awake and LingXi is open\./u);
  offline = false;
  await page.click(page.button('Retry'));
  assert.equal(calls('query').length, 2);
  assert.match(page.text(), /north/u);
  assert.doesNotMatch(page.text(), /offline/u);
});

scenario('the structure of a live dataset is its columns, source table and partition, read only', async context => {
  withDom(context);
  const { api } = fake();
  const page = await mount(still, workspace(api));
  await page.click(item(page, 'Orders live'));
  await page.click(tab(page, 'Structure'));
  assert.match(page.text(), /main\.orders/u);
  assert.match(page.text(), /Partition columnregion/u);
  assert.equal(page.has('Add field'), false);
  assert.equal(page.byClass('tw-dsw-fields').length, 0);
});

scenario('a live dataset is shared for reading only: no access choice, and partitions only because it has a partition column', async context => {
  withDom(context);
  const { api, asked } = fake();
  const teams = [{ id: 'team1', name: 'Sales', memberCount: 2, role: 'owner' as const, generation: 1 }];
  const page = await mount(still, workspace(api, teams));
  await page.click(item(page, 'Orders live'));
  await page.click(tab(page, 'Share'));
  await page.during(() => page.find(node => node.type === 'select' && textOf(node.parent).startsWith('Team'))[0].props.onChange({ currentTarget: { value: 'team1' } }));
  await page.during(() => page.find(node => node.type === 'select' && textOf(node.parent).startsWith('Conversation'))[0].props.onChange({ currentTarget: { value: 'room1' } }));
  assert.match(page.text(), /A live dataset is shared for reading only/u);
  assert.equal(page.find(node => node.type === 'select' && textOf(node.parent).startsWith('Access')).length, 0);
  assert.equal(page.find(node => node.type === 'label' && textOf(node).startsWith('Partitions')).length, 1);
  const form = page.find(node => node.type === 'form' && textOf(node).includes('Share'))[0];
  await page.submit(form);
  const share = asked.find(request => (request as any).action === 'share') as any;
  assert.equal(share.mode, 'live');
  assert.deepEqual(share.projection, { fields: ['id', 'region', 'status', 'total'] });
});

scenario('a live dataset without a partition column cannot be shared by partition', async context => {
  withDom(context);
  const { api } = fake({ datasets: request => request.command.action === 'describe' && request.dataset === 'live1' ? live({ backing: { kind: 'table', provider: 'p1', namespace: 'main', table: 'orders', key: ['id'] } }) : undefined });
  const teams = [{ id: 'team1', name: 'Sales', memberCount: 2, role: 'owner' as const, generation: 1 }];
  const page = await mount(still, workspace(api, teams));
  await page.click(item(page, 'Orders live'));
  await page.click(tab(page, 'Share'));
  await page.during(() => page.find(node => node.type === 'select' && textOf(node.parent).startsWith('Team'))[0].props.onChange({ currentTarget: { value: 'team1' } }));
  await page.during(() => page.find(node => node.type === 'select' && textOf(node.parent).startsWith('Conversation'))[0].props.onChange({ currentTarget: { value: 'room1' } }));
  assert.equal(page.find(node => node.type === 'label' && textOf(node).startsWith('Partitions')).length, 0);
});

// ---------------------------------------------------------------------------------------------------- a report

scenario('a report is prepared, computed and signed on this Mac, published, then shared as a fixed message', async context => {
  withDom(context);
  const events: string[] = [];
  const { api, calls, asked } = fake({
    providers: { capture: () => { events.push('capture'); return { payload: 'cGF5bG9hZA', signature: 'S'.repeat(86) }; } },
    datasets: request => {
      const action = (request as any).action ?? request.command?.action;
      if (['prepareCapture', 'publishCapture', 'share'].includes(action)) events.push(action);
      // The owner's describe names the newest release, which the next plan continues from.
      if (action === 'describe' && request.dataset === 'live1') return live({ reportHead: 'rel0' });
      if (action === 'prepareCapture') return { binding: 'b'.repeat(64), spec: request.command.plan.spec, provider: 'p1', dataset: 'live1' };
      if (action === 'publishCapture') return { reference: { kind: 'reportRelease', dataset: 'live1', release: 'rel1' } };
      if (action === 'share') return { status: 'published' };
      return undefined;
    },
  });
  const teams = [{ id: 'team1', name: 'Sales', memberCount: 2, role: 'owner' as const, generation: 4 }];
  const page = await mount(still, workspace(api, teams));
  await page.click(item(page, 'Orders live'));
  await page.click(tab(page, 'Report'));
  await page.submit(page.oneByClass('tw-dp-report'));
  assert.match(page.text(), /Choose a Team and a conversation to publish to\./u);
  await page.during(() => page.find(node => node.type === 'select' && textOf(node.parent).startsWith('Team'))[0].props.onChange({ currentTarget: { value: 'team1' } }));
  await page.during(() => page.find(node => node.type === 'select' && textOf(node.parent).startsWith('Conversation'))[0].props.onChange({ currentTarget: { value: 'room1' } }));
  assert.match(page.text(), /Readers: You · Dana/u);
  await page.type(inputIn(fieldOf(page, 'Partitions readers may see')), 'north, south');
  const form = page.oneByClass('tw-dp-report');
  await page.during(() => form.findAll((node: any) => node.type === 'select')[0].props.onChange({ currentTarget: { value: 'status' } }));
  await page.submit(form);
  assert.deepEqual(events, ['prepareCapture', 'capture', 'publishCapture', 'share']);
  const prepare = asked.find(request => request.command.action === 'prepareCapture')!;
  assert.deepEqual(prepare.command.plan, {
    provider: 'p1', providerVersion: 3, dataset: 'live1', destination: { team: 'team1', conversation: 'room1' }, audienceDigest: 'digest1', partitions: ['north', 'south'],
    spec: { title: 'Orders live', partition: 'region', group: 'status', metric: { kind: 'count' } }, parent: 'rel0',
  });
  assert.deepEqual(calls('capture'), [{ provider: 'p1', dataset: 'live1', binding: 'b'.repeat(64), spec: prepare.command.plan.spec, relation: { namespace: 'main', table: 'orders', key: ['id'] } }]);
  const publish = asked.find(request => request.command.action === 'publishCapture')!;
  assert.deepEqual(publish.command.capture, { payload: 'cGF5bG9hZA', signature: 'S'.repeat(86) });
  assert.match(publish.operation ?? '', /^op_[0-9a-f]{32}$/u);
  const share = asked.find(request => (request as any).action === 'share') as any;
  assert.deepEqual({ ...share, operation: undefined }, { action: 'share', dataset: 'live1', operation: undefined, destination: { team: 'team1', conversation: 'room1' }, generation: 4,
    audienceDigest: 'digest1', mode: 'pinned', projection: { partitions: ['north', 'south'] }, reference: { kind: 'reportRelease', dataset: 'live1', release: 'rel1' }, text: 'Orders live' });
  assert.match(page.text(), /The report is published in the conversation\./u);
});

scenario('a failed report resumes at the step that failed and does not compute or publish twice', async context => {
  withDom(context);
  let share = 0;
  const events: string[] = [];
  const { api } = fake({
    providers: { capture: () => { events.push('capture'); return { payload: 'cA', signature: 'S'.repeat(86) }; } },
    datasets: request => {
      const action = (request as any).action ?? request.command?.action;
      if (['prepareCapture', 'publishCapture', 'share'].includes(action)) events.push(action);
      if (action === 'prepareCapture') return { binding: 'b'.repeat(64), spec: request.command.plan.spec, provider: 'p1', dataset: 'live1' };
      if (action === 'publishCapture') return { reference: { kind: 'reportRelease', dataset: 'live1', release: 'rel2' } };
      if (action === 'share') { if (share++ === 0) throw Object.assign(new Error('DATA_UNAVAILABLE'), { code: 'DATA_UNAVAILABLE' }); return { status: 'published' }; }
      return undefined;
    },
  });
  const teams = [{ id: 'team1', name: 'Sales', memberCount: 2, role: 'owner' as const, generation: 1 }];
  const page = await mount(still, workspace(api, teams));
  await page.click(item(page, 'Orders live'));
  await page.click(tab(page, 'Report'));
  await page.during(() => page.find(node => node.type === 'select' && textOf(node.parent).startsWith('Team'))[0].props.onChange({ currentTarget: { value: 'team1' } }));
  await page.during(() => page.find(node => node.type === 'select' && textOf(node.parent).startsWith('Conversation'))[0].props.onChange({ currentTarget: { value: 'room1' } }));
  const form = page.oneByClass('tw-dp-report');
  await page.during(() => form.findAll((node: any) => node.type === 'select')[0].props.onChange({ currentTarget: { value: 'status' } }));
  await page.submit(form);
  assert.deepEqual(events, ['prepareCapture', 'capture', 'publishCapture', 'share']);
  await page.submit(form);
  assert.deepEqual(events, ['prepareCapture', 'capture', 'publishCapture', 'share', 'share']);
  assert.match(page.text(), /The report is published/u);
});

scenario('a report needs the Mac that holds the provider, and Web has no report at all', async context => {
  withDom(context);
  const away = fake({ rows: [provider('p1', { mine: false })] });
  const page = await mount(still, workspace(away.api));
  await page.click(item(page, 'Orders live'));
  await page.click(tab(page, 'Report'));
  assert.match(page.text(), /Reports are computed on the Mac that holds the provider/u);

  const web = fake({ desktop: false });
  const onWeb = await mount(still, workspace(web.api));
  await onWeb.click(item(onWeb, 'Orders live'));
  assert.deepEqual(onWeb.find(node => node.type === 'button' && node.props.role === 'tab').map(textOf), ['Records', 'Structure', 'Activity', 'Share']);
});

// ---------------------------------------------------------------------------------------------------- a shared live dataset in a conversation

const { SharedDatasetCard } = loadTeamsModule<typeof import('../../../packages/teams/DatasetConversation')>('DatasetConversation');
const card = (api: TeamsApi) => () => createElement(SharedDatasetCard, { api, reference: { kind: 'dataset', dataset: 'live1' }, via: 'grant1', locale: 'en' });

scenario('a member opens a shared live dataset through the owner\'s Mac: the query carries the grant, and nothing is listed from storage', async context => {
  withDom(context);
  const { api, calls, asked } = fake({ datasets: request => request.command.action === 'describe' ? live({ canManage: false, backing: { kind: 'table', provider: 'p1', key: ['id'] } }) : undefined });
  const page = await mount(still, card(api));
  await page.click(page.button('Open latest data'));
  assert.deepEqual(calls('query'), [{ target: 'dataset', dataset: 'live1', via: 'grant1', query: { select: ['id', 'region', 'status', 'total'], limit: 25 } }],
    'a member reads no more than the grant allows: no key order, no filter');
  assert.equal(asked.some(request => request.command.action === 'list'), false);
  assert.equal(page.byLabel('Filter').length, 0, 'a member pages through what the share allows');
  assert.match(page.text(), /north/u);
  await page.click(page.button('Next page'));
  assert.deepEqual(calls('query')[1].query.after, [2]);
});

scenario('a member sees that the owner\'s Mac is offline, and can retry', async context => {
  withDom(context);
  let offline = true;
  const { api, calls } = fake({
    datasets: request => request.command.action === 'describe' ? live({ canManage: false }) : undefined,
    providers: { query: () => { if (offline) throw Object.assign(new Error('OWNER_OFFLINE'), { code: 'OWNER_OFFLINE' }); return pages.second; } },
  });
  const page = await mount(still, card(api));
  await page.click(page.button('Open latest data'));
  assert.match(page.text(), /The owner's Mac is offline\./u);
  offline = false;
  await page.click(page.button('Retry'));
  assert.equal(calls('query').length, 2);
  assert.match(page.text(), /south/u);
});

scenario('on Web a shared live dataset shows its provider and Open on LingXi Desktop instead of records', async context => {
  withDom(context);
  const { api } = fake({ desktop: false, datasets: request => request.command.action === 'describe' ? live({ canManage: false }) : undefined });
  const page = await mount(still, card(api));
  await page.click(page.button('Open latest data'));
  assert.match(page.text(), /Open on LingXi Desktop/u);
  assert.match(page.text(), /read live from Warehouse/u);
});
