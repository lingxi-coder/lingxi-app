import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

test('Tool activity shows live reasoning on expansion and clears its active state on completion or session switch', async () => {
  const result = await runRendererFixture('thought-preference');
  assert.equal(result.passed, true);
});
