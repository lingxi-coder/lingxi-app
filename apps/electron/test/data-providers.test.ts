import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setDirectoryPublic } from './teams-storage-permissions.js';
import { assertPrivateMode } from './private-file-permissions.js';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import type { ChildProcess } from 'node:child_process';

import {
  DataProviderError, DataProviders, appCode, connectionHost, dataBinary, ipv6Unreachable, parseCommand, registryPlan, securityKeychain, socketRequest,
  type Keychain, type Run, type RunResult, type SpawnHost,
} from '../src/main/teams/dataProviders';

const UID = 'user-1';
const PASSWORD = 'S3cr3t pw "quoted" \\ # end';
const HOST_KEY = 'A'.repeat(87);
const BIN = '/opt/lingxi-data';

function fixtureSocket(directory: string, name: string): string {
  return process.platform === 'win32' ? '\\\\.\\pipe\\lingxi-test-' + randomUUID() : join(directory, name);
}

/** A short directory: a socket path has 103 bytes. */
function shortDirectory(prefix: string): string { return mkdtempSync(join(tmpdir(), prefix)); }

// ------------------------------------------------------------------------------------------------------------------------ fakes

type Handler = (command: Record<string, unknown>) => unknown;

/** A host's socket: one JSON object per line in, one per line out. `lines` keeps what arrived, byte for byte. */
class FakeSocket {
  readonly lines: string[] = [];
  private server: Server;
  constructor(readonly path: string, private readonly handler: Handler, private readonly split = false) {
    this.server = createServer(socket => this.serve(socket));
  }
  listen(): Promise<void> { return new Promise(resolve => this.server.listen(this.path, resolve)); }
  close(): void { this.server.close(); }
  private serve(socket: Socket): void {
    let buffer = '';
    socket.on('error', () => undefined);
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8');
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        this.lines.push(line);
        const request = JSON.parse(line) as { id: number } & Record<string, unknown>;
        const answer = this.handler(request);
        const reply = JSON.stringify(answer && typeof answer === 'object' && 'error' in answer ? { id: request.id, ...answer } : { id: request.id, result: answer }) + '\n';
        if (this.split) {
          socket.write(reply.slice(0, 5));
          setTimeout(() => socket.write(reply.slice(5)), 20);
        } else socket.write(reply);
      }
    });
  }
}

class FakeChild extends EventEmitter {
  killed: string[] = [];
  kill(signal?: string): boolean { this.killed.push(signal ?? 'SIGTERM'); setImmediate(() => this.emit('exit', 0, signal)); return true; }
}

function fakeKeychain(): Keychain & { items: Map<string, string>; writes: Array<[string, string, string]> } {
  const items = new Map<string, string>();
  const writes: Array<[string, string, string]> = [];
  return {
    items, writes,
    async write(service, account, secret) { writes.push([service, account, secret]); items.set(`${service}\n${account}`, secret); },
    async read(service, account) { return items.get(`${service}\n${account}`); },
    async exists(service, account) { return items.has(`${service}\n${account}`); },
    async remove(service, account) { items.delete(`${service}\n${account}`); },
  };
}

interface Rig {
  providers: DataProviders;
  keychain: ReturnType<typeof fakeKeychain>;
  userData: string;
  runtime: string;
  /** Every argument list a program was started with, and every line a program read on standard input. */
  argv: string[][];
  stdin: string[];
  gateway: Array<Record<string, unknown>>;
  events: string[];
  sockets: FakeSocket[];
  children: FakeChild[];
  spawned: string[][];
  registry(): string;
  context: { uid: string; epoch: number } | undefined;
  changed(): void;
}

interface RigOptions {
  gateway?: (request: Record<string, unknown>, rig: Rig) => unknown;
  host?: Handler;
  run?: (args: string[], stdin: string | undefined) => RunResult;
  endpoint?: string | undefined;
  ipv6Unreachable?: (host: string) => Promise<boolean>;
}

function rig(t: test.TestContext, options: RigOptions = {}): Rig {
  const userData = shortDirectory('ldu-');
  const runtime = shortDirectory('ldr-');
  const keychain = fakeKeychain();
  const state: { context: { uid: string; epoch: number } | undefined } = { context: { uid: UID, epoch: 1 } };
  const callbacks: Array<() => void> = [];
  const argv: string[][] = [], stdin: string[] = [], gateway: Array<Record<string, unknown>> = [], events: string[] = [];
  const sockets: FakeSocket[] = [], children: FakeChild[] = [], spawned: string[][] = [];
  const registryDirectory = (): string => {
    const base = join(userData, 'data-providers');
    return join(base, readdirSync(base).find(name => /^[0-9a-f]{16}$/u.test(name)) ?? 'missing');
  };
  const hostHandler: Handler = options.host ?? (command => {
    const directory = registryDirectory();
    const names = readdirSync(directory).filter(name => name.endsWith('.json')).map(name => name.slice(0, -5)).sort();
    switch (command.cmd) {
      case 'status': return { hostKey: HOST_KEY, providers: names.map(provider => ({ provider, kind: 'sqlite', enabled: true, connected: true, error: null, served: 0 })), rejected: [] };
      case 'reload': return { providers: names, rejected: [] };
      case 'check': return { version: '3.45', readOnly: true, capabilities: { catalog: true, query: { aggregate: true, or: true, startsWith: true, keyset: true }, snapshot: true, write: null } };
      default: return { error: { code: 'unsupported' } };
    }
  });
  const run: Run = async (bin, args, runOptions) => {
    argv.push([bin, ...args]);
    if (runOptions.stdin !== undefined) stdin.push(runOptions.stdin);
    if (args[0] === 'host-key') return { code: 0, stdout: HOST_KEY + '\n', timedOut: false };
    return { timedOut: false, ...(options.run?.(args, runOptions.stdin) ?? { code: 1, stdout: '' }) };
  };
  const spawnHost: SpawnHost = (bin, args) => {
    spawned.push([bin, ...args]);
    const socketPath = args[args.indexOf('--socket') + 1]!;
    const socket = new FakeSocket(socketPath, hostHandler);
    sockets.push(socket);
    void socket.listen();
    const child = new FakeChild();
    child.once('exit', () => socket.close());
    children.push(child);
    return child as unknown as ChildProcess;
  };
  const value: Rig = {
    keychain, userData, runtime, argv, stdin, gateway, events, sockets, children, spawned, registry: registryDirectory,
    get context() { return state.context; }, set context(next) { state.context = next; }, changed: () => callbacks.forEach(callback => callback()),
  } as Rig;
  value.providers = new DataProviders(
    { getIdToken: async () => 'id-token-value', onChanged: callback => { callbacks.push(callback); return () => undefined; } },
    {
      hostContext: () => state.context,
      assertHostContext: () => undefined,
      datasets: async <T>(_uid: string, request: Record<string, unknown>): Promise<T> => {
        gateway.push(request);
        const command = request.command as { action: string };
        events.push(`gateway:${command.action}`);
        const answer = options.gateway?.(request, value);
        if (answer instanceof Error) throw answer;
        if (answer !== undefined) return answer as T;
        if (command.action === 'registerProvider') return { version: 1 } as T;
        if (command.action === 'listProviders') return { providers: [] } as T;
        return {} as T;
      },
    },
    { userData, runtimeRoot: runtime, binary: BIN, keychain, run, spawnHost, device: 'Test-Mac', testHostKeyFile: join(userData, 'host.key'),
      ...('endpoint' in options ? (options.endpoint ? { endpoint: options.endpoint } : {}) : { endpoint: 'https://gateway.example/v1/teams/datasets' }),
      backoff: { baseMs: 10, maxMs: 40 }, tokenRefreshMs: 50, ...(options.ipv6Unreachable ? { ipv6Unreachable: options.ipv6Unreachable } : {}) },
  );
  t.after(async () => {
    value.providers.close();
    await new Promise(resolve => setTimeout(resolve, 30));
    for (const socket of sockets) socket.close();
    rmSync(userData, { recursive: true, force: true });
    rmSync(runtime, { recursive: true, force: true });
  });
  return value;
}

const everything = (rigged: Rig): string => JSON.stringify({ argv: rigged.argv, spawned: rigged.spawned, gateway: rigged.gateway });

// ------------------------------------------------------------------------------------------------------------------------ registry files

