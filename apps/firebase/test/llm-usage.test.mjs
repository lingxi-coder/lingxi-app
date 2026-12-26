import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createLlmHandler } from '../src/llm-api.mjs';
import { LlmUsageStore } from '../src/llm-usage.mjs';
import { VaultStore } from '../src/llm-vault.mjs';

test('the reporting routes use the authenticated owner and accept Desktop limits only from a native client', async () => {
  const seen = [];
  const api = createLlmHandler({
    vault: { list: async () => [], take: async () => {} },
    verifyToken: async () => ({ uid: 'alice' }),
    origins: ['https://web.test'],
    usage: {
      read: async (uid) => seen.push(uid),
      sync: async (uid) => seen.push(uid),
      query: async (uid) => seen.push(uid),
    },
  });
  const request = (path, init) => api(new Request('https://api.test/llmApi/' + path, init));
  const headers = { Authorization: 'Bearer demo', 'X-LingXi-Client': 'desktop' };
  assert.equal((await request('usage')).status, 401);
  assert.equal((await request('usage/query', { method: 'POST', body: '{}' })).status, 401);
  assert.equal((await request('usage?uid=bob', { headers })).status, 200);
  const post = { method: 'POST', headers, body: '{}' };
  assert.equal(
    (await request('usage/desktop', { ...post, headers: { ...headers, Origin: 'https://web.test' } })).status,
    403,
  );
  assert.equal((await request('usage/desktop', post)).status, 200);
  assert.equal(
    (await request('usage/query', { ...post, headers: { ...headers, Origin: 'https://web.test' } })).status,
    200,
  );
  assert.deepEqual(seen, ['alice', 'alice', 'alice']);
  await assert.rejects(
    new LlmUsageStore({}).sync('alice', {
      accounts: [],
      observedAt: Date.now(),
      days: [],
      apiKey: 'fixture',
    }),
    { code: 'INVALID_USAGE' },
  );
});

test('usage reports project binding fields for both reads, preserving legacy creation time and overlapping accounts', async () => {
  const records = Array.from({ length: 20 }, (_, index) => ({
    presetId: 'openai', label: 'Account ' + index, baseUrl: 'https://api.openai.com/v1', protocol: 'openai',
    revision: 1, generationId: index ? 'id-' + index : null, createdAt: new Date(index + 1),
    models: Array.from({ length: 100 }, (_, i) => ({ id: 'model-' + i })), sealed: 'synthetic',
  }));
  const reads = [];
  const query = fields => ({
    orderBy(field) { assert.equal(field, 'createdAt'); return this; },
    select(...keys) { return query(keys); },
    get() {
      const projected = fields ? records.map(row => Object.fromEntries(fields.map(field => [field, row[field]]))) : records;
      reads.push({ fields, bytes: Buffer.byteLength(JSON.stringify(projected)) });
      return { docs: projected.map((row, index) => ({ id: 'provider-' + index, data: () => row })) };
    },
  });
  let report;
  const ref = { set(value) { report = value; }, get() { return { data: () => report }; } };
  const db = {
    collection: () => ({ doc: id => db.doc('llmVault/' + id) }),
    doc: () => ({ collection(name) {
      if (name === 'providers') return query();
      if (name === 'usage') return { doc: () => ({ get: () => ({ data: () => undefined }) }) };
      return { doc: () => ref, get: () => ({ docs: [] }) };
    } }),
    runTransaction: fn => fn({ get: target => target.get(), set: (target, value) => target.set(value) }),
  };
  const vault = new VaultStore(db), usage = new LlmUsageStore(db, () => 100, async () => ({ state: 'available', days: [] }));
  const expected = await usage.read('alice', await vault.list('alice'));
  assert.equal(expected.providers.length, 1);
  const handler = createLlmHandler({ vault, usage, verifyToken: async () => ({ uid: 'alice' }) });
  const response = await handler(new Request('https://api.test/llmApi/usage', { headers: { Authorization: 'Bearer demo' } }));
  assert.deepEqual(await response.json(), expected);
  const body = { provider: 'openai', managementCredential: 'fixture', expectedBinding: expected.providers[0].binding };
  await usage.query('alice', body, vault);
  assert.equal(report.binding, body.expectedBinding);
  assert.equal(reads.length, 4);
  for (const read of reads.slice(1)) {
    assert.ok(read.bytes < reads[0].bytes);
    assert.deepEqual(read.fields, ['presetId', 'baseUrl', 'protocol', 'desktopType', 'label', 'generationId', 'createdAt', 'revision']);
  }
  usage.fetchReport = async () => {
    records[0].createdAt = new Date(99);
    return { state: 'available', days: [] };
  };
  await assert.rejects(usage.query('alice', body, vault), { code: 'PROVIDER_CHANGED' });
});

