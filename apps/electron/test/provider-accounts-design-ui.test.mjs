import { electronTestSwitches } from './fixtures/electron-test-environment.mjs';
import assert from 'node:assert/strict';
import electron from 'electron';
import { runSettingsScreenProcess } from './fixtures/settings-screen-process.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import react from '@vitejs/plugin-react';
import { createServer } from 'vite';

test('modal account setup preserves multiple auth accounts, focus, progress and secret clearing', async () => {
  const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const temporary = mkdtempSync(join(tmpdir(), 'lingxi-account-design-'));
  const vite = await createServer({ root: join(root, 'test/fixtures'), cacheDir: join(temporary, 'vite'), configFile: false,
    optimizeDeps: { entries: ['provider-accounts-design.html'] },
    logLevel: 'error', server: { host: '127.0.0.1', port: 0, hmr: false, fs: { allow: [root, resolve(root, '../../assets/brand/provider-icons')] } }, plugins: [react()],
    resolve: { alias: { '@renderer': join(root, 'src/renderer') }, dedupe: ['react', 'react-dom'] } });
  try {
    await vite.listen();
    const url = `http://127.0.0.1:${vite.httpServer.address().port}/provider-accounts-design.html`;
    const result = await runSettingsScreenProcess(electron, [...electronTestSwitches, join(root, 'test/fixtures/provider-accounts-design-electron.mjs'), url], {
      cwd: root, env: { ...process.env, LINGXI_TEST_USER_DATA: join(temporary, 'electron') },
      scenario: 'provider-accounts-design', timeoutMs: process.env.LINGXI_DESIGN_SCREENSHOTS ? 60_000 : 20_000,
    });
    for (const key of ['initialSetup', 'multiAccount', 'directoryStatuses', 'modal', 'focus', 'oauthCancel', 'apiKeyClear', 'testingFeedback', 'reorder', 'removalConfirmation']) assert.equal(result[key], true, key);
  } finally {
    await vite.close();
    rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
