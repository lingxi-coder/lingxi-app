import assert from 'node:assert/strict';
import test from 'node:test';
import { confirmVisualizationBindings } from '../src/team-visualization-contract.mjs';
import { createDatasetPages } from '../src/dataset-pages.mjs';
import { sweepDatasetPages } from '../src/dataset-page-storage.mjs';

const scope = { page: 'page', version: 'a'.repeat(64) };
const destination = { team: 'team', conversation: 'chat' };
const thread = 'teams/team/conversations/chat';
const viewer = { uid: 'user' };
const reference = { kind: 'dataset', dataset: 'orders' };
const target = { dataset: 'orders', via: 'via', destination };
const document = 'datasetPages/page/versions/' + scope.version;

function fixture() {
  const audience = { user: 1 };
  const rows = new Map([
    ['teams/team', { state: 'active' }],
    ['teams/team/members/user', { generation: 1 }],
    [thread, { kind: 'dm', memberUids: ['user'] }],
    [thread + '/messages/source', { resourceGrant: 'via' }],
    [thread + '/messages/page', { resourceGrant: 'grant', resourceRef: scope }],
    ['datasetV2/orders', { deleted: false }],
    ['datasetV2/orders/grants/via', { status: 'active', mode: 'edit', issuer: 'user', message: 'source', audience, reference, destination }],
    [document, { ...scope, ...target, audience, dataReference: reference, uid: 'user', message: 'page', status: 'active', grant: 'grant',
      actions: { show: { mode: 'readLatest', record: 'r', fields: ['qty'] }, change: { mode: 'putRecord', record: 'r', fields: ['qty'] } } }],
  ]);
  function snapshot(ref) {
    const value = rows.get(ref.path);
    return { ref, exists: !!value, data: () => value, get: key => value?.[key] };
  }
  function collection(path) {
    return { doc: name => doc(path + '/' + name), select() { return this; }, limit() { return this; },
      where() { return this; }, orderBy() { return this; },
      get: () => ({ docs: [...rows.keys()].filter(key => key.startsWith(path + '/')).map(key => snapshot(doc(key))) }) };
  }
  function doc(path) {
    return { path, id: path.split('/').at(-1), firestore: db, collection: name => collection(path + '/' + name) };
  }
  const tx = {
    get: ref => ref.get ? ref.get() : snapshot(ref), getAll: (...refs) => refs.map(snapshot),
    create: (ref, data) => rows.set(ref.path, data), set: (ref, data) => rows.set(ref.path, data),
    update: (ref, changes) => rows.set(ref.path, { ...rows.get(ref.path), ...changes }), delete: ref => rows.delete(ref.path),
  };
  const db = { doc, collection, runTransaction: fn => fn(tx) };
  const files = new Set();
  const bucket = { file: key => ({
    save: async () => { files.add(key); throw new Error('interrupted'); },
    delete: async () => { files.delete(key); },
  }) };
  const datasets = async (_db, _user, _token, { command }) => {
    const record = { value: { qty: 1, note: 'private' } };
    if (command.action === 'openSnapshot') return { records: [record], nextBlock: 1 };
    if (['read', 'latest'].includes(command.action)) return record;
    return command;
  };
  const api = createDatasetPages({ db, bucket, datasets, clock: () => 100 });
  return { rows, files, db, tx, invoke: request => api.execute(viewer, '', request), approve: request => api.executeApprovedAction(viewer, '', request),
    sweep: now => sweepDatasetPages(db, bucket, now) };
}

test('page reads narrow fields on current, fixed and snapshot rows', async () => {
  const { rows, invoke } = fixture();
  const row = rows.get(document);
  const read = () => invoke({ action: 'invoke', ...scope, alias: 'show' });
  assert.deepEqual(await read(), { value: { qty: 1 } });
  row.actions.show.mode = 'readFixed';
  row.dataReference = { kind: 'record', record: 'r' };
  assert.deepEqual(await read(), { value: { qty: 1 } });
  row.dataReference = { kind: 'snapshot', snapshot: 'snap' };
  delete row.actions.show.record;
  assert.deepEqual(await read(), { records: [{ value: { qty: 1 } }], nextBlock: 1 });
});

test('only initial creation uses put, following approvals patch exactly the declared fields', async () => {
  const { approve } = fixture();
  const write = (expectedRevision, value) => approve({ action: 'invoke', ...scope, alias: 'change', operation: 'op',
    parameters: { expectedRevision, value, partition: 'north', schemaVersion: 1 } });
  assert.equal((await write(0, { qty: 1 })).action, 'put');
  assert.deepEqual(await write(7, { qty: 2 }), { action: 'patch', record: 'r', expectedRevision: 7, changes: { qty: 2 },
    partition: 'north', schemaVersion: 1 });
  await assert.rejects(write(7, { note: 'x' }), { status: 403 });
  await assert.rejects(write(7, {}), { status: 403 });
});

test('legacy grants, bot page destinations and unsupported field declarations are rejected', async () => {
  const { rows, invoke } = fixture();
  const prepare = () => invoke({ action: 'prepare', ...target });
  const { audienceDigest } = await prepare();
  await assert.rejects(invoke({ action: 'publish', ...target, audienceDigest, generation: 1, page: 'new', operation: 'op',
    bundle: { title: 'Title', html: '<p>Hello</p>', assets: {}, actions: { show: { mode: 'readFixed', fields: ['qty'] } } } }), { status: 403 });
  rows.set(thread + '/messages/source', { datasetGrantId: 'via' });
  await assert.rejects(prepare(), { status: 403 });
  rows.set(thread + '/messages/source', { resourceGrant: 'via' });
  rows.get(thread).kind = 'bot_dm';
  await assert.rejects(prepare(), { status: 403 });
});

for (const revoke of [false, true]) test('interrupted page uploads release quota once after ' + (revoke ? 'revocation' : 'expiry'), async () => {
  const { rows, invoke, files, sweep } = fixture();
  const { audienceDigest } = await invoke({ action: 'prepare', ...target });
  const request = { action: 'publish', ...target, audienceDigest, generation: 1, page: 'new', operation: 'op',
    bundle: { title: 'Title', html: '<p>Hello</p>', assets: {}, actions: {} } };
  await assert.rejects(invoke(request), /interrupted/u);
  const quota = () => rows.get('datasetPageQuotas/team').bytes;
  const bytes = quota();
  assert.ok(bytes > 0);
  await assert.rejects(invoke(request), /interrupted/u);
  assert.equal(quota(), bytes);
  const ref = [...rows.keys()].find(key => key.startsWith('datasetPages/new/versions/'));
  rows.set(ref + '/readerStates/user', { state: '{}' });
  await sweep(101);
  assert.equal(files.size, 1);
  if (revoke) await invoke({ action: 'revoke', page: 'new', version: rows.get(ref).version });
  await sweep(revoke ? 102 : 1_000_000);
  await sweep(2_000_000);
  assert.equal(files.size, 0);
  assert.equal(rows.has(ref + '/readerStates/user'), false);
  assert.equal(quota(), 0);
  assert.equal(rows.get(ref).status, 'retired');
});

test('visualization reuse rejects an external provider before a card can be delivered', async () => {
  const { db, tx, rows } = fixture();
  rows.get('datasetV2/orders').mode = 'live';
  await assert.rejects(confirmVisualizationBindings(tx, db.doc(thread), { user: 1 }, 'user', 'card', scope.version, 'Orders',
    [{ alias: 'orders', mode: 'live', reference, grant: 'via' }]), { code: 'LIVE_DATASET' });
});
