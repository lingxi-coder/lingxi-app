import assert from 'node:assert/strict';
import { test } from 'node:test';
import electronBinary from 'electron';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

test('archive chat dialog guards pending work, confirms once, and restores keyboard focus', async () => {
  const result = await runRendererFixture('archive-chat', {
    dedupe: ['react', 'react-dom', 'qrcode-generator'],
    executable: electronBinary,
    switches: ['--disable-gpu', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'],
  });
  assert.equal(result.sidebarHitTarget, true);
  assert.equal(result.retryEnabled, true);
  assert.equal(result.sidebarCalls, 2);
  assert.equal(result.metadata.captures, 2);
  assert.deepEqual(result.metadata.preflights, ['token-1', 'token-1']);
  assert.deepEqual(result.metadata.archives, ['token-1', 'token-1']);
  assert.deepEqual(result.metadata.renames, ['token-2']);
  assert.deepEqual(result.metadata.releases, ['token-1', 'token-2']);
  assert.match(result.content, /Weekly project summary/);
  assert.match(result.content, /Archive and pause/);
  assert.match(result.content, /chat history will be kept/);
  assert.equal(result.loadingDisabled, true);
  assert.equal(result.afterCancel.confirms, 0);
  assert.equal(result.afterCancel.closes, 1);
  assert.equal(result.busyFocusContained, true, 'busy dialog must retain focus when its controls are disabled');
  assert.equal(result.busyTabPrevented, true);
  assert.equal(result.busyAllDisabled, true);
  assert.equal(result.busyRemainsOpen, true);
  assert.equal(result.forwardTrap, true);
  assert.equal(result.backwardTrap, true);
  assert.equal(result.escapeRestored, true);
  assert.equal(result.afterConfirm.confirms, 1);
  assert.equal(result.afterConfirm.open, false);
  assert.equal(result.errorDisabled, true);
});
