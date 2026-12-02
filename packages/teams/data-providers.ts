/**
 * What the renderer sees of the Data providers on this computer: one database or folder per provider, served by the
 * Desktop's own host process. Credentials never come back from the main process; a form that carries a secret is answered
 * with `secretSet` only.
 */

export const PROVIDER_KINDS = ['postgres', 'mysql', 'sqlite', 'mongodb', 'redis', 'files', 'objects'] as const;
export type ProviderKind = typeof PROVIDER_KINDS[number];
export const PROVIDER_KIND_NAMES: Record<ProviderKind, string> = {
  postgres: 'PostgreSQL', mysql: 'MySQL', sqlite: 'SQLite', mongodb: 'MongoDB', redis: 'Redis', files: 'Files', objects: 'Object storage',
};

/** The kinds the Data service can run itself. SQLite and a local folder only exist on a computer. */
export const CLOUD_KINDS = ['postgres', 'mysql', 'mongodb', 'redis', 'objects'] as const;
export type CloudKind = typeof CLOUD_KINDS[number];


/** `verify` checks the server's certificate. `local` is plain TCP to this computer only, and the host refuses it for any other address. */
export type ProviderTls = 'verify' | 'local';

/** A file or folder the person chose in the system dialog. The main process holds the path; the renderer holds this token. */
export interface PickedLocation { pick: string }
/** What the dialog answers: the token to send back, and the chosen path to show. */
export interface PickedPath extends PickedLocation { path: string }
/** A certificate file the person chose in the system dialog, read by the main process: the file name to show and its PEM text. */
export interface PickedCertificate { name: string; pem: string }

export interface ProviderFormField {
  name: string;
  type: 'text' | 'number' | 'password' | 'select' | 'file' | 'folder' | 'certificate';
  required: boolean;
  /** The value is a credential: it is stored in the keychain and never returned. */
  secret: boolean;
  options?: readonly string[];
  default?: string | number;
}
export interface ProviderForm { kind: ProviderKind; name: string; fields: readonly ProviderFormField[] }

/**
 * The optional CA certificate of a network provider: PEM text of the root that signed the server's certificate, for a server whose
 * certificate does not chain to a public root (Supabase's). It is not a credential. The server's host name is still verified.
 */
export const caField: ProviderFormField = { name: 'ca', type: 'certificate', required: false, secret: false };
/** The most PEM text a CA certificate may be, in characters (the Data service refuses more). */
export const CA_MAX_CHARACTERS = 16 * 1024;

const tls: ProviderFormField = { name: 'tls', type: 'select', required: false, secret: false, options: ['verify', 'local'], default: 'verify' };
const sql = (port: number): ProviderFormField[] => [
  { name: 'host', type: 'text', required: true, secret: false },
  { name: 'port', type: 'number', required: false, secret: false, default: port },
  { name: 'database', type: 'text', required: true, secret: false },
  { name: 'user', type: 'text', required: true, secret: false },
  { name: 'password', type: 'password', required: false, secret: true },
  caField,
  tls,
];
/** The bucket and the two keys of S3-compatible object storage, on either plane. */
export const objectsFields: readonly ProviderFormField[] = [
  { name: 'endpoint', type: 'text', required: true, secret: false },
  { name: 'region', type: 'text', required: true, secret: false },
  { name: 'bucket', type: 'text', required: true, secret: false },
  { name: 'prefix', type: 'text', required: false, secret: false },
  { name: 'style', type: 'select', required: false, secret: false, options: ['virtual', 'path'], default: 'virtual' },
  { name: 'accessKeyId', type: 'password', required: true, secret: true },
  { name: 'secretAccessKey', type: 'password', required: true, secret: true },
];
/** The connection form of each kind, as data. */
export const PROVIDER_FORMS: readonly ProviderForm[] = [
  { kind: 'postgres', name: PROVIDER_KIND_NAMES.postgres, fields: sql(5432) },
  { kind: 'mysql', name: PROVIDER_KIND_NAMES.mysql, fields: sql(3306) },
  { kind: 'sqlite', name: PROVIDER_KIND_NAMES.sqlite, fields: [{ name: 'location', type: 'file', required: true, secret: false }] },
  { kind: 'mongodb', name: PROVIDER_KIND_NAMES.mongodb, fields: [
    { name: 'uri', type: 'password', required: true, secret: true },
    { name: 'database', type: 'text', required: false, secret: false }, caField, tls] },
  { kind: 'redis', name: PROVIDER_KIND_NAMES.redis, fields: [
    { name: 'url', type: 'password', required: true, secret: true },
    { name: 'prefix', type: 'text', required: true, secret: false },
    { name: 'value', type: 'select', required: false, secret: false, options: ['json', 'hash'], default: 'json' }, caField, tls] },
  { kind: 'files', name: PROVIDER_KIND_NAMES.files, fields: [{ name: 'location', type: 'folder', required: true, secret: false }] },
  { kind: 'objects', name: PROVIDER_KIND_NAMES.objects, fields: [...objectsFields, tls] },
];

