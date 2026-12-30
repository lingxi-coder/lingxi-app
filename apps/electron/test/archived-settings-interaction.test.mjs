import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

test('archived settings lists all projects, searches, and restores with failure recovery', async () => {
  const result = await runRendererFixture('archived-settings', { optimizeEntry: true });
  assert.equal(result.count, 27);
  assert.equal(result.navPresent, true);
  assert.deepEqual(result.projects, ['/fixture/project-alpha', '/fixture/project-beta']);
  assert.equal(result.projectSearchCount, 13);
  assert.match(result.emptySearch, /没有匹配/);
  assert.equal(result.failed.open, true);
  assert.equal(result.failed.closes, 0);
  assert.equal(result.failed.retryEnabled, true);
  assert.match(result.failed.error, /Fixture restore failed/);
  assert.deepEqual(result.failed.calls, [['/fixture/project-beta', 'archive-23']]);
  assert.equal(result.succeeded.open, false);
  assert.equal(result.succeeded.closes, 1);
  assert.deepEqual(result.succeeded.calls, [['/fixture/project-beta', 'archive-23'], ['/fixture/project-beta', 'archive-23']]);
});