test('the registry connection of every kind is what the host reads, with a credential only as a keychain reference', () => {
  const service = 'com.lingxi.data.p1';
  const ref = (account: string) => ({ keychain: { service, account } });
  const dsn = registryPlan('p1', { kind: 'postgres', host: 'db.example.com', port: 6543, database: 'my db', user: 'ana@corp', password: 'p/w:@', tls: 'verify' });
  assert.deepEqual(dsn.connection, { dsn: ref('dsn') });
  assert.deepEqual(dsn.secrets, [{ account: 'dsn', value: 'postgres://ana%40corp:p%2Fw%3A%40@db.example.com:6543/my%20db' }]);
  const mysql = registryPlan('p1', { kind: 'mysql', host: '127.0.0.1', database: 'shop', user: 'root', password: '', tls: 'local' });
  assert.deepEqual(mysql.connection, { dsn: ref('dsn'), isolatedLoopback: true });
  assert.deepEqual(mysql.secrets, [{ account: 'dsn', value: 'mysql://root@127.0.0.1:3306/shop' }]);
  const mongo = registryPlan('p1', { kind: 'mongodb', uri: 'mongodb+srv://u:p@cluster.example.com/', database: 'app' });
  assert.deepEqual(mongo.connection, { uri: ref('uri'), database: 'app' });
  const redis = registryPlan('p1', { kind: 'redis', url: 'rediss://:pw@cache.example.com:6380', prefix: 'orders:', value: 'hash' });
  assert.deepEqual(redis.connection, { url: ref('url'), prefixes: ['orders:'], value: 'hash' });
  assert.deepEqual(registryPlan('p1', { kind: 'redis', url: 'redis://localhost:6379', prefix: 'o:', tls: 'local' }).connection,
    { url: ref('url'), prefixes: ['o:'], value: 'json', isolatedLoopback: true });
  assert.deepEqual(registryPlan('p1', { kind: 'sqlite', location: { pick: 'x' } }, '/data/shop.sqlite'), { connection: { path: '/data/shop.sqlite' }, secrets: [] });
  assert.deepEqual(registryPlan('p1', { kind: 'files', location: { pick: 'x' } }, '/data/csv'), { connection: { root: '/data/csv' }, secrets: [] });
});

test('a CA certificate is part of the registry connection of a network kind, not of the keychain, and a test connection takes none', () => {
  const pem = '-----BEGIN CERTIFICATE-----\nMIIBgjCCASig\n-----END CERTIFICATE-----';
  const ref = (account: string) => ({ keychain: { service: 'com.lingxi.data.p1', account } });
  const pg = registryPlan('p1', { kind: 'postgres', host: 'db.example.supabase.co', database: 'postgres', user: 'ro', password: 'pw', ca: pem });
  assert.deepEqual(pg.connection, { dsn: ref('dsn'), ca: pem });
  assert.deepEqual(pg.secrets.map(secret => secret.account), ['dsn'], 'only the DSN is a credential');
  assert.ok(!pg.secrets.some(secret => secret.value.includes('BEGIN')));
  assert.deepEqual(registryPlan('p1', { kind: 'mysql', host: 'h.example.com', database: 'd', user: 'u', password: '', ca: pem }).connection, { dsn: ref('dsn'), ca: pem });
  assert.deepEqual(registryPlan('p1', { kind: 'mongodb', uri: 'mongodb://u:p@h.example.com/', database: 'app', ca: pem }).connection, { uri: ref('uri'), database: 'app', ca: pem });
  assert.deepEqual(registryPlan('p1', { kind: 'redis', url: 'rediss://:pw@h.example.com:6380', prefix: 'o:', ca: pem }).connection,
    { url: ref('url'), prefixes: ['o:'], value: 'json', ca: pem });
  assert.deepEqual(registryPlan('p1', { kind: 'postgres', host: 'h.example.com', database: 'd', user: 'u', password: 'p' }).connection, { dsn: ref('dsn') }, 'no CA, none written');
  assert.throws(() => registryPlan('p1', { kind: 'postgres', host: '127.0.0.1', database: 'd', user: 'u', password: 'p', ca: pem, tls: 'local' }), /INVALID_INPUT/u);
  assert.throws(() => registryPlan('p1', { kind: 'redis', url: 'redis://localhost:6379', prefix: 'o:', ca: pem, tls: 'local' }), /INVALID_INPUT/u);
});

test('only PEM text of a certificate, 16 KB at most, is a CA certificate; a private key, text or an object storage field is refused', () => {
  const pem = '-----BEGIN CERTIFICATE-----\nMIIBgjCCASig\n-----END CERTIFICATE-----';
  const base = { action: 'add', name: 'x', connection: { kind: 'postgres', host: 'h', database: 'd', user: 'u', password: 'p' } };
  const withCa = (ca: unknown, connection: Record<string, unknown> = base.connection) => ({ ...base, connection: { ...connection, ca } });
  assert.doesNotThrow(() => parseCommand(withCa(pem)));
  assert.doesNotThrow(() => parseCommand(withCa(`${pem}\n${pem}`)));
  for (const bad of ['', 'junk', 7, `${pem}\n-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----`, `${pem}${'A'.repeat(16 * 1024)}`, `${pem}\u0000`]) {
    assert.throws(() => parseCommand(withCa(bad)), /INVALID_INPUT/u, String(bad).slice(0, 30));
  }
  assert.throws(() => parseCommand(withCa(pem, { kind: 'objects', endpoint: 'https://s3.example.com', region: 'r', bucket: 'bkt', style: 'path', accessKeyId: 'a', secretAccessKey: 'b' })), /INVALID_INPUT/u);
  assert.throws(() => parseCommand(withCa(pem, { kind: 'sqlite', location: { pick: 'x' } })), /INVALID_INPUT/u);
  assert.deepEqual(parseCommand({ action: 'pickCertificate' }), { action: 'pickCertificate' });
  assert.throws(() => parseCommand({ action: 'pickCertificate', path: '/etc/passwd' }), /INVALID_INPUT/u);
});

test('the system dialog for a certificate answers its name and PEM text, reads a regular file of 16 KB at most, and leaves the registry alone', async t => {
  const folder = shortDirectory('ldc-');
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const pem = '-----BEGIN CERTIFICATE-----\nMIIBgjCCASig\n-----END CERTIFICATE-----\n';
  const write = (name: string, text: string) => { const path = join(folder, name); writeFileSync(path, text); return path; };
  const chosen = { path: write('supabase.crt', pem) as string | null };
  const r = rig(t);
  (r.providers as unknown as { options: { pickCertificatePath: () => Promise<string | null> } }).options.pickCertificatePath = async () => chosen.path;
  const ask = () => r.providers.execute(UID, { action: 'pickCertificate' });
  assert.deepEqual(await ask(), { name: 'supabase.crt', pem: pem.trim() });
  chosen.path = null;
  assert.equal(await ask(), null, 'a cancelled dialog answers nothing');
  for (const [name, text] of [['big.pem', `${pem}${'A'.repeat(16 * 1024)}`], ['key.pem', '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n'], ['text.crt', 'hello']]) {
    chosen.path = write(name!, text!);
    await assert.rejects(ask(), /INVALID_INPUT/u, name);
  }
  chosen.path = folder;
  await assert.rejects(ask(), /INVALID_INPUT|EISDIR/u, 'a folder is not a certificate');
  assert.equal(r.keychain.writes.length, 0);
});

test('a CA certificate goes to the registry file and the host with the connection, and no certificate is in the keychain', async t => {
  const pem = '-----BEGIN CERTIFICATE-----\nMIIBgjCCASig\n-----END CERTIFICATE-----';
  const r = rig(t);
  const row = await r.providers.execute(UID, { action: 'add', name: 'Supabase', connection: { kind: 'postgres', host: 'db.example.supabase.co', database: 'postgres', user: 'ana', password: PASSWORD, ca: pem } }) as { provider: string };
  const file = JSON.parse(readFileSync(join(r.registry(), `${row.provider}.json`), 'utf8'));
  assert.deepEqual(file.connection, { dsn: { keychain: { service: `com.lingxi.data.${row.provider}`, account: 'dsn' } }, ca: pem });
  assert.equal(r.keychain.writes.length, 1);
  assert.ok(!r.keychain.writes[0]![2].includes('BEGIN CERTIFICATE'));
  assert.ok(!JSON.stringify(r.gateway).includes('BEGIN CERTIFICATE'), 'the Data service is told of a Mac provider without it');
});

test('an object storage provider is core\'s ObjectsConnection, with both keys in the keychain and only references in the file', () => {
  const service = 'com.lingxi.data.p1';
  const ref = (account: string) => ({ keychain: { service, account } });
  const plan = registryPlan('p1', { kind: 'objects', endpoint: 'https://storage.googleapis.com/', region: 'auto', bucket: 'my-bucket', prefix: 'reports/2026', style: 'virtual',
    accessKeyId: 'GOOGKEYID', secretAccessKey: 'hmac/secret+value' });
  assert.deepEqual(plan.connection, { endpoint: 'https://storage.googleapis.com', region: 'auto', bucket: 'my-bucket', prefix: 'reports/2026', style: 'virtual',
    accessKeyId: ref('accessKeyId'), secretAccessKey: ref('secretAccessKey') });
  assert.deepEqual(plan.secrets, [{ account: 'accessKeyId', value: 'GOOGKEYID' }, { account: 'secretAccessKey', value: 'hmac/secret+value' }]);
  assert.ok(!JSON.stringify(plan.connection).includes('hmac/secret'), 'the registry file holds no key');
  // A port stays, an empty prefix is the whole bucket, and a server on this computer may use plain http in the path style.
  assert.deepEqual(registryPlan('p1', { kind: 'objects', endpoint: 'https://minio.lan:9000', region: 'us-east-1', bucket: 'data', style: 'path', accessKeyId: 'a', secretAccessKey: 'b' }).connection,
    { endpoint: 'https://minio.lan:9000', region: 'us-east-1', bucket: 'data', prefix: '', style: 'path', accessKeyId: ref('accessKeyId'), secretAccessKey: ref('secretAccessKey') });
  assert.deepEqual(registryPlan('p1', { kind: 'objects', endpoint: 'http://127.0.0.1:9000', region: 'us-east-1', bucket: 'data', style: 'path', accessKeyId: 'a', secretAccessKey: 'b', tls: 'local' }).connection,
    { endpoint: 'http://127.0.0.1:9000', region: 'us-east-1', bucket: 'data', prefix: '', style: 'path', accessKeyId: ref('accessKeyId'), secretAccessKey: ref('secretAccessKey'), isolatedLoopback: true });
});