export type ProviderConnectionInput =
  | { kind: 'postgres' | 'mysql'; host: string; port?: number; database: string; user: string; password: string; ca?: string | null; tls?: ProviderTls }
  | { kind: 'sqlite' | 'files'; location: PickedLocation }
  | { kind: 'mongodb'; uri: string; database?: string; ca?: string | null; tls?: ProviderTls }
  | { kind: 'redis'; url: string; prefix: string; value?: 'json' | 'hash'; ca?: string | null; tls?: ProviderTls }
  | { kind: 'objects'; endpoint: string; region: string; bucket: string; prefix?: string; style: ObjectsStyle; accessKeyId: string; secretAccessKey: string; tls?: ProviderTls };

/** `virtual`: `https://<bucket>.<endpoint host>/<key>`. `path`: `https://<endpoint host>/<bucket>/<key>`. */
export type ObjectsStyle = 'virtual' | 'path';

export interface QueryCapabilities { aggregate: boolean; or: boolean; startsWith: boolean; keyset: boolean }
export interface ProviderCapabilities { catalog: boolean; query: QueryCapabilities; snapshot: boolean; write: boolean | null }

/** Where a provider runs. `desktop`: the owner's Mac, with the credential in its keychain. `cloud`: the Data service, with the credential sealed there. */
export type ProviderPlane = 'desktop' | 'cloud';

export interface ProviderRow {
  provider: string;
  /** The Desktop lists and manages only its own plane here; a cloud provider is a `CloudProviderRow`. */
  plane: 'desktop';
  kind: ProviderKind;
  name: string;
  /** The computer the provider was added on. */
  device: string;
  /** 0 for a provider that is configured here but was never registered with the account; remove it or add it again. */
  version: number;
  registered: boolean;
  enabled: boolean;
  /** The owner's host is polling for live sessions. */
  online: boolean;
  capabilities: ProviderCapabilities;
  /** The provider is configured on this computer. A provider added on another Mac is listed but cannot be browsed here. */
  mine: boolean;
  /** The folder or file of a `sqlite` or `files` provider. */
  location?: string;
  /** A network provider's credential is in the keychain. */
  secretSet?: boolean;
  /** The PEM text of the CA certificate saved with the provider. It is not a credential. Changing the connection keeps it unless the update replaces it (`ca` text) or removes it (`ca: null`). */
  ca?: string;
  /** The host's own view of the provider; absent when the host is not running or does not know it. */
  host?: { connected: boolean; error: string | null; served: number };
}
/**
 * A provider the Data service runs for its owner. It has no host key, no device and no keychain item: it is online while it is enabled, the
 * credential is never returned (only `secretSet`), and `hint` is the part of it a person may see (a host, a user or a bucket).
 */
