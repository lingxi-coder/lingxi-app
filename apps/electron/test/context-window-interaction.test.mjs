import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

test('context window preserves overlapping hover and focus and reopens after Escape', async () => {
  const result = await runRendererFixture('context-window', {
    timeoutMs: 35_000,
    optimizeEntry: true,
  });
  assert.equal(result.passed, true);
});
