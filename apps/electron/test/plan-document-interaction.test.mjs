import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

test('Plan preview opens full Markdown, copies content, and adapts to theme', async () => {
  const result = await runRendererFixture('plan');
  for (const [name, passed] of Object.entries(result)) assert.equal(passed, true, name);
});
