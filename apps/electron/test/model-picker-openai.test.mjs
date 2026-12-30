import { electronTestSwitches } from './fixtures/electron-test-environment.mjs';
import assert from 'node:assert/strict';
import { runSettingsScreenProcess } from './fixtures/settings-screen-process.mjs';
import electronBinary from 'electron';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import react from '@vitejs/plugin-react';
import { createServer } from 'vite';

test('OpenAI models appear once and the rail expands options, swipes and reorders without opening settings', async () => {
  const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const temporary = mkdtempSync(join(tmpdir(), 'lingxi-account-design-'));
  const vite = await createServer({ root: join(root, 'test/fixtures'), cacheDir: join(temporary, 'vite'), configFile: false,
    logLevel: 'error', server: { host: '127.0.0.1', port: 0, hmr: false }, plugins: [react()],
    resolve: { alias: { '@renderer': join(root, 'src/renderer') }, dedupe: ['react', 'react-dom', 'firebase', 'qrcode-generator', 'livekit-client'] } });
  try {
    await vite.listen();
    const url = `http://127.0.0.1:${vite.httpServer.address().port}/composer-draft-fixture.html?openai-oauth`;
    const env = { ...process.env, LINGXI_TEST_USER_DATA: join(temporary, 'electron') };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = await runSettingsScreenProcess(electronBinary,
      [...electronTestSwitches, join(root, 'test/fixtures/model-picker-openai-electron.mjs'), url],
      { cwd: root, env, scenario: 'model-picker-openai', timeoutMs: 45_000 });
    assert.deepEqual(result.labels, ['GPT 6.1 Sol', 'GPT 6 Astra']);
    assert.deepEqual(result.options, ['GPT 6.1 Sol', 'GPT 6 Astra']);
    assert.deepEqual(result.teamOptions, ['GPT 6.1 Sol']);
    for (const key of ['grouped', 'merged', 'selectedOAuth', 'current', 'aligned', 'disclosure',
      'verticalWheel', 'cancelledDrag', 'pinned', 'cancelled',
      'metered', 'auto', 'crossProvider', 'noSettings', 'manualRecovery']) {
      assert.equal(result[key], true, key);
    }
  } finally {
    await vite.close(); rmSync(temporary, { recursive: true, force: true });
  }
});
