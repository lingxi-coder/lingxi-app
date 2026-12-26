import { electronTestSwitches } from './fixtures/electron-test-environment.mjs';
import assert from 'node:assert/strict';
import { runSettingsScreenProcess } from './fixtures/settings-screen-process.mjs';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import electronBinary from 'electron';
import { createServer } from 'vite';

const electronRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixtureRoot = join(electronRoot, 'test', 'fixtures');

async function runFixture() {
  const temporary = mkdtempSync(join(tmpdir(), 'lingxi-ask-user-question-'));
  let vite;
  try {
    vite = await createServer({
      root: fixtureRoot,
      cacheDir: join(temporary, 'vite'),
      configFile: false,
      logLevel: 'error',
      server: { host: '127.0.0.1', port: 0, hmr: false },
      plugins: [react()],
      optimizeDeps: { entries: ['ask-user-question-fixture.html'] },
      resolve: { alias: { '@renderer': join(electronRoot, 'src', 'renderer') }, dedupe: ['react', 'react-dom', 'qrcode-generator'] },
    });
    await vite.listen();
    const address = vite.httpServer?.address();
    assert.ok(address && typeof address === 'object' && address.port);
    const url = `http://127.0.0.1:${address.port}/ask-user-question-fixture.html?pending`;
    const userData = join(temporary, 'electron');
    mkdirSync(userData);
    const result = await runSettingsScreenProcess(electronBinary,
      [...electronTestSwitches, join(fixtureRoot, 'ask-user-question-electron.mjs'), url], {
        cwd: electronRoot, scenario: 'question-dictation', timeoutMs: 45_000,
        env: { ...process.env, ELECTRON_ENABLE_LOGGING: '0', ELECTRON_IS_DEV: '0', LINGXI_TEST_USER_DATA: userData },
      });
    assert.deepEqual(result, { leases: 2, quotaBlocked: true, accountSwitched: true });
  } finally {
    await vite?.close();
    rmSync(temporary, { recursive: true, force: true });
  }
}

test('question dictation requires explicit Send and discards stale transcripts', runFixture);
