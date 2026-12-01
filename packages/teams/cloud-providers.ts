import {
  CLOUD_KINDS, PROVIDER_KIND_NAMES, caField, objectsFields,
  type CloudKind, type CloudProviderRow, type DataQuery, type ProviderCatalog, type ProviderCheck, type ProviderForm,
  type ProviderFormField, type QueryPage, type TableDescription,
} from './data-providers.js';
import { datasetRequest, randomId } from './dataset-workspace-model.js';
import type { FormValues } from './provider-model.js';

/**
 * Providers the Data service runs for their owner ("LingXi Cloud"): the client for the cloud commands, and the forms that build their
 * connection and credential. The commands go through the same dataset command transport as every other v2 command, so Web and Desktop
 * use one path and the Desktop main process holds nothing of a cloud provider.
 *
 * A credential is in a request body for that request only: nothing here keeps it, logs it or puts it in an error. The caller clears the
 * form fields once the request succeeded.
 */

/** The dataset command transport: `TeamsApi.datasets`. */
export type DatasetTransport = <T>(request: Record<string, unknown>) => Promise<T>;

export type CloudConnection = Record<string, string | number>;
export type CloudSecret = string | { accessKeyId: string; secretAccessKey: string };

export interface CloudRegistration {
  /** The provider's ID, chosen once per attempt so that a retry of the same operation is the same registration. */
  provider: string;
  operation: string;
  name: string;
  kind: CloudKind;
  connection: CloudConnection;
  secret: CloudSecret;
}
export interface CloudUpdate {
  provider: string;
  operation: string;
  expectedVersion: number;
  name?: string;
  enabled?: boolean;
  /** The whole connection again. The stored credential stays. */
  connection?: CloudConnection;
  /** A new credential, sealed again by the service. */
  secret?: CloudSecret;
}
export interface CloudLiveBacking { provider: string; namespace: string; table: string; key: string[]; partition?: string }

export interface CloudProvidersApi {
  /** The caller's cloud providers: no credential, only `secretSet` and the `hint`. */
  list(): Promise<CloudProviderRow[]>;
  add(input: CloudRegistration): Promise<{ provider: string; version: number }>;
  update(input: CloudUpdate): Promise<{ provider: string; version: number }>;
  remove(provider: string): Promise<void>;
  check(provider: string): Promise<ProviderCheck>;
  discover(provider: string, namespace?: string): Promise<ProviderCatalog>;
  /** The table; with `key` (and the shown `columns`), also the dataset schema the service builds over it. */
  describeTable(input: { provider: string; namespace: string; table: string; key?: readonly string[]; columns?: readonly string[] }): Promise<TableDescription>;
  /** A live dataset's records, for the owner and for a member who holds a share (`via`). */
  queryLive(input: { dataset: string; via?: string; query: DataQuery }): Promise<QueryPage>;
  /** The owner's report of a cloud live dataset: the service captures it and answers with the release's reference. */
  captureReport(input: { dataset: string; operation: string; plan: Record<string, unknown> }): Promise<{ reference: unknown }>;
  /** A live dataset over a table of a cloud provider. */
  createLive(input: { dataset: string; operation: string; schema: Record<string, unknown>; backing: CloudLiveBacking }): Promise<void>;
}

export function createCloudProvidersApi(request: DatasetTransport): CloudProvidersApi {
  const send = <T>(dataset: string, action: string, fields: Record<string, unknown> = {}, operation?: string, via?: string): Promise<T> =>
    request<T>(datasetRequest(dataset, action, fields, operation, via));
  return {
    async list() {
      const { providers } = await send<{ providers: (Record<string, unknown> & { plane?: string })[] }>('', 'listProviders');
      return providers.filter(entry => entry.plane === 'cloud') as unknown as CloudProviderRow[];
    },
    add: input => send('', 'registerProvider', { provider: input.provider, plane: 'cloud', kind: input.kind, name: input.name,
      connection: input.connection, secret: input.secret }, input.operation),
    update: input => send('', 'updateProvider', { provider: input.provider, expectedVersion: input.expectedVersion,
      ...(input.name === undefined ? {} : { name: input.name }), ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
      ...(input.connection === undefined ? {} : { connection: input.connection }), ...(input.secret === undefined ? {} : { secret: input.secret }) }, input.operation),
    async remove(provider) { await send('', 'removeProvider', { provider }, randomId('op')); },
    check: provider => send('', 'checkProvider', { provider }),
    discover: (provider, namespace) => send('', 'discoverProvider', { provider, ...(namespace === undefined ? {} : { namespace }) }),
    describeTable: input => send('', 'describeTable', { provider: input.provider, namespace: input.namespace, table: input.table,
      ...(input.key ? { key: input.key } : {}), ...(input.columns ? { columns: input.columns } : {}) }),
    queryLive: input => send(input.dataset, 'queryLive', { query: input.query }, undefined, input.via),
    captureReport: input => send(input.dataset, 'captureReport', { plan: input.plan }, input.operation),
    async createLive(input) {
      const { provider, namespace, table, key, partition } = input.backing;
      await send(input.dataset, 'create', { schema: input.schema, mode: 'live',
        backing: { kind: 'table', provider, namespace, table, key, ...(partition ? { partition } : {}) } }, input.operation);
    },
  };
}

