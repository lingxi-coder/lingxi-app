import assert from 'node:assert/strict';
import { createElement } from 'react';
import type { CatalogTable, CloudProviderRow, DataQuery, ProviderRow, QueryPage } from '../../../packages/teams/data-providers';
import { PROVIDER_FORMS } from '../../../packages/teams/data-providers';
import type { TeamsApi } from '../../../packages/teams/index';
import { loadTeamsModule } from './support/loadTeamsModule';
import { classes, mount, scenario, textOf, withDom } from './support/workspacePage';

// The Datasets workspace with Data providers: the provider groups, tables, a new live dataset, a live dataset's records and sharing, a report,
// and what a host without the Desktop provider host (Web) shows instead.
const { DatasetsWorkspace } = loadTeamsModule<typeof import('../../../packages/teams/DatasetsWorkspace')>('DatasetsWorkspace');
const { liveProviderStateText, QueryGrid } = loadTeamsModule<typeof import('../../../packages/teams/DatasetProviders')>('DatasetProviders');
const { dataText } = loadTeamsModule<typeof import('../../../packages/teams/data-text')>('data-text');

const still = { subscribe: () => () => {}, getSnapshot: () => 0 };
type Req = { protocol: number; dataset: string; operation?: string; via?: string; command: Record<string, any> } & Record<string, any>;