export interface CloudProviderRow {
  provider: string;
  plane: 'cloud';
  kind: CloudKind;
  name: string;
  version: number;
  enabled: boolean;
  /** The service answers for it while it is enabled. */
  online: boolean;
  capabilities: ProviderCapabilities;
  /** The connection without its credential. */
  connection: Record<string, unknown>;
  secretSet: boolean;
  hint: string;
}
export interface ProviderList {
  /** Whether this computer can run the host (macOS with the LingXi Data program). */
  available: boolean;
  device: string;
  providers: ProviderRow[];
  /** Registry files the host refused, by name; the reason never carries a credential. */
  rejected: { file: string; reason: string }[];
}
export interface ProviderForms { available: boolean; forms: readonly ProviderForm[] }

export interface ProviderCheck { version: string; readOnly: boolean | null; capabilities: ProviderCapabilities }

export interface CatalogColumn {
  name: string;
  /** The logical type as a schema shape. */
  shape: Record<string, unknown>;
  nullable: boolean;
  native: string;
  references?: { table: string; column: string };
  comment?: string;
  /** `false` for a column that cannot be selected. */
  supported?: boolean;
}
export interface CatalogTable {
  name: string;
  kind: 'table' | 'view' | 'collection' | 'prefix' | 'file' | 'sheet';
  columns: CatalogColumn[];
  /** The native primary key, in order; empty when the source has none. */
  key: string[];
  comment?: string;
}
export interface ProviderCatalog { namespaces: { name: string; tables: CatalogTable[] }[] }
export interface TableDescription { table: CatalogTable; schema?: Record<string, unknown> }

