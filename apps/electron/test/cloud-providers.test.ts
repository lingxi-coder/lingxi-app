import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CLOUD_FORMS, cloudConnectionOf, cloudForm, cloudSecretOf, connectionFields, connectionValues, createCloudProvidersApi, isCloudKind, sameConnection, secretFields,
} from '../../../packages/teams/cloud-providers.js';
import { CLOUD_KINDS, PROVIDER_FORMS, type CloudProviderRow } from '../../../packages/teams/data-providers.js';
import { formDefaults, missingFields } from '../../../packages/teams/provider-model.js';

// The cloud commands as bodies for the dataset command transport (`../lingxi-data/tests/cloud_v2.py` has the same shapes against a real service).
function transport(answers: Record<string, unknown> = {}) {
  const sent: { protocol: number; dataset: string; via?: string; operation?: string; command: Record<string, unknown> }[] = [];
  const request = async <T>(body: Record<string, unknown>): Promise<T> => {
    const typed = body as (typeof sent)[number];
    sent.push(typed);
    return (answers[String(typed.command.action)] ?? {}) as T;
  };
  return { sent, api: createCloudProvidersApi(request) };
}

test('each cloud kind has a form: databases ask for their credential, and there is no connection-security field', () => {
  assert.deepEqual(CLOUD_FORMS.map(form => form.kind), [...CLOUD_KINDS]);
  assert.ok(CLOUD_FORMS.every(form => form.fields.every(field => field.name !== 'tls' && field.type !== 'file' && field.type !== 'folder')));
  const names = (kind: Parameters<typeof cloudForm>[0]) => cloudForm(kind).fields.map(field => field.name);
  assert.deepEqual(names('postgres'), ['host', 'port', 'database', 'user', 'password', 'ca']);
  assert.deepEqual(names('mysql'), ['host', 'port', 'database', 'user', 'password', 'ca']);
  assert.deepEqual(names('mongodb'), ['uri', 'database', 'ca']);
  assert.deepEqual(names('redis'), ['url', 'prefix', 'value', 'ca']);
  assert.deepEqual(names('objects'), ['endpoint', 'region', 'bucket', 'prefix', 'style', 'accessKeyId', 'secretAccessKey']);
  // The password of a database in the cloud is required: the service refuses an empty one.
  assert.deepEqual(missingFields(cloudForm('postgres'), formDefaults(cloudForm('postgres'))), ['host', 'database', 'user', 'password']);
  assert.deepEqual(secretFields(cloudForm('objects')).map(field => field.name), ['accessKeyId', 'secretAccessKey']);
  assert.deepEqual(connectionFields(cloudForm('mongodb')).map(field => field.name), ['database', 'ca'], 'the CA certificate is part of the connection, not a credential');
  // The optional CA certificate is on every network database and not on object storage, and it is never a secret.
  const certificate = (kind: Parameters<typeof cloudForm>[0]) => cloudForm(kind).fields.filter(field => field.type === 'certificate');
  for (const kind of ['postgres', 'mysql', 'mongodb', 'redis'] as const) assert.deepEqual(certificate(kind), [{ name: 'ca', type: 'certificate', required: false, secret: false }], kind);
  assert.deepEqual(certificate('objects'), []);
  assert.deepEqual(PROVIDER_FORMS.filter(form => form.fields.some(field => field.type === 'certificate')).map(form => form.kind), ['postgres', 'mysql', 'mongodb', 'redis']);
  // The Mac's own form for object storage is the same fields, plus the connection security a local server needs.
  assert.deepEqual(PROVIDER_FORMS.find(form => form.kind === 'objects')!.fields.map(field => field.name), [...names('objects'), 'tls']);
  assert.equal(isCloudKind('redis'), true);
  assert.equal(isCloudKind('sqlite'), false);
  assert.equal(isCloudKind('files'), false);
});

