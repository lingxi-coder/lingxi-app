import assert from 'node:assert/strict';
import { test } from 'node:test';
import electronBinary from 'electron';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

test('Git review preserves drafts and session ownership, supports branches, diffs, stash and conflicts', async () => {
  const result = await runRendererFixture('git', { executable: electronBinary });
  for (const [name, passed] of Object.entries(result)) assert.equal(passed, true, name);
});
