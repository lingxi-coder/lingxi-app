import assert from 'node:assert/strict';
import test from 'node:test';
import { BoundedStableSelection, alphabeticalDirectoryPrefix } from '../src/main/file-search-selection';
import { MAX_WORKSPACE_ENTRIES } from '../src/main/file-search';

test('bounded selection matches a stable full sort across scores, paths, and equal keys', () => {
  const entries = Array.from({ length: 20_000 }, (_, index) => ({
    id: index,
    score: (index * 7_919) % 11,
    path: `path-${index % 37}`,
  }));
  const compare = (left: typeof entries[number], right: typeof entries[number]) => (
    left.score - right.score || left.path.localeCompare(right.path)
  );
  const expected = entries.slice().sort(compare);
  for (const limit of [1, 3, 50]) {
    const selected = new BoundedStableSelection(limit, compare);
    for (const entry of entries) {
      selected.add(entry);
      assert.ok(selected.size <= limit);
    }
    assert.equal(selected.total, entries.length);
    assert.deepEqual(selected.sorted(), expected.slice(0, limit));
  }
});

test('bounded selection retains only K entries and comparison work grows with log K', () => {
  const count = 100_000;
  let comparisons = 0;
  const selected = new BoundedStableSelection<number>(50, (left, right) => {
    comparisons += 1;
    return left - right;
  });
  for (let value = count; value > 0; value -= 1) {
    selected.add(value);
    assert.ok(selected.size <= 50);
  }
  assert.deepEqual(selected.sorted(), Array.from({ length: 50 }, (_, index) => index + 1));
  assert.equal(selected.total, count);
  assert.ok(comparisons < count * 13, `unexpected selection cost: ${comparisons}`);
});

test('oversized directory selection scans to the end, yields, and keeps the alphabetical budget plus sentinel', async () => {
  const count = MAX_WORKSPACE_ENTRIES + 257;
  const limit = MAX_WORKSPACE_ENTRIES + 1;
  let scanned = 0;
  let scannedAtYield = count;
  let closed = false;
  const yielded = new Promise<void>((resolve) => setImmediate(() => {
    scannedAtYield = scanned;
    resolve();
  }));
  async function* entries() {
    try {
      for (let index = count - 1; index >= 0; index -= 1) {
        scanned += 1;
        yield { name: `entry-${String(index).padStart(6, '0')}` };
      }
    } finally {
      closed = true;
    }
  }
  const selected = await alphabeticalDirectoryPrefix(entries(), limit);
  await yielded;
  assert.equal(scanned, count);
  assert.equal(closed, true);
  assert.ok(scannedAtYield > 0 && scannedAtYield < count);
  assert.equal(selected.length, limit);
  assert.equal(selected[0]?.name, 'entry-000000');
  assert.equal(selected.at(-1)?.name, 'entry-100000');
});

test('directory Unicode collation ties use deterministic exact-name order', async () => {
  const first = 'Å';
  const second = 'Å';
  assert.equal(first.localeCompare(second), 0);
  async function* entries(names: string[]) {
    for (const name of names) yield { name };
  }
  for (const names of [[second, first], [first, second]]) {
    assert.deepEqual(await alphabeticalDirectoryPrefix(entries(names), 1), [{ name: first }]);
    assert.deepEqual(await alphabeticalDirectoryPrefix(entries(names), 2), [{ name: first }, { name: second }]);
  }
});

test('directory scan failures close the stream and do not return a partial prefix', async () => {
  let closed = false;
  async function* entries() {
    try {
      yield { name: 'retained' };
      throw new Error('directory read failed');
    } finally {
      closed = true;
    }
  }
  await assert.rejects(alphabeticalDirectoryPrefix(entries(), 1), /directory read failed/);
  assert.equal(closed, true);
});