test('the connection and the credential are what the service takes of each kind, and nothing else', () => {
  const sql = { host: ' db.example.com ', port: '', database: 'shop', user: 'ro', password: ' pw with spaces ' };
  assert.deepEqual(cloudConnectionOf('postgres', sql), { host: 'db.example.com', port: 5432, database: 'shop', user: 'ro' });
  assert.deepEqual(cloudConnectionOf('mysql', { ...sql, port: '3307' }), { host: 'db.example.com', port: 3307, database: 'shop', user: 'ro' });
  assert.equal(cloudSecretOf('postgres', sql), ' pw with spaces ', 'a password is sent as typed');
  assert.deepEqual(cloudConnectionOf('mongodb', { uri: 'mongodb+srv://u:p@c.example.com/', database: '' }), {});
  assert.deepEqual(cloudConnectionOf('mongodb', { uri: 'x', database: 'app' }), { database: 'app' });
  assert.equal(cloudSecretOf('mongodb', { uri: ' mongodb+srv://u:p@c.example.com/ ' }), 'mongodb+srv://u:p@c.example.com/');
  assert.deepEqual(cloudConnectionOf('redis', { url: 'rediss://:pw@cache.example.com:6380', prefix: 'order:', value: 'hash' }), { prefix: 'order:', value: 'hash' });
  assert.equal(cloudSecretOf('redis', { url: ' rediss://:pw@cache.example.com:6380 ' }), 'rediss://:pw@cache.example.com:6380');
  const objects = { endpoint: ' https://storage.googleapis.com ', region: 'auto', bucket: 'b', prefix: '', style: 'path', accessKeyId: ' GOOG1 ', secretAccessKey: ' sk ' };
  assert.deepEqual(cloudConnectionOf('objects', objects), { endpoint: 'https://storage.googleapis.com', region: 'auto', bucket: 'b', prefix: '', style: 'path' });
  assert.deepEqual(cloudSecretOf('objects', objects), { accessKeyId: 'GOOG1', secretAccessKey: ' sk ' });
  // No credential is in any connection.
  for (const kind of CLOUD_KINDS) {
    const text = JSON.stringify(cloudConnectionOf(kind, { ...sql, ...objects, uri: 'SECRETURI', url: 'SECRETURL', password: 'SECRETPW', secretAccessKey: 'SECRETKEY' }));
    assert.doesNotMatch(text, /SECRET/u, kind);
  }
});

test('changing a connection starts from what is saved, with no credential, and an unchanged one is not sent again', () => {
  const row = { kind: 'postgres', connection: { host: 'db.example.com', port: 5432, database: 'app', user: 'reader' } } as CloudProviderRow;
  assert.deepEqual(connectionValues(row), { host: 'db.example.com', port: '5432', database: 'app', user: 'reader', ca: '' });
  assert.deepEqual(connectionValues({ kind: 'objects', connection: { endpoint: 'https://s3.amazonaws.com', region: 'us-east-1', bucket: 'b' } } as unknown as CloudProviderRow),
    { endpoint: 'https://s3.amazonaws.com', region: 'us-east-1', bucket: 'b', prefix: '', style: 'virtual' });
  assert.equal(sameConnection(cloudConnectionOf('postgres', connectionValues(row)), row.connection), true);
  assert.equal(sameConnection({ ...row.connection, port: 5433 }, row.connection), false);
  assert.equal(sameConnection({ prefix: '' }, {}), true, 'an empty prefix and none are the same');
});

test('the cloud commands go through the dataset transport: provider commands carry no dataset, and a registration carries its credential once', async () => {
  const { api, sent } = transport({
    listProviders: { providers: [{ provider: 'd1', plane: 'desktop', kind: 'files' }, { provider: 'c1', plane: 'cloud', kind: 'postgres', secretSet: true, hint: 'db.example.com' }] },
    registerProvider: { provider: 'c1', version: 1 }, queryLive: { rows: [{ id: 1 }], truncated: false }, captureReport: { reference: { release: 'r1' } },
  });
  assert.deepEqual((await api.list()).map(row => row.provider), ['c1'], 'a provider on a Mac is not a cloud provider');
  assert.deepEqual(sent[0], { protocol: 4, dataset: '', command: { action: 'listProviders' } });
  await api.add({ provider: 'c1', operation: 'op1', name: 'Warehouse', kind: 'postgres', connection: { host: 'db.example.com', port: 5432, database: 'app', user: 'reader' }, secret: 'pw' });
  assert.deepEqual(sent[1], { protocol: 4, dataset: '', operation: 'op1', command: { action: 'registerProvider', provider: 'c1', plane: 'cloud', kind: 'postgres', name: 'Warehouse',
    connection: { host: 'db.example.com', port: 5432, database: 'app', user: 'reader' }, secret: 'pw' } });
  await api.update({ provider: 'c1', operation: 'op2', expectedVersion: 1, secret: 'new' });
  assert.deepEqual(sent[2]!.command, { action: 'updateProvider', provider: 'c1', expectedVersion: 1, secret: 'new' }, 'a credential alone keeps the connection');
  await api.update({ provider: 'c1', operation: 'op3', expectedVersion: 2, enabled: false, name: 'Off' });
  assert.deepEqual(sent[3]!.command, { action: 'updateProvider', provider: 'c1', expectedVersion: 2, name: 'Off', enabled: false });
  await api.remove('c1');
  assert.equal(sent[4]!.command.action, 'removeProvider');
  assert.match(sent[4]!.operation!, /^op_[0-9a-f]{32}$/u, 'a removal has an operation ID');
  await api.check('c1');
  await api.discover('c1');
  await api.discover('c1', 'public');
  await api.describeTable({ provider: 'c1', namespace: 'public', table: 'orders' });
  assert.deepEqual(sent.slice(5).map(body => body.command), [
    { action: 'checkProvider', provider: 'c1' }, { action: 'discoverProvider', provider: 'c1' }, { action: 'discoverProvider', provider: 'c1', namespace: 'public' },
    { action: 'describeTable', provider: 'c1', namespace: 'public', table: 'orders' }]);
  assert.ok(sent.slice(5).every(body => body.dataset === '' && body.operation === undefined));
  assert.deepEqual(await api.queryLive({ dataset: 'live1', via: 'grant1', query: { select: ['id'], limit: 25 } }), { rows: [{ id: 1 }], truncated: false });
  assert.deepEqual(sent[9], { protocol: 4, dataset: 'live1', via: 'grant1', command: { action: 'queryLive', query: { select: ['id'], limit: 25 } } });
  await api.queryLive({ dataset: 'live1', query: {} });
  assert.equal(sent[10]!.via, undefined);
  assert.deepEqual(await api.captureReport({ dataset: 'live1', operation: 'op9', plan: { provider: 'c1' } }), { reference: { release: 'r1' } });
  assert.deepEqual(sent[11], { protocol: 4, dataset: 'live1', operation: 'op9', command: { action: 'captureReport', plan: { provider: 'c1' } } });
});

