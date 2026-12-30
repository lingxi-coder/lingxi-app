import assert from 'node:assert/strict';
import { test } from 'node:test';
import electronBinary from 'electron';
import { runSettingsScreenProcess } from './fixtures/settings-screen-process.mjs';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

test('AI restores each space and hands off editable drafts in both directions without sending', async () => {
  const result = await runRendererFixture('conversation-handoff', {
    executable: electronBinary, runProcess: runSettingsScreenProcess, optimizeEntry: true, timeoutMs: 90_000,
  });
  assert.deepEqual(result.handoffs, [
    { source: 'chat', target: 'code', projectId: '/fixture/notes' },
    { source: 'code', target: 'chat', projectId: null },
  ]);
  assert.equal(result.sent, 0);
  assert.deepEqual(result.errors, []);
});
