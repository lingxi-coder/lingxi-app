import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runComposerDraft } from './run-composer-draft.mjs';

test('real Electron recalls user messages only from an empty composer', async () => {
  const result = await runComposerDraft('prompt-history-electron.mjs');
  assert.deepEqual(result, { history: true });
});
