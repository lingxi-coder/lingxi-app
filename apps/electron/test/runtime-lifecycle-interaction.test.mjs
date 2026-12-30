import { electronTestSwitches } from './fixtures/electron-test-environment.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

import react from '@vitejs/plugin-react';
import electronBinary from 'electron';
import { createServer } from 'vite';

const electronRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const fixtureRoot = join(electronRoot, 'test', 'fixtures');
const electronDriver = join(fixtureRoot, 'runtime-lifecycle-electron.mjs');

test('runtime disposal and metadata callbacks retain their current session owner', async () => {
  const viteCacheDir = mkdtempSync(join(tmpdir(), 'lingxi-runtime-lifecycle-vite-'));
  const temporaryUserData = mkdtempSync(join(tmpdir(), 'lingxi-runtime-lifecycle-electron-'));
  const vite = await createServer({
    root: fixtureRoot,
    cacheDir: viteCacheDir,
    configFile: false,
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false },
    plugins: [react()],
    resolve: {
      alias: { '@renderer': resolve(electronRoot, 'src/renderer') },
      // Match the public renderer when shared Teams modules sit outside this Vite root.
      dedupe: ['react', 'react-dom', 'firebase', 'qrcode-generator', 'livekit-client'],
    },
  });
  let child;

  try {
    await vite.listen();
    const address = vite.httpServer?.address();
    assert.ok(address && typeof address === 'object' && address.port);
    const fixtureUrl = `http://127.0.0.1:${address.port}/runtime-lifecycle-fixture.html`;
    const output = [];
    const errors = [];
    child = spawn(electronBinary, [...electronTestSwitches, electronDriver, fixtureUrl], {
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
        rejectResult(new Error(`Electron runtime lifecycle fixture timed out\nstdout: ${output.join('')}\nstderr: ${errors.join('')}`));
      }, 45_000);
      child.once('error', (error) => { clearTimeout(timeout); rejectResult(error); });
      child.once('exit', (code, signal) => {
        clearTimeout(timeout);
        const line = output.join('').trim().split('\n').at(-1);
        if (code !== 0 || !line) {
          rejectResult(new Error(`Electron runtime lifecycle fixture exited ${code ?? signal}\n${errors.join('')}`));
          return;
        }
        try { resolveResult(JSON.parse(line)); }
        catch (error) { rejectResult(new Error(`Invalid Electron runtime lifecycle fixture output: ${line}`, { cause: error })); }
      });
    });

    for (const key of ['initializationPreserved', 'disposedOwnerCleared', 'staleBootstrapIgnored', 'staleMetadataIgnored', 'backgroundOwnerPreserved', 'currentErrorsVisible', 'navigationErrorsOwned', 'replacementGapSkipped', 'replacementReattached', 'failedSpaceSwitchRetry', 'scheduledSpaceRefreshed', 'audioOwnerPreserved', 'admittedFlowDuringNavigation']) assert.equal(result[key], true, key);

  } finally {
    if (child && child.exitCode === null) child.kill('SIGTERM');
    await vite.close();
    rmSync(viteCacheDir, { recursive: true, force: true });
    rmSync(temporaryUserData, { recursive: true, force: true });
  }
});
