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

test('healthy accounts gain newly published Host model eligibility without a turn or a recovery timer', async () => {
  const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const temporary = mkdtempSync(join(tmpdir(), 'lingxi-account-catalog-'));
  const vite = await createServer({ root: join(root, 'test/fixtures'), cacheDir: join(temporary, 'vite'), configFile: false,
    logLevel: 'error', server: { host: '127.0.0.1', port: 0, hmr: false }, plugins: [react()],
    resolve: { alias: { '@renderer': join(root, 'src/renderer') }, dedupe: ['react', 'react-dom'] } });
  try {
    await vite.listen();
    const url = `http://127.0.0.1:${vite.httpServer.address().port}/provider-account-catalog-fixture.html`;
    const result = await runSettingsScreenProcess(electron, [...electronTestSwitches, join(root, 'test/fixtures/provider-account-catalog-electron.mjs'), url], {
      cwd: root, env: { ...process.env, LINGXI_TEST_USER_DATA: join(temporary, 'electron') },
      scenario: 'provider-account-catalog', timeoutMs: 20_000,
    });
    for (const key of ['healthy', 'noPrePublicationRead', 'pendingRowsLoading', 'newModelEligible', 'lateCommandPreservesNewModel', 'manualFinalRows', 'noTurn']) assert.equal(result[key], true, key);
    assert.ok(result.reads <= 4, 'catalog events coalesce without a metadata polling loop');
  } finally {
    await vite.close(); rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
