import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { validateCatalog, selectCatalog, compareVersions, createHandler, ApiError } from '../src/catalog.mjs';

const seed = JSON.parse(readFileSync(new URL('../src/seed.json', import.meta.url), 'utf8'));
const sample = () => ({ schemaVersion: 2, providers: [structuredClone(seed.providers[0])], models: [structuredClone(seed.models[0])] });
const caps = [...new Set(seed.providers.flatMap((p) => p.requiredCapabilities))];
const capabilitiesQuery = caps.map((c) => `&capability=${encodeURIComponent(c)}`).join('');
const select = (catalog, platform, version) => selectCatalog(catalog, platform, version, caps);
const admin = async () => ({ uid: 'admin', model_catalog_admin: true, email_verified: true });
const request = (path, init) => new Request(`https://api.test${path}${path.includes('schemaVersion=') ? capabilitiesQuery : ''}`, init);

test('SDK seed preserves all provider/model identities and fits bounded payload size', () => {
  const c = validateCatalog(seed); assert.equal(c.providers.length, 12); assert.equal(c.models.length, 45);
  assert.equal(c.models.filter(m => m.status === 'active').length, 45);
  const argon = c.models.find(m => m.providerId === 'gemini' && m.id === 'gemini-4-argon');
  assert.equal(argon, undefined);
  assert.ok(!c.providers.find(p => p.id === 'gemini').executionDefinition.source.includes('gemini-4-argon'));
  const vault = JSON.parse(readFileSync(new URL('../src/llm-presets.json', import.meta.url), 'utf8'));
  assert.ok(!vault.presets.find(p => p.id === 'gemini').models.some(m => m.id === 'gemini-4-argon'));
  for (const [provider, id, context, output] of [
    ['anthropic', 'claude-opus-5-6', 1000000, 128000],
    ['anthropic', 'claude-sonnet-5-6', 1000000, 128000],
    ['kimi', 'kimi-k3.1-pro', 1048576, 1048576],
    ['kimi', 'kimi-k3.1-pro-highspeed', 1048576, 1048576],
    ['kimi-code', 'k3.2-flash', 1048576, 131072],
    ['kimi-code', 'k3.1-pro', 1048576, 131072],
    ['kimi-code', 'k3.1-pro-highspeed', 1048576, 131072],
    ['minimax', 'MiniMax-M4', 1000000, 262144],
    ['minimax', 'MiniMax-M4-Highspeed', 1000000, 262144],
    ['minimax', 'MiniMax-M3.1-Flash', 1000000, 524288],
    ['openai', 'gpt-6.3-astra', 1050000, 128000],
    ['gemini', 'gemini-4-neon', 1048576, 65536],
    ['gemini', 'gemini-helium', 1048576, 65536],
  ]) {
    const model = c.models.find(m => m.providerId === provider && m.id === id);
    assert.equal(model.contextWindow, context);
    assert.equal(model.maxOutputTokens, output);
    assert.ok(model.capabilities.tools && model.capabilities.reasoning);
  }
  for (const p of c.providers) {
    assert.equal(p.executionDefinition.format, 'llm-client-preset-toml');
    assert.equal(createHash('sha256').update(p.executionDefinition.source, 'utf8').digest('hex'), p.executionDefinition.sha256);
  }
});
test('execution definitions survive filtering and public JSON without lossy projection', async () => {
  const c = sample();
  const source = '# 完整 SDK 定义 🧭\r\ninference = { reasoning = "thinking_type" }\r\n[pricing.peak]\r\nutc_windows = ["01:00-04:00"]\r\n';
  c.providers[0].executionDefinition = { format: 'llm-client-preset-toml', source, sha256: createHash('sha256').update(source).digest('hex') };
  const validated = validateCatalog(c);
  assert.equal(select(validated, 'android', '1.0.0').providers[0].executionDefinition.source, source);
  const handle = createHandler({ current: async () => ({ id: 'release', createdAt: 1, catalog: validated }) }, admin, []);
  const response = await handle(request('/v1/model-catalog?platform=android&appVersion=1.0.0&schemaVersion=2'));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).providers[0].executionDefinition.source, source);
  validated.providers[0].executionDefinition.source += '# altered';
  assert.throws(() => validateCatalog(validated), /EXECUTION_DEFINITION_HASH_MISMATCH/);
});
test('semver range comparison handles prereleases, numeric identifiers, and build metadata', () => {
  assert.ok(compareVersions('1.2.0', '1.1.99') > 0);
  assert.ok(compareVersions('1.0.0-alpha-beta.2', '1.0.0-alpha-beta.11') < 0);
  assert.ok(compareVersions('1.0.0-rc.1', '1.0.0') < 0);
  assert.equal(compareVersions('1.0.0+build.1', '1.0.0+build.2'), 0);
  assert.throws(() => compareVersions('1.0.0-01', '1.0.0'));
  assert.throws(() => compareVersions('9007199254740992.0.0', '1.0.0'));
});
test('catalog validation rejects credentials, duplicate identities, missing providers and invalid limits', () => {
  let c = sample(); c.models[0].apiKey = 'must-not-be-published'; assert.throws(() => validateCatalog(c));
  c = sample(); c.models.push(c.models[0]); assert.throws(() => validateCatalog(c), /DUPLICATE_MODEL/);
  c = sample(); c.models[0].providerId = 'missing'; assert.throws(() => validateCatalog(c), /UNKNOWN_PROVIDER/);
  c = sample(); c.models[0].minAppVersion = '2.0.0'; c.models[0].maxAppVersion = '1.0.0'; assert.throws(() => validateCatalog(c), /INVALID_VERSION_RANGE/);
  c = sample(); c.models[0].maxOutputTokens = c.models[0].contextWindow + 1; assert.throws(() => validateCatalog(c), /OUTPUT_EXCEEDS_CONTEXT/);
});
test('platform and version filtering uses inclusive bounds and respects provider disablement', () => {
  const c = sample(); Object.assign(c.models[0], { platforms: ['android'], minAppVersion: '1.0.0', maxAppVersion: '2.0.0' });
  assert.equal(select(c, 'desktop', '1.0.0').models.length, 0);
  assert.equal(select(c, 'android', '1.0.0-rc.1').models.length, 0);
  assert.equal(select(c, 'android', '1.0.0').models.length, 1);
  assert.equal(select(c, 'android', '2.0.0').models.length, 1);
  assert.equal(select(c, 'android', '2.0.1').models.length, 0);
  c.providers[0].enabled = false; assert.equal(select(c, 'android', '1.0.0').models[0].status, 'disabled');
});
test('public API returns stable ETags, rejects unsupported schemas and never exposes a draft', async () => {
  const service = { current: async () => ({ id: 'release', createdAt: 1, catalog: sample() }) };
  const handle = createHandler(service, admin, ['https://lingxios.net']);
  const path = '/v1/model-catalog?platform=desktop&appVersion=1.0.0&schemaVersion=2';
  const first = await handle(request(path)); assert.equal(first.status, 200); assert.ok(first.headers.get('ETag'));
  const cached = await handle(request(path, { headers: { 'If-None-Match': first.headers.get('ETag') } })); assert.equal(cached.status, 304);
  assert.equal((await handle(request('/v1/model-catalog?platform=desktop&appVersion=1.0.0&schemaVersion=1'))).status, 400);
  service.current = async () => null; assert.equal((await handle(request(path))).status, 404);
});
test('admin API verifies token, verified email, exact claim and allowed browser origin', async () => {
  const service = { draft: async () => ({ revision: 0, catalog: sample() }) };
  const handle = createHandler(service, admin, ['https://lingxios.net']);
  assert.equal((await handle(request('/v1/admin/models'))).status, 401);
  assert.equal((await handle(request('/v1/admin/models', { headers: { Authorization: 'Bearer test', Origin: 'https://evil.test' } }))).status, 403);
  const ordinary = createHandler(service, async () => ({ uid: 'normal', email_verified: true }), []);
  assert.equal((await ordinary(request('/v1/admin/models', { headers: { Authorization: 'Bearer test' } }))).status, 403);
  const revoked = createHandler(service, async () => { throw Error('revoked'); }, []);
  assert.equal((await revoked(request('/v1/admin/models', { headers: { Authorization: 'Bearer test' } }))).status, 401);
  assert.equal((await handle(request('/v1/admin/models', { headers: { Authorization: 'Bearer test', Origin: 'https://lingxios.net' } }))).status, 200);
});
test('draft conflicts remain actionable HTTP 409 rather than silently overwriting', async () => {
  const handle = createHandler({ save: async () => { throw new ApiError(409, 'REVISION_CONFLICT'); } }, admin, []);
  const response = await handle(request('/v1/admin/models', { method: 'PUT', headers: { Authorization: 'Bearer test' }, body: JSON.stringify({ expectedRevision: 0, catalog: sample() }) }));
  assert.equal(response.status, 409); assert.equal((await response.json()).error.code, 'REVISION_CONFLICT');
});

