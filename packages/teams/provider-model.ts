import { CA_MAX_CHARACTERS } from './data-providers.js';
import type {
  CatalogColumn, CatalogTable, CloudProviderRow, DataQuery, ObjectsStyle, PickedPath, ProviderConnectionInput, ProviderForm, ProviderKind, ProviderRow,
  QueryCapabilities, QueryScalar, ProviderPlane, ProviderTls, RegisterDatasetInput, ReportSpec,
} from './data-providers.js';

/**
 * The pure part of the provider views: how providers and live datasets are grouped, what a provider's capabilities allow, the
 * queries the table and record grids send, the registration and report forms, and how an error code reads. No React and no
 * network, so it is tested on its own (`provider-model.test.ts`).
 */

// ------------------------------------------------------------------------------------------------------ providers

/** What the sidebar says about a provider. `elsewhere` was added on another computer: listed, never browsed here. */
export type ProviderState = 'online' | 'offline' | 'disabled' | 'elsewhere' | 'unregistered';

/** A provider as a live dataset's `describe` and `discover` name it. */
export interface LiveProvider { id: string; name: string; plane: ProviderPlane; online: boolean }

export interface ProviderNode {
  id: string;
  name: string;
  /** `cloud`: the Data service runs it, so it is available while it is on. `desktop`: its owner's computer runs it. */
  plane: ProviderPlane;
  /** Only a provider this account lists with its configuration knows its kind. */
  kind?: ProviderKind;
  state: ProviderState;
  /** Its tables can be read here: a cloud provider that is on, or one configured on this computer, registered and on. */
  browsable: boolean;
  /** A provider of the desktop plane that this computer lists. */
  row?: ProviderRow;
  /** A provider of the cloud plane. */
  cloud?: CloudProviderRow;
}

export function providerState(row: ProviderRow): ProviderState {
  if (!row.mine) return 'elsewhere';
  if (!row.registered) return 'unregistered';
  if (!row.enabled) return 'disabled';
  return row.online ? 'online' : 'offline';
}

/** A cloud provider is on or off; it has no computer to be offline. */
export function cloudState(row: Pick<CloudProviderRow, 'enabled'>): ProviderState { return row.enabled ? 'online' : 'disabled'; }

/**
 * The provider groups under LingXi Cloud: every provider this account lists, of either plane, by name, then the providers only live
 * datasets name (a desktop provider of another account's share, or one the account no longer lists). Those cannot be browsed here.
 * `rows` are the desktop providers this computer lists (none on Web); `cloud` are the ones the Data service runs.
 */
export function providerNodes(rows: readonly ProviderRow[] | undefined, cloud: readonly CloudProviderRow[] | undefined, seen: ReadonlyMap<string, LiveProvider>): ProviderNode[] {
  const nodes: ProviderNode[] = [
    ...(rows ?? []).map((row): ProviderNode => ({ id: row.provider, name: row.name, plane: 'desktop', kind: row.kind, state: providerState(row),
      browsable: row.mine && row.registered && row.enabled, row })),
    ...(cloud ?? []).map((row): ProviderNode => ({ id: row.provider, name: row.name, plane: 'cloud', kind: row.kind, state: cloudState(row), browsable: row.enabled, cloud: row })),
  ].sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
  const known = new Set(nodes.map(node => node.id));
  const rest = [...seen.values()].filter(provider => !known.has(provider.id)).sort((left, right) => left.name.localeCompare(right.name));
  for (const provider of rest) nodes.push({ id: provider.id, name: provider.name, plane: provider.plane, state: provider.online ? 'online' : 'offline', browsable: false });
  return nodes;
}

export interface DiscoveredDataset { dataset: string; live: boolean; provider?: LiveProvider }

