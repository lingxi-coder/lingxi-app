import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runComposerDraft } from './run-composer-draft.mjs';

test('real Electron previews, accepts and restores post-turn prompt suggestions', async () => {
  const result = await runComposerDraft('prompt-suggestion-electron.mjs');
  assert.deepEqual(result, { suggestions: true });
});
