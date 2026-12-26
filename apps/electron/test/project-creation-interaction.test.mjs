import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInternalDesktopFixture } from './fixtures/internal-desktop-fixture.mjs';

test('Chat blocks Local App edits and publication, Code recovers a saved session and project creation preserves drafts', async () => {
  const result = await runInternalDesktopFixture('project-creation', { timeoutMs: 45_000 });
  for (const key of ['toolCodeRequired', 'chatRequiresCode', 'chatActionsBlocked', 'codeSessionRecovery', 'opening', 'stagedSelection', 'cancel', 'retry', 'busy', 'sidebarRefresh', 'refreshFailure', 'settingsEntry', 'appProject', 'canceledLookup', 'sourceRecovery', 'startupRecovery', 'nativePaths', 'focusAndEscape', 'narrow']) assert.equal(result[key], true, key);
});

test('Create project adds multiple source folders to the same project', async () => {
  assert.equal((await runInternalDesktopFixture('project-creation', { args: ['--project-folders-only'], timeoutMs: 45_000 })).multipleSourceFolders, true);
});