/** The own dataset a `discover` row lists, with the provider it reads through when it is live. Shared datasets and other kinds of reference are not. */
export function discoveredDataset(resource: { reference?: { kind?: string; dataset?: string }; via?: string | null; mode?: string; provider?: Partial<LiveProvider> | null }): DiscoveredDataset | undefined {
  const { reference, via } = resource;
  if (reference?.kind !== 'dataset' || via || typeof reference.dataset !== 'string') return undefined;
  const provider = resource.provider;
  const named = provider && typeof provider.id === 'string' && typeof provider.name === 'string' && (provider.plane === 'desktop' || provider.plane === 'cloud')
    ? { id: provider.id, name: provider.name, plane: provider.plane, online: provider.online === true } : undefined;
  return resource.mode === 'live' && named ? { dataset: reference.dataset, live: true, provider: named } : { dataset: reference.dataset, live: false };
}

/** What the workspace shows on its page: one of the account's datasets, one of its providers, or one table of a provider. */
export type Selection =
  | { kind: 'dataset'; dataset: string }
  | { kind: 'provider'; provider: string }
  | { kind: 'table'; provider: string; namespace: string; table: string };

/** A selection as the string a list item carries; `parseSelection` reads it back. */
export function selectionKey(selection: Selection): string {
  switch (selection.kind) {
    case 'dataset': return `d:${selection.dataset}`;
    case 'provider': return `p:${selection.provider}`;
    case 'table': return `t:${JSON.stringify([selection.provider, selection.namespace, selection.table])}`;
  }
}

export function parseSelection(key: string): Selection | undefined {
  if (key.startsWith('d:')) return { kind: 'dataset', dataset: key.slice(2) };
  if (key.startsWith('p:')) return { kind: 'provider', provider: key.slice(2) };
  if (!key.startsWith('t:')) return undefined;
  try {
    const parts: unknown = JSON.parse(key.slice(2));
    if (Array.isArray(parts) && parts.length === 3 && parts.every(part => typeof part === 'string')) {
      return { kind: 'table', provider: parts[0] as string, namespace: parts[1] as string, table: parts[2] as string };
    }
  } catch { /* Not a table key. */ }
  return undefined;
}

// ------------------------------------------------------------------------------------------------------ columns and queries

export type ColumnKind = 'text' | 'integer' | 'number' | 'boolean' | 'datetime' | 'other';

/** The kind of a logical schema shape (`CatalogColumn.shape`, or a property of a dataset's schema). */
export function columnKind(shape: Record<string, unknown> | undefined): ColumnKind {
  const type = shape?.type;
  const names = (Array.isArray(type) ? type : [type]).filter(name => name !== 'null');
  if (names.length !== 1 || shape && 'enum' in shape) return 'other';
  switch (names[0]) {
    case 'string': return shape?.format === 'date-time' ? 'datetime' : shape?.format === undefined ? 'text' : 'other';
    case 'integer': return 'integer';
    case 'number': return 'number';
    case 'boolean': return 'boolean';
    default: return 'other';
  }
}

export function isSupported(column: CatalogColumn): boolean { return column.supported !== false; }

export type FilterOp = 'eq' | 'startsWith';
export interface GridFilter { field: string; op: FilterOp; text: string }
export interface GridSort { field: string; dir: 'asc' | 'desc' }

/** The comparisons a column offers: equality for any scalar, and a prefix match on text when the provider has it. A capability that is missing hides the choice. */
export function filterOps(capabilities: QueryCapabilities | undefined, kind: ColumnKind): FilterOp[] {
  if (kind === 'other') return [];
  return kind === 'text' && capabilities?.startsWith ? ['eq', 'startsWith'] : ['eq'];
}

/** Whether a table or dataset can be read page by page: the provider pages by keyset. A provider whose capabilities are unknown is tried. */
export function canPage(capabilities: QueryCapabilities | undefined): boolean {
  return capabilities === undefined || capabilities.keyset;
}

/** The value a filter box holds, typed for its column; `undefined` while the text does not read as one. */
export function filterValue(kind: ColumnKind, text: string): QueryScalar | undefined {
  const value = text.trim();
  switch (kind) {
    case 'integer': return /^-?\d{1,15}$/u.test(value) ? Number(value) : undefined;
    case 'number': return value !== '' && Number.isFinite(Number(value)) ? Number(value) : undefined;
    case 'boolean': return value === 'true' ? true : value === 'false' ? false : undefined;
    case 'text': return text.length > 0 && text.length <= 1024 ? text : undefined;
    case 'datetime': return value.length > 0 && value.length <= 64 ? value : undefined;
    default: return undefined;
  }
}

