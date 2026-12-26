import { windowsPrivateStorageAsync } from '../bots/windowsIsolation.js';
import { mapLimited } from './mapLimited.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { Resolver } from 'node:dns/promises';
import { constants as fsConstants } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createConnection, isIP } from 'node:net';
import { homedir, hostname, tmpdir } from 'node:os';
import { basename, isAbsolute, join, posix } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { z } from 'zod';
import type { BrowserWindow } from 'electron';
import {
  CA_MAX_CHARACTERS, PROVIDER_FORMS, PROVIDER_KINDS,
  type DataProviderCommand, type DataQuery, type PickedCertificate, type PickedLocation, type PickedPath, type ProviderCapabilities, type ProviderCatalog, type ProviderCheck,
  type ProviderConnectionInput, type ProviderForms, type ProviderKind, type ProviderList, type ProviderRow, type QueryPage,
  type RegisteredDataset, type SignedCapture, type TableDescription,
} from '../../../../../packages/teams/data-providers.js';
import { DATA_PROTOCOL_VERSION } from '../../../../../packages/teams/dataset-resource.js';
import type { TeamAccountContext } from './service.js';
import { AgentDataError, runAgentCall, type AgentDataCall } from './agentData.js';

/**
 * The Desktop side of LingXi Data providers: one `lingxi-data host` per signed-in account, the registry directory it reads, the
 * keychain items that hold the credentials, and the calls to the Data service that make a provider and a live dataset known to
 * the account. A credential travels renderer -> this module -> `security` (standard input) and never comes back.
 */

// ------------------------------------------------------------------------------------------------------------------------ errors

/** An error whose message is a stable code, which is all the renderer gets (see `installTeamsIpc`). */
export class DataProviderError extends Error {
  constructor(readonly code: string) { super(code); }
}

/** The code the renderer sees for a code of the host, of `live-query` or of the Data service. */
export function appCode(code: unknown): string {
  if (code === 'PROVIDER_OFFLINE' || code === 'timeout') return 'OWNER_OFFLINE';
  if (code === 'unknown_provider') return 'PROVIDER_NOT_FOUND';
  if (typeof code === 'string' && /^[a-z][a-z_]{2,58}$/u.test(code)) return code.toUpperCase();
  if (typeof code === 'string' && /^[A-Z][A-Z_]{2,59}$/u.test(code)) return code;
  return 'DATA_UNAVAILABLE';
}

const invalid = (): DataProviderError => new DataProviderError('INVALID_INPUT');

// ------------------------------------------------------------------------------------------------------------------------ the program

/** Where a packaged app keeps the program: `Contents/Resources/bin/lingxi-data`, signed with the app. */
export interface PackagedApp { isPackaged: boolean; resourcesPath: string }

/**
 * The `lingxi-data` program, on macOS only (the host reads the macOS keychain). A packaged app runs the one it ships; in development
 * it is the absolute path in `LINGXI_DATA_BIN`.
 */
export function dataBinary(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, app?: PackagedApp): string | undefined {
  if (platform !== 'darwin') return undefined;
  if (app?.isPackaged) return posix.join(app.resourcesPath, 'bin', 'lingxi-data');
  const bin = env.LINGXI_DATA_BIN;
  return bin && posix.isAbsolute(bin) ? bin : undefined;
}

export interface RunResult { code: number | null; stdout: string; timedOut: boolean }
export interface RunOptions { stdin?: string; timeoutMs: number; cwd?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal }
/** Runs a program to its end. Only standard output comes back: standard error can echo what was asked of the program. */
export type Run = (bin: string, args: string[], options: RunOptions) => Promise<RunResult>;
export type SpawnHost = (bin: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => ChildProcess;

const MAX_STDOUT = 9 * 1024 * 1024;
const childEnv = (): NodeJS.ProcessEnv => ({ PATH: '/usr/bin:/bin', HOME: homedir() });

export const run: Run = (bin, args, options) => new Promise((resolve, reject) => {
  options.signal?.throwIfAborted();
  const child = spawn(bin, args, { cwd: options.cwd, env: options.env ?? childEnv(), stdio: ['pipe', 'pipe', 'ignore'] });
  const cancel = () => child.kill('SIGKILL');
  options.signal?.addEventListener('abort', cancel, { once: true });
  const chunks: Buffer[] = [];
  let size = 0, timedOut = false, failed = false;
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, options.timeoutMs);
  child.stdout!.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > MAX_STDOUT) { failed = true; child.kill('SIGKILL'); } else chunks.push(chunk);
  });
  child.stdin!.on('error', () => undefined);
  child.once('error', error => { clearTimeout(timer); reject(error); });
  child.once('close', code => {
    options.signal?.removeEventListener('abort', cancel);
    clearTimeout(timer);
    if (options.signal?.aborted) reject(options.signal.reason);
    else if (failed) reject(new Error('output too large'));
    else resolve({ code, stdout: Buffer.concat(chunks).toString('utf8'), timedOut });
  });
  child.stdin!.end(options.stdin ?? '');
});

const spawnHost: SpawnHost = (bin, args, options) => spawn(bin, args, { cwd: options.cwd, env: options.env, stdio: 'ignore' });

// ------------------------------------------------------------------------------------------------------------------------ keychain

/** The keychain items of the providers, where the host's `Secret::Keychain` reads them (`security find-generic-password -w`). */
export interface Keychain {
  write(service: string, account: string, secret: string): Promise<void>;
  read(service: string, account: string): Promise<string | undefined>;
  exists(service: string, account: string): Promise<boolean>;
  remove(service: string, account: string): Promise<void>;
}

const SECURITY = '/usr/bin/security';
const NOT_FOUND = 44;
const MAX_SECRET = 2048;
const keychainName = /^[A-Za-z0-9._-]{1,128}$/u;

/**
 * Writes through `security -i`, which reads its commands from standard input, so a credential is never in an argument list that
 * `ps` shows. The item is read back the way the host reads it before the write counts.
 */
export function securityKeychain(exec: Run = run): Keychain {
  const unavailable = (): DataProviderError => new DataProviderError('CREDENTIAL_STORE_UNAVAILABLE');
  const call = async (args: string[], stdin?: string): Promise<RunResult> => {
    try { return await exec(SECURITY, args, { ...(stdin === undefined ? {} : { stdin }), timeoutMs: 15_000 }); } catch { throw unavailable(); }
  };
  const names = (service: string, account: string): void => { if (!keychainName.test(service) || !keychainName.test(account)) throw invalid(); };
  const keychain: Keychain = {
    async write(service, account, secret) {
      names(service, account);
      // One line of `security -i`: the value must not break the line or the quoting, and the line has a length limit.
      if (!secret || secret.length > MAX_SECRET || /[\u0000-\u001f\u007f]/u.test(secret)) throw invalid();
      const quoted = secret.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"');
      const result = await call(['-i'], `add-generic-password -U -s "${service}" -a "${account}" -w "${quoted}"\n`);
      if (result.code !== 0 || await keychain.read(service, account) !== secret) throw unavailable();
    },
    async read(service, account) {
      names(service, account);
      const result = await call(['find-generic-password', '-w', '-s', service, '-a', account]);
      if (result.code === 0) return result.stdout.replace(/\r?\n$/u, '');
      if (result.code === NOT_FOUND) return undefined;
      throw unavailable();
    },
    async exists(service, account) {
      names(service, account);
      const result = await call(['find-generic-password', '-s', service, '-a', account]);
      if (result.code === 0) return true;
      if (result.code === NOT_FOUND) return false;
      throw unavailable();
    },
    async remove(service, account) {
      names(service, account);
      const result = await call(['delete-generic-password', '-s', service, '-a', account]);
      if (result.code !== 0 && result.code !== NOT_FOUND) throw unavailable();
    },
  };
  return keychain;
}

// ------------------------------------------------------------------------------------------------------------------------ socket

const MAX_REQUEST = 1 << 20;
const MAX_RESPONSE = 8 << 20;
let socketCalls = 0;

