import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInternalDesktopFixture } from './fixtures/internal-desktop-fixture.mjs';

test('real App preserves IME Escape, picker focus, originating command and pending resume approvals', async () => {
  const result = await runInternalDesktopFixture('session-picker');
  assert.deepEqual(result, { imeEscape: true, ordinaryEscapeFocus: true, tabTrap: true, navigationFence: true, resumeApproval: true });
});