export const GRID_LIMIT = 25;

/** The structured query of one grid page. Without a sort the rows come in key order, which is what a keyset page continues. */
export function gridQuery(input: {
  columns: readonly string[]; kinds: Readonly<Record<string, ColumnKind>>; filter?: GridFilter; sort?: GridSort; key?: readonly string[];
  after?: QueryScalar[]; limit?: number;
}): DataQuery {
  const kind = input.filter ? input.kinds[input.filter.field] ?? 'other' : 'other';
  const value = input.filter ? filterValue(kind, input.filter.text) : undefined;
  const where = input.filter && value !== undefined ? { field: input.filter.field, op: input.filter.op, value } : undefined;
  const orderBy = input.sort
    ? [{ field: input.sort.field, dir: input.sort.dir }, ...(input.key ?? []).filter(field => field !== input.sort!.field).map(field => ({ field, dir: 'asc' as const }))]
    : (input.key ?? []).map(field => ({ field, dir: 'asc' as const }));
  return {
    select: [...input.columns],
    ...(where ? { where } : {}),
    ...(orderBy.length ? { orderBy } : {}),
    limit: input.limit ?? GRID_LIMIT,
    ...(input.after?.length ? { after: input.after } : {}),
  };
}

// ------------------------------------------------------------------------------------------------------ a new live dataset

export interface RegisterDraft {
  /** The unique, non-null columns that identify a row. */
  key: string[];
  /** A text column whose value is a row's partition; empty for none. */
  partition: string;
  /** The columns the dataset shows. */
  columns: string[];
}

export function supportedColumns(table: CatalogTable): CatalogColumn[] { return table.columns.filter(isSupported); }

/** Key columns from the table's own primary key (none when one of its columns cannot be read), no partition and every readable column. */
export function registerDraftOf(table: CatalogTable): RegisterDraft {
  const names = supportedColumns(table).map(column => column.name);
  const readable = new Set(names);
  return { key: table.key.length && table.key.every(name => readable.has(name)) ? [...table.key] : [], partition: '', columns: names };
}

/** Keep table order for candidates and the original draft order for submission. */
export function registerSelection(table: CatalogTable, columns: readonly string[]) {
  const shown = supportedColumns(table), selected = new Set(columns);
  const keys: string[] = [], partitions: string[] = [];
  let every = true;
  for (const column of shown) {
    if (!selected.has(column.name)) { every = false; continue; }
    if (!column.nullable) keys.push(column.name);
    if (columnKind(column.shape) === 'text') partitions.push(column.name);
  }
  return { shown, selected, keys, partitions, every };
}

export function keyCandidates(table: CatalogTable, draft: RegisterDraft): string[] {
  return registerSelection(table, draft.columns).keys;
}

export function partitionCandidates(table: CatalogTable, draft: RegisterDraft): string[] {
  return registerSelection(table, draft.columns).partitions;
}

export type RegisterProblem = 'columns' | 'key' | 'partition';

export function registerProblem(table: CatalogTable, draft: RegisterDraft): RegisterProblem | undefined {
  if (!draft.columns.length) return 'columns';
  const { keys, partitions } = registerSelection(table, draft.columns);
  if (!draft.key.length || draft.key.length > 8 || draft.key.some(name => !keys.includes(name))) return 'key';
  if (draft.partition && !partitions.includes(draft.partition)) return 'partition';
  return undefined;
}

export function registerInput(provider: string, namespace: string, table: CatalogTable, draft: RegisterDraft): RegisterDatasetInput {
  const { every } = registerSelection(table, draft.columns);
  return { provider, namespace, table: table.name, key: draft.key, ...(every ? {} : { columns: draft.columns }), ...(draft.partition ? { partition: draft.partition } : {}) };
}