export type QueryScalar = string | number | boolean;
export type QueryCondition =
  | { and: QueryCondition[] }
  | { or: QueryCondition[] }
  | { field: string; op: 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte' | 'in' | 'isNull' | 'startsWith'; value?: QueryScalar | QueryScalar[] };
export interface DataQuery {
  select?: string[];
  where?: QueryCondition;
  orderBy?: { field: string; dir?: 'asc' | 'desc' }[];
  limit?: number;
  after?: QueryScalar[];
  groupBy?: string[];
  aggregates?: { fn: 'count' | 'sum' | 'min' | 'max' | 'avg'; field?: string; as: string }[];
}
export interface QueryPage { rows: Record<string, unknown>[]; truncated: boolean; after?: QueryScalar[] }

export type QueryTarget =
  /** A table of a provider on this computer, before it is registered as a dataset. */
  | { target: 'table'; provider: string; namespace: string; table: string; key?: string[] }
  /** A live dataset: the owner's own on this computer reads locally; anyone else, and the owner from another Mac, reads through the owner's host. */
  | { target: 'dataset'; dataset: string; via?: string };

export interface RegisterDatasetInput {
  provider: string;
  namespace: string;
  table: string;
  /** The unique, non-null columns that identify a row. */
  key: string[];
  /** The columns the dataset exposes; all supported columns when omitted. */
  columns?: string[];
  /** A string column whose value is a row's partition, for partition grants. */
  partition?: string;
}
export interface RegisteredDataset { dataset: string }

/** What a report states: its groups, its partition and one metric. `sum` carries its decimal scale. */
export interface ReportSpec {
  title: string;
  partition: string;
  group: string;
  metric: { kind: 'count' } | { kind: 'sum'; field: string; scale: number };
}
/** The table a live dataset is backed by, as its owner sees it. */
export interface CaptureRelation { namespace: string; table: string; key: string[] }
/** A report the owner's host computed on this computer and signed with the provider's host key. */
export interface SignedCapture { payload: string; signature: string }
export interface CaptureInput { provider: string; dataset: string; binding: string; spec: ReportSpec; relation: CaptureRelation }

/** The errors the renderer tells apart, besides the Data service's own codes. */
export const DATA_PROVIDER_ERRORS = ['OWNER_OFFLINE', 'DATA_HOST_UNAVAILABLE', 'PROVIDER_IN_USE', 'PROVIDER_NOT_FOUND', 'PROVIDER_DENIED', 'PROVIDER_UNAVAILABLE', 'NOT_LIVE_DATASET', 'INVALID_QUERY', 'LIMIT_EXCEEDED', 'CREDENTIAL_STORE_UNAVAILABLE',
  'PROVIDER_BUSY', 'PROVIDER_DISABLED', 'PROVIDER_ADDRESS', 'PROVIDER_IPV6_ONLY', 'PROVIDER_CREDENTIAL', 'PROVIDER_PLANE', 'USE_OPEN_LIVE', 'USE_QUERY_LIVE', 'USE_PREPARE_CAPTURE', 'USE_CAPTURE_REPORT'] as const;

export type DataProviderCommand =
  | { action: 'forms' }
  | { action: 'list' }
  | { action: 'pick'; kind: 'sqlite' | 'files' }
  | { action: 'pickCertificate' }
  | { action: 'add'; name: string; connection: ProviderConnectionInput }
  | { action: 'update'; provider: string; expectedVersion: number; name?: string; enabled?: boolean; connection?: ProviderConnectionInput }
  | { action: 'remove'; provider: string }
  | { action: 'test'; provider: string }
  | { action: 'discover'; provider: string }
  | { action: 'describeTable'; provider: string; namespace: string; table: string; key?: string[]; columns?: string[] }
  | ({ action: 'query'; query: DataQuery } & QueryTarget)
  | ({ action: 'registerDataset' } & RegisterDatasetInput)
  | ({ action: 'capture' } & CaptureInput);

/** The typed face of the main process's provider host, as the shared Datasets UI uses it. */
export interface DataProvidersApi {
  forms(): Promise<ProviderForms>;
  list(): Promise<ProviderList>;
  /** Opens the system dialog; `null` when the person cancels. */
  pick(kind: 'sqlite' | 'files'): Promise<PickedPath | null>;
  /** Opens the system dialog for a CA certificate file; the main process reads it (16 KB at most). `null` when the person cancels. */
  pickCertificate(): Promise<PickedCertificate | null>;
  add(input: { name: string; connection: ProviderConnectionInput }): Promise<ProviderRow>;
  update(input: { provider: string; expectedVersion: number; name?: string; enabled?: boolean; connection?: ProviderConnectionInput }): Promise<ProviderRow>;
  remove(provider: string): Promise<void>;
  test(provider: string): Promise<ProviderCheck>;
  discover(provider: string): Promise<ProviderCatalog>;
  describeTable(input: { provider: string; namespace: string; table: string; key?: string[]; columns?: string[] }): Promise<TableDescription>;
  query(input: QueryTarget & { query: DataQuery }): Promise<QueryPage>;
  registerDataset(input: RegisterDatasetInput): Promise<RegisteredDataset>;
  /** Owner only: the host runs the report on this computer and signs it, for `publishCapture`. */
  capture(input: CaptureInput): Promise<SignedCapture>;
}

export function createDataProvidersApi(send: (command: DataProviderCommand) => Promise<unknown>): DataProvidersApi {
  return {
    forms: () => send({ action: 'forms' }) as Promise<ProviderForms>,
    list: () => send({ action: 'list' }) as Promise<ProviderList>,
    pick: kind => send({ action: 'pick', kind }) as Promise<PickedPath | null>,
    pickCertificate: () => send({ action: 'pickCertificate' }) as Promise<PickedCertificate | null>,
    add: input => send({ action: 'add', ...input }) as Promise<ProviderRow>,
    update: input => send({ action: 'update', ...input }) as Promise<ProviderRow>,
    remove: async provider => { await send({ action: 'remove', provider }); },
    test: provider => send({ action: 'test', provider }) as Promise<ProviderCheck>,
    discover: provider => send({ action: 'discover', provider }) as Promise<ProviderCatalog>,
    describeTable: input => send({ action: 'describeTable', ...input }) as Promise<TableDescription>,
    query: input => send({ action: 'query', ...input }) as Promise<QueryPage>,
    registerDataset: input => send({ action: 'registerDataset', ...input }) as Promise<RegisteredDataset>,
    capture: input => send({ action: 'capture', ...input }) as Promise<SignedCapture>,
  };
}
