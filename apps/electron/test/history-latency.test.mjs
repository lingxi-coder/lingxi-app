import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareHistory } from '../scripts/history-latency.mjs';

function batch(a, b) {
  const sweep = (variant, latency) => ({
    variant, lead: 0, requests: 3,
    rows: [[1, 10, 11, 0, 2, latency], [2, 12, 13, 1, 3, 20], [0, 900, 901, 0, 1, 910]],
  });
  return [sweep('before', a), sweep('after', b), { verifiedPages: 4 }];
}

test('pool demand samples, exclude empty and prefetched pages, subtract per observation', () => {
  const batches = Array.from({ length: 10 }, (_, i) => batch(i ? 30 : 900, 25));
  batches[0].unshift({ lead: 300 }, { lead: 31300 });
  const result = compareHistory(batches);
  assert.deepEqual(result.before.visible, { median: 25, p95: 30, max: 900 });
  assert.equal(result.before.afterResponse.p95, 19);
  assert.equal(result.byBatch[0].before.p95, 900);
  assert.deepEqual(result.perPage.map(p => p.medianDelta), [-5, 0]);
  assert.equal(result.before.slowest[0].page, 1);
});

test('reject incomplete, unbalanced or mismatched replays', () => {
  const rows = batch(30, 20);
  assert.throws(() => compareHistory([rows.slice(0, 2)]), /parity/);
  assert.throws(() => compareHistory([rows.slice(1)]), /Unbalanced/);
  rows[1].rows[0][0]++;
  assert.throws(() => compareHistory([rows]), /boundaries/);
  rows[1].rows.pop();
  assert.throws(() => compareHistory([rows]), /incomplete/);
});
