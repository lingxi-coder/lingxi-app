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
const electronBinary = resolve(electronRoot, 'node_modules/electron/cli.js');
const electronDriver = join(fixtureRoot, 'sidebar-progress-electron.mjs');

test('sidebar running progress stays right aligned and vertically centered', async () => {
  const viteCacheDir = mkdtempSync(join(tmpdir(), 'lingxi-sidebar-progress-vite-'));
  const temporaryUserData = mkdtempSync(join(tmpdir(), 'lingxi-sidebar-progress-electron-'));
  const vite = await createServer({
    root: fixtureRoot,
    cacheDir: viteCacheDir,
    configFile: false,
    logLevel: 'error',
    optimizeDeps: { entries: ['sidebar-progress-fixture.html'] },
    server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false },
    plugins: [react()],
    resolve: {
      alias: { '@renderer': resolve(electronRoot, 'src/renderer') },
      dedupe: ['react', 'react-dom'],
    },
  });
  let child;

  try {
    await vite.listen();
    const address = vite.httpServer?.address();
    assert.ok(address && typeof address === 'object' && address.port);
    const fixtureUrl = `http://127.0.0.1:${address.port}/sidebar-progress-fixture.html`;
    const output = [];
    const errors = [];
    child = spawn(process.execPath, [electronBinary, ...electronTestSwitches, electronDriver, fixtureUrl], {
      cwd: electronRoot,
      env: {
        ...process.env,
        ELECTRON_ENABLE_LOGGING: '0',
        ELECTRON_IS_DEV: '0',
        LINGXI_TEST_USER_DATA: temporaryUserData,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (chunk) => output.push(String(chunk)));
    child.stderr.on('data', (chunk) => errors.push(String(chunk)));

    const result = await new Promise((resolveResult, rejectResult) => {
      const timeout = setTimeout(() => {
        child.kill('SIGTERM');
        rejectResult(new Error(`Electron sidebar progress fixture timed out\n${errors.join('')}`));
      }, 20_000);
      child.once('error', (error) => { clearTimeout(timeout); rejectResult(error); });
      child.once('exit', (code, signal) => {
        clearTimeout(timeout);
        const line = output.join('').trim().split('\n').at(-1);
        if (code !== 0 || !line) {
          rejectResult(new Error(`Electron sidebar progress fixture exited ${code ?? signal}\n${errors.join('')}`));
          return;
        }
        try { resolveResult(JSON.parse(line)); }
        catch (error) { rejectResult(new Error(`Invalid Electron sidebar progress fixture output: ${line}`, { cause: error })); }
      });
    });

    assert.equal(result.bars.length, 4);
    for (const bar of result.bars) {
      // 12px at `right: 10px`, not the 16px at `right: 8px` this ring shipped
      // with: "Reduce sidebar activity indicator visual weight" shrank it in
      // the stylesheet alone, and these numbers were left behind. The
      // alignment assertions below are the ones that describe the contract.
      assert.ok(Math.abs(bar.rightGap - 10) < 1, JSON.stringify(bar));
      assert.ok(Math.abs(bar.centerOffset) < 1, JSON.stringify(bar));
      assert.equal(bar.width, 12);
      assert.equal(bar.height, 12);
      assert.notEqual(bar.animation, 'none');
    }
    assert.equal(result.pendingCount, 1);
    assert.equal(result.errorCount, 1);
    assert.equal(result.searchFilters, true);
    assert.equal(result.collapsed, true);
    assert.equal(result.reducedMotion, true);
    assert.equal(result.opening, true);
    assert.equal(result.settled, true);
  } finally {
    if (child && child.exitCode === null) child.kill('SIGTERM');
    await vite.close();
    rmSync(viteCacheDir, { recursive: true, force: true });
    rmSync(temporaryUserData, { recursive: true, force: true });
  }
});