test('an object storage endpoint, bucket, region or prefix that core would refuse never reaches the host', () => {
  const base = { kind: 'objects', endpoint: 'https://s3.example.com', region: 'eu-west-1', bucket: 'bucket-1', style: 'virtual', accessKeyId: 'a', secretAccessKey: 'b' } as const;
  const bad = (patch: Record<string, unknown>) => assert.throws(() => registryPlan('p1', { ...base, ...patch } as Parameters<typeof registryPlan>[1]), /INVALID_INPUT/u, JSON.stringify(patch));
  bad({ endpoint: 'http://s3.example.com' });
  bad({ endpoint: 'https://s3.example.com/bucket' });
  bad({ endpoint: 'https://user:pw@s3.example.com' });
  bad({ endpoint: 'https://s3.example.com/?x=1' });
  bad({ endpoint: 'not a url' });
  bad({ endpoint: 'http://s3.example.com', tls: 'local' });
  bad({ endpoint: 'http://127.0.0.1:9000', tls: 'local', style: 'virtual' });
  bad({ region: 'eu west' });
  bad({ bucket: 'ab' });
  bad({ bucket: '-bucket' });
  bad({ prefix: '/abs' });
  bad({ prefix: 'a/../b' });
});

test('plain TCP is only for this computer, and a Redis URL that is not TLS needs the local mode', () => {
  const bad = (input: Parameters<typeof registryPlan>[1]) => assert.throws(() => registryPlan('p1', input), /INVALID_INPUT/u);
  bad({ kind: 'postgres', host: 'db.example.com', database: 'd', user: 'u', password: 'p', tls: 'local' });
  bad({ kind: 'mongodb', uri: 'mongodb://db.example.com/', tls: 'local' });
  bad({ kind: 'mongodb', uri: 'http://localhost/' });
  bad({ kind: 'redis', url: 'redis://cache.example.com', prefix: 'o:' });
  bad({ kind: 'redis', url: 'rediss://cache.example.com', prefix: 'o p' });
  bad({ kind: 'postgres', host: 'a/b', database: 'd', user: 'u', password: 'p' });
  assert.throws(() => registryPlan('p1', { kind: 'sqlite', location: { pick: 'x' } }), /INVALID_INPUT/u, 'a file kind needs a picked place');
});

test('adding a provider writes the keychain item and a private registry file, checks it, and only then registers it', async t => {
  const r = rig(t);
  const row = await r.providers.execute(UID, { action: 'add', name: 'Orders', connection: { kind: 'postgres', host: 'db.example.com', database: 'shop', user: 'ana', password: PASSWORD } }) as Record<string, unknown>;
  const [file] = readdirSync(r.registry());
  const provider = file!.replace(/\.json$/u, '');
  assert.match(provider, /^p[A-Za-z0-9_-]{16}$/u);
  assertPrivateMode(r.registry(), 0o700);
  assertPrivateMode(join(r.registry(), file!), 0o600);
  assert.deepEqual(JSON.parse(readFileSync(join(r.registry(), file!), 'utf8')), {
    provider, owner: UID, kind: 'postgres', connection: { dsn: { keychain: { service: `com.lingxi.data.${provider}`, account: 'dsn' } } },
  });
  assert.equal(r.keychain.writes.length, 1);
  assert.deepEqual(r.keychain.writes[0]!.slice(0, 2), [`com.lingxi.data.${provider}`, 'dsn']);
  assert.ok(r.keychain.writes[0]![2].includes(encodeURIComponent(PASSWORD)));
  const register = r.gateway.find(request => (request.command as { action: string }).action === 'registerProvider')!;
  assert.equal(register.dataset, undefined, 'a provider command carries no dataset');
  assert.match(String(register.operation), /^[0-9a-f-]{36}$/u);
  assert.deepEqual(register.command, { action: 'registerProvider', provider, kind: 'postgres', name: 'Orders', plane: 'desktop', hostKey: HOST_KEY, device: 'Test-Mac',
    capabilities: { catalog: true, query: { aggregate: true, or: true, startsWith: true, keyset: true }, snapshot: true, write: null } });
  assert.equal(row.provider, provider);
  assert.equal(row.secretSet, true);
  assert.equal(row.mine, true);
  assert.equal(row.version, 1);
  // The host was asked to reload and to check before the service heard of the provider.
  const lines = r.sockets[0]!.lines.map(line => JSON.parse(line).cmd);
  assert.ok(lines.indexOf('reload') < lines.indexOf('check'));
  assert.ok(r.events.indexOf('gateway:registerProvider') >= 0);
});

test('a credential is in no argument list, no registry file, no request to the service and no answer to the renderer', async t => {
  const r = rig(t, { gateway: request => (request.command as { action: string }).action === 'listProviders' ? { providers: [{ provider: 'x', plane: 'desktop', kind: 'postgres', name: 'n', device: 'Test-Mac', version: 1, enabled: true, online: false,
    capabilities: { catalog: true, query: { aggregate: false, or: false, startsWith: false, keyset: false }, snapshot: false, write: null } }] } : undefined });
  const added = await r.providers.execute(UID, { action: 'add', name: 'Orders', connection: { kind: 'postgres', host: 'db.example.com', database: 'shop', user: 'ana', password: PASSWORD } });
  const listed = await r.providers.execute(UID, { action: 'list' });
  const needles = [PASSWORD, encodeURIComponent(PASSWORD), 'S3cr3t'];
  const places = [everything(r), JSON.stringify(added), JSON.stringify(listed), ...readdirSync(r.registry()).map(name => readFileSync(join(r.registry(), name), 'utf8'))];
  for (const place of places) for (const needle of needles) assert.ok(!place.includes(needle), `${needle} leaked`);
  // The token is in a private file, never in an argument list either.
  assert.ok(!everything(r).includes('id-token-value'));
  const token = r.spawned[0]![r.spawned[0]!.indexOf('--auth-file') + 1]!;
  assert.equal(readFileSync(token, 'utf8'), 'id-token-value');
  assertPrivateMode(token, 0o600);
});

test('adding object storage writes both keys to the keychain and none of them to the registry file, the request or the answer', async t => {
  const r = rig(t);
  const KEY = 'AKIAEXAMPLEKEYID', SECRET = 'wJalr/XUtnFEMI+K7MDENG\\bPxRfiCY';
  const row = await r.providers.execute(UID, { action: 'add', name: 'Reports', connection: { kind: 'objects', endpoint: 'https://s3.eu-west-1.amazonaws.com', region: 'eu-west-1',
    bucket: 'reports', prefix: 'csv', style: 'virtual', accessKeyId: KEY, secretAccessKey: SECRET } }) as Record<string, unknown>;
  const [file] = readdirSync(r.registry());
  const provider = file!.replace(/\.json$/u, '');
  assert.deepEqual(r.keychain.writes.map(write => write.slice(0, 3)), [[`com.lingxi.data.${provider}`, 'accessKeyId', KEY], [`com.lingxi.data.${provider}`, 'secretAccessKey', SECRET]]);
  const registry = readFileSync(join(r.registry(), file!), 'utf8');
  assert.deepEqual(JSON.parse(registry).connection.accessKeyId, { keychain: { service: `com.lingxi.data.${provider}`, account: 'accessKeyId' } });
  for (const needle of [KEY, SECRET]) for (const place of [registry, everything(r), JSON.stringify(row)]) assert.ok(!place.includes(needle), `${needle} leaked`);
  assert.equal(row.kind, 'objects');
  assert.equal(row.secretSet, true);
  const register = r.gateway.find(request => (request.command as { action: string }).action === 'registerProvider')!;
  assert.equal((register.command as { plane: string }).plane, 'desktop');
  // Removing it takes both keychain items with it.
  await r.providers.execute(UID, { action: 'remove', provider });
  assert.equal(r.keychain.items.size, 0);
});

