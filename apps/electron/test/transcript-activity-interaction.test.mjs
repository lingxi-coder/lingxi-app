import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

test('Thinking and mixed tools share one stable activity row before and after paint', async () => {
  const result = await runRendererFixture('transcript-activity', { timeoutMs: 60_000 });
  assert.equal(result.length, 2);
  for (const item of result) assert.ok(item.maximumShift <= 1, 'activity transitions retain the reading position within one rendered pixel');
});
