import assert from 'node:assert/strict';
import test from 'node:test';
import type { CatalogColumn, CatalogTable, ProviderForm, ProviderRow, QueryCapabilities } from '../../../packages/teams/data-providers.js';
import { PROVIDER_FORMS } from '../../../packages/teams/data-providers.js';
import { DATA_KEYS, DATA_ROWS, dataText } from '../../../packages/teams/data-text.js';
import {
  canPage, columnKind, connectionOf, discoveredDataset, filterOps, filterValue, formDefaults, gridQuery, keyCandidates, liveFailure, missingFields,
  parseSelection, partitionCandidates, partitionList, partitionsOffered, providerFailure, providerNodes, providerState, registerDraftOf, registerInput,
  registerProblem, reportColumns, reportProblem, reportSpecOf, selectionKey, shareModes, withColumns, type ReportDraft,
} from '../../../packages/teams/provider-model.js';

const caps = (query: Partial<QueryCapabilities> = {}): ProviderRow['capabilities'] => ({
  catalog: true, query: { aggregate: true, or: true, startsWith: true, keyset: true, ...query }, snapshot: false, write: null,
});
const row = (provider: string, patch: Partial<ProviderRow> = {}): ProviderRow => ({
  provider, plane: 'desktop', kind: 'postgres', name: provider, device: 'Mac A', version: 1, registered: true, enabled: true, online: true, capabilities: caps(), mine: true, ...patch,
});
const column = (name: string, shape: Record<string, unknown>, patch: Partial<CatalogColumn> = {}): CatalogColumn => ({ name, shape, nullable: false, native: 'x', ...patch });
const orders: CatalogTable = {
  name: 'orders', kind: 'table', key: ['id'],
  columns: [column('id', { type: 'integer' }), column('region', { type: 'string' }), column('status', { type: ['string', 'null'] }, { nullable: true }),
    column('total', { type: 'number' }), column('placed', { type: 'string', format: 'date-time' }), column('blob', { type: 'string' }, { supported: false })],
};

// ---------------------------------------------------------------------------------------------------- grouping providers

test('a provider is online, offline, off, on another computer or never registered, in that order of precedence', () => {
  assert.equal(providerState(row('a')), 'online');
  assert.equal(providerState(row('a', { online: false })), 'offline');
  assert.equal(providerState(row('a', { enabled: false })), 'disabled');
  assert.equal(providerState(row('a', { registered: false, version: 0 })), 'unregistered');
  assert.equal(providerState(row('a', { mine: false, enabled: false })), 'elsewhere');
});

test('provider groups are listed by name; only one configured here, registered and on can be browsed; providers only live datasets name come last', () => {
  const nodes = providerNodes(
    [row('p2', { name: 'Warehouse' }), row('p1', { name: 'Analytics', mine: false }), row('p3', { name: 'Archive', enabled: false })],
    new Map([['p9', { id: 'p9', name: 'Friend DB', plane: 'desktop', online: true }], ['p2', { id: 'p2', name: 'Warehouse', plane: 'desktop', online: true }]]),
  );
  assert.deepEqual(nodes.map(node => [node.name, node.state, node.browsable]), [
    ['Analytics', 'elsewhere', false], ['Archive', 'disabled', false], ['Warehouse', 'online', true], ['Friend DB', 'online', false],
  ]);
  assert.equal(nodes.at(-1)!.kind, undefined, 'a provider known only from a live dataset has no configuration to show');
  // Web lists no providers: the live datasets still name theirs.
  assert.deepEqual(providerNodes(undefined, new Map([['p9', { id: 'p9', name: 'Friend DB', plane: 'desktop', online: false }]])).map(node => [node.name, node.state, node.browsable]), [['Friend DB', 'offline', false]]);
});