/** One request and its reply over the host's socket: a JSON object per line, `{"id", "result"}` or `{"id", "error": {"code"}}`. */
export function socketRequest(path: string, command: Record<string, unknown>, timeoutMs = 30_000, signal?: AbortSignal): Promise<unknown> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  const id = ++socketCalls;
  const line = JSON.stringify({ id, ...command }) + '\n';
  if (Buffer.byteLength(line) > MAX_REQUEST) return Promise.reject(invalid());
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    const chunks: Buffer[] = [];
    let size = 0, done = false;
    const finish = (error: DataProviderError | undefined, value?: unknown): void => {
      if (done) return;
      done = true; clearTimeout(timer); socket.destroy();
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => finish(new DataProviderError('DATA_UNAVAILABLE')), timeoutMs);
    // The shared host has no cancellation acknowledgement. Once submitted,
    // keep the operation in flight through its reply (and any required audit).
    socket.once('connect', () => {
      if (signal?.aborted) finish(new DataProviderError('DATA_CANCELLED'));
      else socket.write(line);
    });
    socket.on('error', () => finish(new DataProviderError('DATA_HOST_UNAVAILABLE')));
    socket.on('close', () => finish(new DataProviderError('DATA_HOST_UNAVAILABLE')));
    socket.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_RESPONSE + 1) { finish(new DataProviderError('DATA_UNAVAILABLE')); return; }
      chunks.push(chunk);
      const all = Buffer.concat(chunks);
      const end = all.indexOf(0x0a);
      if (end < 0) return;
      let reply: { id?: unknown; result?: unknown; error?: { code?: unknown } };
      try { reply = JSON.parse(all.subarray(0, end).toString('utf8')); }
      catch { finish(new DataProviderError('DATA_UNAVAILABLE')); return; }
      if (!reply || typeof reply !== 'object' || (reply.id !== id && reply.id !== null)) finish(new DataProviderError('DATA_UNAVAILABLE'));
      else if (reply.error) finish(new DataProviderError(appCode(reply.error.code)));
      else finish(undefined, reply.result);
    });
  });
}

// ------------------------------------------------------------------------------------------------------------------------ input

const idText = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);
const noControl = (value: string): boolean => !/[\u0000-\u001f\u007f]/u.test(value);
const text = (max: number, min = 1) => z.string().min(min).max(max).refine(noControl);
const label = z.string().trim().min(1).max(80).refine(noControl);
const tls = z.enum(['verify', 'local']).optional();
const picked = z.object({ pick: idText }).strict();
/** The PEM text of a CA certificate: certificates only. The Data service checks the rest, and is the one that refuses a bad one. */
const caText = z.string().min(1).max(CA_MAX_CHARACTERS).refine(value => /-----BEGIN CERTIFICATE-----/u.test(value) && !/-----BEGIN (?!CERTIFICATE-----)|\u0000/u.test(value));
const nativeName = text(128);
const columnName = z.string().min(1).max(256).refine(noControl);
const keyColumns = z.array(columnName).min(1).max(8);

const connectionInput = z.discriminatedUnion('kind', [
  z.object({ kind: z.enum(['postgres', 'mysql']), host: text(253), port: z.number().int().min(1).max(65535).optional(), database: text(128),
    user: text(256), password: z.string().max(512).refine(noControl), ca: caText.nullable().optional(), tls }).strict(),
  z.object({ kind: z.enum(['sqlite', 'files']), location: picked }).strict(),
  z.object({ kind: z.literal('mongodb'), uri: text(MAX_SECRET), database: text(64).optional(), ca: caText.nullable().optional(), tls }).strict(),
  z.object({ kind: z.literal('redis'), url: text(MAX_SECRET), prefix: text(128), value: z.enum(['json', 'hash']).optional(), ca: caText.nullable().optional(), tls }).strict(),
  z.object({ kind: z.literal('objects'), endpoint: text(512), region: text(64), bucket: text(222), prefix: text(512).optional(), style: z.enum(['virtual', 'path']),
    accessKeyId: text(MAX_SECRET), secretAccessKey: text(MAX_SECRET), tls }).strict(),
]);

const scalar = z.union([z.string().max(1024), z.number().finite(), z.boolean()]);
const queryField = idText;
const condition: z.ZodType<unknown> = z.lazy(() => z.union([
  z.object({ and: z.array(condition).min(1).max(32) }).strict(),
  z.object({ or: z.array(condition).min(1).max(32) }).strict(),
  z.object({ field: queryField, op: z.enum(['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'in', 'isNull', 'startsWith']),
    value: z.union([scalar, z.array(scalar).min(1).max(100)]).optional() }).strict(),
]));
const dataQuery = z.object({
  select: z.array(queryField).max(64).optional(),
  where: condition.optional(),
  orderBy: z.array(z.object({ field: queryField, dir: z.enum(['asc', 'desc']).optional() }).strict()).max(8).optional(),
  limit: z.number().int().min(1).max(1000).optional(),
  after: z.array(scalar).min(1).max(8).optional(),
  groupBy: z.array(queryField).max(8).optional(),
  aggregates: z.array(z.object({ fn: z.enum(['count', 'sum', 'min', 'max', 'avg']), field: queryField.optional(), as: queryField }).strict()).max(16).optional(),
}).strict();

const reportSpec = z.object({
  title: text(160), partition: columnName, group: columnName,
  metric: z.union([z.object({ kind: z.literal('count') }).strict(), z.object({ kind: z.literal('sum'), field: columnName, scale: z.number().int().min(0).max(12) }).strict()]),
}).strict();
const relation = { provider: idText, namespace: nativeName, table: nativeName };
const commandInput = z.discriminatedUnion('action', [
  z.object({ action: z.literal('forms') }).strict(),
  z.object({ action: z.literal('list') }).strict(),
  z.object({ action: z.literal('pick'), kind: z.enum(['sqlite', 'files']) }).strict(),
  z.object({ action: z.literal('pickCertificate') }).strict(),
  z.object({ action: z.literal('add'), name: label, connection: connectionInput }).strict(),
  z.object({ action: z.literal('update'), provider: idText, expectedVersion: z.number().int().min(1), name: label.optional(),
    enabled: z.boolean().optional(), connection: connectionInput.optional() }).strict(),
  z.object({ action: z.literal('remove'), provider: idText }).strict(),
  z.object({ action: z.literal('test'), provider: idText }).strict(),
  z.object({ action: z.literal('discover'), provider: idText }).strict(),
  z.object({ action: z.literal('describeTable'), ...relation, key: keyColumns.optional(), columns: z.array(columnName).min(1).max(1024).optional() }).strict(),
  z.object({ action: z.literal('registerDataset'), ...relation, key: keyColumns, columns: z.array(columnName).min(1).max(1024).optional(), partition: columnName.optional() }).strict(),
  z.object({ action: z.literal('capture'), provider: idText, dataset: idText, binding: z.string().regex(/^[0-9a-f]{64}$/u), spec: reportSpec,
    relation: z.object({ namespace: nativeName, table: nativeName, key: keyColumns }).strict() }).strict(),
]);

// A second `query` action cannot join the union above, which is keyed by `action`.
const tableQuery = z.object({ action: z.literal('query'), target: z.literal('table'), ...relation, key: keyColumns.optional(), query: dataQuery }).strict();
const datasetQuery = z.object({ action: z.literal('query'), target: z.literal('dataset'), dataset: idText, via: idText.optional(), query: dataQuery }).strict();
const anyCommand = z.union([commandInput, tableQuery, datasetQuery]);

export function parseCommand(input: unknown): DataProviderCommand {
  const parsed = anyCommand.safeParse(input);
  // The reason can quote a value, and a value can be a password.
  if (!parsed.success) throw invalid();
  return parsed.data as DataProviderCommand;
}

// ------------------------------------------------------------------------------------------------------------------------ registry files

const keychainService = (provider: string): string => `com.lingxi.data.${provider}`;
const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[?::1\]?)$/iu;
const HOST = /^(?:[A-Za-z0-9._-]{1,253}|\[?[0-9A-Fa-f:]{2,45}\]?)$/u;
const PREFIX = /^[A-Za-z0-9_:./-]{1,128}$/u;
const REGION = /^[A-Za-z0-9_-]{1,64}$/u;
const BUCKET = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{1,220}[A-Za-z0-9])$/u;

