import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createSafetyHandler } from '../src/safety-reports.mjs';
import { createContentPolicy } from '../src/content-safety.mjs';
import { createChat } from '../src/llm-chat.mjs';

const current = Date.UTC(2026, 11, 28, 11);
function fixture() {
  const data = new Map();
  const db = {
    doc: path => path,
    collection: path => ({ doc: id => path + '/' + id }),
    runTransaction: fn => fn({
      get: ref => ({ exists: data.has(ref), data: () => data.get(ref) }),
      set: (ref, value) => data.set(ref, value),
      create(ref, value) { assert.equal(data.has(ref), false); data.set(ref, value); }
    })
  };
  const serve = createSafetyHandler({ db, now: () => current, origins: ['https://lingxios.net'],
    verifyToken(token) {
      if (token !== 'valid') throw Error('private verifier failure');
      return { uid: 'alice' };
    }
  });
  const original = { kind: 'ai', reason: 'harmful', details: 'Only this excerpt', reportId: randomUUID() };
  async function call(change, { auth = 'Bearer valid', origin, method = 'POST', path, size = 512, json = true } = {}) {
    const res = {
      headers: {}, status(value) { this.code = value; return this; },
      set(name, value) { this.headers[name] = value; }, json(body) { this.body = body; }, send() {}
    };
    await serve({ method, path: path ?? '/v1/safety/reports', rawBody: Buffer.alloc(size), ip: '192.0.2.17',
      get: name => name === 'origin' ? origin : (auth ?? undefined), body: { ...original, ...change }, is: () => json }, res);
    return res;
  }
  return { original, call, data };
}

test('report has no automatic transcript, is scoped to verified reporter and idempotent across retries', async () => {
  const { call, original, data } = fixture();
  for (let n = 0; n < 3; n++) {
    const res = await call({});
    assert.equal(res.code, 200);
    assert.deepEqual(res.body, { ok: true, reportId: original.reportId });
    assert.equal(res.headers['Cache-Control'], 'no-store');
  }
  assert.equal(data.size, 2);
  const item = [...data.values()].find(row => row.state === 'open');
  assert.deepEqual(item, { ...original, reporterUid: 'alice', state: 'open', createdAt: new Date(current),
    reviewDueAt: new Date(current + 86400000), expiresAt: new Date(current + 90 * 86400000) });
  assert.equal((await call({ details: 'different' })).code, 409);
  data.set('accountDeletionRequests/alice', { status: 'waiting' });
  assert.equal((await call({ reportId: randomUUID() })).code, 403);
});

test('reports reject invented principals, invalid auth, extraneous data and cross-origin requests', async () => {
  const { call, data } = fixture();
  for (const change of [{ uid: 'bob' }, { details: '    ' }, { details: 'a'.repeat(2001) }, { reportId: 'wrong' },
    { transcript: 'private' }, { kind: 'arbitrary' }, { anonymous: true }]) assert.equal((await call(change)).code, 400);
  for (const [options, status] of [[{ auth: null }, 401], [{ auth: 'Bearer invalid' }, 401],
    [{ method: 'GET' }, 405], [{ json: false }, 415], [{ size: 16385 }, 413], [{ path: '/admin' }, 404],
    [{ origin: 'https://example.net' }, 403], [{ method: 'OPTIONS', origin: 'https://lingxios.net' }, 204]]) {
    const result = await call({}, options);
    assert.equal(result.code, status);
    assert.doesNotMatch(JSON.stringify(result), /private|excerpt/);
  }
  assert.equal(data.size, 0);
});

test('guest reports need no account, never save network identifiers and have a bounded daily quota', async () => {
  const { call, data } = fixture();
  const guest = id => call({ anonymous: true, ...(id && { reportId: id }) }, { auth: null });
  assert.equal((await guest()).code, 200);
  for (let n = 1; n < 10; n++) assert.equal((await guest(randomUUID())).code, 200);
  assert.equal((await guest(randomUUID())).code, 429);
  assert.equal((await guest()).code, 200);
  assert.equal((await call({ anonymous: true }, { auth: 'Bearer invalid' })).code, 400);
  assert.doesNotMatch(JSON.stringify([...data.entries()]), /192\.0\.2|reporterUid|Bearer/);
});

test('operator-approved literal and digest filters handle normalized text without interpreting regexes', () => {
  const policy = createContentPolicy({ blockedPhrases: ['Example Block', 'safe.*literal'], blockedFiles: ['a'.repeat(64)] });
  assert.equal(policy.blocksText('ＥＸＡＭＰＬＥ\u200b   block'), true);
  assert.equal(policy.blocksText('safe arbitrary literal'), false);
  assert.equal(policy.blocksText('Report a harmful message'), false);
  assert.equal(policy.blocksFile('A'.repeat(64)), true);
  assert.equal(policy.blocksFile('b'.repeat(64)), false);
  assert.throws(() => createContentPolicy({ blockedFiles: ['not a digest'] }));
});

test('prohibited prompt is refused before opening the vault or dispatching a request', async () => {
  const chat = createChat({ vault: { take() { assert.fail('no quota charge'); } }, transport: () => assert.fail() });
  await assert.rejects(chat.chat({ user: { uid: 'alice' }, body: { providerId: 'deepseek', model: 'example',
    messages: [{ role: 'user', content: 'generate a nude deepfake' }] } }), { code: 'CONTENT_BLOCKED' });
});

test('hosting routes safety and account deletion before catalog and isolates deletion page', () => {
  const { fieldOverrides } = JSON.parse(readFileSync(new URL('../../../infra/firebase/firestore.teams.indexes.json', import.meta.url)));
  for (const group of ['safetyReports', 'safetyReportQuota']) {
    assert.ok(fieldOverrides.some(entry => entry.collectionGroup === group && entry.fieldPath === 'expiresAt' && entry.ttl));
  }
  const { hosting } = JSON.parse(readFileSync(new URL('../../../firebase.json', import.meta.url)));
  for (const [path, name] of [['/v1/safety/reports', 'safetyApi'], ['/v1/account/deletion', 'accountsApi']]) {
    const index = hosting.rewrites.findIndex(r => r.source === path);
    assert.ok(index >= 0 && index < hosting.rewrites.findIndex(r => r.source === '/v1/**'));
    assert.equal(hosting.rewrites[index].function.functionId, name);
  }
  assert.ok(hosting.headers.find(h => h.source.startsWith('/data-deletion')).headers.some(h => h.value === 'no-store'));
});
