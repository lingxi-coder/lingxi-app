import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

test('rename dialog spaces actions and handles submit, failure, retry and completion', async () => {
  const result = await runRendererFixture('rename-session', { timeoutMs: 25_000 });
  assert.equal(result.passed, true);
});