test('a cloud provider the service lists is not here: no row, no registry file, no keychain item', async t => {
  const caps = { catalog: true, query: { aggregate: true, or: true, startsWith: true, keyset: true }, snapshot: false, write: false };
  const r = rig(t, { gateway: request => (request.command as { action: string }).action === 'listProviders' ? { providers: [
    { provider: 'cloud1', plane: 'cloud', kind: 'postgres', name: 'Warehouse', version: 2, enabled: true, online: true, capabilities: caps,
      connection: { host: 'db.example.com', port: 5432, database: 'app', user: 'reader' }, secretSet: true, hint: 'db.example.com' }] } : undefined });
  const listed = await r.providers.execute(UID, { action: 'list' }) as { providers: unknown[] };
  assert.deepEqual(listed.providers, []);
  assert.equal(r.keychain.items.size, 0);
  assert.equal(r.keychain.writes.length, 0);
  assert.ok(!existsSync(r.registry()) || readdirSync(r.registry()).length === 0);
  await assert.rejects(r.providers.execute(UID, { action: 'update', provider: 'cloud1', expectedVersion: 2, name: 'Renamed' }), /PROVIDER_PLANE/u);
  assert.ok(!r.events.includes('gateway:updateProvider'));
});

test('a failed check takes back the keychain item and the file, and the service never hears of the provider', async t => {
  const r = rig(t, { host: command => command.cmd === 'check' ? { error: { code: 'unreachable' } } : command.cmd === 'reload'
    ? { providers: readdirSync(r.registry()).map(name => name.slice(0, -5)), rejected: [] } : { hostKey: HOST_KEY, providers: [], rejected: [] } });
  await assert.rejects(r.providers.execute(UID, { action: 'add', name: 'Orders', connection: { kind: 'mongodb', uri: 'mongodb+srv://u:topsecret@c.example.com/' } }), (error: Error) => {
    assert.equal(error.message, 'UNREACHABLE');
    return true;
  });
  assert.deepEqual(readdirSync(r.registry()), []);
  assert.equal(r.keychain.items.size, 0);
  assert.ok(!r.events.includes('gateway:registerProvider'));
});

test('a database that does not answer at a host with IPv6 addresses only, which this network cannot reach, is named as such', async t => {
  const asked: string[] = [];
  let registry = (): string => '';
  const host: Handler = command => command.cmd === 'check' ? { error: { code: 'provider_unavailable' } } : command.cmd === 'reload'
    ? { providers: readdirSync(registry()).map(name => name.slice(0, -5)), rejected: [] } : { hostKey: HOST_KEY, providers: [], rejected: [] };
  const postgres = { kind: 'postgres', host: 'db.abc.supabase.co', port: 5432, database: 'postgres', user: 'postgres', password: 'pw', tls: 'verify' } as const;
  const v6 = rig(t, { host, ipv6Unreachable: async name => { asked.push(name); return true; } });
  registry = v6.registry;
  await assert.rejects(v6.providers.execute(UID, { action: 'add', name: 'Orders', connection: postgres }), { message: 'PROVIDER_IPV6_ONLY' });
  assert.deepEqual(asked, ['db.abc.supabase.co']);
  assert.deepEqual(readdirSync(v6.registry()), []);
  assert.equal(v6.keychain.items.size, 0);
  // A host this network can reach keeps the database's own failure, and so does any other failure.
  const v4 = rig(t, { host, ipv6Unreachable: async () => false });
  registry = v4.registry;
  await assert.rejects(v4.providers.execute(UID, { action: 'add', name: 'Orders', connection: postgres }), { message: 'PROVIDER_UNAVAILABLE' });
  const denied = rig(t, { host: command => command.cmd === 'check' ? { error: { code: 'provider_denied' } } : host(command),
    ipv6Unreachable: async () => { throw new Error('not asked'); } });
  registry = denied.registry;
  await assert.rejects(denied.providers.execute(UID, { action: 'add', name: 'Orders', connection: postgres }), { message: 'PROVIDER_DENIED' });
});

test('the host a network connection names is the one checked for IPv6, and a file kind or a list of servers names none', async () => {
  assert.equal(connectionHost({ kind: 'mysql', host: '[2600::1]', port: 3306, database: 'd', user: 'u', tls: 'verify' }), '2600::1');
  assert.equal(connectionHost({ kind: 'mongodb', uri: 'mongodb+srv://u:p@cluster.example.com/' }), 'cluster.example.com');
  assert.equal(connectionHost({ kind: 'mongodb', uri: 'mongodb://a.example.com,b.example.com/' }), undefined);
  assert.equal(connectionHost({ kind: 'redis', url: 'rediss://:p@[2600::2]:6380', prefix: 'p:' }), '2600::2');
  assert.equal(connectionHost({ kind: 'objects', endpoint: 'https://s3.example.com', region: 'r', bucket: 'b', style: 'virtual', accessKeyId: 'a', secretAccessKey: 's' }), 's3.example.com');
  assert.equal(connectionHost({ kind: 'sqlite', location: { pick: 'x' } }), undefined);
  // An IPv4 literal is never IPv6-only, and no DNS is asked for it.
  assert.equal(await ipv6Unreachable('192.0.2.1'), false);
});

test('a file or folder is named by a token from the dialog, once, and the renderer cannot name a path', async t => {
  const folder = shortDirectory('ldf-');
  const database = join(folder, 'shop.sqlite');
  writeFileSync(database, '');
  const r = rig(t);
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  (r.providers as unknown as { options: { pickPath: () => Promise<string | null> } }).options.pickPath = async () => database;
  await assert.rejects(r.providers.execute(UID, { action: 'add', name: 'x', connection: { kind: 'sqlite', location: { pick: 'not-a-token' } } }), /INVALID_INPUT/u);
  await assert.rejects(r.providers.execute(UID, { action: 'add', name: 'x', connection: { kind: 'sqlite', location: '/etc/passwd' } }), /INVALID_INPUT/u);
  const { pick } = await r.providers.execute(UID, { action: 'pick', kind: 'sqlite' }) as { pick: string; path: string };
  const picked = { pick };
  await assert.rejects(r.providers.execute(UID, { action: 'add', name: 'x', connection: { kind: 'files', location: picked } }), /INVALID_INPUT/u, 'a file is not a folder');
  const row = await r.providers.execute(UID, { action: 'add', name: 'Shop', connection: { kind: 'sqlite', location: picked } }) as { provider: string; location: string };
  assert.equal(row.location.endsWith('shop.sqlite'), true);
  assert.deepEqual(JSON.parse(readFileSync(join(r.registry(), `${row.provider}.json`), 'utf8')).connection, { path: row.location });
  await assert.rejects(r.providers.execute(UID, { action: 'add', name: 'Again', connection: { kind: 'sqlite', location: picked } }), /INVALID_INPUT/u, 'the token is used up');
});

// ------------------------------------------------------------------------------------------------------------------------ removing

test('removing asks the service first: a provider in use stays, file and keychain item alike', async t => {
  let seenFile = false;
  const r = rig(t, { gateway: (request, current) => {
    const action = (request.command as { action: string }).action;
    if (action === 'removeProvider') {
      seenFile = readdirSync(current.registry()).length === 1 && current.keychain.items.size === 1;
      return current.events.filter(event => event === 'gateway:removeProvider').length === 1 ? new Error('PROVIDER_IN_USE') : {};
    }
    return undefined;
  } });
  const row = await r.providers.execute(UID, { action: 'add', name: 'Orders', connection: { kind: 'mysql', host: 'db.example.com', database: 'shop', user: 'ana', password: 'pw' } }) as { provider: string };
  await assert.rejects(r.providers.execute(UID, { action: 'remove', provider: row.provider }), (error: Error) => error.message === 'PROVIDER_IN_USE');
  assert.equal(seenFile, true, 'the files were still there when the service was asked');
  assert.equal(readdirSync(r.registry()).length, 1);
  assert.equal(r.keychain.items.size, 1);
  // The second try is let through, and only then do the file and the item go.
  await r.providers.execute(UID, { action: 'remove', provider: row.provider });
  assert.equal(readdirSync(r.registry()).length, 0);
  assert.equal(r.keychain.items.size, 0);
  assert.deepEqual(r.events.filter(event => event.startsWith('gateway:remove')), ['gateway:removeProvider', 'gateway:removeProvider']);
});

test('a provider the service no longer knows is cleaned up here, and any other refusal leaves everything', async t => {
  let answer: Error | undefined = new Error('DATA_NOT_FOUND');
  const r = rig(t, { gateway: request => (request.command as { action: string }).action === 'removeProvider' ? answer ?? {} : undefined });
  const add = async () => (await r.providers.execute(UID, { action: 'add', name: 'F', connection: { kind: 'redis', url: 'rediss://:pw@c.example.com', prefix: 'o:' } }) as { provider: string }).provider;
  const first = await add();
  await r.providers.execute(UID, { action: 'remove', provider: first });
  assert.equal(readdirSync(r.registry()).length, 0);
  assert.equal(r.keychain.items.size, 0);
  const second = await add();
  answer = new Error('FORBIDDEN');
  await assert.rejects(r.providers.execute(UID, { action: 'remove', provider: second }), /FORBIDDEN/u);
  assert.equal(readdirSync(r.registry()).length, 1);
  assert.equal(r.keychain.items.size, 1);
});