interface SecretPlan { account: string; value: string }
interface RegistryPlan { connection: Record<string, unknown>; secrets: SecretPlan[]; path?: PickedLocation }

function urlHost(host: string): string {
  if (!HOST.test(host)) throw invalid();
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

/** The registry `connection` of one kind (the files of `tests/acceptance.py`) and the secrets that go into the keychain. */
export function registryPlan(provider: string, input: ProviderConnectionInput, location?: string, saved?: { ca?: string }): RegistryPlan {
  const ref = (account: string) => ({ keychain: { service: keychainService(provider), account } });
  const isolated = (local: boolean) => local ? { isolatedLoopback: true } : {};
  // A CA certificate is part of the registry connection, not a credential. A plain-text test connection has no use for one.
  // On a change, a connection that says nothing of it keeps the saved one (`saved.ca`), text replaces it and `null` removes it.
  const certificate = (ca: string | null | undefined, local: boolean) => {
    if (typeof ca === 'string' && local) throw invalid();
    const next = typeof ca === 'string' ? ca : ca === undefined && !local ? saved?.ca : undefined;
    return next === undefined ? {} : { ca: next };
  };
  switch (input.kind) {
    case 'postgres': case 'mysql': {
      const host = urlHost(input.host);
      const local = input.tls === 'local';
      if (local && !LOOPBACK.test(host)) throw invalid();
      const port = input.port ?? (input.kind === 'postgres' ? 5432 : 3306);
      const auth = input.password ? `${encodeURIComponent(input.user)}:${encodeURIComponent(input.password)}` : encodeURIComponent(input.user);
      const dsn = `${input.kind}://${auth}@${host}:${port}/${encodeURIComponent(input.database)}`;
      return { connection: { dsn: ref('dsn'), ...isolated(local), ...certificate(input.ca, local) }, secrets: [{ account: 'dsn', value: dsn }] };
    }
    case 'mongodb': {
      const local = input.tls === 'local';
      checkUrl(input.uri, ['mongodb:', 'mongodb+srv:'], local);
      return { connection: { uri: ref('uri'), ...(input.database ? { database: input.database } : {}), ...isolated(local), ...certificate(input.ca, local) },
        secrets: [{ account: 'uri', value: input.uri }] };
    }
    case 'redis': {
      const local = input.tls === 'local';
      checkUrl(input.url, local ? ['redis:', 'rediss:'] : ['rediss:'], local);
      if (!PREFIX.test(input.prefix)) throw invalid();
      return { connection: { url: ref('url'), prefixes: [input.prefix], value: input.value ?? 'json', ...isolated(local), ...certificate(input.ca, local) },
        secrets: [{ account: 'url', value: input.url }] };
    }
    case 'objects': {
      const local = input.tls === 'local';
      const prefix = input.prefix ?? '';
      // The rules of core's `ObjectsConnection`: a name that cannot be a bucket, a region or a key prefix never reaches the host.
      if (!REGION.test(input.region) || !BUCKET.test(input.bucket) || prefix.startsWith('/') || prefix.split('/').some(part => part === '.' || part === '..')) throw invalid();
      // Plain http is for a server on this computer, and its bucket is in the path.
      if (local && input.style !== 'path') throw invalid();
      return { connection: { endpoint: objectsEndpoint(input.endpoint, local), region: input.region, bucket: input.bucket, prefix, style: input.style,
        accessKeyId: ref('accessKeyId'), secretAccessKey: ref('secretAccessKey'), ...isolated(local) },
      secrets: [{ account: 'accessKeyId', value: input.accessKeyId }, { account: 'secretAccessKey', value: input.secretAccessKey }] };
    }
    case 'sqlite': {
      if (!location) throw invalid();
      return { connection: { path: location }, secrets: [] };
    }
    case 'files': {
      if (!location) throw invalid();
      return { connection: { root: location }, secrets: [] };
    }
  }
}

/** `https://host[:port]`, or `http://` to this computer; a path, a query or a login in it is refused, as core does. */
function objectsEndpoint(value: string, local: boolean): string {
  let url: URL;
  try { url = new URL(value); } catch { throw invalid(); }
  if (url.protocol !== (local ? 'http:' : 'https:') || (local && !LOOPBACK.test(url.hostname))) throw invalid();
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') throw invalid();
  return `${url.protocol}//${url.host}`;
}

/** The one host a network connection names; none for a file kind, a URL that does not parse or a MongoDB list of servers. */
export function connectionHost(input: ProviderConnectionInput): string | undefined {
  const hostOf = (value: string): string | undefined => {
    // A MongoDB list of servers parses as one name with commas in it.
    try { const host = new URL(value).hostname.replace(/^\[|\]$/gu, ''); return host && !host.includes(',') ? host : undefined; } catch { return undefined; }
  };
  switch (input.kind) {
    case 'postgres': case 'mysql': return input.host.replace(/^\[|\]$/gu, '');
    case 'mongodb': return hostOf(input.uri);
    case 'redis': return hostOf(input.url);
    case 'objects': return hostOf(input.endpoint);
    case 'sqlite': case 'files': return undefined;
  }
}

const PROBE_MS = 3_000;

/**
 * Whether `host` has IPv6 addresses only and this computer has no route to them. The system resolver of a Mac without IPv6 hides
 * such a host altogether, so DNS is asked for each family directly; connecting a UDP socket asks for a route and sends nothing.
 */
export async function ipv6Unreachable(host: string): Promise<boolean> {
  const route = (address: string): Promise<boolean> => new Promise(resolve => {
    const socket = createSocket('udp6');
    const done = (routed: boolean): void => { socket.close(); resolve(routed); };
    // Without a callback a failed connect is an `error` event.
    socket.once('error', () => done(false));
    socket.once('connect', () => done(true));
    socket.connect(443, address);
  });
  const family = isIP(host);
  if (family === 4) return false;
  if (family === 6) return !(await route(host));
  const resolver = new Resolver({ timeout: PROBE_MS, tries: 2 });
  // Only an answer without addresses (`ENODATA`) says a family is absent; a query that failed says nothing, and nothing is blamed on IPv6.
  const lookup = (query: Promise<string[]>): Promise<string[] | undefined> =>
    query.catch((error: NodeJS.ErrnoException) => error.code === 'ENODATA' ? [] : undefined);
  const [v4, v6] = await Promise.all([lookup(resolver.resolve4(host)), lookup(resolver.resolve6(host))]);
  return v4?.length === 0 && !!v6?.length && !(await route(v6[0]!));
}

function checkUrl(value: string, schemes: string[], local: boolean): void {
  let url: URL;
  try { url = new URL(value); } catch { throw invalid(); }
  if (!schemes.includes(url.protocol) || (local && !LOOPBACK.test(url.hostname))) throw invalid();
}

interface LocalProvider {
  provider: string;
  kind: ProviderKind;
  enabled: boolean;
  location?: string;
  /** The CA certificate of the connection, as PEM text. */
  ca?: string;
  secrets: { service: string; account: string }[];
  /** The file as it is on disk, to put back when a change fails. */
  text: string;
}

function localProvider(file: string, text: string): LocalProvider | undefined {
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    const connection = value.connection as Record<string, unknown> | undefined;
    if (typeof value.provider !== 'string' || file !== `${value.provider}.json` || !PROVIDER_KINDS.includes(value.kind as ProviderKind) || !connection) return undefined;
    const secrets = Object.values(connection).flatMap(entry => {
      const keychain = (entry as { keychain?: { service?: unknown; account?: unknown } } | null)?.keychain;
      return typeof keychain?.service === 'string' && typeof keychain.account === 'string' ? [{ service: keychain.service, account: keychain.account }] : [];
    });
    const place = connection.path ?? connection.root;
    return { provider: value.provider, kind: value.kind as ProviderKind, enabled: value.enabled !== false, secrets, text,
      ...(typeof place === 'string' ? { location: place } : {}), ...(typeof connection.ca === 'string' ? { ca: connection.ca } : {}) };
  } catch { return undefined; }
}