test('a discovered row is an own dataset, live when it names the provider it reads through; shared rows are not listed', () => {
  assert.deepEqual(discoveredDataset({ reference: { kind: 'dataset', dataset: 'd1' }, via: null }), { dataset: 'd1', live: false });
  assert.deepEqual(discoveredDataset({ reference: { kind: 'dataset', dataset: 'd2' }, mode: 'live', provider: { id: 'p', name: 'Shop', plane: 'desktop', online: true } }),
    { dataset: 'd2', live: true, provider: { id: 'p', name: 'Shop', plane: 'desktop', online: true } });
  assert.deepEqual(discoveredDataset({ reference: { kind: 'dataset', dataset: 'd3' }, mode: 'live', provider: null }), { dataset: 'd3', live: false }, 'no provider name, no group');
  assert.equal(discoveredDataset({ reference: { kind: 'dataset', dataset: 'd4' }, via: 'grant' }), undefined);
  assert.equal(discoveredDataset({ reference: { kind: 'record' } }), undefined);
});

test('a selection survives being a list key, including a table whose name has separators', () => {
  for (const selection of [
    { kind: 'dataset', dataset: 'ds_1' }, { kind: 'provider', provider: 'p-1' },
    { kind: 'table', provider: 'p1', namespace: 'public', table: 'weird/name:with "quotes"' },
    { kind: 'table', provider: 'p1', namespace: '', table: 'orders.csv' },
  ] as const) assert.deepEqual(parseSelection(selectionKey(selection)), selection);
  assert.equal(parseSelection('x:1'), undefined);
  assert.equal(parseSelection('t:[1,2]'), undefined);
  assert.equal(parseSelection('t:nope'), undefined);
});

// ---------------------------------------------------------------------------------------------------- capabilities

test('a column offers the comparisons the provider can run: equality for scalars, a prefix match on text only with startsWith', () => {
  assert.equal(columnKind({ type: 'integer' }), 'integer');
  assert.equal(columnKind({ type: ['string', 'null'] }), 'text');
  assert.equal(columnKind({ type: 'string', format: 'date-time' }), 'datetime');
  assert.equal(columnKind({ type: 'string', format: 'uuid' }), 'other');
  assert.equal(columnKind({ type: 'string', enum: ['a'] }), 'other');
  assert.equal(columnKind({ type: 'object' }), 'other');
  assert.deepEqual(filterOps(caps().query, 'text'), ['eq', 'startsWith']);
  assert.deepEqual(filterOps(caps({ startsWith: false }).query, 'text'), ['eq']);
  assert.deepEqual(filterOps(caps().query, 'integer'), ['eq']);
  assert.deepEqual(filterOps(caps().query, 'other'), []);
  assert.equal(canPage(caps({ keyset: false }).query), false);
  assert.equal(canPage(caps().query), true);
  assert.equal(canPage(undefined), true, 'a provider whose capabilities are unknown is tried');
});

test('a filter box holds typed values, and text that does not fit its column sends nothing', () => {
  assert.equal(filterValue('integer', ' 42 '), 42);
  assert.equal(filterValue('integer', '4.2'), undefined);
  assert.equal(filterValue('number', '4.2'), 4.2);
  assert.equal(filterValue('number', ''), undefined);
  assert.equal(filterValue('boolean', 'true'), true);
  assert.equal(filterValue('boolean', 'yes'), undefined);
  assert.equal(filterValue('text', ' a '), ' a ', 'text keeps its spaces');
  assert.equal(filterValue('text', ''), undefined);
  assert.equal(filterValue('other', 'x'), undefined);
});