test('runtime capability requirements are enforced and disabled records remain explicit', () => {
  const c = sample();
  c.models[0].requiredCapabilities = ['feature.future'];
  assert.equal(select(c, 'ios', '1.0.0').models.length, 0);
  c.models[0].requiredCapabilities = [];
  c.models[0].status = 'deprecated';
  assert.equal(select(c, 'ios', '1.0.0').models[0].status, 'deprecated');
  c.models[0].status = 'disabled';
  assert.equal(select(c, 'ios', '1.0.0').models[0].status, 'disabled');
  c.providers[0].requiredCapabilities.push('protocol.future');
  assert.equal(select(c, 'ios', '1.0.0').providers.length, 0);
});

// xAI is stored as grok.toml in the SDK; publication must use its canonical ID.
test('xAI is published once with Grok models on every supported platform', () => {
  for (const platform of ['desktop', 'android', 'ios', 'cli']) {
    const catalog = select(seed, platform, '1.0.0');
    const providers = catalog.providers.filter(provider => provider.id === 'xai');
    assert.equal(providers.length, 1);
    assert.equal(catalog.providers.some(provider => provider.id === 'grok'), false);
    assert.equal(providers[0].baseUrl, 'https://api.x.ai/v1');
    assert.match(providers[0].executionDefinition.source, /provider_id = "xai"/);
    assert.match(providers[0].executionDefinition.source, /auth = "api_key"/);
    assert.equal(catalog.models.some(model => model.providerId === 'xai' && model.id === 'grok-4.20'), true);
  }
});