/** Narrowing the columns drops what the key and partition no longer have. */
export function withColumns(table: CatalogTable, draft: RegisterDraft, columns: string[]): RegisterDraft {
  const next = { ...draft, columns };
  const { keys, partitions } = registerSelection(table, columns);
  const available = new Set(keys);
  return { ...next, key: next.key.filter(name => available.has(name)), partition: partitions.includes(next.partition) ? next.partition : '' };
}

// ------------------------------------------------------------------------------------------------------ sharing a live dataset

export type ShareMode = 'pinned' | 'live' | 'edit';

/**
 * The access choices of a share. A live dataset is shared for reading only: a fixed copy, an editable share, a fixed record and a
 * snapshot are refused by the server (`LIVE_DATASET`), so they are not offered.
 */
export function shareModes(input: { kind: string; access: ShareMode; live: boolean }): ShareMode[] {
  if (input.live) return ['live'];
  const modes: ShareMode[] = ['pinned'];
  if (input.kind === 'dataset' && input.access !== 'pinned') modes.push('live');
  if (input.kind === 'dataset' && input.access === 'edit') modes.push('edit');
  return modes;
}

/** A live dataset can be cut by partition only when it has a partition column (`LIVE_PARTITION_UNAVAILABLE`). The owner sees it in `backing`. */
export function partitionsOffered(input: { live: boolean; backing?: { partition?: unknown } | null }): boolean {
  return !input.live || typeof input.backing?.partition === 'string';
}

// ------------------------------------------------------------------------------------------------------ errors

/** How a failed live read or provider call reads to a person. */
export type LiveFailure = 'offline' | 'host' | 'unreachable' | 'access' | 'query' | 'gone' | 'busy' | 'disabled' | 'credential' | 'address' | 'other';

/**
 * The service names a query's refusal in lower case (`invalid_query`, `provider_unavailable`), and the Desktop's own errors in upper case:
 * both read the same. `USE_*` says the client asked a provider of the other plane the wrong way, which a person cannot fix, so it reads
 * as any other failure.
 */
export function liveFailure(code: string): LiveFailure {
  switch (code.toUpperCase()) {
    case 'OWNER_OFFLINE': case 'PROVIDER_OFFLINE': return 'offline';
    case 'DATA_HOST_UNAVAILABLE': case 'CREDENTIAL_STORE_UNAVAILABLE': return 'host';
    case 'PROVIDER_UNAVAILABLE': return 'unreachable';
    case 'DATA_ACCESS_REQUIRED': case 'PROVIDER_DENIED': case 'LIVE_GRANT_CHANGED': case 'INVALID_SESSION': case 'SIGN_IN_REQUIRED': return 'access';
    case 'INVALID_QUERY': case 'LIMIT_EXCEEDED': case 'PROJECTION_EXCEEDS_GRANT': case 'UNSUPPORTED_BY_PROVIDER': case 'PARTITION_EMPTY': case 'SCAN_BUDGET_EXCEEDED': return 'query';
    case 'PROVIDER_NOT_FOUND': case 'DATA_NOT_FOUND': case 'NOT_LIVE_DATASET': return 'gone';
    case 'PROVIDER_BUSY': case 'DATA_QUOTA': return 'busy';
    case 'PROVIDER_DISABLED': return 'disabled';
    case 'PROVIDER_CREDENTIAL': return 'credential';
    case 'PROVIDER_ADDRESS': return 'address';
    case 'PROVIDER_PLANE': case 'USE_OPEN_LIVE': case 'USE_QUERY_LIVE': case 'USE_PREPARE_CAPTURE': case 'USE_CAPTURE_REPORT': return 'other';
    default: return 'other';
  }
}

export type ProviderFailure = 'inUse' | 'host' | 'unreachable' | 'ipv6' | 'keychain' | 'invalid' | 'conflict' | 'gone' | 'busy' | 'disabled' | 'address' | 'credential' | 'plane' | 'other';