test('updating sends the version it was read at, and a changed connection that cannot be reloaded is put back', async t => {
  const r = rig(t, { gateway: (request, current) => {
    const action = (request.command as { action: string }).action;
    if (action === 'listProviders') return { providers: [{ provider: current.registry() && readdirSync(current.registry())[0]?.replace(/\.json$/u, ''), plane: 'desktop', kind: 'postgres', name: 'Orders', device: 'Test-Mac', version: 1, enabled: true, online: false,
      capabilities: { catalog: true, query: { aggregate: true, or: true, startsWith: true, keyset: true }, snapshot: true, write: null } }] };
    if (action === 'updateProvider') return { version: 2 };
    return undefined;
  } });
  const row = await r.providers.execute(UID, { action: 'add', name: 'Orders', connection: { kind: 'postgres', host: 'db.example.com', database: 'shop', user: 'ana', password: 'old-password' } }) as { provider: string };
  const before = readFileSync(join(r.registry(), `${row.provider}.json`), 'utf8');
  const renamed = await r.providers.execute(UID, { action: 'update', provider: row.provider, expectedVersion: 1, name: 'Shop' }) as { name: string; version: number };
  assert.deepEqual([renamed.name, renamed.version], ['Shop', 2]);
  const update = r.gateway.find(request => (request.command as { action: string }).action === 'updateProvider')!;
  assert.deepEqual(update.command, { action: 'updateProvider', provider: row.provider, expectedVersion: 1, name: 'Shop' });
  assert.equal(readFileSync(join(r.registry(), `${row.provider}.json`), 'utf8'), before, 'a rename does not touch the files');
  await assert.rejects(r.providers.execute(UID, { action: 'update', provider: row.provider, expectedVersion: 7, name: 'Late' }), /DATA_CONFLICT/u);
  // A disabled provider is a file with `enabled: false`, and the service is told.
  await r.providers.execute(UID, { action: 'update', provider: row.provider, expectedVersion: 1, enabled: false });
  assert.equal(JSON.parse(readFileSync(join(r.registry(), `${row.provider}.json`), 'utf8')).enabled, false);
  assert.deepEqual(r.gateway.filter(request => (request.command as { action: string }).action === 'updateProvider').at(-1)!.command,
    { action: 'updateProvider', provider: row.provider, expectedVersion: 1, enabled: false });
  // A new connection replaces the keychain item.
  await r.providers.execute(UID, { action: 'update', provider: row.provider, expectedVersion: 1, connection: { kind: 'postgres', host: 'db2.example.com', database: 'shop', user: 'ana', password: 'new-password' } });
  assert.ok(r.keychain.writes.at(-1)![2].includes('new-password'));
  assert.ok(!everything(r).includes('new-password'));
});

test('changing the connection of a provider on this Mac keeps its saved CA certificate unless the update replaces or removes it', async t => {
  const pem = '-----BEGIN CERTIFICATE-----\nMIIBgjCCASig\n-----END CERTIFICATE-----';
  const other = pem.replace('MIIB', 'MIID');
  const r = rig(t, { gateway: (request, current) => {
    const action = (request.command as { action: string }).action;
    if (action === 'listProviders') return { providers: [{ provider: readdirSync(current.registry())[0]!.replace(/\.json$/u, ''), plane: 'desktop', kind: 'postgres', name: 'Supabase', device: 'Test-Mac', version: 1, enabled: true, online: false,
      capabilities: { catalog: true, query: { aggregate: true, or: true, startsWith: true, keyset: true }, snapshot: true, write: null } }] };
    if (action === 'updateProvider') return { version: 2 };
    return undefined;
  } });
  const connection = { kind: 'postgres' as const, host: 'db.example.supabase.co', database: 'postgres', user: 'ana', password: 'pw' };
  const row = await r.providers.execute(UID, { action: 'add', name: 'Supabase', connection: { ...connection, ca: pem } }) as { provider: string; ca?: string };
  assert.equal(row.ca, pem, 'the saved certificate is part of the row, so the form can show it');
  const saved = () => JSON.parse(readFileSync(join(r.registry(), `${row.provider}.json`), 'utf8')).connection.ca as string | undefined;
  const update = (input: Record<string, unknown>) => r.providers.execute(UID, { action: 'update', provider: row.provider, expectedVersion: 1,
    connection: { ...connection, host: 'db2.example.supabase.co', ...input } }) as Promise<{ ca?: string }>;
  // Saying nothing of it keeps it, in the file and in the row; a rename or a switch-off never touched it.
  assert.equal((await update({})).ca, pem);
  assert.equal(saved(), pem);
  // Text replaces it, null removes it, and then nothing is kept.
  assert.equal((await update({ ca: other })).ca, other);
  assert.equal(saved(), other);
  assert.equal((await update({ ca: null })).ca, undefined);
  assert.equal(saved(), undefined);
  assert.equal((await update({})).ca, undefined, 'a removed certificate does not come back');
  // A plain-text test connection has none to keep.
  await update({ ca: pem });
  await update({ host: '127.0.0.1', tls: 'local' });
  assert.equal(saved(), undefined);
  const plan = (ca: string | null | undefined, saved?: string) => registryPlan('p1', { ...connection, ...(ca === undefined ? {} : { ca }) }, undefined, saved ? { ca: saved } : undefined).connection.ca;
  assert.deepEqual([plan(undefined, pem), plan(other, pem), plan(null, pem), plan(undefined), plan(null)], [pem, other, undefined, undefined, undefined]);
});

// ------------------------------------------------------------------------------------------------------------------------ the host

test('the host is started once with a short socket, the gateway endpoint and a token file, and stops with the account', async t => {
  const r = rig(t);
  await r.providers.execute(UID, { action: 'test', provider: 'pnone' }).catch(() => undefined);
  assert.equal(r.spawned.length, 1);
  const [bin, ...args] = r.spawned[0]!;
  assert.equal(bin, BIN);
  const flag = (name: string) => args[args.indexOf(name) + 1]!;
  assert.equal(args[0], 'host');
  assert.equal(flag('--uid'), UID);
  assert.equal(flag('--endpoint'), 'https://gateway.example/v1/teams/datasets');
  assert.equal(flag('--host-key-file'), join(r.userData, 'host.key'));
  assert.ok(Buffer.byteLength(flag('--socket')) < 103);
  const base = dirname(flag('--auth-file'));
  if (process.platform === 'win32') assert.ok(flag('--socket').startsWith('\\\\.\\pipe\\lingxi-data-'));
  else assert.equal(flag('--socket'), join(base, 'h.sock'));
  assertPrivateMode(base, 0o700);
  assert.equal(flag('--registry'), r.registry());
  assert.equal(r.argv.filter(call => call[1] === 'host-key').length, 0, 'the host key is not asked for until a provider is registered');
  await r.providers.execute(UID, { action: 'add', name: 'Shop', connection: { kind: 'mysql', host: 'db.example.com', database: 'shop', user: 'ana', password: 'pw' } });
  await r.providers.execute(UID, { action: 'list' });
  assert.equal(r.spawned.length, 1, 'one host per account');
  assert.equal(r.argv.filter(call => call[1] === 'host-key').length, 1, 'the host key is asked for once');
  // Sign-out: the host is stopped and its directory is gone.
  r.context = undefined;
  r.changed();
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.deepEqual(r.children[0]!.killed, ['SIGTERM']);
  assert.equal(existsSync(base), false);
});

test('a host that dies is started again after a delay that grows, and not after sign-out', async t => {
  const r = rig(t);
  await r.providers.execute(UID, { action: 'test', provider: 'pnone' }).catch(() => undefined);
  r.children[0]!.emit('exit', 1, null);
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(r.spawned.length, 2, 'started again');
  r.children[1]!.emit('exit', 1, null);
  r.children[1]!.emit('exit', 1, null);
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(r.spawned.length, 3, 'one restart per death');
  r.providers.close();
  r.children[2]!.emit('exit', 1, null);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(r.spawned.length, 3, 'quit stops it for good');
});

test('the host program is only known on macOS and by an absolute path', () => {
  assert.equal(dataBinary({ LINGXI_DATA_BIN: '/opt/lingxi-data' }, 'darwin'), '/opt/lingxi-data');
  assert.equal(dataBinary({ LINGXI_DATA_BIN: 'lingxi-data' }, 'darwin'), undefined);
  assert.equal(dataBinary({ LINGXI_DATA_BIN: '/opt/lingxi-data' }, 'linux'), undefined);
  assert.equal(dataBinary({}, 'darwin'), undefined);
});

test('a packaged app runs the program it ships and ignores the development variable', () => {
  const app = { isPackaged: true, resourcesPath: '/Applications/LingXi Code.app/Contents/Resources' };
  assert.equal(dataBinary({ LINGXI_DATA_BIN: '/opt/lingxi-data' }, 'darwin', app), '/Applications/LingXi Code.app/Contents/Resources/bin/lingxi-data');
  assert.equal(dataBinary({}, 'darwin', app), '/Applications/LingXi Code.app/Contents/Resources/bin/lingxi-data');
  assert.equal(dataBinary({}, 'linux', app), undefined);
  assert.equal(dataBinary({ LINGXI_DATA_BIN: '/opt/lingxi-data' }, 'darwin', { isPackaged: false, resourcesPath: '/x' }), '/opt/lingxi-data');
});