test('a grid page selects the shown columns, filters, sorts with the key as tie-break, and continues by keyset', () => {
  const kinds = { id: 'integer', region: 'text', total: 'number' } as const;
  const base = { columns: ['id', 'region', 'total'], kinds, key: ['id'] };
  assert.deepEqual(gridQuery(base), { select: ['id', 'region', 'total'], orderBy: [{ field: 'id', dir: 'asc' }], limit: 25 });
  assert.deepEqual(gridQuery({ ...base, filter: { field: 'region', op: 'startsWith', text: 'no' }, sort: { field: 'total', dir: 'desc' }, after: [9, 2], limit: 10 }), {
    select: ['id', 'region', 'total'], where: { field: 'region', op: 'startsWith', value: 'no' },
    orderBy: [{ field: 'total', dir: 'desc' }, { field: 'id', dir: 'asc' }], limit: 10, after: [9, 2],
  });
  assert.deepEqual(gridQuery({ ...base, sort: { field: 'id', dir: 'desc' } }).orderBy, [{ field: 'id', dir: 'desc' }], 'the key is not sorted twice');
  assert.equal('where' in gridQuery({ ...base, filter: { field: 'total', op: 'eq', text: 'abc' } }), false, 'a value that does not fit is not sent');
  assert.equal('orderBy' in gridQuery({ columns: ['a'], kinds: {} }), false, 'a view without a key is read in the provider\'s order');
});

// ---------------------------------------------------------------------------------------------------- a new live dataset

test('registering starts from the table\'s primary key, every readable column and no partition', () => {
  assert.deepEqual(registerDraftOf(orders), { key: ['id'], partition: '', columns: ['id', 'region', 'status', 'total', 'placed'] });
  assert.deepEqual(registerDraftOf({ ...orders, key: ['id', 'blob'] }).key, [], 'a key column that cannot be read is chosen again');
  assert.deepEqual(registerDraftOf({ ...orders, key: [] }).key, []);
});

test('key columns are never empty, the partition is a shown text column, and narrowing the columns drops what depends on them', () => {
  const draft = { ...registerDraftOf(orders), partition: 'region' };
  assert.deepEqual(keyCandidates(orders, draft), ['id', 'region', 'total', 'placed']);
  assert.deepEqual(partitionCandidates(orders, draft), ['region', 'status'], 'a nullable text column can partition; a date or number cannot');
  assert.equal(registerProblem(orders, draft), undefined);
  assert.equal(registerProblem(orders, { ...draft, key: [] }), 'key');
  assert.equal(registerProblem(orders, { ...draft, key: ['status'] }), 'key', 'a nullable column cannot identify a row');
  assert.equal(registerProblem(orders, { ...draft, partition: 'total' }), 'partition');
  assert.equal(registerProblem(orders, { ...draft, columns: [] }), 'columns');
  assert.deepEqual(withColumns(orders, draft, ['id', 'total']), { key: ['id'], partition: '', columns: ['id', 'total'] });
  assert.deepEqual(withColumns(orders, draft, ['total', 'region']).key, []);
});

test('the registration names the table and leaves out what is the default', () => {
  const draft = registerDraftOf(orders);
  assert.deepEqual(registerInput('p1', 'public', orders, draft), { provider: 'p1', namespace: 'public', table: 'orders', key: ['id'] });
  assert.deepEqual(registerInput('p1', 'public', orders, { ...draft, partition: 'region', columns: ['id', 'region'] }),
    { provider: 'p1', namespace: 'public', table: 'orders', key: ['id'], columns: ['id', 'region'], partition: 'region' });
});

// ---------------------------------------------------------------------------------------------------- sharing

test('a live dataset is shared for reading only; a stored one keeps its choices by access', () => {
  assert.deepEqual(shareModes({ kind: 'dataset', access: 'edit', live: true }), ['live']);
  assert.deepEqual(shareModes({ kind: 'dataset', access: 'edit', live: false }), ['pinned', 'live', 'edit']);
  assert.deepEqual(shareModes({ kind: 'dataset', access: 'live', live: false }), ['pinned', 'live']);
  assert.deepEqual(shareModes({ kind: 'record', access: 'edit', live: false }), ['pinned']);
  assert.deepEqual(shareModes({ kind: 'dataset', access: 'pinned', live: false }), ['pinned']);
});

test('partitions are offered for a stored dataset, and for a live one only when it has a partition column', () => {
  assert.equal(partitionsOffered({ live: false, backing: { kind: 'stored' } as never }), true);
  assert.equal(partitionsOffered({ live: true, backing: { partition: 'region' } }), true);
  assert.equal(partitionsOffered({ live: true, backing: {} }), false);
  assert.equal(partitionsOffered({ live: true, backing: null }), false);
  assert.equal(partitionsOffered({ live: true }), false);
});

