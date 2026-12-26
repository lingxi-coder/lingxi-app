import { electronTestSwitches } from './fixtures/electron-test-environment.mjs';
import assert from 'node:assert/strict';
import { runSettingsScreenProcess as runFixture } from './fixtures/settings-screen-process.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

import electronBinary from 'electron';
import react from '@vitejs/plugin-react';
import { createServer } from 'vite';

const electronRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const fixtureRoot = join(electronRoot, 'test', 'fixtures');
const electronDriver = join(fixtureRoot, 'turn-file-summary-electron.mjs');

test('turn summary toggles undo and redo, opens file history and reports partial restores', async () => {
  const viteCacheDir = mkdtempSync(join(tmpdir(), 'lingxi-turn-file-summary-vite-'));
  const temporaryUserData = mkdtempSync(join(tmpdir(), 'lingxi-turn-file-summary-electron-'));
  const vite = await createServer({
    root: fixtureRoot,
    cacheDir: viteCacheDir,
    configFile: false,
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false },
    plugins: [react()],
    resolve: {
      alias: { '@renderer': resolve(electronRoot, 'src/renderer') },
      dedupe: ['react', 'react-dom'],
    },
  });

  try {
    await vite.listen();
    const address = vite.httpServer?.address();
    assert.ok(address && typeof address === 'object' && address.port);
    const fixtureUrl = `http://127.0.0.1:${address.port}/turn-file-summary-fixture.html`;
    const env = { ...process.env, ELECTRON_ENABLE_LOGGING: '0', ELECTRON_IS_DEV: '0',
      LINGXI_TEST_USER_DATA: temporaryUserData };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = await runFixture(electronBinary, [...electronTestSwitches, electronDriver, fixtureUrl], {
      cwd: electronRoot, env, scenario: 'turn-file-summary', timeoutMs: 120_000,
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
  } finally {
    await vite.close();
    rmSync(viteCacheDir, { recursive: true, force: true });
    rmSync(temporaryUserData, { recursive: true, force: true });
  }
});