test('the token file is replaced whole, never half written', async t => {
  let token = 'first';
  const r = rig(t);
  (r.providers as unknown as { account: { getIdToken(): Promise<string> } }).account.getIdToken = async () => token;
  await r.providers.execute(UID, { action: 'test', provider: 'pnone' }).catch(() => undefined);
  const path = r.spawned[0]![r.spawned[0]!.indexOf('--auth-file') + 1]!;
  assert.equal(readFileSync(path, 'utf8'), 'first');
  token = 'second';
  // Whenever it is read while it is being replaced, it is one whole token or the other.
  const seen = new Set<string>();
  for (const deadline = Date.now() + 3000; Date.now() < deadline && !seen.has('second'); await new Promise(resolve => setTimeout(resolve, 2))) seen.add(readFileSync(path, 'utf8'));
  assert.ok(seen.has('second'), 'the new token arrives');
  assert.deepEqual([...seen].filter(value => value !== 'first' && value !== 'second'), []);
});

// ------------------------------------------------------------------------------------------------------------------------ the socket

test('a request is one JSON line and the reply is one JSON line, whole however it arrives', async t => {
  const directory = shortDirectory('lds-');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const fake = new FakeSocket(fixtureSocket(directory, 's.sock'), command => ({ echoed: command.cmd, relation: command.relation }), true);
  await fake.listen();
  t.after(() => fake.close());
  const result = await socketRequest(fake.path, { cmd: 'query', provider: 'p1', relation: { namespace: 'main', table: 'orders' }, query: { limit: 5 } });
  assert.deepEqual(result, { echoed: 'query', relation: { namespace: 'main', table: 'orders' } });
  assert.equal(fake.lines.length, 1);
  assert.deepEqual(Object.keys(JSON.parse(fake.lines[0]!)), ['id', 'cmd', 'provider', 'relation', 'query']);
});

test('an error of the host is its code in capitals, an unreadable or foreign reply is unavailable, and a closed socket is no host', async t => {
  const directory = shortDirectory('lds-');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let reply = '';
  const server = createServer(socket => { socket.on('error', () => undefined); socket.on('data', () => { if (reply) socket.write(reply); else socket.end(); }); });
  const path = fixtureSocket(directory, 'r.sock');
  await new Promise<void>(resolve => server.listen(path, resolve));
  t.after(() => { server.close(); });
  const failure = async (line: string) => { reply = line; return socketRequest(path, { cmd: 'status' }, 2000).then(() => 'ok', (error: Error) => error.message); };
  assert.equal(await failure('{"id":null,"error":{"code":"unknown_provider"}}\n'), 'PROVIDER_NOT_FOUND');
  assert.equal(await failure('{"id":null,"error":{"code":"provider_unreachable","message":"password=hunter2"}}\n'), 'PROVIDER_UNREACHABLE');
  assert.equal(await failure('{"id":null,"error":{"code":"x y"}}\n'), 'DATA_UNAVAILABLE');
  assert.equal(await failure('not json\n'), 'DATA_UNAVAILABLE');
  assert.equal(await failure('{"id":999999,"result":{}}\n'), 'DATA_UNAVAILABLE', 'a reply to another request');
  reply = '';
  assert.equal(await socketRequest(path, { cmd: 'status' }, 2000).then(() => 'ok', (error: Error) => error.message), 'DATA_HOST_UNAVAILABLE');
  assert.equal(await socketRequest(fixtureSocket(directory, 'nothing.sock'), { cmd: 'status' }, 2000).then(() => 'ok', (error: Error) => error.message), 'DATA_HOST_UNAVAILABLE');
  await assert.rejects(socketRequest(path, { cmd: 'query', pad: 'x'.repeat(1 << 20) }), /INVALID_INPUT/u, 'a request over 1 MiB is not sent');
});

test('the codes of the host, of live-query and of the service reach the renderer as one short list', () => {
  assert.equal(appCode('PROVIDER_OFFLINE'), 'OWNER_OFFLINE');
  assert.equal(appCode('timeout'), 'OWNER_OFFLINE');
  assert.equal(appCode('unknown_provider'), 'PROVIDER_NOT_FOUND');
  assert.equal(appCode('limit_exceeded'), 'LIMIT_EXCEEDED');
  assert.equal(appCode('PROVIDER_IN_USE'), 'PROVIDER_IN_USE');
  assert.equal(appCode('bad code with spaces'), 'DATA_UNAVAILABLE');
  assert.equal(appCode(undefined), 'DATA_UNAVAILABLE');
  assert.ok(new DataProviderError('X') instanceof Error);
});

// ------------------------------------------------------------------------------------------------------------------------ live datasets

const liveDescribe = (more: Record<string, unknown> = {}) => ({ mode: 'live', canManage: false, backing: { kind: 'table', provider: 'powner' }, ...more });

test('someone else reads a live dataset through live-query: the query on standard input, the grant and the token file in the arguments', async t => {
  const page = { rows: [{ id: 1 }], truncated: false };
  const r = rig(t, { gateway: () => liveDescribe(), run: (args, stdin) => args[0] === 'live-query' ? { code: 0, stdout: JSON.stringify(page) } : { code: 1, stdout: '' } });
  const result = await r.providers.execute(UID, { action: 'query', target: 'dataset', dataset: 'ds1', via: 'grant1', query: { select: ['id'], limit: 10 } });
  assert.deepEqual(result, page);
  const call = r.argv.find(args => args[1] === 'live-query')!;
  assert.deepEqual(call.slice(0, 3), [BIN, 'live-query', '--endpoint']);
  assert.equal(call[call.indexOf('--endpoint') + 1], 'https://gateway.example/v1/teams/datasets');
  assert.equal(call[call.indexOf('--dataset') + 1], 'ds1');
  assert.equal(call[call.indexOf('--via') + 1], 'grant1');
  assert.equal(call[call.indexOf('--query') + 1], '-');
  assert.equal(readFileSync(call[call.indexOf('--auth-file') + 1]!, 'utf8'), 'id-token-value');
  assert.deepEqual(JSON.parse(r.stdin.at(-1)!), { select: ['id'], limit: 10 });
  assert.ok(!call.join(' ').includes('"select"'), 'the query is not in the arguments');
  assert.equal(r.spawned.length, 0, 'no host is needed to read');
  assert.deepEqual(r.gateway, [], 'live-query describes the shared dataset with the grant');
});

test('live queries and periodic refreshes reuse a token file only within its live session', async t => {
  const r = rig(t, { run: () => ({ code: 0, stdout: '{"rows":[]}', timedOut: false }) });
  const account = (r.providers as unknown as { account: { getIdToken(): Promise<string> } }).account;
  let token = 'one', fetches = 0;
  account.getIdToken = async () => { fetches++; return token; };
  const read = () => r.providers.execute(UID, { action: 'query', target: 'dataset', dataset: 'ds1', via: 'grant1', query: {} });
  await read();
  const call = r.argv[0]!, path = call[call.indexOf('--auth-file') + 1]!;
  const first = statSync(path);
  await Promise.all(Array.from({ length: 20 }, read));
  const before = fetches;
  for (const deadline = Date.now() + 3000; Date.now() < deadline && fetches === before;)
    await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(fetches > before);
  assert.equal(statSync(path).ino, first.ino);
  assert.equal(statSync(path).ctimeMs, first.ctimeMs);
  token = 'two';
  await Promise.all(Array.from({ length: 10 }, read));
  assert.equal(readFileSync(path, 'utf8'), 'two');
  rmSync(path);
  await read();
  assert.equal(readFileSync(path, 'utf8'), 'two');
  let late!: (token: string) => void;
  const earlier = new Promise<string>(resolve => { late = resolve; });
  account.getIdToken = () => earlier;
  const oldRefresh = (r.providers as unknown as { refreshToken(): Promise<void> }).refreshToken();
  account.getIdToken = async () => 'three';
  await read();
  late('two');
  await oldRefresh;
  assert.equal(readFileSync(path, 'utf8'), 'three');
  let resume!: (token: string) => void, pending!: () => void;
  const waiting = new Promise<void>(resolve => { pending = resolve; });
  const suspended = new Promise<string>(resolve => { resume = resolve; });
  account.getIdToken = () => { pending(); return suspended; };
  const stale = read();
  await waiting;
  r.context = { uid: UID, epoch: 2 };
  r.changed();
  account.getIdToken = async () => 'new-login';
  await read();
  resume('old-login');
  await assert.rejects(stale, /INVALID_SESSION/);
  assert.equal(readFileSync(path, 'utf8'), 'new-login');
});

test('each read of a share rechecks its grant and a revoked read never reuses the prior page', async t => {
  let reads = 0;
  const r = rig(t, { run: args => {
    assert.equal(args[0], 'live-query');
    assert.equal(args[args.indexOf('--via') + 1], 'grant1');
    if (++reads === 1) return { code: 0, stdout: JSON.stringify({ rows: [{ id: 1 }], truncated: false }) };
    return { code: 1, stdout: JSON.stringify({ error: { code: 'DATA_ACCESS_REQUIRED' } }) };
  } });
  const read = () => r.providers.execute(UID, { action: 'query', target: 'dataset', dataset: 'ds1', via: 'grant1', query: {} });
  assert.deepEqual(await read(), { rows: [{ id: 1 }], truncated: false });
  await assert.rejects(read(), /DATA_ACCESS_REQUIRED/u);
  assert.equal(reads, 2);
  assert.deepEqual(r.gateway, []);
  assert.equal(r.spawned.length, 0);
});