// ---------------------------------------------------------------------------------------------------- errors

test('an offline owner is its own state, apart from a missing host, lost access, a query that cannot run and a source that is gone', () => {
  assert.equal(liveFailure('OWNER_OFFLINE'), 'offline');
  assert.equal(liveFailure('PROVIDER_OFFLINE'), 'offline');
  assert.equal(liveFailure('DATA_HOST_UNAVAILABLE'), 'host');
  assert.equal(liveFailure('CREDENTIAL_STORE_UNAVAILABLE'), 'host');
  assert.equal(liveFailure('LIVE_GRANT_CHANGED'), 'access');
  assert.equal(liveFailure('PROVIDER_DENIED'), 'access');
  assert.equal(liveFailure('PROJECTION_EXCEEDS_GRANT'), 'query');
  assert.equal(liveFailure('INVALID_QUERY'), 'query');
  assert.equal(liveFailure('NOT_LIVE_DATASET'), 'gone');
  assert.equal(liveFailure('DATA_UNAVAILABLE'), 'other');
});

test('removing a provider that live datasets read through is told apart from every other failure', () => {
  assert.equal(providerFailure('PROVIDER_IN_USE'), 'inUse');
  assert.equal(providerFailure('CREDENTIAL_STORE_UNAVAILABLE'), 'keychain');
  assert.equal(providerFailure('DATA_HOST_UNAVAILABLE'), 'host');
  assert.equal(providerFailure('INVALID_INPUT'), 'invalid');
  assert.equal(providerFailure('DATA_CONFLICT'), 'conflict');
  assert.equal(providerFailure('SOMETHING'), 'other');
  const d = dataText('en');
  assert.match(d('e_in_use'), /Delete the live datasets/u);
  assert.equal(dataText('en')('l_offline'), 'The owner\'s Mac is offline.');
});

// ---------------------------------------------------------------------------------------------------- the provider form

const formOf = (kind: ProviderForm['kind']): ProviderForm => PROVIDER_FORMS.find(form => form.kind === kind)!;

test('a form starts from the defaults of its fields, never from a stored secret, and names the required fields still empty', () => {
  assert.deepEqual(formDefaults(formOf('postgres')), { host: '', port: '5432', database: '', user: '', password: '', tls: 'verify' });
  assert.deepEqual(missingFields(formOf('postgres'), formDefaults(formOf('postgres'))), ['host', 'database', 'user']);
  assert.deepEqual(missingFields(formOf('postgres'), { ...formDefaults(formOf('postgres')), host: 'db', database: 'shop', user: 'ro' }), [], 'the password is optional');
  assert.deepEqual(missingFields(formOf('sqlite'), {}), ['location']);
  assert.deepEqual(missingFields(formOf('sqlite'), { location: { pick: 't', path: '/x.sqlite' } }), []);
  assert.deepEqual(missingFields(formOf('redis'), { url: ' ', prefix: 'app:' }), ['url']);
});

test('the connection carries typed values, leaves out empty optional fields, and sends a picked location as its token only', () => {
  assert.deepEqual(connectionOf('postgres', { host: ' db.local ', port: '', database: 'shop', user: 'ro', password: ' pw ', tls: 'local' }),
    { kind: 'postgres', host: 'db.local', database: 'shop', user: 'ro', password: ' pw ', tls: 'local' });
  assert.deepEqual(connectionOf('mysql', { host: 'h', port: '3307', database: 'd', user: 'u', password: '', tls: 'verify' }),
    { kind: 'mysql', host: 'h', port: 3307, database: 'd', user: 'u', password: '', tls: 'verify' });
  assert.deepEqual(connectionOf('files', { location: { pick: 'tok', path: '/Users/me/data' } }), { kind: 'files', location: { pick: 'tok' } });
  assert.deepEqual(connectionOf('mongodb', { uri: ' mongodb://h/db ', database: '', tls: 'verify' }), { kind: 'mongodb', uri: 'mongodb://h/db', tls: 'verify' });
  assert.deepEqual(connectionOf('redis', { url: 'rediss://h', prefix: 'app:', value: 'hash', tls: 'verify' }), { kind: 'redis', url: 'rediss://h', prefix: 'app:', value: 'hash', tls: 'verify' });
});

