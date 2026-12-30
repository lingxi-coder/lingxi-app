import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runSettingsScreenProcess } from './fixtures/settings-screen-process.mjs';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

test('terminal retains shells across hide and session switches, renders output, and preserves focus', async () => {
  const result = await runRendererFixture('terminal', { runProcess: runSettingsScreenProcess });
  assert.equal(result.hiddenShellRetained, true);
  assert.equal(result.switchFocusPreserved, true);
  assert.equal(result.restoredSelection, true);
  assert.equal(result.outputAcknowledged, true);
  assert.equal(result.duplicateIgnored, true);
  assert.equal(result.resetAcknowledged, true);
  assert.equal(result.shortcutWorks, true);
  assert.equal(result.resizeWorks, true);
  assert.equal(result.directResize, true, `terminal must track pointer height without a transition: ${JSON.stringify(result.dragMetrics)}`);
  assert.equal(result.resizeReleased, true);
  assert.equal(result.inputWorks, true);
  assert.equal(result.restartWorks, true);
  assert.equal(result.heightPersisted, true);
  assert.equal(result.closedOneOnly, true);
  assert.equal(result.nativeKeysWork, true);
  assert.equal(result.failedClosePreservesShell, true);
  assert.equal(result.migrationPreservesShell, true);
});