test('live-query errors become the renderer\'s: the owner\'s Mac being offline is one code, anything unreadable another', async t => {
  let stdout = '', code = 1;
  const r = rig(t, { gateway: () => liveDescribe(), run: args => args[0] === 'live-query' ? { code, stdout } : { code: 1, stdout: '' } });
  const attempt = () => r.providers.execute(UID, { action: 'query', target: 'dataset', dataset: 'ds1', query: {} }).then(() => 'ok', (error: Error) => error.message);
  stdout = '{"error":{"code":"PROVIDER_OFFLINE","message":"the owner is offline"}}'; assert.equal(await attempt(), 'OWNER_OFFLINE');
  stdout = '{"error":{"code":"timeout","message":"no answer"}}'; assert.equal(await attempt(), 'OWNER_OFFLINE');
  stdout = '{"error":{"code":"LIVE_FORBIDDEN"}}'; assert.equal(await attempt(), 'LIVE_FORBIDDEN');
  stdout = '{"error":{"code":"limit_exceeded"}}'; assert.equal(await attempt(), 'LIMIT_EXCEEDED');
  stdout = '{"error":{"code":"not a code"}}'; assert.equal(await attempt(), 'DATA_UNAVAILABLE');
  stdout = 'panic: something with a password'; assert.equal(await attempt(), 'DATA_UNAVAILABLE');
  stdout = '{"rows":"no"}'; assert.equal(await attempt(), 'DATA_UNAVAILABLE');
  stdout = '{"rows":[],"truncated":false}'; code = 1; assert.equal(await attempt(), 'DATA_UNAVAILABLE', 'a failed program is not an answer');
});

test('a dataset that is not live is refused, and without an endpoint or the program there is nothing to read through', async t => {
  const r = rig(t, { gateway: () => ({ mode: 'pinned' }) });
  await assert.rejects(r.providers.execute(UID, { action: 'query', target: 'dataset', dataset: 'ds1', query: {} }), /NOT_LIVE_DATASET/u);
  const none = rig(t, { gateway: () => liveDescribe(), endpoint: undefined });
  await assert.rejects(none.providers.execute(UID, { action: 'query', target: 'dataset', dataset: 'ds1', query: {} }), /DATA_HOST_UNAVAILABLE/u);
});

test('the owner on the computer that holds the provider reads through the local socket, not through the owner\'s own host', async t => {
  const page = { rows: [{ id: 2 }], truncated: false };
  const r = rig(t, {
    gateway: (request, current) => {
      const action = (request.command as { action: string }).action;
      if (action === 'describe') return liveDescribe({ canManage: true, backing: { kind: 'table', provider: readdirSync(current.registry())[0]!.slice(0, -5), namespace: 'main', table: 'orders', key: ['id'] } });
      return undefined;
    },
    host: command => command.cmd === 'query' ? page : command.cmd === 'reload' ? { providers: ['x'], rejected: [] } : command.cmd === 'check'
      ? { version: '1', readOnly: true, capabilities: { catalog: true, query: { aggregate: false, or: false, startsWith: false, keyset: true }, snapshot: false, write: null } }
      : { hostKey: HOST_KEY, providers: [], rejected: [] },
  });
  const folder = shortDirectory('ldf-');
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const database = join(folder, 'shop.sqlite'); writeFileSync(database, '');
  (r.providers as unknown as { options: { pickPath: () => Promise<string | null> } }).options.pickPath = async () => database;
  const { pick } = await r.providers.execute(UID, { action: 'pick', kind: 'sqlite' }) as { pick: string };
  const picked = { pick };
  (r.providers as unknown as { reload(): Promise<void> }).reload = async () => undefined;
  await r.providers.execute(UID, { action: 'add', name: 'Shop', connection: { kind: 'sqlite', location: picked } }).catch(() => undefined);
  const result = await r.providers.execute(UID, { action: 'query', target: 'dataset', dataset: 'ds1', query: { limit: 1 } });
  assert.deepEqual(result, page);
  assert.equal(r.argv.filter(call => call[1] === 'live-query').length, 0);
  const query = r.sockets[0]!.lines.map(line => JSON.parse(line)).find(line => line.cmd === 'query');
  assert.deepEqual(query.relation, { namespace: 'main', table: 'orders', key: ['id'] });
});

test('the owner\'s host runs and signs a report of the table the dataset is backed by, and a renderer cannot sign another table', async t => {
  const signed = { payload: 'eyJmYWN0cyI6W119', signature: 'S'.repeat(86) };
  const spec = { title: 'Orders by status', partition: 'region', group: 'status', metric: { kind: 'count' } };
  const binding = 'a'.repeat(64);
  const table = 'orders';
  let self: Rig | undefined;
  const r = self = rig(t, {
    gateway: (request, current) => {
      if ((request.command as { action: string }).action !== 'describe') return undefined;
      return liveDescribe({ canManage: true, backing: { kind: 'table', provider: readdirSync(current.registry())[0]!.slice(0, -5), namespace: 'main', table, key: ['id'] } });
    },
    host: command => command.cmd === 'capture' ? signed : command.cmd === 'reload' ? { providers: readdirSync(self!.registry()).map(name => name.slice(0, -5)), rejected: [] } : command.cmd === 'check'
      ? { version: '1', readOnly: true, capabilities: { catalog: true, query: { aggregate: true, or: true, startsWith: true, keyset: true }, snapshot: false, write: null } }
      : { hostKey: HOST_KEY, providers: [], rejected: [] },
  });
  const folder = shortDirectory('ldf-');
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const database = join(folder, 'shop.sqlite'); writeFileSync(database, '');
  (r.providers as unknown as { options: { pickPath: () => Promise<string | null> } }).options.pickPath = async () => database;
  const picked = await r.providers.execute(UID, { action: 'pick', kind: 'sqlite' }) as { pick: string; path: string };
  assert.equal(picked.path.endsWith('shop.sqlite'), true, 'the dialog answers the path to show with the token to send back');
  const row = await r.providers.execute(UID, { action: 'add', name: 'Shop', connection: { kind: 'sqlite', location: { pick: picked.pick } } }) as { provider: string };
  const input = { action: 'capture', provider: row.provider, dataset: 'ds1', binding, spec, relation: { namespace: 'main', table: 'orders', key: ['id'] } };
  assert.deepEqual(await r.providers.execute(UID, input), signed);
  const sent = r.sockets[0]!.lines.map(line => JSON.parse(line)).find(line => line.cmd === 'capture');
  assert.deepEqual({ ...sent, id: undefined }, { id: undefined, cmd: 'capture', provider: row.provider, dataset: 'ds1', binding, spec, relation: input.relation });
  await assert.rejects(r.providers.execute(UID, { ...input, relation: { namespace: 'main', table: 'secrets', key: ['id'] } }), /PROVIDER_DENIED/u);
  await assert.rejects(r.providers.execute(UID, { ...input, provider: 'other' }), /PROVIDER_DENIED/u);
  await assert.rejects(r.providers.execute(UID, { ...input, binding: 'xyz' }), /INVALID_INPUT/u);
  await assert.rejects(r.providers.execute(UID, { ...input, spec: { ...spec, extra: 1 } }), /INVALID_INPUT/u);
});

test('a dataset is registered live from the table the host described, with the key and the partition', async t => {
  const schema = { type: 'object', properties: { id: { type: 'integer' } } };
  const r = rig(t, { host: command => command.cmd === 'describeTable' ? { table: { name: 'orders' }, schema } : { hostKey: HOST_KEY, providers: [], rejected: [] } });
  const result = await r.providers.execute(UID, { action: 'registerDataset', provider: 'p1', namespace: 'main', table: 'orders', key: ['id'], partition: 'region' }) as { dataset: string };
  assert.match(result.dataset, /^ds[A-Za-z0-9_-]{16}$/u);
  const create = r.gateway.find(request => (request.command as { action: string }).action === 'create')!;
  assert.equal(create.dataset, result.dataset);
  assert.match(String(create.operation), /^[0-9a-f-]{36}$/u);
  assert.deepEqual(create.command, { action: 'create', schema, mode: 'live', backing: { kind: 'table', provider: 'p1', namespace: 'main', table: 'orders', key: ['id'], partition: 'region' } });
  assert.deepEqual(r.sockets[0]!.lines.map(line => JSON.parse(line)).find(line => line.cmd === 'describeTable').key, ['id']);
});

// ------------------------------------------------------------------------------------------------------------------------ input and the keychain

