import { electronTestSwitches } from './fixtures/electron-test-environment.mjs';
import assert from 'node:assert/strict';
import { runSettingsScreenProcess } from './fixtures/settings-screen-process.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

import react from '@vitejs/plugin-react';
import { createServer } from 'vite';

const electronRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const fixtureRoot = join(electronRoot, 'test', 'fixtures');
const electronBinary = resolve(electronRoot, 'node_modules/electron/cli.js');
const electronDriver = join(fixtureRoot, 'terminal-electron.mjs');

test('terminal retains shells across hide and session switches, renders output, and preserves focus', async () => {
  const viteCacheDir = mkdtempSync(join(tmpdir(), 'lingxi-terminal-vite-'));
  const temporaryUserData = mkdtempSync(join(tmpdir(), 'lingxi-terminal-electron-'));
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
    const fixtureUrl = `http://127.0.0.1:${address.port}/terminal-fixture.html`;
    const result = await runSettingsScreenProcess(process.execPath, [electronBinary, ...electronTestSwitches, electronDriver, fixtureUrl], {
      scenario: 'terminal',
      timeoutMs: 20_000,
      cwd: electronRoot,
      env: { ...process.env, ELECTRON_ENABLE_LOGGING: '0', ELECTRON_IS_DEV: '0', LINGXI_TEST_USER_DATA: temporaryUserData },
    });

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
  } finally {
    await vite.close();
    rmSync(viteCacheDir, { recursive: true, force: true });
    rmSync(temporaryUserData, { recursive: true, force: true });
  }
});