const capabilities = (keyset = true) => ({ catalog: true, query: { aggregate: true, or: true, startsWith: true, keyset }, snapshot: false, write: null });
const provider = (id: string, patch: Partial<ProviderRow> = {}): ProviderRow => ({
  provider: id, plane: 'desktop', kind: 'postgres', name: id === 'p1' ? 'Warehouse' : 'Laptop files', device: 'Mac A', version: 3, registered: true, enabled: true, online: true,
  capabilities: capabilities(), mine: true, secretSet: true, ...patch,
});
const cloudProvider = (patch: Partial<CloudProviderRow> = {}): CloudProviderRow => ({
  provider: 'c1', plane: 'cloud', kind: 'postgres', name: 'Analytics DB', version: 2, enabled: true, online: true, capabilities: capabilities(),
  connection: { host: 'db.example.com', port: 5432, database: 'app', user: 'reader' }, secretSet: true, hint: 'reader@db.example.com', ...patch,
});
/** The shape of a CA certificate; the page only checks the shape, and the Data service parses it. */
const ROOT = '-----BEGIN CERTIFICATE-----\nMIIBgjCCASigAwIBAgIUZqFoaN2bMB33A6LoEqKxlfR2ybswCgYIKoZIzj0EAwIw\n-----END CERTIFICATE-----';
const OTHER_ROOT = ROOT.replace('MIIBgj', 'MIIDXz');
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
  /** The providers the Data service lists as running in the cloud. */
  cloud?: CloudProviderRow[];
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
  const cloudRows = [...(options.cloud ?? [])];
  const conversations = [{ id: 'room1', kind: 'dm', title: 'Sales room', participants: ['user:u1', 'user:u2'] }];
  const api = {
    watchMessages: (scope: { generation: number; teamId: string }, _id: string, next: (snapshot: unknown) => void) => { next({ ...scope, uid: 'u1', kind: 'directory', fromCache: false, conversations }); return () => {}; },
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
        // The service lists providers of both planes; a client keeps the ones it runs.
        case 'listProviders': return { providers: [...rows.map(row => ({ ...row, hostKey: 'K' })), ...cloudRows] };
        case 'registerProvider': {
          const { provider: id, kind, name, connection } = request.command;
          cloudRows.push(cloudProvider({ provider: id, kind, name, connection, version: 1 }));
          return { provider: id, version: 1 };
        }
        case 'updateProvider': return { provider: request.command.provider, version: Number(request.command.expectedVersion) + 1 };
        case 'removeProvider': return { removed: true };
        case 'checkProvider': return { version: 'PostgreSQL 16', readOnly: true, capabilities: capabilities() };
        case 'discoverProvider': return { namespaces: [{ name: 'main', tables: [orders] }] };
        case 'describeTable': return { table: orders };
        case 'queryLive': return request.command.query.after ? pages.second : pages.first;
        case 'create': return { reference: { kind: 'dataset', dataset: request.dataset } };
        case 'list': return { records: [], cursor: null };
        case 'audience': return { audience: { u1: 1, u2: 1 }, audienceDigest: 'digest1' };
        default: return {};
      }
    },
    ...(options.desktop === false ? {} : { providers: {
      forms: () => answer('forms', undefined, () => ({ available: true, forms: PROVIDER_FORMS })),
      list: () => answer('list', undefined, () => ({ available: true, device: 'Mac A', providers: [...rows, ...added], rejected: [] })),
      pick: (kind: string) => answer('pick', kind, () => ({ pick: 'token1', path: '/Users/me/shop.sqlite' })),
      pickCertificate: () => answer('pickCertificate', undefined, () => ({ name: 'supabase.crt', pem: ROOT })),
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

scenario('a provider reopened while loading keeps the newest table names and namespace labels', async context => {
  withDom(context);
  let finishFirst!: (value: unknown) => void;
  const first = new Promise(resolve => { finishFirst = resolve; });
  let loads = 0;
  const { api } = fake({ providers: { discover: () => {
    if (++loads === 1) return first;
    if (loads === 2) return { namespaces: [{ name: 'old', tables: [orders] }, { name: 'main', tables: [orders] }] };
    return { namespaces: [{ name: 'old', tables: [] }, { name: 'main', tables: [orders] }] };
  } } });
  const page = await mount(still, workspace(api));
  const toggle = () => page.click(page.byClass('tw-dp-toggle')[1]);
  const names = () => page.oneByClass('tw-dp-tables').findAll((node: any) => node.type === 'button').map(textOf);
  await toggle();
  await toggle();
  await toggle();
  assert.deepEqual(names(), ['old.orders', 'main.orders']);
  await page.during(() => finishFirst({ namespaces: [] }));
  assert.deepEqual(names(), ['old.orders', 'main.orders']);
  await toggle();
  await toggle();
  assert.deepEqual(names(), ['orders']);
});

scenario('a host without the provider host (Web) lists live datasets under their provider; a provider on a Mac cannot be browsed there', async context => {
  withDom(context);
  const { api, asked } = fake({ desktop: false });
  const page = await mount(still, workspace(api));
  assert.equal(page.has('+Add provider'), true, 'Web adds providers the service runs');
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

scenario('editing a query filter leaves the wide table untouched until new results arrive', async context => {
  withDom(context);
  const columns = Array.from({ length: 20 }, (_, index) => ({ name: 'c' + index, label: 'Column ' + index, kind: 'text' as const }));
  const queries: DataQuery[] = [];
  let reads = 0;
  const run = async (query: DataQuery): Promise<QueryPage> => {
    queries.push(query);
    const label = query.after ? 'next' : query.where ? 'filtered' : 'first';
    const rows = Array.from({ length: 25 }, () => {
      const row: Record<string, unknown> = {};
      for (const column of columns) Object.defineProperty(row, column.name, {
        get() { reads++; return column.name === 'c0' ? label : null; },
      });
      return row;
    });
    return { rows, truncated: !query.after, after: [25] };
  };
  let visible = columns, notify!: () => void;
  const source = { subscribe(listener: () => void) { notify = listener; return () => {}; }, getSnapshot: () => visible };
  const page = await mount(source, active => createElement(QueryGrid, { locale: 'en', columns: active, keys: ['c0'], filterable: true, caption: 'Preview', run }));
  const cells = () => page.find(node => node.type === 'td').map(textOf);
  assert.deepEqual(cells().slice(0, 2), ['first', '—']);
  assert.equal(reads, 500);
  for (const value of ['a', 'ab', 'abc']) await page.type(control(page, 'Value'), value);
  assert.equal(queries.length, 1);
  assert.equal(reads, 500);
  await page.submit(page.oneByLabel('Filter'));
  assert.deepEqual(queries[1]?.where, { field: 'c0', op: 'eq', value: 'abc' });
  assert.equal(cells()[0], 'filtered');
  assert.equal(reads, 1000, 'starting the read does not reformat the old rows');
  await page.click(page.button('Next page'));
  assert.deepEqual(queries[2]?.after, [25]);
  assert.equal(cells()[0], 'next');
  assert.equal(reads, 1500);
  visible = columns.slice(0, 2);
  await page.during(notify);
  assert.deepEqual(queries.at(-1)?.select, ['c0', 'c1']);
  assert.equal(cells().length, 50);
  assert.deepEqual(cells().slice(0, 2), ['first', '—']);
  await page.unmount();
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

for (const [transport, refusal] of [
  ['Web', Object.assign(new Error('Forbidden'), { code: 'DATA_ACCESS_REQUIRED' })],
  ['Desktop', new Error('LIVE_GRANT_CHANGED')],
] as const) scenario(transport + ' explains revoked access when the initial description fails', async context => {
  withDom(context);
  const { api, calls } = fake({
    desktop: transport === 'Desktop',
    datasets: request => { if (request.command.action === 'describe') throw refusal; },
  });
  const page = await mount(still, card(api));
  await page.click(page.button('Open latest data'));
  assert.ok(page.text().includes(dataText('en')('l_access')));
  assert.equal(calls('query').length, 0);
});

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

// ---------------------------------------------------------------------------------------------------- providers the service runs (LingXi Cloud)

const cloudLive = (patch: Record<string, unknown> = {}) => live({
  backing: { kind: 'table', provider: 'c1', namespace: 'main', table: 'orders', key: ['id'], partition: 'region' },
  provider: { id: 'c1', name: 'Analytics DB', plane: 'cloud', online: true }, ...patch,
});
/** The discovery of an account with one stored dataset and one live dataset that the service reads. */
const cloudDiscovery = (request: Req) => request.command.action === 'discover' ? { cursor: null, resources: [
  { reference: { kind: 'dataset', dataset: 'notes' }, via: null, access: 'edit', canShare: true, mode: 'stored' },
  { reference: { kind: 'dataset', dataset: 'live1' }, via: null, access: 'live', canShare: true, mode: 'live', provider: { id: 'c1', name: 'Analytics DB', plane: 'cloud', online: true } },
] } : request.command.action === 'describe' && request.dataset === 'live1' ? cloudLive() : undefined;
const providerHead = (page: Page, name: string) => page.find(node => node.type === 'button' && classes(node).includes('tw-dp-head-item') && textOf(node).startsWith(name))[0];
const commands = (asked: Req[], action: string) => asked.filter(request => request.command?.action === action);

scenario('on Web a provider the service runs is listed as Cloud and always available, its tables can be read, and its page shows only the hint', async context => {
  withDom(context);
  const { api, asked } = fake({ desktop: false, cloud: [cloudProvider()], datasets: cloudDiscovery });
  const page = await mount(still, workspace(api));
  const headings = page.find(node => node.type === 'h3' && node.parent?.props.className !== 'personal-dataset-header').map(textOf);
  assert.deepEqual(headings.slice(0, 2), ['LingXi Cloud', 'Analytics DBPostgreSQL · Cloud']);
  assert.deepEqual(items(page).map(textOf), ['Notes', 'Orders live'], 'its live dataset is under it');
  const toggle = page.byClass('tw-dp-toggle')[0];
  assert.equal(toggle.props.disabled, false, 'no Mac is needed to browse it');
  await page.click(toggle);
  assert.deepEqual(commands(asked, 'discoverProvider').map(request => [request.dataset, request.command]), [['', { action: 'discoverProvider', provider: 'c1' }]]);
  assert.deepEqual(page.oneByClass('tw-dp-tables').findAll((node: any) => node.type === 'button').map(textOf), ['orders']);

  await page.click(providerHead(page, 'Analytics DB'));
  const facts = page.oneByClass('tw-dp-facts').findAll((node: any) => node.type === 'div').map(textOf);
  assert.deepEqual(facts, ['TypePostgreSQL', 'StatusAlways available', 'Connected toreader@db.example.com', 'CredentialCredential set']);
  assert.match(page.text(), /Runs in the cloud, so it works when your Mac is off\./u);
  assert.deepEqual(page.oneByClass('tw-dp-actions').findAll((node: any) => node.type === 'button').map(textOf),
    ['Test connection', 'Replace credential', 'Change connection', 'Turn off', 'Remove']);
  assert.doesNotMatch(page.text(), /Keychain|Added on|Edit\b/u, 'nothing of a Mac is shown');
});

scenario('Web adds a provider the service runs: only that choice, no SQLite or folder, the credential sent once with an operation ID', async context => {
  withDom(context);
  const { api, asked } = fake({ desktop: false });
  const page = await mount(still, workspace(api));
  await page.click(page.button('+Add provider'));
  assert.equal(page.find(node => node.type === 'input' && node.props.type === 'radio').length, 0, 'there is no Mac to choose');
  assert.match(page.text(), /TLS always on, to a public address only\. The database must accept connections from any IP address\./u);
  const kinds = page.find(node => node.type === 'select' && node.props.value === 'postgres')[0].findAll((node: any) => node.type === 'option').map(textOf);
  assert.deepEqual(kinds, ['PostgreSQL', 'MySQL', 'MongoDB', 'Redis', 'Object storage']);
  const form = page.find(node => node.type === 'form' && classes(node).includes('tw-dp-form'))[0];
  assert.equal(page.find(node => node.type === 'label' && textOf(node).startsWith('Connection security')).length, 0, 'the service always verifies the certificate');
  await page.type(inputIn(fieldOf(page, 'Name')), 'Analytics DB');
  await page.submit(form);
  assert.match(page.text(), /Fill in: Host, Database, User, Password/u, 'a cloud database needs its password');
  await page.type(inputIn(fieldOf(page, 'Host')), 'db.example.com');
  await page.type(inputIn(fieldOf(page, 'Database')), 'app');
  await page.type(inputIn(fieldOf(page, 'User')), 'reader');
  const password = inputIn(fieldOf(page, 'Password'));
  assert.equal(password.props.type, 'password');
  assert.equal(password.props.value, '');
  await page.type(password, 'pw 1 "q"');
  assert.equal(commands(asked, 'registerProvider').length, 0, 'nothing is sent before Save');
  await page.submit(form);
  const [register] = commands(asked, 'registerProvider') as Req[];
  assert.equal(register!.dataset, '');
  assert.match(register!.operation ?? '', /^op_[0-9a-f]{32}$/u);
  assert.match(register!.command.provider, /^p_[0-9a-f]{32}$/u);
  assert.deepEqual({ ...register!.command, provider: undefined }, { action: 'registerProvider', provider: undefined, plane: 'cloud', kind: 'postgres', name: 'Analytics DB',
    connection: { host: 'db.example.com', port: 5432, database: 'app', user: 'reader' }, secret: 'pw 1 "q"' });
  assert.equal(commands(asked, 'checkProvider').length, 1, 'the new provider is tested when its page opens');
  // The credential was in that one request and nowhere else.
  assert.equal(JSON.stringify(asked.filter(request => request !== register)).includes('pw 1'), false);
  assert.equal(page.find(node => node.type === 'form' && classes(node).includes('tw-dp-form')).length, 0, 'the dialog is closed');
});

scenario('a failed add keeps what was typed and a retry is the same registration; a changed field is a new one', async context => {
  withDom(context);
  let fail = true;
  const { api, asked } = fake({ desktop: false, datasets: request => {
    if (request.command.action === 'registerProvider' && fail) throw Object.assign(new Error('PROVIDER_ADDRESS'), { code: 'PROVIDER_ADDRESS' });
    return undefined;
  } });
  const page = await mount(still, workspace(api));
  await page.click(page.button('+Add provider'));
  const form = page.find(node => node.type === 'form' && classes(node).includes('tw-dp-form'))[0];
  await page.type(inputIn(fieldOf(page, 'Name')), 'Local');
  await page.type(inputIn(fieldOf(page, 'Host')), '10.0.0.5');
  await page.type(inputIn(fieldOf(page, 'Database')), 'app');
  await page.type(inputIn(fieldOf(page, 'User')), 'reader');
  await page.type(inputIn(fieldOf(page, 'Password')), 'pw');
  await page.submit(form);
  assert.match(page.text(), /That address is not allowed\. Only public addresses can be reached/u);
  assert.equal(inputIn(fieldOf(page, 'Password')).props.value, 'pw', 'the form is kept for a retry');
  fail = false;
  await page.submit(form);
  const sent = commands(asked, 'registerProvider') as Req[];
  assert.equal(sent.length, 2);
  assert.equal(sent[1]!.operation, sent[0]!.operation, 'the same attempt');
  assert.equal(sent[1]!.command.provider, sent[0]!.command.provider);
});

scenario('on Desktop the credential can stay on this Mac or go to the service; the choice picks the form and which one is asked', async context => {
  withDom(context);
  const { api, calls, asked } = fake();
  const page = await mount(still, workspace(api));
  await page.click(page.button('+Add provider'));
  const radios = page.find(node => node.type === 'input' && node.props.type === 'radio');
  assert.deepEqual(radios.map((node: any) => [textOf(node.parent).trim(), node.props.checked]), [['Only this Mac', true], ['LingXi Cloud (works when your Mac is off)', false]]);
  assert.match(page.text(), /stays in this Mac's Keychain/u);
  assert.equal(page.find(node => node.type === 'label' && textOf(node).startsWith('Connection security')).length, 1);
  await page.check(radios[1], true);
  assert.match(page.text(), /The database must accept connections from any IP address/u);
  assert.equal(page.find(node => node.type === 'label' && textOf(node).startsWith('Connection security')).length, 0);
  const kinds = page.find(node => node.type === 'select' && node.props.value === 'postgres')[0].findAll((node: any) => node.type === 'option').map(textOf);
  assert.deepEqual(kinds, ['PostgreSQL', 'MySQL', 'MongoDB', 'Redis', 'Object storage'], 'SQLite and a folder only exist on a Mac');
  const form = page.find(node => node.type === 'form' && classes(node).includes('tw-dp-form'))[0];
  await page.type(inputIn(fieldOf(page, 'Name')), 'Cloud DB');
  await page.type(inputIn(fieldOf(page, 'Host')), 'db.example.com');
  await page.type(inputIn(fieldOf(page, 'Database')), 'app');
  await page.type(inputIn(fieldOf(page, 'User')), 'reader');
  await page.type(inputIn(fieldOf(page, 'Password')), 'pw');
  await page.submit(form);
  assert.equal(calls('add').length, 0, 'the Mac is not asked');
  assert.equal(commands(asked, 'registerProvider').length, 1);
  assert.equal(calls('test').length, 0);
});

scenario('on Desktop the Mac\'s own providers and the service\'s are one list, and a provider on this Mac still goes through the Mac', async context => {
  withDom(context);
  const { api, calls, asked } = fake({ cloud: [cloudProvider()], datasets: cloudDiscovery });
  const page = await mount(still, workspace(api));
  const headings = page.find(node => node.type === 'h3' && node.parent?.props.className !== 'personal-dataset-header').map(textOf);
  assert.deepEqual(headings.slice(0, 4), ['LingXi Cloud', 'Analytics DBPostgreSQL · Cloud', 'Laptop filesFiles · On another computer', 'WarehousePostgreSQL · Online']);
  await page.click(page.oneByLabel('Show tables of Warehouse'));
  assert.deepEqual(calls('discover'), ['p1'], 'a Mac provider is discovered by its host');
  assert.equal(commands(asked, 'discoverProvider').length, 0);
  await page.click(page.oneByLabel('Show tables of Analytics DB'));
  assert.equal(calls('discover').length, 1);
  assert.deepEqual(commands(asked, 'discoverProvider').map(request => request.command.provider), ['c1']);
});

scenario('the object storage form of the service has the endpoint examples, the bucket, and both keys as password fields', async context => {
  withDom(context);
  const { api, asked } = fake({ desktop: false });
  const page = await mount(still, workspace(api));
  await page.click(page.button('+Add provider'));
  await page.during(() => page.find(node => node.type === 'select' && node.props.value === 'postgres')[0].props.onChange({ currentTarget: { value: 'objects' } }));
  const text = page.text();
  for (const example of ['https://s3.us-east-1.amazonaws.com', 'ACCOUNT.r2.cloudflarestorage.com', 'https://storage.googleapis.com (Google Cloud Storage, with HMAC keys)', 'oss-cn-hangzhou.aliyuncs.com', 'cos.ap-guangzhou.myqcloud.com']) {
    assert.ok(text.includes(example), example);
  }
  assert.equal(inputIn(fieldOf(page, 'Access key ID')).props.type, 'password');
  assert.equal(inputIn(fieldOf(page, 'Secret access key')).props.type, 'password');
  await page.type(inputIn(fieldOf(page, 'Name')), 'Reports');
  await page.type(inputIn(fieldOf(page, 'Endpoint')), 'https://storage.googleapis.com');
  await page.type(inputIn(fieldOf(page, 'Region')), 'auto');
  await page.type(inputIn(fieldOf(page, 'Bucket')), 'reports');
  await page.type(inputIn(fieldOf(page, 'Folder in the bucket')), 'csv');
  await page.type(inputIn(fieldOf(page, 'Access key ID')), 'GOOG1EXAMPLE');
  await page.type(inputIn(fieldOf(page, 'Secret access key')), 'hmac-secret');
  await page.submit(page.find(node => node.type === 'form' && classes(node).includes('tw-dp-form'))[0]);
  const [register] = commands(asked, 'registerProvider') as Req[];
  assert.deepEqual({ ...register!.command, provider: undefined }, { action: 'registerProvider', provider: undefined, plane: 'cloud', kind: 'objects', name: 'Reports',
    connection: { endpoint: 'https://storage.googleapis.com', region: 'auto', bucket: 'reports', prefix: 'csv', style: 'virtual' },
    secret: { accessKeyId: 'GOOG1EXAMPLE', secretAccessKey: 'hmac-secret' } });
});

scenario('a cloud provider\'s credential is replaced alone, its connection changed alone, and the credential is never shown', async context => {
  withDom(context);
  const { api, asked } = fake({ desktop: false, cloud: [cloudProvider()], datasets: cloudDiscovery });
  const page = await mount(still, workspace(api));
  await page.click(providerHead(page, 'Analytics DB'));
  // Replace the credential: only its fields, empty, and nothing else is sent.
  await page.click(page.button('Replace credential'));
  const form = page.find(node => node.type === 'form' && classes(node).includes('tw-dp-form'))[0];
  assert.deepEqual(form.findAll((node: any) => node.type === 'label').map((node: any) => textOf(node).replace(/\s+/gu, ' ').trim()), ['Password *Sent once and never shown again.']);
  assert.equal(inputIn(fieldOf(page, 'Password')).props.value, '');
  await page.submit(form);
  assert.match(page.text(), /Fill in: Password/u);
  await page.type(inputIn(fieldOf(page, 'Password')), 'new pw');
  await page.submit(form);
  const [rotate] = commands(asked, 'updateProvider') as Req[];
  assert.match(rotate!.operation ?? '', /^op_[0-9a-f]{32}$/u);
  assert.deepEqual(rotate!.command, { action: 'updateProvider', provider: 'c1', expectedVersion: 2, secret: 'new pw' });
  assert.match(page.text(), /The credential was replaced\. Test the connection to check it\./u);
  assert.equal(page.text().includes('new pw'), false);
  assert.equal(JSON.stringify(asked.filter(request => request !== rotate)).includes('new pw'), false);

  // Change the connection: it starts from what is saved, an unchanged one sends nothing, a changed one sends the whole connection and no secret.
  await page.click(page.button('Change connection'));
  const change = page.find(node => node.type === 'form' && classes(node).includes('tw-dp-form'))[0];
  assert.equal(inputIn(fieldOf(page, 'Host')).props.value, 'db.example.com');
  assert.equal(inputIn(fieldOf(page, 'Port')).props.value, '5432');
  assert.equal(page.find(node => node.type === 'label' && textOf(node).startsWith('Password')).length, 0, 'the password is not part of the connection');
  await page.submit(change);
  assert.equal(commands(asked, 'updateProvider').length, 1, 'nothing changed, nothing sent');
  await page.click(page.button('Change connection'));
  await page.type(inputIn(fieldOf(page, 'Host')), 'db2.example.com');
  await page.submit(page.find(node => node.type === 'form' && classes(node).includes('tw-dp-form'))[0]);
  assert.deepEqual(commands(asked, 'updateProvider')[1]!.command, { action: 'updateProvider', provider: 'c1', expectedVersion: 2,
    connection: { host: 'db2.example.com', port: 5432, database: 'app', user: 'reader' } });
  assert.match(page.text(), /The connection was changed\./u);
});

scenario('a cloud provider is tested, turned off and on, and removed through the service; a wrong credential reads as that', async context => {
  withDom(context);
  let wrong = true;
  const { api, asked } = fake({ desktop: false, cloud: [cloudProvider()], datasets: request => {
    if (request.command.action === 'checkProvider' && wrong) throw Object.assign(new Error('PROVIDER_CREDENTIAL'), { code: 'PROVIDER_CREDENTIAL' });
    return cloudDiscovery(request);
  } });
  const page = await mount(still, workspace(api));
  await page.click(providerHead(page, 'Analytics DB'));
  await page.click(page.button('Test connection'));
  assert.match(page.text(), /The server refused the credential, or it can no longer be opened\. Replace the credential and test again\./u);
  wrong = false;
  await page.click(page.button('Test connection'));
  assert.match(page.text(), /The connection works \(PostgreSQL 16\)\. The account can only read\./u);
  assert.doesNotMatch(page.text(), /refused the credential/u);
  await page.click(page.button('Turn off'));
  assert.deepEqual(commands(asked, 'updateProvider')[0]!.command, { action: 'updateProvider', provider: 'c1', expectedVersion: 2, enabled: false });
  await page.click(page.button('Remove'));
  assert.match(page.text(), /The connection and its stored credential are deleted\. Its live datasets must be deleted first\./u);
  await page.click(page.find(node => node.type === 'button' && classes(node).includes('tw-danger-btn') && textOf(node) === 'Remove').at(-1)!);
  assert.deepEqual(commands(asked, 'removeProvider').map(request => [request.dataset, request.command]), [['', { action: 'removeProvider', provider: 'c1' }]]);
});

scenario('a disabled cloud provider says it is off and cannot be browsed or tested', async context => {
  withDom(context);
  const { api } = fake({ desktop: false, cloud: [cloudProvider({ enabled: false })], datasets: cloudDiscovery });
  const page = await mount(still, workspace(api));
  assert.equal(providerHead(page, 'Analytics DB').children.map(textOf).join('|'), 'Analytics DB|PostgreSQL · Cloud · Off');
  assert.equal(page.byClass('tw-dp-toggle')[0].props.disabled, true);
  await page.click(providerHead(page, 'Analytics DB'));
  assert.match(page.text(), /This provider is turned off\. Turn it on to use it\./u);
  assert.equal(page.has('Test connection'), false);
  assert.equal(page.has('Turn on'), true);
});

scenario('a table of a cloud provider shows its columns and becomes a live dataset by `create`, with the schema the service builds over the shown columns and no preview', async context => {
  withDom(context);
  const built = { type: 'object', additionalProperties: false, required: ['id', 'region', 'status'], properties: { id: { type: 'integer' } } };
  const { api, asked } = fake({ desktop: false, cloud: [cloudProvider()], datasets: request => {
    if (request.command.action === 'create') return { reference: { kind: 'dataset', dataset: request.dataset } };
    if (request.command.action === 'describeTable' && request.command.key) return { table: orders, schema: built };
    return cloudDiscovery(request);
  } });
  const page = await mount(still, workspace(api));
  await page.click(page.oneByLabel('Show tables of Analytics DB'));
  await page.click(page.oneByClass('tw-dp-tables').findAll((node: any) => node.type === 'button' && textOf(node) === 'orders')[0]);
  assert.deepEqual(commands(asked, 'describeTable').map(request => request.command), [{ action: 'describeTable', provider: 'c1', namespace: 'main', table: 'orders' }]);
  assert.match(page.text(), /Records appear once this table is a live dataset\./u);
  assert.equal(page.byLabel('Filter').length, 0, 'a table of the service has no preview before it is a dataset');
  await page.click(page.button('New live dataset'));
  const form = page.find(node => node.type === 'form' && classes(node).includes('tw-dp-register'))[0];
  const partition = form.findAll((node: any) => node.type === 'select')[0];
  await page.during(() => partition.props.onChange({ currentTarget: { value: 'region' } }));
  const total = form.findAll((node: any) => node.type === 'input' && node.props.type === 'checkbox').filter((node: any) => textOf(node.parent).trim() === 'total')[0];
  await page.check(total, false);
  await page.submit(form);
  assert.equal(commands(asked, 'registerDataset').length, 0);
  const [create] = commands(asked, 'create') as Req[];
  assert.match(create!.dataset, /^ds_[0-9a-f]{32}$/u);
  assert.match(create!.operation ?? '', /^op_[0-9a-f]{32}$/u);
  assert.deepEqual(commands(asked, 'describeTable').at(-1)!.command, { action: 'describeTable', provider: 'c1', namespace: 'main', table: 'orders',
    key: ['id'], columns: ['id', 'region', 'status'] }, 'the service builds the schema over the shown columns');
  assert.deepEqual(create!.command, { action: 'create', mode: 'live', schema: built,
    backing: { kind: 'table', provider: 'c1', namespace: 'main', table: 'orders', key: ['id'], partition: 'region' } });
});

scenario('a cloud live dataset is read by the service on Web: filter, sort and keyset paging run in queryLive, and nothing says Open on LingXi Desktop', async context => {
  withDom(context);
  const { api, asked } = fake({ desktop: false, cloud: [cloudProvider()], datasets: cloudDiscovery });
  const page = await mount(still, workspace(api));
  await page.click(item(page, 'Orders live'));
  assert.doesNotMatch(page.text(), /Open on LingXi Desktop/u);
  assert.match(page.text(), /north/u);
  assert.deepEqual(commands(asked, 'queryLive').map(request => [request.dataset, request.via, request.operation, request.command]), [
    ['live1', undefined, undefined, { action: 'queryLive', query: { select: ['id', 'region', 'status', 'total'], orderBy: [{ field: 'id', dir: 'asc' }], limit: 25 } }]]);
  assert.equal(asked.some(request => request.command.action === 'list' && request.dataset === 'live1'), false, 'no stored row is listed');
  await page.click(page.button('Next page'));
  assert.deepEqual(commands(asked, 'queryLive')[1]!.command.query.after, [2]);
  await page.during(() => control(page, 'Column').props.onChange({ currentTarget: { value: 'status' } }));
  await page.type(control(page, 'Value'), 'paid');
  await page.submit(page.oneByLabel('Filter'));
  assert.deepEqual(commands(asked, 'queryLive').at(-1)!.command.query.where, { field: 'status', op: 'eq', value: 'paid' });
  assert.equal(page.has('Next page'), true);
  assert.match(page.text(), /Read live from Analytics DB/u);
  await page.click(tab(page, 'Structure'));
  assert.match(page.text(), /Analytics DB[\s\S]*Always available/u);
});

scenario('a cloud provider that is turned off reads as Offline, not Always available, wherever a live dataset names it', async context => {
  withDom(context);
  const off = { id: 'c1', name: 'Analytics DB', plane: 'cloud', online: false };
  const { api } = fake({ desktop: false, cloud: [], datasets: request => request.command.action === 'discover'
    ? { cursor: null, resources: [{ reference: { kind: 'dataset', dataset: 'live1' }, via: null, access: 'live', canShare: true, mode: 'live', provider: off }] }
    : request.command.action === 'describe' && request.dataset === 'live1' ? cloudLive({ provider: off }) : undefined });
  const page = await mount(still, workspace(api));
  await page.click(item(page, 'Orders live'));
  await page.click(tab(page, 'Structure'));
  assert.match(page.text(), /Analytics DB[\s\S]*Offline/u);
  assert.doesNotMatch(page.text(), /Always available/u);
  const d = dataText('en');
  assert.equal(liveProviderStateText({ plane: 'cloud', online: true }, d), 'Always available');
  assert.equal(liveProviderStateText({ plane: 'cloud', online: false }, d), 'Offline');
  assert.equal(liveProviderStateText({ plane: 'desktop', online: true }, d), 'Online');
  assert.equal(liveProviderStateText({ plane: 'desktop', online: false }, d), 'Offline');
});

scenario('a failed cloud read says why: busy, turned off, refused credential or an address that cannot be reached; and a lowercase query refusal is a query refusal', async context => {
  withDom(context);
  const failure = { code: '' };
  const { api } = fake({ desktop: false, cloud: [cloudProvider()], datasets: request => {
    if (request.command.action === 'queryLive' && failure.code) throw Object.assign(new Error(failure.code), { code: failure.code });
    return cloudDiscovery(request);
  } });
  const cases: [string, RegExp][] = [
    ['PROVIDER_BUSY', /The source is busy\. Try again in a moment\./u], ['PROVIDER_DISABLED', /Its owner turned this source off\./u],
    ['PROVIDER_CREDENTIAL', /The source refused its saved credential\. Its owner needs to replace it\./u],
    ['PROVIDER_ADDRESS', /The address of this source cannot be reached\./u], ['invalid_query', /That filter or sort cannot run on this data\./u],
    ['USE_QUERY_LIVE', /Could not read the data\. Try again\./u], ['PROVIDER_PLANE', /Could not read the data\. Try again\./u],
  ];
  for (const [code, message] of cases) {
    failure.code = code;
    const page = await mount(still, workspace(api));
    await page.click(item(page, 'Orders live'));
    assert.match(page.text(), message, code);
    await page.unmount();
  }
});

scenario('a member reads a shared cloud dataset through queryLive with the share, on Web, and a Mac is not needed', async context => {
  withDom(context);
  const { api, asked } = fake({ desktop: false, datasets: request => request.command.action === 'describe'
    ? cloudLive({ canManage: false, backing: { kind: 'table', provider: 'c1', key: ['id'] } }) : undefined });
  const page = await mount(still, card(api));
  await page.click(page.button('Open latest data'));
  assert.doesNotMatch(page.text(), /Open on LingXi Desktop/u);
  assert.deepEqual(commands(asked, 'queryLive').map(request => [request.dataset, request.via, request.command]),
    [['live1', 'grant1', { action: 'queryLive', query: { select: ['id', 'region', 'status', 'total'], limit: 25 } }]], 'the grant is the share; no key order and no filter');
  assert.match(page.text(), /north/u);
  assert.equal(page.byLabel('Filter').length, 0);
  await page.click(page.button('Next page'));
  assert.deepEqual(commands(asked, 'queryLive')[1]!.command.query.after, [2]);
});

scenario('a revoked share or a turned-off provider ends a member\'s read, and Retry asks the service again', async context => {
  withDom(context);
  let failure = 'LIVE_GRANT_CHANGED';
  const { api, asked } = fake({ desktop: false, datasets: request => {
    if (request.command.action === 'queryLive' && failure) throw Object.assign(new Error(failure), { code: failure });
    return request.command.action === 'describe' ? cloudLive({ canManage: false }) : undefined;
  } });
  const page = await mount(still, card(api));
  await page.click(page.button('Open latest data'));
  assert.match(page.text(), /You no longer have access to this data\./u);
  assert.equal(page.has('Retry'), false, 'a lost share is not retried');
  await page.unmount();
  failure = 'PROVIDER_DISABLED';
  const again = await mount(still, card(api));
  await again.click(again.button('Open latest data'));
  assert.match(again.text(), /Its owner turned this source off\./u);
  failure = '';
  await again.click(again.button('Retry'));
  assert.equal(commands(asked, 'queryLive').length, 3);
  assert.match(again.text(), /north/u);
});

scenario('a cloud dataset\'s report is captured by the service, on Web too: the plan continues from the newest release and no Mac is asked', async context => {
  withDom(context);
  const events: string[] = [];
  const { api, calls, asked } = fake({ desktop: false, cloud: [cloudProvider()], datasets: request => {
    const action = (request as any).action ?? request.command?.action;
    if (['prepareCapture', 'publishCapture', 'captureReport', 'share'].includes(action)) events.push(action);
    if (action === 'describe' && request.dataset === 'live1') return cloudLive({ reportHead: 'rel0' });
    if (action === 'captureReport') return { reference: { kind: 'reportRelease', dataset: 'live1', release: 'rel1' } };
    if (action === 'share') return { status: 'published' };
    return cloudDiscovery(request);
  } });
  const teams = [{ id: 'team1', name: 'Sales', memberCount: 2, role: 'owner' as const, generation: 4 }];
  const page = await mount(still, workspace(api, teams));
  await page.click(item(page, 'Orders live'));
  assert.deepEqual(page.find(node => node.type === 'button' && node.props.role === 'tab').map(textOf), ['Records', 'Structure', 'Activity', 'Share', 'Report']);
  await page.click(tab(page, 'Report'));
  assert.match(page.text(), /A report is computed in the cloud from the source and published as totals only/u);
  assert.doesNotMatch(page.text(), /computed on your Mac/u);
  await page.during(() => page.find(node => node.type === 'select' && textOf(node.parent).startsWith('Team'))[0].props.onChange({ currentTarget: { value: 'team1' } }));
  await page.during(() => page.find(node => node.type === 'select' && textOf(node.parent).startsWith('Conversation'))[0].props.onChange({ currentTarget: { value: 'room1' } }));
  const form = page.oneByClass('tw-dp-report');
  await page.during(() => form.findAll((node: any) => node.type === 'select')[0].props.onChange({ currentTarget: { value: 'status' } }));
  await page.submit(form);
  assert.deepEqual(events, ['captureReport', 'share']);
  const [capture] = commands(asked, 'captureReport') as Req[];
  assert.match(capture!.operation ?? '', /^op_[0-9a-f]{32}$/u);
  assert.deepEqual(capture!.command, { action: 'captureReport', plan: {
    provider: 'c1', providerVersion: 2, dataset: 'live1', destination: { team: 'team1', conversation: 'room1' }, audienceDigest: 'digest1',
    spec: { title: 'Orders live', partition: 'region', group: 'status', metric: { kind: 'count' } }, parent: 'rel0' } });
  assert.deepEqual(calls('capture'), [], 'no host signs it');
  const share = asked.find(request => (request as any).action === 'share') as any;
  assert.deepEqual(share.reference, { kind: 'reportRelease', dataset: 'live1', release: 'rel1' });
  assert.match(page.text(), /The report is published in the conversation\./u);
});

scenario('a failed cloud report is retried as the same report, whatever the service refused with', async context => {
  withDom(context);
  let fail = 'DATA_UNAVAILABLE';
  const { api, asked } = fake({ desktop: false, cloud: [cloudProvider()], datasets: request => {
    const action = (request as any).action ?? request.command?.action;
    if (action === 'captureReport' && fail) throw Object.assign(new Error(fail), { code: fail });
    if (action === 'captureReport') return { reference: { kind: 'reportRelease', dataset: 'live1', release: 'rel2' } };
    if (action === 'share') return { status: 'published' };
    return cloudDiscovery(request);
  } });
  const teams = [{ id: 'team1', name: 'Sales', memberCount: 2, role: 'owner' as const, generation: 4 }];
  const page = await mount(still, workspace(api, teams));
  await page.click(item(page, 'Orders live'));
  await page.click(tab(page, 'Report'));
  await page.during(() => page.find(node => node.type === 'select' && textOf(node.parent).startsWith('Team'))[0].props.onChange({ currentTarget: { value: 'team1' } }));
  await page.during(() => page.find(node => node.type === 'select' && textOf(node.parent).startsWith('Conversation'))[0].props.onChange({ currentTarget: { value: 'room1' } }));
  const form = page.oneByClass('tw-dp-report');
  await page.during(() => form.findAll((node: any) => node.type === 'select')[0].props.onChange({ currentTarget: { value: 'status' } }));
  await page.submit(form);
  fail = 'PROVIDER_CREDENTIAL';
  await page.submit(form);
  assert.match(page.text(), /The server refused the credential/u);
  fail = '';
  await page.submit(form);
  const sent = commands(asked, 'captureReport') as Req[];
  assert.equal(sent.length, 3);
  assert.deepEqual(new Set(sent.map(request => request.operation)).size, 1, 'a retry is the same report');
  assert.match(page.text(), /The report is published/u);
});

// ---------------------------------------------------------------------------------------------------- an IPv6-only host

scenario("Supabase's direct host, which has only an IPv6 address, points to the session pooler before anything is sent", async context => {
  withDom(context);
  const { api } = fake({ desktop: false });
  const page = await mount(still, workspace(api));
  await page.click(page.button('+Add provider'));
  const hint = /Supabase's direct host has only an IPv6 address.*Session pooler host under Connect/u;
  assert.doesNotMatch(page.text(), hint);
  await page.type(inputIn(fieldOf(page, 'Host')), 'db.ujzrsrkvculdvkicgftv.supabase.co');
  assert.match(page.text(), hint);
  await page.type(inputIn(fieldOf(page, 'Host')), 'aws-0-us-west-1.pooler.supabase.com');
  assert.doesNotMatch(page.text(), hint);
});

// ---------------------------------------------------------------------------------------------------- the CA certificate

const certificateBox = (page: Page) => inputIn(fieldOf(page, 'CA certificate'), 'textarea');
const fileInput = (page: Page) => page.find(node => node.type === 'input' && node.props.type === 'file')[0];

scenario('a CA certificate is optional, pasted or read from a file in the page, checked before anything is sent, and sent with the connection and never with the credential', async context => {
  withDom(context);
  const { api, asked } = fake({ desktop: false });
  const page = await mount(still, workspace(api));
  await page.click(page.button('+Add provider'));
  const form = page.find(node => node.type === 'form' && classes(node).includes('tw-dp-form'))[0];
  assert.match(page.text(), /Needed when the server's certificate is signed by the provider's own CA, for example Supabase \(download its CA from the Supabase dashboard\)\./u);
  assert.ok(textOf(fieldOf(page, 'CA certificate')).startsWith('CA certificate (optional)'));
  assert.equal(page.find(node => node.type === 'button' && textOf(node) === 'Remove certificate').length, 0, 'nothing to remove yet');
  await page.type(inputIn(fieldOf(page, 'Name')), 'Supabase');
  await page.type(inputIn(fieldOf(page, 'Host')), 'db.example.supabase.co');
  await page.type(inputIn(fieldOf(page, 'Database')), 'postgres');
  await page.type(inputIn(fieldOf(page, 'User')), 'reader');
  await page.type(inputIn(fieldOf(page, 'Password')), 'pw');
  // Text that is not a certificate, a private key and a file that is too big are refused in the page.
  await page.type(certificateBox(page), 'not a certificate');
  assert.match(page.text(), /Enter a CA certificate as PEM text, starting with -----BEGIN CERTIFICATE-----\./u);
  await page.submit(form);
  await page.type(certificateBox(page), `${ROOT}\n-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----`);
  await page.submit(form);
  await page.type(certificateBox(page), `${ROOT}\n${'A'.repeat(17_000)}`);
  assert.match(page.text(), /The certificate is larger than 16 KB\./u);
  await page.submit(form);
  assert.equal(commands(asked, 'registerProvider').length, 0, 'nothing was sent');
  // A file bigger than 16 KB is not read at all.
  let read = 0;
  await page.during(() => fileInput(page).props.onChange({ currentTarget: { files: [{ size: 20_000, text: async () => { read++; return ROOT; } }], value: 'C:\\fakepath\\big.pem' } }));
  assert.match(page.text(), /The certificate is larger than 16 KB\./u);
  assert.equal(read, 0);
  // A file in the page is read as text.
  await page.during(() => fileInput(page).props.onChange({ currentTarget: { files: [{ size: ROOT.length, text: async () => ROOT }], value: 'C:\\fakepath\\supabase.crt' } }));
  assert.equal(certificateBox(page).props.value, ROOT);
  assert.match(page.text(), /Certificate added/u);
  await page.during(() => fileInput(page).props.onChange({ currentTarget: { files: [{ size: 10, text: async () => { throw new Error('unreadable'); } }], value: 'x' } }));
  assert.match(page.text(), /The certificate file could not be read\./u);
  // Pasting also works, and so does taking it away again.
  await page.type(certificateBox(page), `  ${ROOT}\n`);
  await page.click(page.button('Remove certificate'));
  assert.equal(certificateBox(page).props.value, '');
  await page.type(certificateBox(page), ROOT);
  await page.submit(form);
  const [register] = commands(asked, 'registerProvider') as Req[];
  assert.deepEqual({ ...register!.command, provider: undefined }, { action: 'registerProvider', provider: undefined, plane: 'cloud', kind: 'postgres', name: 'Supabase',
    connection: { host: 'db.example.supabase.co', port: 5432, database: 'postgres', user: 'reader', ca: ROOT }, secret: 'pw' });
});

scenario('on Desktop a certificate is chosen in the system dialog, for a provider on this Mac and for one in the cloud, and is not a secret of the keychain', async context => {
  withDom(context);
  const { api, calls, asked } = fake();
  const page = await mount(still, workspace(api));
  await page.click(page.button('+Add provider'));
  const form = page.find(node => node.type === 'form' && classes(node).includes('tw-dp-form'))[0];
  assert.equal(fileInput(page), undefined, 'the dialog of the Mac reads the file, not the page');
  await page.type(inputIn(fieldOf(page, 'Name')), 'Supabase');
  await page.type(inputIn(fieldOf(page, 'Host')), 'db.example.supabase.co');
  await page.type(inputIn(fieldOf(page, 'Database')), 'postgres');
  await page.type(inputIn(fieldOf(page, 'User')), 'reader');
  await page.type(inputIn(fieldOf(page, 'Password')), 'pw');
  await page.click(page.button('Choose certificate file…'));
  assert.equal(calls('pickCertificate').length, 1);
  assert.equal(certificateBox(page).props.value, ROOT);
  assert.match(page.text(), /Certificate added/u);
  await page.submit(form);
  assert.deepEqual(calls('add'), [{ name: 'Supabase', connection: { kind: 'postgres', host: 'db.example.supabase.co', port: 5432, database: 'postgres', user: 'reader', password: 'pw', ca: ROOT, tls: 'verify' } }]);
  assert.equal(commands(asked, 'registerProvider').length, 0, 'the Mac is asked, not the service');

  // The same dialog serves the cloud form: the main process reads the file, and the page sends the text to the service.
  await page.click(page.button('+Add provider'));
  const radios = page.find(node => node.type === 'input' && node.props.type === 'radio');
  await page.check(radios[1], true);
  await page.type(inputIn(fieldOf(page, 'Name')), 'Cloud Supabase');
  await page.type(inputIn(fieldOf(page, 'Host')), 'db.example.supabase.co');
  await page.type(inputIn(fieldOf(page, 'Database')), 'postgres');
  await page.type(inputIn(fieldOf(page, 'User')), 'reader');
  await page.type(inputIn(fieldOf(page, 'Password')), 'pw');
  await page.click(page.button('Choose certificate file…'));
  assert.equal(calls('pickCertificate').length, 2);
  await page.submit(page.find(node => node.type === 'form' && classes(node).includes('tw-dp-form'))[0]);
  const [register] = commands(asked, 'registerProvider') as Req[];
  assert.deepEqual(register!.command.connection, { host: 'db.example.supabase.co', port: 5432, database: 'postgres', user: 'reader', ca: ROOT });
  assert.equal(register!.command.secret, 'pw');

  // A dialog that cannot read the file says so and leaves the box as it was.
  const failing = fake({ providers: { pickCertificate: () => { throw new Error('INVALID_INPUT'); } } });
  const second = await mount(still, workspace(failing.api));
  await second.click(second.button('+Add provider'));
  await second.click(second.button('Choose certificate file…'));
  assert.match(second.text(), /The certificate file could not be read\./u);
  assert.equal(certificateBox(second).props.value, '');
});

scenario('a cloud provider shows that a CA certificate is set, and its connection can add, replace and remove it', async context => {
  withDom(context);
  const { api, asked } = fake({ desktop: false, cloud: [cloudProvider({ connection: { host: 'db.example.com', port: 5432, database: 'app', user: 'reader', ca: ROOT } })], datasets: cloudDiscovery });
  const page = await mount(still, workspace(api));
  await page.click(providerHead(page, 'Analytics DB'));
  const facts = page.oneByClass('tw-dp-facts').findAll((node: any) => node.type === 'div').map(textOf);
  assert.deepEqual(facts, ['TypePostgreSQL', 'StatusAlways available', 'Connected toreader@db.example.com', 'CredentialCredential set', 'CA certificateCertificate added']);
  const update = async (change: (page: Page) => Promise<void>) => {
    await page.click(page.button('Change connection'));
    await change(page);
    await page.submit(page.find(node => node.type === 'form' && classes(node).includes('tw-dp-form'))[0]);
  };
  // The saved certificate is in the box, the credential is not asked for, and an unchanged connection sends nothing.
  await page.click(page.button('Change connection'));
  assert.equal(certificateBox(page).props.value, ROOT);
  assert.equal(page.find(node => node.type === 'label' && textOf(node).startsWith('Password')).length, 0);
  await page.submit(page.find(node => node.type === 'form' && classes(node).includes('tw-dp-form'))[0]);
  assert.equal(commands(asked, 'updateProvider').length, 0);
  // Replace it.
  await page.click(page.button('Change connection'));
  await page.type(certificateBox(page), OTHER_ROOT);
  await page.submit(page.find(node => node.type === 'form' && classes(node).includes('tw-dp-form'))[0]);
  const connection = { host: 'db.example.com', port: 5432, database: 'app', user: 'reader' };
  assert.deepEqual(commands(asked, 'updateProvider')[0]!.command, { action: 'updateProvider', provider: 'c1', expectedVersion: 2, connection: { ...connection, ca: OTHER_ROOT } });
  // Remove it: the whole connection again, without `ca`.
  await update(async current => { await current.click(current.button('Remove certificate')); });
  assert.deepEqual(commands(asked, 'updateProvider')[1]!.command, { action: 'updateProvider', provider: 'c1', expectedVersion: 2, connection });
  assert.equal(JSON.stringify(commands(asked, 'updateProvider')).includes('secret'), false, 'a connection change never carries the credential');
  // Add one to a provider that has none.
  const bare = fake({ desktop: false, cloud: [cloudProvider()], datasets: cloudDiscovery });
  const other = await mount(still, workspace(bare.api));
  await other.click(providerHead(other, 'Analytics DB'));
  assert.equal(other.oneByClass('tw-dp-facts').findAll((node: any) => node.type === 'div').length, 4, 'no certificate, no row');
  await other.click(other.button('Change connection'));
  await other.type(certificateBox(other), ROOT);
  await other.submit(other.find(node => node.type === 'form' && classes(node).includes('tw-dp-form'))[0]);
  assert.deepEqual(commands(bare.asked, 'updateProvider')[0]!.command, { action: 'updateProvider', provider: 'c1', expectedVersion: 2, connection: { ...connection, ca: ROOT } });
});

scenario('editing a provider on this Mac shows its saved CA certificate and keeps it unless it is replaced or removed', async context => {
  withDom(context);
  const { api, calls } = fake({ rows: [provider('p1', { ca: ROOT })] });
  const page = await mount(still, workspace(api));
  await page.click(page.find(node => node.type === 'button' && classes(node).includes('tw-dp-head-item') && textOf(node).startsWith('Warehouse'))[0]);
  assert.match(textOf(page.oneByClass('tw-dp-facts')), /CA certificateCertificate added/u);
  const open = async () => {
    await page.click(page.button('Edit'));
    return page.find(node => node.type === 'form' && classes(node).includes('tw-dp-form'))[0];
  };
  const fill = async () => {
    await page.check(page.find(node => node.type === 'input' && node.props.type === 'checkbox' && textOf(node.parent).includes('Change the connection'))[0], true);
    await page.type(inputIn(fieldOf(page, 'Host')), 'db2.local');
    await page.type(inputIn(fieldOf(page, 'Database')), 'shop');
    await page.type(inputIn(fieldOf(page, 'User')), 'ro');
  };
  // Not changing the connection says so, and sends nothing of the certificate.
  let form = await open();
  assert.match(page.text(), /CA certificate: Certificate added/u);
  await page.type(inputIn(fieldOf(page, 'Name')), 'Warehouse 2');
  await page.submit(form);
  assert.deepEqual(calls('update'), [{ provider: 'p1', expectedVersion: 3, name: 'Warehouse 2' }]);
  // Changing the connection with the box left alone does not mention the certificate, so the Mac keeps it.
  form = await open();
  await fill();
  assert.equal(certificateBox(page).props.value, ROOT);
  assert.match(page.text(), /Certificate added/u);
  await page.submit(form);
  assert.equal('ca' in calls('update')[1].connection, false);
  // A new one replaces it, and an emptied box removes it.
  form = await open();
  await fill();
  await page.type(certificateBox(page), OTHER_ROOT);
  await page.submit(form);
  assert.equal(calls('update')[2].connection.ca, OTHER_ROOT);
  form = await open();
  await fill();
  await page.click(page.button('Remove certificate'));
  await page.submit(form);
  assert.equal(calls('update')[3].connection.ca, null);
});

for (const code of ['DATA_ACCESS_REQUIRED', 'LIVE_GRANT_CHANGED']) scenario('revoked shared query clears rows and paging for ' + code, async context => {
  withDom(context);
  let revoked = false;
  const { api, calls } = fake({
    datasets: request => request.command.action === 'describe' ? live({ canManage: false }) : undefined,
    providers: { query: () => { if (revoked) throw Object.assign(new Error(code), { code }); return pages.first; } },
  });
  const page = await mount(still, card(api));
  await page.click(page.button('Open latest data'));
  assert.match(page.text(), /north/u);
  revoked = true;
  await page.click(page.button('Next page'));
  assert.doesNotMatch(page.text(), /north|Next page|Previous page/u);
  revoked = false;
  await page.click(page.button('Refresh'));
  assert.equal(calls('query').at(-1).query.after, undefined);
});