async function writeAtomic(path: string, text: string): Promise<void> {
  const staged = `${path}.${randomBytes(6).toString('hex')}`;
  try {
    await writeFile(staged, text, { mode: 0o600, flag: 'wx' });
    await rename(staged, path);
  } finally { await rm(staged, { force: true }); }
}

/** A directory that only this user can use; a symbolic link, another owner or a loose mode is refused. */
async function privateDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') {
    try { await windowsPrivateStorageAsync(path, 'create'); }
    catch { throw new DataProviderError('DATA_HOST_UNAVAILABLE'); }
    return;
  }
  await mkdir(path, { recursive: true, mode: 0o700 });
  const entry = await lstat(path);
  const uid = process.getuid?.();
  if (!entry.isDirectory() || (uid !== undefined && entry.uid !== uid)) throw new DataProviderError('DATA_HOST_UNAVAILABLE');
  if ((entry.mode & 0o077) !== 0) await chmod(path, 0o700);
}

const newId = (prefix: string): string => prefix + randomBytes(12).toString('base64url');
const newOperation = (): string => randomUUID();

// ------------------------------------------------------------------------------------------------------------------------ the service

export interface DataProviderAccount {
  getIdToken(forceRefresh?: boolean): Promise<string>;
  onChanged(callback: () => void): () => void;
}
export interface DataProviderTeams {
  hostContext(): TeamAccountContext | undefined;
  assertHostContext(context: TeamAccountContext): void;
  datasets<T>(expectedUid: string, request: Record<string, unknown>, signal?: AbortSignal): Promise<T>;
}
export interface DataProvidersOptions {
  userData: string;
  /** The full URL that takes dataset commands: the gateway's `/v1/teams/datasets`. Without it the host serves the socket only. */
  endpoint?: string;
  binary?: string;
  keychain?: Keychain;
  run?: Run;
  spawnHost?: SpawnHost;
  /** Where the host's socket and token file live: a short per-user directory (a socket path has 103 bytes). */
  runtimeRoot?: string;
  device?: string;
  pickPath?: (kind: 'sqlite' | 'files', parent: BrowserWindow | undefined) => Promise<string | null>;
  pickCertificatePath?: (parent: BrowserWindow | undefined) => Promise<string | null>;
  /** Isolated tests only: keep the host key in this private file instead of the keychain. */
  testHostKeyFile?: string;
  backoff?: { baseMs: number; maxMs: number };
  tokenRefreshMs?: number;
  /** Tests only: in place of [`ipv6Unreachable`]. */
  ipv6Unreachable?: (host: string) => Promise<boolean>;
}

interface HostRun {
  uid: string; epoch: number;
  child: ChildProcess;
  startedAt: number;
  exited: boolean;
}
interface Session {
  uid: string; epoch: number; base: string; socket: string; authFile: string; refresh: NodeJS.Timeout;
  generation: number;
  tokenFile?: { digest: string; ino: number; ctimeMs: number };
  syncing?: { digest: string; promise: Promise<void> };
  writing?: Promise<void>;
}

const READY_WAIT_MS = 15_000;
const PICK_TTL_MS = 10 * 60_000;

export class DataProviders {
  private readonly keychain: Keychain;
  private readonly exec: Run;
  private readonly start: SpawnHost;
  private readonly binary: string | undefined;
  private session?: Session;
  private generation = 0;
  private stopping?: Promise<void>;
  private opening?: { uid: string; epoch: number; promise: Promise<Session> };
  private host?: HostRun;
  private starting?: Promise<void>;
  private restart?: NodeJS.Timeout;
  private failures = 0;
  private readonly keys = new Map<string, string>();
  private readonly picks = new Map<string, { path: string; kind: 'sqlite' | 'files'; expires: number }>();
  private queue: Promise<unknown> = Promise.resolve();
  private deviceLabel?: string;
  private readonly stopAccount: () => void;
  private closed = false;

  constructor(private readonly account: DataProviderAccount, private readonly teams: DataProviderTeams, private readonly options: DataProvidersOptions) {
    this.keychain = options.keychain ?? securityKeychain();
    this.exec = options.run ?? run;
    this.start = options.spawnHost ?? spawnHost;
    this.binary = options.binary ?? dataBinary();
    this.stopAccount = account.onChanged(() => {
      const next = teams.hostContext();
      if (this.session && (next?.uid !== this.session.uid || next.epoch !== this.session.epoch)) void this.stop();
      if (next) void this.resume(next);
    });
    const context = teams.hostContext();
    if (context) void this.resume(context);
  }

  available(): boolean { return this.binary !== undefined; }

  /** Starts the host for an account that already has providers on this computer, so members can read while the app is open. */
  private async resume(context: TeamAccountContext): Promise<void> {
    try {
      if (!this.binary || this.closed) return;
      const providers = await this.readLocal(context.uid);
      if (providers.size) await this.ensureHost(context);
    } catch { /* The host starts again on the next command. */ }
  }

  async execute(uid: string, input: unknown, parent?: BrowserWindow): Promise<unknown> {
    const request = parseCommand(input);
    if (request.action === 'forms') return { available: this.available(), forms: PROVIDER_FORMS } satisfies ProviderForms;
    const context = this.teams.hostContext();
    if (!context || context.uid !== uid) throw new Error('INVALID_SESSION');
    switch (request.action) {
      case 'pick': return this.pick(request.kind, parent);
      case 'pickCertificate': return this.pickCertificate(parent);
      case 'list': return this.exclusive(() => this.list(context));
      case 'add': return this.exclusive(() => this.add(context, request.name, request.connection));
      case 'update': return this.exclusive(() => this.update(context, request));
      case 'remove': return this.exclusive(() => this.remove(context, request.provider));
      case 'test': return this.test(context, request.provider);
      case 'discover': return this.discover(context, request.provider);
      case 'describeTable': return this.describeTable(context, request);
      case 'query': return request.target === 'table'
        ? this.queryTable(context, request.provider, request.namespace, request.table, request.key, request.query)
        : this.queryDataset(context, request.dataset, request.via, request.query);
      case 'registerDataset': return this.registerDataset(context, request);
      case 'capture': return this.capture(context, request);
      default: throw invalid();
    }
  }

  /** One call of a Desktop session's data tools, with the signed-in owner's authority (see `agentData.ts`). */
  async agent(call: AgentDataCall, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    const context = this.teams.hostContext();
    if (!context) throw new AgentDataError('DATA_SIGNED_OUT');
    return runAgentCall({
      // Let submitted writes and audit records finish under their original identity.
      gateway: body => this.gateway(context, body, body.operation || body.command.action === 'agentAudit' ? undefined : signal),
      holds: async provider => (await this.readLocal(context.uid, signal)).has(provider),
      discover: provider => this.discover(context, provider, signal),
      describeTable: (provider, namespace, table) => this.describeTable(context, { action: 'describeTable', provider, namespace, table }, signal),
      hostQuery: (dataset, query) => this.queryDataset(context, dataset, undefined, query, signal),
    }, call);
  }

  /** Stops the host for good: on quit. */
  close(): void {
    this.closed = true;
    this.stopAccount();
    void this.stop();
  }