test('the store validates once for reads, conditional requests, saves and restores while rejecting corrupt data', async t => {
  const { CatalogStore } = await import('../src/store.mjs');
  const { catalogSchema } = await import('../src/catalog.mjs');
  const rows = new Map(), get = path => ({ exists: rows.has(path), data: () => rows.get(path) });
  const tx = { get: ref => ref.get(), create: (ref, value) => rows.set(ref.path, value), set: (ref, value) => rows.set(ref.path, value) };
  const store = new CatalogStore({ doc: path => ({ path, get: () => get(path) }),
    getAll: (...refs) => refs.map(ref => ref.get()), runTransaction: fn => fn(tx) });
  const parse = t.mock.method(catalogSchema, 'parse');
  const handle = createHandler(store, admin, []);
  const catalog = sample();
  const save = await handle(request('/v1/admin/models', { method: 'PUT', headers: { Authorization: 'Bearer admin' },
    body: JSON.stringify({ catalog, expectedRevision: 0 }) }));
  assert.equal(save.status, 200);
  assert.equal(parse.mock.callCount(), 1);
  const release = await store.publish(1, 'published', 'admin');
  const path = '/v1/model-catalog?platform=desktop&appVersion=1.0.0&schemaVersion=2';
  const result = await handle(request(path));
  const body = await result.text();
  assert.equal(body, JSON.stringify({ releaseId: release.id, publishedAt: release.createdAt, ...select(validateCatalog(catalog), 'desktop', '1.0.0') }));
  assert.equal(parse.mock.callCount(), 3); // save, current, explicit expected result
  const etag = '"' + createHash('sha256').update(body).digest('hex') + '"';
  assert.equal(result.headers.get('ETag'), etag);
  assert.equal((await handle(request(path, { headers: { 'If-None-Match': etag } }))).status, 304);
  assert.equal(parse.mock.callCount(), 4);
  await store.restore(release.id, 1, 'admin');
  assert.equal(parse.mock.callCount(), 5);
  const invalid = sample();
  invalid.models[0].status = 'disabled';
  await assert.rejects(store.save(invalid, 2, 'admin'), { code: 'INVALID_DEFAULT_MODEL' });
  const payload = rows.get('catalogV2State/current').payloadId;
  const json = JSON.stringify(invalid);
  rows.set('catalogV2Parts/' + payload + '-0', { json });
  rows.set('catalogV2Payloads/' + payload, { parts: 1, digest: createHash('sha256').update(json).digest('hex') });
  await assert.rejects(store.current(), { code: 'INVALID_DEFAULT_MODEL' });
  await assert.rejects(store.restore(release.id, 2, 'admin'), { code: 'INVALID_DEFAULT_MODEL' });
  const preview = await handle(request('/v1/admin/preview', { method: 'POST', headers: { Authorization: 'Bearer admin' },
    body: JSON.stringify({ expectedRevision: 2, catalog: invalid }) }));
  assert.equal((await preview.json()).error.code, 'INVALID_DEFAULT_MODEL');
});
