import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runSettingsScreenProcess } from './fixtures/settings-screen-process.mjs';
import electronBinary from 'electron';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

test('turn summary toggles undo and redo, opens file history and reports partial restores', async () => {
  const result = await runRendererFixture('turn-file-summary', {
    runProcess: runSettingsScreenProcess,
    executable: electronBinary,
    timeoutMs: 120_000,
  });
  assert.equal(result.files, 2);
  assert.equal(result.initiallyClosed, true);
  assert.equal(result.inlineDiffs, 0);
  assert.equal(result.allFilesVisible, true);
  assert.equal(result.rightPanel, true);
  assert.equal(result.selectedFileOnly, true);
  assert.equal(result.selectedFileSurvivesTab, true);
  assert.equal(result.reviewResetsAll, true);
  assert.equal(result.tabCount, 1);
  assert.equal(result.closedWithoutInlineDiffs, true);
  assert.equal(result.darkNarrowVisible, true);
  assert.equal(result.darkHeadingMatchesTheme, true);
  assert.equal(result.narrowOverflow, false);
  assert.equal(result.fineScrollCommits, 0, 'one pixel inside the same diff window does not commit');
  assert.ok(result.mountedEdits < 12);
  assert.ok(result.mountedRows < 400);
  assert.equal(result.restoredScroll, true);
  assert.equal(result.singleFileEdits, 3);
  console.log('Windowed turn review', { mountedEdits: result.mountedEdits, mountedRows: result.mountedRows });
});
