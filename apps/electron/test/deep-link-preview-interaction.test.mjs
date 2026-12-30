import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

test('desktop deeplinks protect import and command previews, scheduled drafts and durable message targets', async () => {
  const result = await runRendererFixture('deep-link-preview');
  assert.equal(result.passed, true);
});