  // -------------------------------------------------------------------------------------------------------------------- operations

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async list(context: TeamAccountContext): Promise<ProviderList> {
    const device = await this.device();
    const { providers: registered } = await this.gateway<{ providers: Array<Record<string, unknown>> }>(context, { command: { action: 'listProviders' } });
    const local = await this.readLocal(context.uid);
    const status = this.binary ? await this.hostStatus(context).catch(() => undefined) : undefined;
    const entries: Array<Record<string, unknown>> = [];
    const seen = new Set<string>();
    for (const entry of registered) {
      // A cloud provider lives in the Data service: nothing of it is here, so it is neither a registry file nor a keychain item, and this list does not show it.
      if (entry.plane === 'cloud') continue;
      const id = String(entry.provider);
      seen.add(id);
      entries.push(entry);
    }
    for (const [id, file] of local) {
      if (seen.has(id)) continue;
      // Added here but never registered with the account (the app stopped in between): shown so it can be removed.
      entries.push({ provider: id, kind: file.kind, name: id, device, version: 0, enabled: file.enabled, online: false,
        capabilities: { catalog: false, query: { aggregate: false, or: false, startsWith: false, keyset: false }, snapshot: false, write: null } });
    }
    this.teams.assertHostContext(context);
    const rows = await mapLimited(entries, 4, async entry => {
      this.teams.assertHostContext(context);
      return this.row(entry, local.get(String(entry.provider)), status);
    });
    this.teams.assertHostContext(context);
    return { available: this.available(), device, providers: rows, rejected: status?.rejected ?? [] };
  }

  private async row(entry: Record<string, unknown>, file: LocalProvider | undefined, status: HostStatus | undefined): Promise<ProviderRow> {
    const id = String(entry.provider);
    const live = status?.providers.find(item => item.provider === id);
    // One keychain process per worker, even for providers with multiple secrets.
    let secretSet = file?.secrets.length ? true : undefined;
    for (const item of file?.secrets ?? []) {
      if (!await this.keychain.exists(item.service, item.account).catch(() => false)) {
        secretSet = false;
        break;
      }
    }
    return {
      provider: id, plane: 'desktop', kind: entry.kind as ProviderKind, name: String(entry.name), device: String(entry.device), version: Number(entry.version),
      registered: Number(entry.version) > 0,
      enabled: file ? file.enabled && entry.enabled !== false : entry.enabled === true, online: entry.online === true,
      capabilities: entry.capabilities as ProviderCapabilities, mine: file !== undefined,
      ...(file?.location ? { location: file.location } : {}),
      ...(file?.ca ? { ca: file.ca } : {}),
      ...(secretSet === undefined ? {} : { secretSet }),
      ...(live ? { host: { connected: live.connected, error: live.error ?? null, served: live.served } } : {}),
    };
  }

  private async add(context: TeamAccountContext, name: string, input: ProviderConnectionInput): Promise<ProviderRow> {
    const uid = context.uid;
    const provider = newId('p');
    const location = this.consumePick(input);
    const plan = registryPlan(provider, input, location);
    await this.ensureHost(context);
    const hostKey = await this.hostKey(uid);
    const device = await this.device();
    const directory = await this.registry(uid);
    const file = join(directory, `${provider}.json`);
    const body = { provider, owner: uid, kind: input.kind, connection: plan.connection };
    try {
      for (const secret of plan.secrets) await this.keychain.write(keychainService(provider), secret.account, secret.value);
      await writeAtomic(file, JSON.stringify(body));
      await this.reload(context, provider);
      const check = await this.request(context, { cmd: 'check', provider }).catch(error => this.explain(error, input)) as ProviderCheck;
      await this.gateway(context, { operation: newOperation(), command: { action: 'registerProvider', provider, kind: input.kind, name, plane: 'desktop', hostKey, device,
        capabilities: check.capabilities } });
      this.picks.delete(input.kind === 'sqlite' || input.kind === 'files' ? input.location.pick : '');
      const status = await this.hostStatus(context).catch(() => undefined);
      return await this.row({ provider, kind: input.kind, name, device, version: 1, enabled: true, online: false, capabilities: check.capabilities },
        { provider, kind: input.kind, enabled: true, secrets: plan.secrets.map(item => ({ service: keychainService(provider), account: item.account })),
          text: JSON.stringify(body), ...(location ? { location } : {}), ...(typeof plan.connection.ca === 'string' ? { ca: plan.connection.ca } : {}) }, status);
    } catch (error) {
      await this.discard(context, provider, plan.secrets.map(item => item.account));
      throw error;
    }
  }

