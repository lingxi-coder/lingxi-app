import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

test('Decision settings save, test, cancel and recover from cross-window conflicts', async () => {
  const result = await runRendererFixture('decision', {
    optimizeEntry: true,
    timeoutMs: 45_000,
  });
  assert.equal(result.passed, true);
});
