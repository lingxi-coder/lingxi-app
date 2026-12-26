import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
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

test('duplicate snapshots and concurrent chart reads share the committed ledger', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'daily-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'usage.json');
  const store = new DailyUsage(path);
  const reads = t.mock.method(store as any, 'readLedger');
  await Promise.all([store.read(key), store.read(key), store.record(key.scope, 'a', [row(1)], false, midnight - 1)]);
  await Promise.all(Array.from({ length: 100 }, () => store.record(key.scope, 'a', [row(1)], false, midnight)));
  const chart = await store.read(key);
  assert.deepEqual(chart.map(day => day.input), [18]);
  chart[0]!.input = 999;
  await store.record(key.scope, 'a', [row(2)], false, midnight);
  assert.deepEqual((await store.read(key)).map(day => day.input), [18, 18]);
  assert.equal(reads.mock.callCount(), 1);
});

test('a failed load retries and a failed atomic replace never advances the cached watermark', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'daily-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'usage.json');
  let changes = 0;
  const store = new DailyUsage(path, () => changes++);
  await writeFile(path, '{');
  await assert.rejects(store.read(key), SyntaxError);
  await rm(path);
  await store.record(key.scope, 'chat', [row(2)], false, midnight);
  await rename(path, path + '.saved');
  await mkdir(path);
  await assert.rejects(store.record(key.scope, 'chat', [row(3)], false, midnight));
  assert.equal(changes, 1);
  assert.equal((await store.read(key))[0]?.input, 36);
  await rm(path, { recursive: true });
  await rename(path + '.saved', path);
  await store.record(key.scope, 'chat', [row(3)], false, midnight);
  assert.equal(changes, 2);
  assert.equal((await new DailyUsage(path).read(key))[0]?.input, 54);
});

test('expired closed sessions release their baselines while idle and replacing runtimes keep theirs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'daily-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'usage.json');
  const store = new DailyUsage(path);
  const retained = async () => Object.keys(JSON.parse(await readFile(path, 'utf8')).sessions).length;
  const previous = store.retain(key.scope, 'chat');
  const idle = store.retain(key.scope, 'idle');
  const closed = store.retain('different-store', 'chat');
  await store.record(key.scope, 'chat', [row(8)], false, midnight);
  await store.record(key.scope, 'idle', [row(3)], false, midnight);
  await store.record('different-store', 'chat', [row(9)], false, midnight);
  closed();
  const replacement = store.retain(key.scope, 'chat');
  previous();
  previous();
  const later = midnight + 31 * DAY_MS;
  await store.record(key.scope, 'new', [row(1)], false, later);
  assert.equal(await retained(), 3);
  await store.record(key.scope, 'chat', [row(9)], false, later);
  await store.record(key.scope, 'idle', [row(4)], false, later);
  assert.deepEqual((await store.read(key)).map(entry => entry.input), [54]);
  const finalDay = later + 31 * DAY_MS;
  const sweep = store.record(key.scope, 'new', [row(2)], false, finalDay);
  const last = store.record(key.scope, 'chat', [row(10)], false, finalDay);
  replacement();
  idle();
  await Promise.all([sweep, last, store.flush()]);
  assert.deepEqual((await store.read(key)).map(entry => entry.input), [36]);
  await store.record(key.scope, 'new', [row(3)], false, finalDay);
  assert.equal(await retained(), 2);
  await store.record(key.scope, 'idle', [row(4)], true, finalDay);
  assert.deepEqual((await store.read(key)).map(entry => entry.input), [54]);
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
