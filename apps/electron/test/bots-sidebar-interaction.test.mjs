import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInternalDesktopFixture } from './fixtures/internal-desktop-fixture.mjs';

test('the Bots mode of the sidebar works in the whole window: rail, chats, menus, settings layout, saved mode, and unsaved edits', async () => {
  const result = await runInternalDesktopFixture('bots-sidebar', { timeoutMs: Number(process.env.LINGXI_BOT_SETTINGS_TIMEOUT_MS) || 60_000 });
  for (const name of ['railGroups', 'botsMode', 'chatsListed', 'rowKeys', 'chatOpens', 'appsWorkspace', 'pageKeepsMode', 'viewMenu', 'botPageFromTitle', 'menus', 'deleteAsksFirst', 'homeAgain', 'restored', 'savedSettings', 'dirtyGuard', 'unavailable']) assert.equal(result[name], true, name);
});