export function providerFailure(code: string): ProviderFailure {
  switch (code.toUpperCase()) {
    case 'PROVIDER_IN_USE': return 'inUse';
    case 'DATA_HOST_UNAVAILABLE': return 'host';
    // The database did not answer; the Desktop names a host that has only IPv6 addresses its network cannot reach.
    case 'PROVIDER_UNAVAILABLE': return 'unreachable';
    case 'PROVIDER_IPV6_ONLY': return 'ipv6';
    case 'CREDENTIAL_STORE_UNAVAILABLE': return 'keychain';
    case 'INVALID_INPUT': case 'INVALID_DATA_REQUEST': return 'invalid';
    case 'DATA_CONFLICT': return 'conflict';
    case 'PROVIDER_NOT_FOUND': case 'DATA_NOT_FOUND': return 'gone';
    case 'PROVIDER_BUSY': case 'DATA_QUOTA': return 'busy';
    case 'PROVIDER_DISABLED': return 'disabled';
    case 'PROVIDER_ADDRESS': return 'address';
    case 'PROVIDER_CREDENTIAL': return 'credential';
    case 'PROVIDER_PLANE': return 'plane';
    case 'USE_OPEN_LIVE': case 'USE_QUERY_LIVE': case 'USE_PREPARE_CAPTURE': case 'USE_CAPTURE_REPORT': return 'other';
    default: return 'other';
  }
}

/**
 * Supabase's direct connection host, `db.<project ref>.supabase.co`, has an IPv6 address only: the cloud plane and a network without
 * IPv6 cannot reach it, and its session pooler can.
 */
export function supabaseDirectHost(host: string): boolean {
  return /^db\.[a-z0-9]+\.supabase\.co\.?$/iu.test(host.trim());
}

// ------------------------------------------------------------------------------------------------------ the provider form

/** What a form field holds: text, or the location the person picked in the system dialog. */
export type FormValues = Record<string, string | PickedPath | undefined>;

export function formDefaults(form: ProviderForm): FormValues {
  return Object.fromEntries(form.fields.map(field => [field.name, field.default === undefined ? '' : String(field.default)]));
}

/** The values with every credential field emptied: what stays of a form once the service has the credential. */
export function withoutSecrets(form: ProviderForm, values: FormValues): FormValues {
  const secrets = new Set(form.fields.filter(field => field.secret).map(field => field.name));
  return Object.fromEntries(Object.entries(values).map(([name, value]) => [name, secrets.has(name) ? '' : value]));
}

/** The names of the required fields still empty. */
export function missingFields(form: ProviderForm, values: FormValues): string[] {
  return form.fields.filter(field => {
    if (!field.required) return false;
    const value = values[field.name];
    return typeof value === 'string' ? value.trim() === '' : value === undefined;
  }).map(field => field.name);
}

function text(values: FormValues, name: string): string { const value = values[name]; return typeof value === 'string' ? value.trim() : ''; }
function secret(values: FormValues, name: string): string { const value = values[name]; return typeof value === 'string' ? value : ''; }

/** Whether a CA certificate the person entered can be sent: PEM text of a certificate, and at most 16 KB. Empty is fine (there is none). */
export type CaProblem = 'size' | 'format';
export function caProblem(ca: string): CaProblem | undefined {
  const pem = ca.trim();
  if (!pem) return undefined;
  if (pem.length > CA_MAX_CHARACTERS) return 'size';
  return /-----BEGIN CERTIFICATE-----[\s\S]*-----END CERTIFICATE-----/u.test(pem) && !/-----BEGIN (?!CERTIFICATE-----)/u.test(pem) ? undefined : 'format';
}