  private async update(context: TeamAccountContext, input: Extract<DataProviderCommand, { action: 'update' }>): Promise<ProviderRow> {
    const { provider } = input;
    if (input.name === undefined && input.enabled === undefined && input.connection === undefined) throw invalid();
    const { providers } = await this.gateway<{ providers: Array<Record<string, unknown>> }>(context, { command: { action: 'listProviders' } });
    const entry = providers.find(item => item.provider === provider);
    if (!entry) throw new DataProviderError('PROVIDER_NOT_FOUND');
    if (entry.plane === 'cloud') throw new DataProviderError('PROVIDER_PLANE');
    if (Number(entry.version) !== input.expectedVersion) throw new DataProviderError('DATA_CONFLICT');
    const local = (await this.readLocal(context.uid)).get(provider);
    if (!local && (input.connection !== undefined || input.enabled !== undefined)) throw new DataProviderError('PROVIDER_NOT_FOUND');
    let capabilities: ProviderCapabilities | undefined;
    let file = local;
    const previous: { account: string; value: string | undefined }[] = [];
    const directory = await this.registry(context.uid);
    const path = join(directory, `${provider}.json`);
    let changed = false;
    const restore = async (): Promise<void> => {
      if (!local || !changed) return;
      await writeAtomic(path, local.text).catch(() => undefined);
      for (const item of previous) {
        if (item.value === undefined) await this.keychain.remove(keychainService(provider), item.account).catch(() => undefined);
        else await this.keychain.write(keychainService(provider), item.account, item.value).catch(() => undefined);
      }
      await this.reload(context).catch(() => undefined);
    };
    try {
      if (local && (input.connection !== undefined || input.enabled !== undefined)) {
        const enabled = input.enabled ?? local.enabled;
        let connection = (JSON.parse(local.text) as { connection: Record<string, unknown> }).connection;
        let secrets = local.secrets;
        if (input.connection) {
          if (input.connection.kind !== local.kind) throw invalid();
          await this.ensureHost(context);
          const plan = registryPlan(provider, input.connection, this.consumePick(input.connection), local);
          for (const secret of plan.secrets) {
            previous.push({ account: secret.account, value: await this.keychain.read(keychainService(provider), secret.account) });
            await this.keychain.write(keychainService(provider), secret.account, secret.value);
          }
          connection = plan.connection;
          secrets = plan.secrets.map(item => ({ service: keychainService(provider), account: item.account }));
        }
        const body = { provider, owner: context.uid, kind: local.kind, connection, ...(enabled ? {} : { enabled: false }) };
        changed = true;
        await writeAtomic(path, JSON.stringify(body));
        const { ca: _previous, ...rest } = local;
        file = { ...rest, enabled, secrets, text: JSON.stringify(body),
          ...(typeof (connection.path ?? connection.root) === 'string' ? { location: String(connection.path ?? connection.root) } : {}),
          ...(typeof connection.ca === 'string' ? { ca: connection.ca } : {}) };
        await this.ensureHost(context);
        await this.reload(context, provider);
        if (input.connection) {
          const connection = input.connection;
          capabilities = (await this.request(context, { cmd: 'check', provider }).catch(error => this.explain(error, connection)) as ProviderCheck).capabilities;
        }
      }
      const answer = await this.gateway<{ version: number }>(context, { operation: newOperation(), command: { action: 'updateProvider', provider,
        expectedVersion: input.expectedVersion, ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.enabled === undefined ? {} : { enabled: input.enabled }), ...(capabilities ? { capabilities } : {}) } });
      const status = await this.hostStatus(context).catch(() => undefined);
      return await this.row({ ...entry, name: input.name ?? entry.name, enabled: input.enabled ?? entry.enabled, version: answer.version,
        capabilities: capabilities ?? entry.capabilities }, file, status);
    } catch (error) {
      await restore();
      throw error;
    }
  }

  private async remove(context: TeamAccountContext, provider: string): Promise<void> {
    // The Data service first: it refuses while a live dataset still reads through the provider, and nothing local is gone by then.
    try { await this.gateway(context, { operation: newOperation(), command: { action: 'removeProvider', provider } }); }
    catch (error) {
      // A provider the service no longer knows (added here but never registered) is still cleaned up here.
      if (!(error instanceof Error && error.message === 'DATA_NOT_FOUND' && (await this.readLocal(context.uid)).has(provider))) throw error;
    }
    const local = (await this.readLocal(context.uid)).get(provider);
    if (!local) return;
    await rm(join(await this.registry(context.uid), `${provider}.json`), { force: true });
    await this.reload(context).catch(() => undefined);
    for (const secret of local.secrets) await this.keychain.remove(secret.service, secret.account).catch(() => undefined);
  }

  /** Takes back what a failed add wrote. */
  private async discard(context: TeamAccountContext, provider: string, accounts: string[]): Promise<void> {
    await rm(join(await this.registry(context.uid), `${provider}.json`), { force: true }).catch(() => undefined);
    await this.reload(context).catch(() => undefined);
    for (const account of accounts) await this.keychain.remove(keychainService(provider), account).catch(() => undefined);
  }

  /** A database that did not answer: a host with IPv6 addresses only, which this computer's network cannot reach, is named as such. */
  private async explain(error: unknown, input: ProviderConnectionInput): Promise<never> {
    const host = error instanceof DataProviderError && error.code === 'PROVIDER_UNAVAILABLE' ? connectionHost(input) : undefined;
    if (host && await (this.options.ipv6Unreachable ?? ipv6Unreachable)(host).catch(() => false)) throw new DataProviderError('PROVIDER_IPV6_ONLY');
    throw error;
  }

  private async test(context: TeamAccountContext, provider: string): Promise<ProviderCheck> {
    await this.ensureHost(context);
    return await this.request(context, { cmd: 'check', provider }) as ProviderCheck;
  }

  private async discover(context: TeamAccountContext, provider: string, signal?: AbortSignal): Promise<ProviderCatalog> {
    signal?.throwIfAborted();
    await this.ensureHost(context);
    return await this.request(context, { cmd: 'discover', provider }, 120_000, signal) as ProviderCatalog;
  }

  private async describeTable(context: TeamAccountContext, input: Extract<DataProviderCommand, { action: 'describeTable' }>, signal?: AbortSignal): Promise<TableDescription> {
    signal?.throwIfAborted();
    await this.ensureHost(context);
    return await this.request(context, { cmd: 'describeTable', provider: input.provider, namespace: input.namespace, table: input.table,
      key: input.key ?? [], ...(input.columns ? { columns: input.columns } : {}) }, 60_000, signal) as TableDescription;
  }

  private async queryTable(context: TeamAccountContext, provider: string, namespace: string, table: string, key: string[] | undefined, query: DataQuery, signal?: AbortSignal): Promise<QueryPage> {
    signal?.throwIfAborted();
    await this.ensureHost(context);
    return await this.request(context, { cmd: 'query', provider, relation: { namespace, table, ...(key ? { key } : {}) }, query }, undefined, signal) as QueryPage;
  }

  /** The owner on the computer that holds the provider reads through the local socket; everyone else, and the owner elsewhere, through the owner's host. */
  private async queryDataset(context: TeamAccountContext, dataset: string, via: string | undefined, query: DataQuery, signal?: AbortSignal): Promise<QueryPage> {
    // A share can only use the remote path. live-query already describes the
    // dataset with this grant and the service rechecks access on every read.
    if (via) return this.liveQuery(context, dataset, via, query, signal);
    const described = await this.gateway<{ mode?: string; canManage?: boolean; backing?: { kind?: string; provider?: string; namespace?: string; table?: string; key?: string[] } }>(
      context, { dataset, command: { action: 'describe' } }, signal);
    const backing = described.backing;
    if (described.mode !== 'live' || backing?.kind !== 'table' || typeof backing.provider !== 'string') throw new DataProviderError('NOT_LIVE_DATASET');
    const here = described.canManage === true && typeof backing.namespace === 'string' && typeof backing.table === 'string'
      && (await this.readLocal(context.uid, signal)).has(backing.provider);
    if (here) return this.queryTable(context, backing.provider, backing.namespace!, backing.table!, backing.key, query, signal);
    return this.liveQuery(context, dataset, via, query, signal);
  }

  private async liveQuery(context: TeamAccountContext, dataset: string, via: string | undefined, query: DataQuery, signal?: AbortSignal): Promise<QueryPage> {
    signal?.throwIfAborted();
    const { endpoint } = this.options;
    if (!this.binary || !endpoint) throw new DataProviderError('DATA_HOST_UNAVAILABLE');
    const session = await this.ensureSession(context);
    signal?.throwIfAborted();
    await this.writeToken(session, context);
    signal?.throwIfAborted();
    const stdin = JSON.stringify(query);
    if (Buffer.byteLength(stdin) > 256 * 1024) throw invalid();
    let result: RunResult;
    try {
      result = await this.exec(this.binary, ['live-query', '--endpoint', endpoint, '--auth-file', session.authFile, '--dataset', dataset,
        ...(via ? ['--via', via] : []), '--query', '-'], { stdin, timeoutMs: 45_000, cwd: session.base, signal });
    } catch { throw new DataProviderError('DATA_UNAVAILABLE'); }
    this.teams.assertHostContext(context);
    let value: { error?: { code?: unknown }; rows?: unknown };
    try { value = JSON.parse(result.stdout); } catch { throw new DataProviderError('DATA_UNAVAILABLE'); }
    if (value && typeof value === 'object' && value.error) throw new DataProviderError(appCode(value.error.code));
    if (result.code !== 0 || !value || !Array.isArray(value.rows)) throw new DataProviderError('DATA_UNAVAILABLE');
    return value as QueryPage;
  }

  /**
   * The owner's host runs the report's grouped query on this computer and signs the result. The table comes from the dataset's own
   * backing, so a renderer cannot sign a report of one table under another dataset's name.
   */
  private async capture(context: TeamAccountContext, input: Extract<DataProviderCommand, { action: 'capture' }>): Promise<SignedCapture> {
    const described = await this.gateway<{ mode?: string; canManage?: boolean; backing?: { kind?: string; provider?: string; namespace?: string; table?: string; key?: string[] } }>(
      context, { dataset: input.dataset, command: { action: 'describe' } });
    const backing = described.backing, { relation } = input;
    if (described.mode !== 'live' || backing?.kind !== 'table') throw new DataProviderError('NOT_LIVE_DATASET');
    if (described.canManage !== true || backing.provider !== input.provider || backing.namespace !== relation.namespace || backing.table !== relation.table
      || JSON.stringify(backing.key) !== JSON.stringify(relation.key)) throw new DataProviderError('PROVIDER_DENIED');
    await this.ensureHost(context);
    if (!(await this.readLocal(context.uid)).has(input.provider)) throw new DataProviderError('PROVIDER_NOT_FOUND');
    const signed = await this.request(context, { cmd: 'capture', provider: input.provider, dataset: input.dataset, binding: input.binding,
      spec: input.spec, relation }, 120_000) as Partial<SignedCapture>;
    if (typeof signed?.payload !== 'string' || typeof signed.signature !== 'string') throw new DataProviderError('DATA_UNAVAILABLE');
    return { payload: signed.payload, signature: signed.signature };
  }

  private async registerDataset(context: TeamAccountContext, input: Extract<DataProviderCommand, { action: 'registerDataset' }>): Promise<RegisteredDataset> {
    await this.ensureHost(context);
    const described = await this.request(context, { cmd: 'describeTable', provider: input.provider, namespace: input.namespace, table: input.table,
      key: input.key, ...(input.columns ? { columns: input.columns } : {}) }, 60_000) as TableDescription;
    if (!described.schema) throw invalid();
    const dataset = newId('ds');
    await this.gateway(context, { dataset, operation: newOperation(), command: { action: 'create', schema: described.schema, mode: 'live',
      backing: { kind: 'table', provider: input.provider, namespace: input.namespace, table: input.table, key: input.key,
        ...(input.partition ? { partition: input.partition } : {}) } } });
    return { dataset };
  }

  // -------------------------------------------------------------------------------------------------------------------- the Data service

  private async gateway<T>(context: TeamAccountContext, body: { dataset?: string; via?: string; operation?: string; agent?: AgentDataCall['agent']; command: Record<string, unknown> }, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    this.teams.assertHostContext(context);
    const result = await this.teams.datasets<T>(context.uid, { protocol: DATA_PROTOCOL_VERSION, ...body }, signal);
    this.teams.assertHostContext(context);
    return result;
  }

  // -------------------------------------------------------------------------------------------------------------------- the host

  private async request(context: TeamAccountContext, command: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    const session = await this.ensureSession(context);
    const result = await socketRequest(session.socket, command, timeoutMs, signal);
    this.teams.assertHostContext(context);
    return result;
  }

  private async reload(context: TeamAccountContext, expected?: string): Promise<void> {
    const result = await this.request(context, { cmd: 'reload' }) as { providers: string[]; rejected: { file: string }[] };
    if (expected && (!result.providers.includes(expected) || result.rejected.some(item => item.file === `${expected}.json`))) throw invalid();
  }

  private async hostStatus(context: TeamAccountContext): Promise<HostStatus | undefined> {
    if (!this.binary) return undefined;
    await this.ensureHost(context);
    return await this.request(context, { cmd: 'status' }) as HostStatus;
  }

  private async hostKey(uid: string): Promise<string> {
    const device = await this.device();
    const cached = this.keys.get(`${uid}\n${device}`);
    if (cached) return cached;
    if (!this.binary) throw new DataProviderError('DATA_HOST_UNAVAILABLE');
    const result = await this.exec(this.binary, ['host-key', '--uid', uid, ...this.keyArguments(device)], { timeoutMs: 15_000 }).catch(() => undefined);
    const key = result?.code === 0 ? result.stdout.trim() : '';
    if (!/^[A-Za-z0-9_-]{87}$/u.test(key)) throw new DataProviderError('DATA_HOST_UNAVAILABLE');
    this.keys.set(`${uid}\n${device}`, key);
    return key;
  }

  private keyArguments(device: string): string[] {
    return this.options.testHostKeyFile ? ['--host-key-file', this.options.testHostKeyFile] : ['--device', device];
  }

  /** A name for this computer, kept once chosen: the host key is filed under it, so it must not follow the network's hostname. */
  private async device(): Promise<string> {
    if (this.options.device) return this.options.device;
    if (this.deviceLabel) return this.deviceLabel;
    const root = join(this.options.userData, 'data-providers');
    const path = join(root, 'device');
    try {
      const saved = (await readFile(path, 'utf8')).trim();
      if (saved && saved.length <= 80 && noControl(saved)) return this.deviceLabel = saved;
    } catch { /* First use. */ }
    const base = hostname().replace(/\.local$/u, '').replace(/[\u0000-\u001f\u007f]/gu, '').trim().slice(0, 60) || 'Mac';
    const chosen = `${base}-${randomBytes(2).toString('hex')}`;
    await privateDirectory(root);
    await writeAtomic(path, chosen);
    return this.deviceLabel = chosen;
  }

  private registryPath(uid: string): string {
    return join(this.options.userData, 'data-providers', createHash('sha256').update(uid).digest('hex').slice(0, 16));
  }

  private async registry(uid: string): Promise<string> {
    await privateDirectory(join(this.options.userData, 'data-providers'));
    await privateDirectory(this.registryPath(uid));
    return this.registryPath(uid);
  }

  private async readLocal(uid: string, signal?: AbortSignal): Promise<Map<string, LocalProvider>> {
    signal?.throwIfAborted();
    const directory = this.registryPath(uid);
    const found = new Map<string, LocalProvider>();
    const names = await readdir(directory).catch(() => [] as string[]);
    const files = names.filter(name => name.endsWith('.json') && !name.startsWith('.')).sort();
    const parsed = await mapLimited(files, 8, async name => {
      signal?.throwIfAborted();
      return localProvider(name, await readFile(join(directory, name), { encoding: 'utf8', signal }).catch(() => ''));
    });
    signal?.throwIfAborted();
    for (const file of parsed) if (file) found.set(file.provider, file);
    return found;
  }

  /** The short per-user directory with the socket and the token file, and the token's refresh. */
  private ensureSession(context: TeamAccountContext): Promise<Session> {
    if (this.closed) throw new DataProviderError('DATA_HOST_UNAVAILABLE');
    this.teams.assertHostContext(context);
    const current = this.session;
    if (current && current.uid === context.uid && current.epoch === context.epoch) return Promise.resolve(current);
    const pending = this.opening;
    if (pending?.uid === context.uid && pending.epoch === context.epoch) return pending.promise;
    // An opening for an account that has since moved on fails: this one opens after it has ended.
    if (pending) return pending.promise.then(() => undefined, () => undefined).then(() => this.ensureSession(context));
    const opening = (async () => {
      const stopped = this.stop();
      const generation = this.generation;
      await stopped;
      const root = this.options.runtimeRoot ?? tmpdir();
      const base = join(root, 'ld-' + createHash('sha256').update(`${this.options.userData}\n${context.uid}`).digest('hex').slice(0, 10));
      // The shipped host is macOS-only. Injected hosts use Node's native IPC transport.
      const socket = process.platform === 'win32' ? '\\\\.\\pipe\\lingxi-data-' + randomUUID() : join(base, 'h.sock');
      if (Buffer.byteLength(socket) > 103) throw new DataProviderError('DATA_HOST_UNAVAILABLE');
      await privateDirectory(base);
      const session: Session = { uid: context.uid, epoch: context.epoch, generation, base, socket, authFile: join(base, 'token'),
        refresh: setInterval(() => { void this.refreshToken(); }, this.options.tokenRefreshMs ?? 3 * 60_000) };
      session.refresh.unref();
      try {
        await this.writeToken(session, context);
        this.checkTokenSession(session, context);
      } catch (error) {
        clearInterval(session.refresh);
        await rm(base, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
      this.session = session;
      return session;
    })();
    this.opening = { uid: context.uid, epoch: context.epoch, promise: opening };
    return opening.finally(() => { if (this.opening?.promise === opening) this.opening = undefined; });
  }

  private checkTokenSession(session: Session, context: TeamAccountContext): void {
    this.teams.assertHostContext(context);
    if (this.closed || session.generation !== this.generation || session.uid !== context.uid || session.epoch !== context.epoch)
      throw new Error('INVALID_SESSION');
  }

  private async writeToken(session: Session, context: TeamAccountContext): Promise<void> {
    this.checkTokenSession(session, context);
    // A periodic refresh can still be checking the previous file while the account has rotated.
    // Each caller obtains its current token. Only identical pending writes can be shared.
    for (;;) {
      const previous = session.tokenFile;
      const token = await this.account.getIdToken();
      this.checkTokenSession(session, context);
      const digest = createHash('sha256').update(token).digest('hex');
      const pending = session.syncing;
      // A later token request may already have committed while this one was suspended.
      if (!pending && previous !== session.tokenFile && session.tokenFile?.digest !== digest) continue;
      if (pending && pending.digest !== digest) {
        await pending.promise.catch(() => undefined);
        this.checkTokenSession(session, context);
        continue;
      }
      session.syncing ??= { digest, promise: this.syncToken(session, context, token, digest)
        .finally(() => { session.syncing = undefined; }) };
      await session.syncing.promise;
      this.checkTokenSession(session, context);
      return;
    }
  }

  private async syncToken(session: Session, context: TeamAccountContext, token: string, digest: string): Promise<void> {
    const saved = session.tokenFile;
    if (saved?.digest === digest) {
      const file = await lstat(session.authFile).catch(() => undefined);
      this.checkTokenSession(session, context);
      if (file?.isFile() && file.ino === saved.ino && file.ctimeMs === saved.ctimeMs) return;
    }
    session.tokenFile = undefined;
    session.writing = writeAtomic(session.authFile, token);
    try { await session.writing; }
    finally { session.writing = undefined; }
    const file = await lstat(session.authFile);
    this.checkTokenSession(session, context);
    session.tokenFile = { digest, ino: file.ino, ctimeMs: file.ctimeMs };
  }

  private async refreshToken(): Promise<void> {
    const session = this.session;
    if (!session) return;
    try { await this.writeToken(session, { uid: session.uid, epoch: session.epoch }); }
    catch { /* The next tick tries again; an account that moved on stops the session. */ }
  }

  private async ensureHost(context: TeamAccountContext): Promise<void> {
    if (!this.binary) throw new DataProviderError('DATA_HOST_UNAVAILABLE');
    const session = await this.ensureSession(context);
    const running = this.host;
    if (running && !running.exited && running.uid === session.uid && running.epoch === session.epoch) {
      if (this.starting) await this.starting;
      return;
    }
    this.starting ??= this.launch(context, session).finally(() => { this.starting = undefined; });
    await this.starting;
  }

  private async launch(context: TeamAccountContext, session: Session): Promise<void> {
    const { binary } = this;
    if (!binary) throw new DataProviderError('DATA_HOST_UNAVAILABLE');
    clearTimeout(this.restart);
    const device = await this.device();
    const registry = await this.registry(context.uid);
    const { endpoint } = this.options;
    const args = ['host', '--registry', registry, '--socket', session.socket, '--uid', context.uid, ...this.keyArguments(device),
      ...(endpoint ? ['--endpoint', endpoint, '--auth-file', session.authFile] : [])];
    const child = this.start(binary, args, { cwd: session.base, env: childEnv() });
    const run: HostRun = { uid: context.uid, epoch: context.epoch, child, startedAt: Date.now(), exited: false };
    this.host = run;
    const gone = (): void => {
      if (run.exited) return;
      run.exited = true;
      if (this.host !== run || this.closed) return;
      // A host that ran a while before it died starts over from the shortest delay.
      this.failures = Date.now() - run.startedAt > 60_000 ? 1 : this.failures + 1;
      const { baseMs, maxMs } = this.options.backoff ?? { baseMs: 1000, maxMs: 60_000 };
      this.restart = setTimeout(() => {
        const next = this.teams.hostContext();
        if (next && next.uid === run.uid && next.epoch === run.epoch) void this.ensureHost(next).catch(() => undefined);
      }, Math.min(maxMs, baseMs * 2 ** (this.failures - 1)));
      this.restart.unref();
    };
    child.once('error', gone);
    child.once('exit', gone);
    const deadline = Date.now() + READY_WAIT_MS;
    for (;;) {
      if (run.exited) throw new DataProviderError('DATA_HOST_UNAVAILABLE');
      try { await socketRequest(session.socket, { cmd: 'status' }, 2000); this.failures = 0; return; } catch { /* Not listening yet. */ }
      if (Date.now() > deadline) { child.kill('SIGKILL'); throw new DataProviderError('DATA_HOST_UNAVAILABLE'); }
      await wait(100);
    }
  }

  /** Stops the host and removes the socket and the token: on sign-out and on quit. */
  stop(): Promise<void> {
    this.generation++;
    // The next login can reuse the account directory. Finish the previous removal first.
    return this.stopping ??= this.stopSession().finally(() => { this.stopping = undefined; });
  }

  private async stopSession(): Promise<void> {
    clearTimeout(this.restart);
    const session = this.session, host = this.host;
    this.session = undefined; this.host = undefined; this.starting = undefined;
    if (session) {
      clearInterval(session.refresh);
      session.tokenFile = undefined;
    }
    if (host && !host.exited) {
      host.exited = true;
      await new Promise<void>(resolve => {
        const force = setTimeout(() => { host.child.kill('SIGKILL'); resolve(); }, 3000);
        host.child.once('exit', () => { clearTimeout(force); resolve(); });
        if (!host.child.kill('SIGTERM')) { clearTimeout(force); resolve(); }
      });
    }
    if (session) {
      // Wait for an atomic rename already in progress, never for a suspended account request.
      await session.writing?.catch(() => undefined);
      await rm(session.base, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  // -------------------------------------------------------------------------------------------------------------------- native dialogs

  private async pick(kind: 'sqlite' | 'files', parent: BrowserWindow | undefined): Promise<PickedPath | null> {
    const chosen = await (this.options.pickPath ?? pickWithDialog)(kind, parent);
    if (!chosen) return null;
    const path = await realpath(chosen);
    const entry = await stat(path);
    if (!isAbsolute(path) || (kind === 'files' ? !entry.isDirectory() : !entry.isFile())) throw invalid();
    const now = Date.now();
    for (const [token, item] of this.picks) if (item.expires < now) this.picks.delete(token);
    while (this.picks.size >= 8) this.picks.delete(this.picks.keys().next().value!);
    const pick = randomBytes(16).toString('base64url');
    this.picks.set(pick, { path, kind, expires: now + PICK_TTL_MS });
    return { pick, path };
  }

  /**
   * A CA certificate file the person chose: read here, at most 16 KB and only a regular file, and answered as its name and PEM text. It is
   * not a credential, so the text goes to the renderer, which sends it with the connection (to this module for a provider on this Mac, to
   * the Data service for one in the cloud).
   */
  private async pickCertificate(parent: BrowserWindow | undefined): Promise<PickedCertificate | null> {
    const chosen = await (this.options.pickCertificatePath ?? pickCertificateWithDialog)(parent);
    if (!chosen) return null;
    const path = await realpath(chosen);
    // Non-blocking, so a FIFO or a device cannot hold the open; the handle's own stat refuses anything but a file.
    const handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    try {
      const entry = await handle.stat();
      if (!entry.isFile() || entry.size > CA_MAX_CHARACTERS) throw invalid();
      const pem = (await handle.readFile('utf8')).trim();
      if (!caText.safeParse(pem).success) throw invalid();
      return { name: basename(path), pem };
    } finally { await handle.close(); }
  }

  /** The path behind a token the renderer holds, for a `sqlite` or `files` form; the renderer never names a path. */
  private consumePick(input: ProviderConnectionInput): string | undefined {
    if (input.kind !== 'sqlite' && input.kind !== 'files') return undefined;
    const item = this.picks.get(input.location.pick);
    if (!item || item.kind !== input.kind || item.expires < Date.now()) throw invalid();
    return item.path;
  }
}

interface HostStatus {
  hostKey: string;
  providers: { provider: string; kind: string; enabled: boolean; connected: boolean; error: string | null; served: number }[];
  rejected: { file: string; reason: string }[];
}

async function pickCertificateWithDialog(parent: BrowserWindow | undefined): Promise<string | null> {
  const { dialog } = await import('electron');
  const options = { properties: ['openFile' as const], filters: [{ name: 'Certificate', extensions: ['crt', 'pem', 'cer'] }, { name: '*', extensions: ['*'] }] };
  const selection = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
  return selection.canceled || selection.filePaths.length !== 1 ? null : selection.filePaths[0]!;
}

async function pickWithDialog(kind: 'sqlite' | 'files', parent: BrowserWindow | undefined): Promise<string | null> {
  const { dialog } = await import('electron');
  const options = kind === 'files'
    ? { properties: ['openDirectory' as const] }
    : { properties: ['openFile' as const], filters: [{ name: 'SQLite', extensions: ['sqlite', 'sqlite3', 'db', 'db3'] }, { name: '*', extensions: ['*'] }] };
  const selection = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
  return selection.canceled || selection.filePaths.length !== 1 ? null : selection.filePaths[0]!;
}

