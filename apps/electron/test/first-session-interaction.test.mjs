import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

test('first prompt reveals and focuses the session before persistence', async () => {
  const result = await runRendererFixture('first-session');
  for (const key of ['emptyDraftVisible', 'immediateFocus', 'staleRefresh', 'savedOnce', 'focusNotStolen', 'beyondFiveVisible']) assert.equal(result[key], true, key);
});
