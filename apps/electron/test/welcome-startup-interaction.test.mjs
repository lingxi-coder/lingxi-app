import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

test('new sessions show the welcome and editable draft before the engine is ready', async () => {
  const result = await runRendererFixture('welcome-startup');
  for (const key of ['bootstrapWelcome', 'bootstrapEditable', 'bootstrapBlocked', 'temporaryReason', 'automaticRecovery', 'recoveryPreservesDraft', 'pendingWelcome', 'pendingEditable', 'pendingBlocked', 'draftPreserved', 'connectedSend', 'failureRestoresDraft']) assert.equal(result[key], true, key);
});
