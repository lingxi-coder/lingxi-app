import { electronTestSwitches } from './fixtures/electron-test-environment.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import react from '@vitejs/plugin-react';
import { createServer } from 'vite';

test('OpenAI OAuth models appear first and select the subscription binding without opening settings', async () => {
  const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const temporary = mkdtempSync(join(tmpdir(), 'lingxi-account-design-'));
  const vite = await createServer({ root: join(root, 'test/fixtures'), cacheDir: join(temporary, 'vite'), configFile: false,
    logLevel: 'error', server: { host: '127.0.0.1', port: 0, hmr: false }, plugins: [react()],
    resolve: { alias: { '@renderer': join(root, 'src/renderer') }, dedupe: ['react', 'react-dom', 'firebase', 'qrcode-generator', 'livekit-client'] } });
  let child;
  try {
    await vite.listen();
    const url = `http://127.0.0.1:${vite.httpServer.address().port}/composer-draft-fixture.html?openai-oauth`;
    const env = { ...process.env, LINGXI_TEST_USER_DATA: join(temporary, 'electron') };
    delete env.ELECTRON_RUN_AS_NODE;
    child = spawn(createRequire(import.meta.url)('electron'), [...electronTestSwitches, join(root, 'test/fixtures/model-picker-openai-electron.mjs'), url],
      { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', errors = '';
    child.stderr.on('data', data => { errors += data; });
    await new Promise((resolveExit, reject) => {
      const timer = setTimeout(() => reject(new Error(`Account design fixture timed out: ${errors}`)), 45_000);
      child.stdout.on('data', data => {
        output += data;
        if (output.endsWith('}\n')) { clearTimeout(timer); resolveExit(); }
      });
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', code => { clearTimeout(timer); code === 0 ? resolveExit() : reject(new Error(`Account design fixture failed: ${errors}`)); });
    });
    const result = JSON.parse(output.trim().split('\n').at(-1));
    assert.deepEqual(result.labels, ['GPT 6.1 Sol', 'GPT 6 Astra', 'GPT 6.1 Sol', 'GPT 6 Astra']);
    for (const key of ['grouped', 'subscriptionFirst', 'selectedOAuth', 'noSettings', 'manualRecovery']) assert.equal(result[key], true, key);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill('SIGKILL');
      await exited;
    }
    await vite.close(); rmSync(temporary, { recursive: true, force: true });
  }
});