// ------------------------------------------------------------------------------------------------------ the forms

const field = (name: string, type: ProviderFormField['type'], required: boolean, secret = false, extra: Partial<ProviderFormField> = {}): ProviderFormField =>
  ({ name, type, required, secret, ...extra });
const sql = (port: number): ProviderFormField[] => [
  field('host', 'text', true), field('port', 'number', false, false, { default: port }), field('database', 'text', true), field('user', 'text', true),
  field('password', 'password', true, true), caField,
];

/**
 * The form of each kind the service runs, as data. There is no connection-security field: the service always checks the server's
 * certificate, and a database has to be reachable from a public address.
 */
export const CLOUD_FORMS: readonly ProviderForm[] = [
  { kind: 'postgres', name: PROVIDER_KIND_NAMES.postgres, fields: sql(5432) },
  { kind: 'mysql', name: PROVIDER_KIND_NAMES.mysql, fields: sql(3306) },
  { kind: 'mongodb', name: PROVIDER_KIND_NAMES.mongodb, fields: [field('uri', 'password', true, true), field('database', 'text', false), caField] },
  { kind: 'redis', name: PROVIDER_KIND_NAMES.redis, fields: [
    field('url', 'password', true, true), field('prefix', 'text', true), field('value', 'select', false, false, { options: ['json', 'hash'], default: 'json' }), caField] },
  { kind: 'objects', name: PROVIDER_KIND_NAMES.objects, fields: objectsFields },
];

export function cloudForm(kind: CloudKind): ProviderForm { return CLOUD_FORMS.find(form => form.kind === kind)!; }
/** What the connection holds: the fields that are not a credential. */
export function connectionFields(form: ProviderForm): ProviderFormField[] { return form.fields.filter(entry => !entry.secret); }
/** What the service seals: the credential fields. */
export function secretFields(form: ProviderForm): ProviderFormField[] { return form.fields.filter(entry => entry.secret); }

export function isCloudKind(kind: string): kind is CloudKind { return (CLOUD_KINDS as readonly string[]).includes(kind); }

function text(values: FormValues, name: string): string { const value = values[name]; return typeof value === 'string' ? value.trim() : ''; }
function secret(values: FormValues, name: string): string { const value = values[name]; return typeof value === 'string' ? value : ''; }

/** The connection the service takes: every value the kind needs and nothing else, with the kind's default port. A CA certificate is part of it, and left out when there is none. */
export function cloudConnectionOf(kind: CloudKind, values: FormValues): CloudConnection {
  const ca = text(values, 'ca');
  const certificate: CloudConnection = ca ? { ca } : {};
  switch (kind) {
    case 'postgres': case 'mysql': {
      const port = text(values, 'port');
      return { host: text(values, 'host'), port: port ? Number(port) : kind === 'postgres' ? 5432 : 3306, database: text(values, 'database'), user: text(values, 'user'), ...certificate };
    }
    case 'mongodb': { const database = text(values, 'database'); return { ...(database ? { database } : {}), ...certificate }; }
    case 'redis': return { prefix: text(values, 'prefix'), value: text(values, 'value') === 'hash' ? 'hash' : 'json', ...certificate };
    case 'objects': return { endpoint: text(values, 'endpoint'), region: text(values, 'region'), bucket: text(values, 'bucket'), prefix: text(values, 'prefix'),
      style: text(values, 'style') === 'path' ? 'path' : 'virtual' };
  }
}

/** The credential the service seals. A database password, URI or URL is sent as it was typed; an access key ID has no use for spaces around it. */
export function cloudSecretOf(kind: CloudKind, values: FormValues): CloudSecret {
  switch (kind) {
    case 'postgres': case 'mysql': return secret(values, 'password');
    case 'mongodb': return secret(values, 'uri').trim();
    case 'redis': return secret(values, 'url').trim();
    case 'objects': return { accessKeyId: text(values, 'accessKeyId'), secretAccessKey: secret(values, 'secretAccessKey') };
  }
}

/** The form values of a saved connection, to change it. A credential is never among them. */
export function connectionValues(row: Pick<CloudProviderRow, 'kind' | 'connection'>): FormValues {
  const values: FormValues = {};
  for (const entry of connectionFields(cloudForm(row.kind))) {
    const value = row.connection[entry.name];
    values[entry.name] = typeof value === 'string' || typeof value === 'number' ? String(value) : entry.default === undefined ? '' : String(entry.default);
  }
  return values;
}

/** Whether two connections say the same thing, however their keys are ordered. */
export function sameConnection(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...keys].every(key => (left[key] ?? '') === (right[key] ?? ''));
}

