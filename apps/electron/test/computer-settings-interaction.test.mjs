import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

test('computer and browser settings enforce confirmed saves, revisions, revocation and permission commands', async () => {
  const result = await runRendererFixture('computer-settings', { timeoutMs: 45_000 });
  assert.equal(result.passed, true);
});
