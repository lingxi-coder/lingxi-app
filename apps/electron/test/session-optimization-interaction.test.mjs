import { electronTestSwitches } from './fixtures/electron-test-environment.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import react from '@vitejs/plugin-react';
import { createServer } from 'vite';

const electronRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const fixtureRoot = join(electronRoot, 'test', 'fixtures');

test('real renderer keeps streaming catalogs stable and windows the complete session picker', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'lingxi-session-optimization-vite-'));
  const userData = mkdtempSync(join(tmpdir(), 'lingxi-session-optimization-electron-'));
  const vite = await createServer({ root: fixtureRoot, cacheDir, configFile: false, logLevel: 'error',
    optimizeDeps: { entries: ['session-optimization-fixture.html'] },
    server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false }, plugins: [react()],
    resolve: { alias: { '@renderer': resolve(electronRoot, 'src/renderer') }, dedupe: ['react', 'react-dom'] } });
  let child;
  try {
    await vite.listen();
    const address = vite.httpServer?.address();
    assert.ok(address && typeof address === 'object' && address.port);
    const output = [], errors = [];
    child = spawn(process.execPath, [resolve(electronRoot, 'node_modules/electron/cli.js'),
      ...electronTestSwitches, join(fixtureRoot, 'session-optimization-electron.mjs'), `http://127.0.0.1:${address.port}/session-optimization-fixture.html`], {
      cwd: electronRoot, env: { ...process.env, ELECTRON_ENABLE_LOGGING: '0', ELECTRON_IS_DEV: '0', LINGXI_TEST_USER_DATA: userData },
      stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', chunk => output.push(String(chunk))); child.stderr.on('data', chunk => errors.push(String(chunk)));
    const result = await new Promise((resolveResult, rejectResult) => {
      const timeout = setTimeout(() => { child.kill('SIGTERM'); rejectResult(new Error(`Session optimization fixture timed out\n${errors.join('')}`)); }, 60000);
      child.once('error', error => { clearTimeout(timeout); rejectResult(error); });
      child.once('exit', (code, signal) => {
        clearTimeout(timeout);
        const line = output.join('').trim().split('\n').at(-1);
        if (code !== 0 || !line) { rejectResult(new Error(`Session optimization fixture exited ${code ?? signal}\n${errors.join('')}`)); return; }
        try { resolveResult(JSON.parse(line)); } catch (error) { rejectResult(new Error(`Invalid fixture output: ${line}`, { cause: error })); }
      });
    });
    assert.deepEqual(result.stages, ['empty', 'pending', 'authoritative']);
    assert.equal(result.streamedUpdates, 90); assert.equal(result.fullResults, 5002); assert.ok(result.maximumMounted <= 15);
    for (const check of ['activeDescendant', 'manualScroll', 'keyboard', 'narrowZoom', 'exactSource', 'overlappingNavigation', 'progressiveResume']) assert.equal(result[check], true, check);
    process.stdout.write(`Session optimization evidence: ${JSON.stringify(result)}\n`);
  } finally {
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise(resolveExit => { const timeout = setTimeout(resolveExit, 2000); child.once('exit', () => { clearTimeout(timeout); resolveExit(); }); });
    }
    await vite.close(); rmSync(cacheDir, { recursive: true, force: true }); rmSync(userData, { recursive: true, force: true });
  }
});