test('every input is checked: unknown fields, ids that are not ids, secrets of the wrong shape', () => {
  const bad = (input: unknown) => assert.throws(() => parseCommand(input), /INVALID_INPUT/u, JSON.stringify(input));
  bad(null); bad({}); bad({ action: 'nope' });
  bad({ action: 'list', extra: 1 });
  bad({ action: 'remove', provider: '../../etc' });
  bad({ action: 'remove', provider: '' });
  bad({ action: 'add', name: '', connection: { kind: 'sqlite', location: { pick: 'x' } } });
  bad({ action: 'add', name: 'n', connection: { kind: 'sqlite', location: '/etc/passwd' } });
  bad({ action: 'add', name: 'n', connection: { kind: 'postgres', host: 'h', database: 'd', user: 'u', password: 'p', tls: 'off' } });
  bad({ action: 'add', name: 'n', connection: { kind: 'postgres', host: 'h', database: 'd', user: 'u', password: 'p', dsn: 'postgres://x' } });
  bad({ action: 'add', name: 'n', connection: { kind: 'objects', endpoint: 'https://s3.example.com', region: 'r', bucket: 'bucket', style: 'sideways', accessKeyId: 'a', secretAccessKey: 'b' } });
  bad({ action: 'add', name: 'n', connection: { kind: 'objects', endpoint: 'https://s3.example.com', region: 'r', bucket: 'bucket', style: 'path', accessKeyId: 'a' } });
  bad({ action: 'update', provider: 'p1', expectedVersion: 0, name: 'x' });
  bad({ action: 'query', target: 'dataset', dataset: 'd', query: { limit: 100000 } });
  bad({ action: 'query', target: 'table', provider: 'p', namespace: 'n', table: 't', query: { where: { field: 'a b', op: 'eq', value: 1 } } });
  bad({ action: 'query', target: 'dataset', dataset: 'd', query: { sql: 'select 1' } });
  bad({ action: 'registerDataset', provider: 'p', namespace: 'n', table: 't', key: [] });
  assert.deepEqual(parseCommand({ action: 'query', target: 'dataset', dataset: 'd', via: 'g', query: { where: { and: [{ field: 'a', op: 'eq', value: 1 }, { or: [{ field: 'b', op: 'in', value: ['x'] }] }] } } }).action, 'query');
});

test('a wrong input never quotes the value it refused', async t => {
  const r = rig(t);
  await assert.rejects(r.providers.execute(UID, { action: 'add', name: 'n', connection: { kind: 'postgres', host: 'h', database: 'd', user: 'u', password: PASSWORD, tls: 'bad' } }),
    (error: Error) => error.message === 'INVALID_INPUT');
  await assert.rejects(r.providers.execute('someone-else', { action: 'list' }), /INVALID_SESSION/u, 'another account\'s window is not served');
  assert.deepEqual(await r.providers.execute('someone-else', { action: 'forms' }).then(value => Object.keys(value as object)), ['available', 'forms'], 'the forms need no account');
});

test('the keychain is written through standard input: the credential is in no argument list, and what security says is never shown', async t => {
  const calls: Array<{ args: string[]; stdin?: string }> = [];
  const stored = new Map<string, string>();
  const exec: Run = async (_bin, args, options) => {
    calls.push({ args, ...(options.stdin === undefined ? {} : { stdin: options.stdin }) });
    if (args[0] === '-i') {
      const match = /-s "([^"]+)" -a "([^"]+)" -w "((?:[^"\\]|\\.)*)"/u.exec(options.stdin!)!;
      stored.set(`${match[1]}\n${match[2]}`, match[3]!.replace(/\\(.)/gu, '$1'));
      return { code: 0, stdout: '', timedOut: false };
    }
    if (args[0] === 'find-generic-password') {
      const value = stored.get(`${args[args.indexOf('-s') + 1]}\n${args[args.indexOf('-a') + 1]}`);
      return value === undefined ? { code: 44, stdout: '', timedOut: false } : { code: 0, stdout: args.includes('-w') ? value + '\n' : '', timedOut: false };
    }
    return { code: 0, stdout: '', timedOut: false };
  };
  const keychain = securityKeychain(exec);
  await keychain.write('com.lingxi.data.p1', 'dsn', PASSWORD);
  assert.equal(await keychain.read('com.lingxi.data.p1', 'dsn'), PASSWORD, 'read back exactly');
  assert.equal(await keychain.exists('com.lingxi.data.p1', 'dsn'), true);
  assert.equal(await keychain.exists('com.lingxi.data.p1', 'nothing'), false);
  for (const call of calls) assert.ok(!call.args.join(' ').includes('S3cr3t'), 'not in an argument list');
  assert.ok(calls.some(call => call.args[0] === '-i' && call.stdin!.startsWith('add-generic-password -U -s "com.lingxi.data.p1" -a "dsn" -w "')));
  assert.equal(calls.find(call => call.args[0] === '-i')!.stdin!.split('\n').length, 2, 'one line');
  await keychain.remove('com.lingxi.data.p1', 'dsn');
  const bad = (secret: string) => assert.rejects(keychain.write('com.lingxi.data.p1', 'dsn', secret), /INVALID_INPUT/u);
  await bad(''); await bad('a\nb'); await bad('a\u0000b'); await bad('x'.repeat(2049));
  await assert.rejects(keychain.write('com.lingxi.data.p1; rm', 'dsn', 'x'), /INVALID_INPUT/u);
  const failing = securityKeychain(async () => ({ code: 1, stdout: 'security: password=hunter2', timedOut: false }));
  await assert.rejects(failing.write('com.lingxi.data.p1', 'dsn', 'x'), (error: Error) => error.message === 'CREDENTIAL_STORE_UNAVAILABLE' && !error.message.includes('hunter2'));
  const lost = securityKeychain(async (_bin, args) => args[0] === '-i' ? { code: 0, stdout: '', timedOut: false } : { code: 44, stdout: '', timedOut: false });
  await assert.rejects(lost.write('com.lingxi.data.p1', 'dsn', 'x'), /CREDENTIAL_STORE_UNAVAILABLE/u, 'a write that cannot be read back is not a write');
});

test('a registry directory that is a link or too open is made safe or refused', async t => {
  const r = rig(t);
  await r.providers.execute(UID, { action: 'add', name: 'n', connection: { kind: 'mysql', host: 'db.example.com', database: 'd', user: 'u', password: 'p' } });
  const directory = r.registry();
  setDirectoryPublic(directory, true);
  const add = () => r.providers.execute(UID, { action: 'add', name: 'm', connection: { kind: 'mysql', host: 'db.example.com', database: 'd', user: 'u', password: 'p' } });
  if (process.platform === 'win32') {
    try { await assert.rejects(add(), /DATA_HOST_UNAVAILABLE/u); }
    finally { setDirectoryPublic(directory, false); }
  } else await add();
  assertPrivateMode(r.registry(), 0o700);
  mkdirSync(join(r.userData, 'elsewhere'));
  const name = basename(r.registry());
  rmSync(r.registry(), { recursive: true });
  symlinkSync(join(r.userData, 'elsewhere'), join(r.userData, 'data-providers', name), 'dir');
  await assert.rejects(r.providers.execute(UID, { action: 'add', name: 'k', connection: { kind: 'mysql', host: 'db.example.com', database: 'd', user: 'u', password: 'p' } }), /DATA_HOST_UNAVAILABLE/u);
});

test('a list bounds keychain work across providers and keeps registry order', async t => {
  const r = rig(t);
  const expected: string[] = [];
  for (let index = 0; index < 6; index++) {
    const added = await r.providers.execute(UID, { action: 'add', name: 'Orders ' + index,
      connection: { kind: 'postgres', host: 'db.example.com', database: 'shop', user: 'ana', password: PASSWORD } }) as { provider: string };
    expected.push(added.provider);
  }
  expected.sort();
  let active = 0, peak = 0;
  r.keychain.exists = async service => {
    peak = Math.max(++active, peak);
    await new Promise(resolve => setTimeout(resolve, service.endsWith(expected[0]!) ? 15 : 2));
    active--;
    return !service.endsWith(expected[2]!);
  };
  const list = await r.providers.execute(UID, { action: 'list' }) as { providers: { provider: string; secretSet: boolean }[] };
  assert.deepEqual(list.providers.map(p => p.provider), expected);
  assert.deepEqual(list.providers.map(p => p.secretSet), [true, true, false, true, true, true]);
  assert.equal(peak, 4);
});

test('desktop Agent reads propagate cancellation through the data gateway and stop before a local query', async t => {
  const abort = new AbortController();
  const r = rig(t, { gateway: () => {
    abort.abort();
    return liveDescribe();
  } });
  const gateway = t.mock.method((r.providers as any).teams, 'datasets');
  await assert.rejects(r.providers.agent({
    request: { action: 'query', dataset: 'demo', query: {} }, agent: { kind: 'session', id: 'demo' }, callId: 'call',
  }, abort.signal), { name: 'AbortError' });
  assert.equal(gateway.mock.callCount(), 1);
  assert.equal(gateway.mock.calls[0].arguments[2], abort.signal);
  assert.equal(r.spawned.length, 0);
  assert.equal(r.argv.length, 0);
  await assert.rejects(socketRequest('not-opened', { cmd: 'query' }, 1, abort.signal), { name: 'AbortError' });
});
