import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

test('real renderer keeps streaming catalogs stable and windows the complete session picker', async () => {
  const result = await runRendererFixture('session-optimization', {
    optimizeEntry: true,
    timeoutMs: 60_000,
  });
  assert.deepEqual(result.stages, ['empty', 'pending', 'authoritative']);
  assert.equal(result.streamedUpdates, 90); assert.equal(result.fullResults, 5002); assert.ok(result.maximumMounted <= 15);
  for (const check of ['activeDescendant', 'manualScroll', 'keyboard', 'narrowZoom', 'exactSource', 'overlappingNavigation', 'progressiveResume']) assert.equal(result[check], true, check);
  process.stdout.write(`Session optimization evidence: ${JSON.stringify(result)}\n`);
});
