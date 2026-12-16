import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { DataProviders, dataBinary } from '../src/main/teams/dataProviders';

/**
 * The real `lingxi-data` program as the host of a SQLite provider, driven through `DataProviders`: add, check, discover,
 * describe, query and register a live dataset. It needs the program (`LINGXI_DATA_BIN=/absolute/path/to/lingxi-data`, macOS)
 * and is skipped without it. The host key is a private file and no Data service is involved: the service is a stub.
 */
const binary = dataBinary();
const UID = 'integration-user';

test('a SQLite provider is added, checked, discovered, described, queried and registered through the real host', { skip: binary === undefined ? 'LINGXI_DATA_BIN is not set' : false, timeout: 60_000 }, async t => {
  const userData = mkdtempSync(join(tmpdir(), 'ldi-'));
  const runtime = mkdtempSync(join(tmpdir(), 'ldj-'));
  const database = join(userData, 'shop.sqlite');
  const sqlite = new DatabaseSync(database);
  sqlite.exec(`CREATE TABLE orders (id INTEGER PRIMARY KEY, region TEXT NOT NULL, total REAL, note TEXT);
    INSERT INTO orders VALUES (1, 'east', 10.5, 'a'), (2, 'west', 20, NULL), (3, 'east', 5, 'c');`);
  sqlite.close();
  const calls: Array<Record<string, unknown>> = [];
  const registered: Array<Record<string, unknown>> = [];
  const providers = new DataProviders(
    { getIdToken: async () => 'unused-token', onChanged: () => () => undefined },
    {
      hostContext: () => ({ uid: UID, epoch: 1 }),
      assertHostContext: () => undefined,
      datasets: async <T>(_uid: string, request: Record<string, unknown>): Promise<T> => {
        calls.push(request);
        const action = (request.command as { action: string }).action;
        if (action === 'listProviders') return { providers: registered } as T;
        if (action === 'registerProvider') {
          const body = request.command as Record<string, unknown>;
          registered.push({ provider: body.provider, plane: body.plane, kind: body.kind, name: body.name, device: body.device, version: 1, enabled: true, online: false, capabilities: body.capabilities });
          return { version: 1 } as T;
        }
        return {} as T;
      },
    },
    { userData, runtimeRoot: runtime, binary: binary!, device: 'Integration-Mac', testHostKeyFile: join(userData, 'host.key'),
      pickPath: async () => database },
  );
  t.after(async () => {
    providers.close();
    await new Promise(resolve => setTimeout(resolve, 300));
    rmSync(userData, { recursive: true, force: true });
    rmSync(runtime, { recursive: true, force: true });
  });

  const picked = await providers.execute(UID, { action: 'pick', kind: 'sqlite' }) as { pick: string };
  const row = await providers.execute(UID, { action: 'add', name: 'Shop', connection: { kind: 'sqlite', location: { pick: picked.pick } } }) as { provider: string; host?: { connected: boolean }; location: string; version: number };
  assert.equal(row.version, 1);
  assert.equal(row.location, realpathSync(database));
  const register = calls.find(call => (call.command as { action: string }).action === 'registerProvider')!;
  const command = register.command as { hostKey: string; capabilities: { catalog: boolean } };
  assert.match(command.hostKey, /^[A-Za-z0-9_-]{87}$/u, 'the public key of the host key file');
  assert.equal(command.capabilities.catalog, true);
  assert.equal(statSync(join(userData, 'host.key')).mode & 0o777, 0o600);

  const check = await providers.execute(UID, { action: 'test', provider: row.provider }) as { version: string; capabilities: { query: { aggregate: boolean } } };
  assert.match(check.version, /^\d/u);
  assert.equal(check.capabilities.query.aggregate, true);

  const catalog = await providers.execute(UID, { action: 'discover', provider: row.provider }) as { namespaces: Array<{ name: string; tables: Array<{ name: string; key: string[]; columns: Array<{ name: string }> }> }> };
  const table = catalog.namespaces.flatMap(namespace => namespace.tables.map(item => ({ namespace: namespace.name, ...item }))).find(item => item.name === 'orders')!;
  assert.deepEqual(table.columns.map(column => column.name), ['id', 'region', 'total', 'note']);
  assert.deepEqual(table.key, ['id']);

  const described = await providers.execute(UID, { action: 'describeTable', provider: row.provider, namespace: table.namespace, table: 'orders', key: ['id'] }) as { schema?: { properties?: Record<string, unknown> } };
  assert.deepEqual(Object.keys(described.schema?.properties ?? {}).sort(), ['id', 'note', 'region', 'total']);

  const page = await providers.execute(UID, { action: 'query', target: 'table', provider: row.provider, namespace: table.namespace, table: 'orders', key: ['id'],
    query: { select: ['id', 'total'], where: { field: 'region', op: 'eq', value: 'east' }, orderBy: [{ field: 'id', dir: 'desc' }], limit: 10 } }) as { rows: Array<Record<string, unknown>>; truncated: boolean };
  assert.deepEqual(page.rows.map(item => item.id), [3, 1]);
  assert.equal(page.truncated, false);

  const grouped = await providers.execute(UID, { action: 'query', target: 'table', provider: row.provider, namespace: table.namespace, table: 'orders', key: ['id'],
    query: { groupBy: ['region'], aggregates: [{ fn: 'sum', field: 'total', as: 'sum_total' }], orderBy: [{ field: 'region' }] } }) as { rows: Array<Record<string, unknown>> };
  assert.deepEqual(grouped.rows.map(item => [item.region, item.sum_total]), [['east', 15.5], ['west', 20]]);

  const listed = await providers.execute(UID, { action: 'list' }) as { available: boolean; providers: Array<{ provider: string; registered: boolean; host?: { connected: boolean; served: number } }>; rejected: unknown[] };
  assert.equal(listed.available, true);
  assert.deepEqual(listed.rejected, []);
  const mine = listed.providers.find(item => item.provider === row.provider)!;
  assert.equal(mine.registered, true);
  assert.ok(mine.host, JSON.stringify(mine));
  assert.equal(mine.host.error, null);
  assert.equal(mine.host.served, 0, 'no live session was asked for');

  const made = await providers.execute(UID, { action: 'registerDataset', provider: row.provider, namespace: table.namespace, table: 'orders', key: ['id'], partition: 'region' }) as { dataset: string };
  const create = calls.find(call => (call.command as { action: string }).action === 'create')!;
  assert.equal(create.dataset, made.dataset);
  const created = create.command as { mode: string; backing: Record<string, unknown>; schema: { properties: Record<string, unknown> } };
  assert.equal(created.mode, 'live');
  assert.deepEqual(created.backing, { kind: 'table', provider: row.provider, namespace: table.namespace, table: 'orders', key: ['id'], partition: 'region' });
  assert.ok('region' in created.schema.properties);

  // The registry file holds a path and nothing else of the database; nothing secret exists for this kind.
  const file = JSON.parse(readFileSync(join(userData, 'data-providers', readdirSync(join(userData, 'data-providers')).find(name => /^[0-9a-f]{16}$/u.test(name))!, `${row.provider}.json`), 'utf8'));
  assert.deepEqual(file, { provider: row.provider, owner: UID, kind: 'sqlite', connection: { path: row.location } });
});
