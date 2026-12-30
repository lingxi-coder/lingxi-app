import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

test('Activity view expands tool details with real Electron pointer input', async () => {
  const result = await runRendererFixture('activity-view', { timeoutMs: 35_000 });
  assert.match(result.checks, /pointer expand/);
});
