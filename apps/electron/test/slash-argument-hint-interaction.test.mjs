import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runComposerDraft } from './run-composer-draft.mjs';

test('real Electron renders native slash argument hints outside the editable draft', async () => {
  const result = await runComposerDraft('slash-argument-hint-electron.mjs');
  assert.deepEqual(result, { slashArgumentHints: true });
});
