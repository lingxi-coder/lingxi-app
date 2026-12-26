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

function fixture(onDatasetCheck) {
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
    return { ref, exists: !!value, updateTime: value, data: () => value, get: key => value?.[key] };
  }
  function collection(path) {
    const compare = (a, b) => a.get('expiresAt') - b.get('expiresAt') || a.ref.path.localeCompare(b.ref.path);
    return { doc: name => doc(path + '/' + name), select() { return this; }, limit(max) { this.max = max; return this; },
      where(key, op, cutoff) { assert.equal(op, '<='); this.due = item => item.get(key) <= cutoff; return this; },
      orderBy() { return this; }, startAfter(cursor) { return { ...this, cursor }; },
      get() {
        const docs = [...rows.keys()].filter(key => key.startsWith(path + '/')).map(key => snapshot(doc(key)));
        return { docs: docs.filter(item => (!this.due || this.due(item)) && (!this.cursor || compare(item, this.cursor) > 0))
          .sort(compare).slice(0, this.max) };
      } };
  }
  function doc(path) {
    return { path, id: path.split('/').at(-1), firestore: db, collection: name => collection(path + '/' + name),
      update(changes, { lastUpdateTime }) {
        if (rows.get(path) !== lastUpdateTime) throw Object.assign(new Error('stale'), { code: 9 });
        tx.update(this, changes);
      } };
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
    if (command.action === 'describe') onDatasetCheck?.(rows);
    const record = { value: { qty: 1, note: 'private' } };
    if (command.action === 'openSnapshot') return { records: [record], nextBlock: 1 };
    if (['read', 'latest'].includes(command.action)) return record;
    return command;
  };
  const api = createDatasetPages({ db, bucket, datasets, clock: () => 100 });
  return { rows, files, db, tx, invoke: request => api.execute(viewer, '', request), approve: request => api.executeApprovedAction(viewer, '', request),
    sweep: now => sweepDatasetPages(db, bucket, now) };
}

test('idle page verification checks both sides of the dataset request without reading or returning reader state', async () => {
  let checks = 0, revoke = false;
  const { tx, invoke, rows } = fixture(values => {
    checks++;
    if (revoke) values.get(thread + '/messages/page').recalled = true;
  });
  const reads = [], get = tx.get;
  tx.get = ref => { reads.push(ref.path); return get(ref); };
  rows.get(document).title = 'Orders';
  const state = JSON.stringify({ search: 'x'.repeat(16000) });
  await invoke({ ...scope, action: 'saveState', expected: 0, state });
  const legacy = await invoke({ ...scope, action: 'describe' });
  assert.equal(legacy.state, state);
  assert.equal(legacy.title, 'Orders');
  checks = 0;
  reads.length = 0;
  const verify = () => invoke({ ...scope, action: 'verify' });
  for (let i = 0; i < 4; i++) assert.deepEqual(await verify(), { verified: true });
  assert.equal(checks, 4);
  assert.equal(reads.filter(path => path === document).length, 8);
  assert.equal(reads.filter(path => path.includes('/readerStates/')).length, 0);
  revoke = true;
  await assert.rejects(verify(), { status: 403 });
  await assert.rejects(verify(), { status: 403 });
  assert.equal(checks, 5, 'a revoked page fails before checking the dataset');
});

test('a page of failures backs off without blocking healthy jobs at the same due time or charging them twice', async () => {
  const { rows, sweep } = fixture();
  for (let i = 0; i <= 40; i++) {
    const page = 'test' + String(i).padStart(2, '0');
    rows.set('datasetPageCleanup/' + page, { page, version: 'v', team: 'team', expiresAt: 1 });
    rows.set('datasetPages/' + page + '/versions/v', { page, destination, version: 'v', uid: 'u', bytes: i < 40 ? -1 : 10 });
  }
  rows.set('datasetPageQuotas/team', { bytes: 100 });
  await assert.rejects(sweep(1), error => error.errors.length === 40);
  const next = () => rows.get('datasetPageCleanup/test00');
  assert.equal(rows.get('datasetPages/test40/versions/v').status, 'retired');
  assert.equal(next().failures, 1);
  await sweep(next().expiresAt - 1);
  assert.equal(next().failures, 1);
  await assert.rejects(sweep(next().expiresAt), /cleanup failed/);
  assert.equal(next().failures, 2);
  await assert.rejects(sweep(next().expiresAt), /40 jobs failed at least three times/);
  assert.equal(rows.get('datasetPageQuotas/team').bytes, 90);
});

test('backoff cannot overwrite a concurrent recall with the same deadline', async () => {
  const { rows, db, sweep } = fixture();
  const path = 'datasetPageCleanup/test';
  const job = { page: 'page', version: scope.version, team: 'team', expiresAt: 100 };
  rows.set(path, job);
  const transaction = db.runTransaction;
  db.runTransaction = async fn => {
    try { return await transaction(fn); }
    finally { rows.set(path, { ...job, retire: true }); }
  };
  await assert.rejects(sweep(100), /cleanup failed/);
  assert.deepEqual(rows.get(path), { ...job, retire: true });
});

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
