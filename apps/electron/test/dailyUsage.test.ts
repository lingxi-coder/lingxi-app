import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DailyUsage } from '../src/main/dailyUsage';
import { DAY_MS, usagePeriod } from '../../../packages/usage/model';

const key = { scope: 'private-store', id: 'private-account', generation: 2 };
const midnight = Date.UTC(2026, 11, 20);
function row(n: number, generation = 2, auth = 'api_key') {
  return {
    attribution: {
      account_id: key.id,
      provider_id: 'openai',
      auth_kind: auth,
      identity_generation: generation,
    },
    model: 'private-model',
    input_tokens: n * 10,
    output_tokens: n * 2,
    cache_read_input_tokens: n * 5,
    cache_creation_input_tokens: n * 3,
    reasoning_tokens: n,
    web_search_requests: 0,
    total_nano_usd: 0,
    request_count: n,
  };
}
test('daily usage counts only deltas, isolates credential generations and survives restart', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'daily-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'usage.json');
  const store = new DailyUsage(path);
  await Promise.all([
    store.record(
      key.scope,
      'session-a',
      [row(1), row(2), row(4, 1), row(10, 2, 'oauth')],
      false,
      midnight - 1,
    ),
    store.record(key.scope, 'session-a', [row(3), row(4, 1)], false, midnight),
    store.record(key.scope, 'session-b', [row(2)], false, midnight),
  ]);
  const restored = new DailyUsage(path);
  await restored.record(key.scope, 'session-a', [row(4)], true, midnight);
  await restored.record(key.scope, 'session-a', [row(2)], false, midnight);
  await restored.record(key.scope, 'session-a', [row(4)], false, midnight);
  const data = usagePeriod(await restored.read(key), '', 7, midnight);
  assert.deepEqual(
    data.days.slice(-2).map((d) => d.bars),
    [
      [30, 15, 9, 9],
      [30, 15, 9, 9],
    ],
  );
  assert.equal(data.total.input, 108);
  assert.deepEqual(await restored.read({ ...key, scope: 'other' }), []);
  assert.equal((await restored.read({ ...key, generation: 1 }))[0]?.input, 72);
  assert.doesNotMatch(await readFile(path, 'utf8'), /private-|session-a/);
});
test('unknown restored totals set a baseline and old daily records expire', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'daily-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new DailyUsage(join(dir, 'usage.json'));
  await store.record(key.scope, 'legacy', [row(100)], true, midnight);
  assert.deepEqual(await store.read(key), []);
  await store.record(key.scope, 'legacy', [row(101)], false, midnight);
  assert.equal((await store.read(key))[0]?.input, 18);
  await store.record(key.scope, 'fresh', [row(2)], false, midnight + 30 * DAY_MS);
  assert.deepEqual(
    (await store.read(key)).map((d) => d.input),
    [36],
  );
});

test('a tracked session counts a new key on resume and never replays an idle key after 30 days', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'daily-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'usage.json');
  await new DailyUsage(path).record(key.scope, 'chat', [row(5)], false, midnight);
  let updates = 0;
  const store = new DailyUsage(path, () => updates++);
  const nextKey = { ...key, generation: 3 };
  await store.record(key.scope, 'chat', [row(5), row(1, 3)], true, midnight);
  assert.equal((await store.read(nextKey))[0]?.input, 18);
  const later = midnight + 31 * DAY_MS;
  await store.record(key.scope, 'chat', [row(5), row(2, 3)], false, later);
  await store.record(key.scope, 'chat', [row(5), row(2, 3)], false, later);
  assert.deepEqual(await store.read(key), []);
  assert.equal(updates, 2);
  await store.record('other', 'chat', [row(5)], 'seed', later);
  await store.record('other', 'chat', [row(6)], false, later);
  await store.flush();
  assert.equal((await store.read({ ...key, scope: 'other' }))[0]?.input, 18);
  assert.equal(updates, 3);
});