// ---------------------------------------------------------------------------------------------------- reports

const properties = { id: { type: 'integer' }, region: { type: 'string' }, status: { type: 'string' }, total: { type: 'number' }, qty: { type: 'integer' }, placed: { type: 'string', format: 'date-time' } };
const draft = (patch: Partial<ReportDraft> = {}): ReportDraft => ({ title: 'Orders by status', group: 'status', partition: 'region', metric: 'count', field: '', scale: '2', ...patch });

test('a report groups and partitions by text columns and sums numeric ones', () => {
  const columns = reportColumns(properties);
  assert.deepEqual(columns.texts, ['region', 'status']);
  assert.deepEqual(columns.numbers, [{ name: 'id', integer: true }, { name: 'total', integer: false }, { name: 'qty', integer: true }]);
  assert.equal(reportProblem(draft(), columns), undefined);
  assert.equal(reportProblem(draft({ title: ' ' }), columns), 'title');
  assert.equal(reportProblem(draft({ group: 'qty' }), columns), 'group');
  assert.equal(reportProblem(draft({ partition: '' }), columns), 'partition');
  assert.equal(reportProblem(draft({ partition: 'status' }), columns), 'same');
  assert.equal(reportProblem(draft({ metric: 'sum', field: 'region' }), columns), 'field');
  assert.equal(reportProblem(draft({ metric: 'sum', field: 'total', scale: '13' }), columns), 'scale');
  assert.equal(reportProblem(draft({ metric: 'sum', field: 'qty', scale: 'x' }), columns), undefined, 'an integer column ignores the scale');
});

test('the report spec is what the host runs and signs: count, or a sum with the scale of its column', () => {
  const columns = reportColumns(properties);
  assert.deepEqual(reportSpecOf(draft({ title: '  Orders  ' }), columns), { title: 'Orders', partition: 'region', group: 'status', metric: { kind: 'count' } });
  assert.deepEqual(reportSpecOf(draft({ metric: 'sum', field: 'total', scale: '2' }), columns).metric, { kind: 'sum', field: 'total', scale: 2 });
  assert.deepEqual(reportSpecOf(draft({ metric: 'sum', field: 'qty', scale: '5' }), columns).metric, { kind: 'sum', field: 'qty', scale: 0 });
  assert.throws(() => reportSpecOf(draft({ group: '' }), columns), /INVALID_REPORT/u);
  assert.deepEqual(partitionList(' north, south ,,north'), ['north', 'south']);
});

// ---------------------------------------------------------------------------------------------------- text

test('every provider string has all five languages, the same placeholders in each, and no iOS placeholder', () => {
  const placeholders = (text: string): string[] => (text.match(/%\d\$[sd]/gu) ?? []).sort();
  for (const key of DATA_KEYS) {
    const rows = DATA_ROWS[key];
    assert.equal(rows.length, 5, key);
    for (const text of rows) {
      assert.notEqual(text.trim(), '', key);
      assert.doesNotMatch(text, /%@|%lld/u, key);
      assert.deepEqual(placeholders(text), placeholders(rows[0]!), key);
    }
  }
  assert.equal(dataText('zh-TW')('add_provider'), '新增資料來源');
  assert.equal(dataText('ja')('add_provider'), 'プロバイダを追加');
  assert.equal(dataText('en')('r_title_fmt', 'orders'), 'New live dataset from orders');
});

test('Traditional Chinese uses Taiwan vocabulary, not the Simplified wording', () => {
  for (const key of DATA_KEYS) {
    const text = DATA_ROWS[key][2]!;
    assert.doesNotMatch(text, /数据|服务器|文件夹|软件|信息|设置|默认|网络|[确认消删]/u, key);
  }
});