test('a live dataset over a cloud table takes the schema the service builds and the table backing', async () => {
  const { api, sent } = transport();
  await api.describeTable({ provider: 'c1', namespace: 'public', table: 'orders', key: ['id'], columns: ['total', 'status', 'id'] });
  assert.deepEqual(sent[0], { protocol: 4, dataset: '', command: { action: 'describeTable', provider: 'c1', namespace: 'public', table: 'orders',
    key: ['id'], columns: ['total', 'status', 'id'] } });
  const schema = { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'integer' } } };
  await api.createLive({ dataset: 'ds_1', operation: 'op1', schema, backing: { provider: 'c1', namespace: 'public', table: 'orders', key: ['id'], partition: 'status' } });
  assert.deepEqual(sent[1], { protocol: 4, dataset: 'ds_1', operation: 'op1', command: { action: 'create', schema, mode: 'live',
    backing: { kind: 'table', provider: 'c1', namespace: 'public', table: 'orders', key: ['id'], partition: 'status' } } });
  await api.createLive({ dataset: 'ds_2', operation: 'op2', schema, backing: { provider: 'c1', namespace: 'public', table: 'orders', key: ['id'] } });
  assert.equal((sent[2]!.command.backing as Record<string, unknown>).partition, undefined, 'no partition, none sent');
});

test('a CA certificate is part of the connection when there is one, and the saved one comes back into the form', () => {
  const pem = '-----BEGIN CERTIFICATE-----\nMIIBgjCCASig\n-----END CERTIFICATE-----';
  const sql = { host: 'db.example.supabase.co', port: '', database: 'postgres', user: 'ro', password: 'pw', ca: `  ${pem}\n` };
  assert.deepEqual(cloudConnectionOf('postgres', sql), { host: 'db.example.supabase.co', port: 5432, database: 'postgres', user: 'ro', ca: pem });
  assert.deepEqual(cloudConnectionOf('mysql', { ...sql, port: '3307' }), { host: 'db.example.supabase.co', port: 3307, database: 'postgres', user: 'ro', ca: pem });
  assert.deepEqual(cloudConnectionOf('mongodb', { uri: 'mongodb://h/', database: '', ca: pem }), { ca: pem });
  assert.deepEqual(cloudConnectionOf('mongodb', { uri: 'mongodb://h/', database: 'app', ca: pem }), { database: 'app', ca: pem });
  assert.deepEqual(cloudConnectionOf('redis', { url: 'rediss://h', prefix: 'o:', value: 'hash', ca: pem }), { prefix: 'o:', value: 'hash', ca: pem });
  // Without one nothing is sent, and a blank box is without one; object storage never has one.
  for (const kind of ['postgres', 'mysql', 'mongodb', 'redis'] as const) assert.equal('ca' in cloudConnectionOf(kind, { ...sql, ca: ' \n' }), false, kind);
  assert.equal('ca' in cloudConnectionOf('objects', { endpoint: 'https://s3.example.com', region: 'r', bucket: 'bkt', prefix: '', style: 'path', ca: pem }), false);
  // The credential never carries it.
  assert.equal(cloudSecretOf('postgres', sql), 'pw');
  assert.equal(cloudSecretOf('mongodb', { uri: 'mongodb://h/', ca: pem }), 'mongodb://h/');
  // The saved certificate is in the form again; removing it is a different connection, and so is replacing it.
  const row = { kind: 'postgres', connection: { host: 'db.example.supabase.co', port: 5432, database: 'postgres', user: 'ro', ca: pem } } as CloudProviderRow;
  assert.equal(connectionValues(row).ca, pem);
  assert.equal(sameConnection(cloudConnectionOf('postgres', connectionValues(row)), row.connection), true);
  assert.equal(sameConnection(cloudConnectionOf('postgres', { ...connectionValues(row), ca: '' }), row.connection), false);
  assert.equal(sameConnection(cloudConnectionOf('postgres', { ...connectionValues(row), ca: pem.replace('MIIB', 'MIID') }), row.connection), false);
  assert.equal(sameConnection(cloudConnectionOf('postgres', { ...connectionValues(row), ca: '' }), { ...row.connection, ca: undefined }), true);
});