test('custom endpoints and unconfigured providers cannot receive reporting credentials', async () => {
  const store = new LlmUsageStore({}, Date.now, () => assert.fail('unexpected SDK call'));
  const vault = {
    list: async () => [
      { id: 'key-a', presetId: 'openai', baseUrl: 'https://proxy.example.test', label: 'Proxy' },
    ],
  };
  await assert.rejects(store.query('alice', { provider: 'openai', managementCredential: 'dummy' }, vault), {
    code: 'PROVIDER_NOT_FOUND',
  });
  await assert.rejects(store.query('alice', { provider: 'proxy', managementCredential: 'dummy' }, vault), {
    code: 'INVALID_USAGE',
  });
});

test(
  'Firestore stores a single official scope per provider and keeps accounts and credentials isolated',
  { skip: !process.env.FIRESTORE_EMULATOR_HOST },
  async (t) => {
    assert.match(process.env.FIRESTORE_EMULATOR_HOST, /^(127\.0\.0\.1|localhost):\d+$/u);
    const { initializeApp, deleteApp } = await import('firebase-admin/app');
    const { getFirestore } = await import('firebase-admin/firestore');
    const app = initializeApp({ projectId: 'demo-lingxi-usage-reports' }, randomUUID());
    const db = getFirestore(app),
      uid = randomUUID(),
      other = randomUUID(),
      now = Date.now();
    t.after(async () => {
      await db.recursiveDelete(db.collection('llmVault').doc(uid));
      await db.terminate();
      await deleteApp(app);
    });
    const row = {
      id: 'key-a',
      presetId: 'openai',
      label: 'One',
      revision: 1,
      baseUrl: 'https://api.openai.com/v1',
    };
    const vault = { list: async () => [row, { ...row, id: 'key-b', label: 'Two' }] };
    const body = { provider: 'openai', managementCredential: 'fixture-only' };
    const store = new LlmUsageStore(
      db,
      () => now,
      async (query) => ({
        state: 'available',
        scope: query.apiKeyId ? 'api_key' : 'organization',
        scopeId: query.apiKeyId ?? null,
        observedAt: now,
        days: [
          { day: '2026-12-02', provider: 'openai', input: 80, output: 20, cacheRead: 30, cacheWrite: null },
        ],
      }),
    );
    const vertex = {
      id: 'regional',
      label: 'Vertex',
      desktopType: 'vertex-gemini',
      revision: 2,
      baseUrl: 'https://us-central1-aiplatform.googleapis.com/v1',
    };
    const proxy = { ...vertex, id: 'other', baseUrl: 'https://aiplatform.googleapis.com.proxy.test' };
    assert.deepEqual(
      (await store.read(uid, [vertex, proxy])).providers.map((p) => [p.id, p.reporting]),
      [
        ['vertex-gemini', 'monitoring'],
        ['custom/other', null],
      ],
    );
    await store.query(uid, body, vault);
    await store.query(uid, { ...body, apiKeyId: 'key_123' }, vault);
    const account = {
      id: 'personal',
      provider: 'OpenAI',
      name: 'My plan',
      state: 'ready',
      week: { usedPercent: 68, resetsAt: null },
      month: null,
    };
    await store.sync(uid, { observedAt: now, accounts: [account] });
    await store.sync(uid, { observedAt: now - 1, accounts: [] });
    const report = await store.read(uid, await vault.list());
    assert.deepEqual(report.accounts, [{ ...account, observedAt: now }]);
    assert.equal(report.providers.length, 1);
    assert.equal(report.providers[0].history.scope, 'api_key');
    assert.equal(report.providers[0].history.days.length, 1);
    assert.equal(report.providers[0].history.days[0].input, 80);
    assert.doesNotMatch(
      JSON.stringify((await store.root(uid).collection('usageReports').doc('openai').get()).data()),
      /fixture-only/,
    );
    assert.equal((await store.read(other, [row])).providers[0].history, undefined);
    assert.deepEqual((await store.read(other, [])).accounts, []);
    assert.equal((await store.read(uid, [{ ...row, revision: 2 }])).providers[0].history, undefined);
  },
);
test(
  'recreated provider bindings and overlapping queries preserve the selected reporting identity',
  { skip: !process.env.FIRESTORE_EMULATOR_HOST },
  async (t) => {
    assert.match(process.env.FIRESTORE_EMULATOR_HOST, /^(127\.0\.0\.1|localhost):\d+$/u);
    const { initializeApp, deleteApp } = await import('firebase-admin/app');
    const { getFirestore } = await import('firebase-admin/firestore');
    const { VaultStore, parseKeyring } = await import('../src/llm-vault.mjs');
    const app = initializeApp({ projectId: 'demo-lingxi-usage-reports' }, randomUUID());
    const db = getFirestore(app),
      uid = randomUUID();
    t.after(async () => {
      await db.recursiveDelete(db.collection('llmVault').doc(uid));
      await db.terminate();
      await deleteApp(app);
    });
    const vault = new VaultStore(
      db,
      parseKeyring(
        JSON.stringify({ current: 'test', keys: { test: Buffer.alloc(32, 1).toString('base64') } }),
      ),
    );
    const input = { action: 'upsert', id: 'openai', presetId: 'openai', apiKey: 'fixture-inference-a' };
    const a = await vault.upsert(uid, input, 'web');
    let block = false;
    const started = Promise.withResolvers(),
      release = Promise.withResolvers();
    const store = new LlmUsageStore(db, Date.now, async (q) => {
      if (block && !q.apiKeyId) {
        started.resolve();
        await release.promise;
      }
      return {
        state: 'available',
        scope: q.apiKeyId ? 'api_key' : 'organization',
        scopeId: q.apiKeyId ?? null,
        observedAt: 1000,
        days: [],
      };
    });
    const query = { provider: 'openai', managementCredential: 'fixture-only' };
    const oldBinding = (await store.read(uid, await vault.list(uid))).providers[0].binding;
    await store.query(uid, { ...query, apiKeyId: 'former-key' }, vault);
    await vault.remove(uid, { action: 'delete', id: 'openai' }, 'web');
    const b = await vault.upsert(uid, { ...input, apiKey: 'fixture-inference-b' }, 'web');
    assert.equal(a.revision, b.revision);
    assert.notEqual(a.generationId, b.generationId);
    await assert.rejects(store.query(uid, { ...query, expectedBinding: oldBinding }, vault), {
      code: 'PROVIDER_CHANGED',
    });
    assert.equal((await store.read(uid, await vault.list(uid))).providers[0].history, undefined);
    block = true;
    const first = store.query(uid, query, vault);
    const obsolete = assert.rejects(first, { code: 'USAGE_SUPERSEDED' });
    await started.promise;
    await store.query(uid, { ...query, apiKeyId: 'new-key' }, vault);
    release.resolve();
    await obsolete;
    assert.equal((await store.read(uid, await vault.list(uid))).providers[0].history.scopeId, 'new-key');
  },
);