/** The connection the main process takes. Empty optional fields are left out so the provider's own default applies. */
export function connectionOf(kind: ProviderKind, values: FormValues): ProviderConnectionInput {
  const tls = text(values, 'tls');
  const tlsPart: { tls?: ProviderTls } = tls === 'verify' || tls === 'local' ? { tls } : {};
  const caText = text(values, 'ca');
  const caPart: { ca?: string } = caText ? { ca: caText } : {};
  switch (kind) {
    case 'postgres': case 'mysql': {
      const port = text(values, 'port');
      return { kind, host: text(values, 'host'), ...(port ? { port: Number(port) } : {}), database: text(values, 'database'), user: text(values, 'user'),
        password: secret(values, 'password'), ...caPart, ...tlsPart };
    }
    case 'sqlite': case 'files': return { kind, location: { pick: (values.location as PickedPath).pick } };
    case 'objects': {
      const prefix = text(values, 'prefix');
      return { kind, endpoint: text(values, 'endpoint'), region: text(values, 'region'), bucket: text(values, 'bucket'), ...(prefix ? { prefix } : {}),
        style: text(values, 'style') === 'path' ? 'path' as ObjectsStyle : 'virtual' as ObjectsStyle, accessKeyId: text(values, 'accessKeyId'),
        secretAccessKey: secret(values, 'secretAccessKey'), ...tlsPart };
    }
    case 'mongodb': {
      const database = text(values, 'database');
      return { kind, uri: secret(values, 'uri').trim(), ...(database ? { database } : {}), ...caPart, ...tlsPart };
    }
    case 'redis': {
      const value = text(values, 'value');
      return { kind, url: secret(values, 'url').trim(), prefix: text(values, 'prefix'), ...(value === 'json' || value === 'hash' ? { value } : {}), ...caPart, ...tlsPart };
    }
  }
}

// ------------------------------------------------------------------------------------------------------ a report

export interface ReportDraft {
  title: string;
  group: string;
  /** Required by the report format: the column that cuts what each reader may see. */
  partition: string;
  metric: 'count' | 'sum';
  field: string;
  scale: string;
}

export interface ReportColumns { texts: string[]; numbers: { name: string; integer: boolean }[] }

/** The columns a report can use, from the dataset's schema properties: text columns group and partition, numeric ones are summed. */
export function reportColumns(properties: Readonly<Record<string, unknown>>): ReportColumns {
  const columns: ReportColumns = { texts: [], numbers: [] };
  for (const [name, shape] of Object.entries(properties)) {
    const kind = columnKind(shape as Record<string, unknown>);
    if (kind === 'text') columns.texts.push(name);
    else if (kind === 'integer' || kind === 'number') columns.numbers.push({ name, integer: kind === 'integer' });
  }
  return columns;
}

export type ReportProblem = 'title' | 'group' | 'partition' | 'same' | 'field' | 'scale';

export function reportProblem(draft: ReportDraft, columns: ReportColumns): ReportProblem | undefined {
  if (!draft.title.trim() || draft.title.trim().length > 160) return 'title';
  if (!columns.texts.includes(draft.group)) return 'group';
  if (!columns.texts.includes(draft.partition)) return 'partition';
  if (draft.partition === draft.group) return 'same';
  if (draft.metric === 'sum') {
    const number = columns.numbers.find(column => column.name === draft.field);
    if (!number) return 'field';
    if (!number.integer && !/^(?:[0-9]|1[0-2])$/u.test(draft.scale.trim())) return 'scale';
  }
  return undefined;
}

/** The spec the owner's host runs and signs. An integer column sums with scale 0; a decimal one with the scale the person chose. */
export function reportSpecOf(draft: ReportDraft, columns: ReportColumns): ReportSpec {
  if (reportProblem(draft, columns)) throw new Error('INVALID_REPORT');
  const base = { title: draft.title.trim(), partition: draft.partition, group: draft.group };
  if (draft.metric === 'count') return { ...base, metric: { kind: 'count' } };
  const number = columns.numbers.find(column => column.name === draft.field)!;
  return { ...base, metric: { kind: 'sum', field: draft.field, scale: number.integer ? 0 : Number(draft.scale) } };
}

/** Partitions typed as a comma list, without blanks or repeats. */
export function partitionList(input: string): string[] {
  return [...new Set(input.split(',').map(part => part.trim()).filter(Boolean))];
}
