import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

test('session hover, focus, click, hold, and drag coexist in Electron', async () => {
  const result = await runRendererFixture('session-gestures', { timeoutMs: 25_000 });
  assert.equal(result.passed, true);
});
