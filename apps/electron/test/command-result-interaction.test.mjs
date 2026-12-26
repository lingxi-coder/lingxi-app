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
const electronDriver = join(fixtureRoot, 'command-result-electron.mjs');

test('command result popover anchors above the composer without blocking input or outside actions', async () => {
  const viteCacheDir = mkdtempSync(join(tmpdir(), 'lingxi-command-result-vite-'));
  const temporaryUserData = mkdtempSync(join(tmpdir(), 'lingxi-command-result-electron-'));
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
  let child;

  try {
    await vite.listen();
    const address = vite.httpServer?.address();
    assert.ok(address && typeof address === 'object' && address.port);
    const fixtureUrl = `http://127.0.0.1:${address.port}/command-result-fixture.html`;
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
        rejectResult(new Error(`Electron command result fixture timed out\n${errors.join('')}`));
      }, 20_000);
      child.once('error', (error) => { clearTimeout(timeout); rejectResult(error); });
      child.once('exit', (code, signal) => {
        clearTimeout(timeout);
        const line = output.join('').trim().split('\n').at(-1);
        if (code !== 0 || !line) {
          rejectResult(new Error(`Electron command result fixture exited ${code ?? signal}\n${errors.join('')}`));
          return;
        }
        try { resolveResult(JSON.parse(line)); }
        catch (error) { rejectResult(new Error(`Invalid Electron command result fixture output: ${line}`, { cause: error })); }
      });
    });

    assert.deepEqual(Object.keys(result.sessions).sort(), ['api_key', 'oauth']);
    for (const [kind, session] of Object.entries(result.sessions)) {
      assert.equal(session.selected, 'Usage');
      assert.match(session.usage, /Input tokens[\s\S]+1,500/);
      assert.match(session.usage, /Output tokens[\s\S]+120/);
      assert.equal(session.queried, kind === 'oauth' ? 'only-this-account' : null);
      assert.equal(session.usage.includes('Weekly limit'), kind === 'oauth');
      assert.equal(session.weekRequests, kind === 'oauth' ? 2 : 0);
      if (kind === 'oauth') {
        assert.match(session.usage, /42% used/);
        assert.match(session.expired, /Awaiting updated limit/);
        assert.match(session.reconnect, /Reconnect required/);
      }
      assert.match(session.context, /65%/);
      assert.equal(session.contextRequestsBeforeTab, 0);
      assert.equal(session.contextRequests, kind === 'oauth' ? 1 : 0);
      assert.deepEqual(session.contextRevision, kind === 'oauth' ? {
        sessionId: '3e2a5b80-2281-43f1-8209-01c40d348611',
        model: 'example-model', profile: 'example', contentRevision: 'fixture-v2',
      } : null);
      assert.match(session.info, /Session report/);
      assert.match(session.info, /API backend[\s\S]*Responses/);
      assert.match(session.info, /Turns[\s\S]*5/);
      assert.match(session.info, /3e2a5b80-2281-43f1-8209-01c40d348611/);
      assert.equal(session.focus, 'prompt');
      assert.equal(session.overflow, false);
    }
    for (const viewport of [result.desktop, result.narrow]) {
      assert.equal(viewport.open, true);
      assert.equal(viewport.overflow, false);
      assert.equal(viewport.truncated, false);
      assert.equal(viewport.focus, 'open');
      assert.equal(viewport.nonModal, true);
      assert.equal(viewport.anchored, true);
      assert.equal(viewport.inputAvailable, true);
      assert.match(viewport.text, /947 lines added/);
      assert.match(viewport.text, /284 lines removed/);
      assert.match(viewport.text, /2.7m cache read/);
      assert.match(viewport.text, /A future metric without a colon/);
      assert.match(viewport.text, /very-long-provider-model-name-over-32-characters/);
    }
    assert.deepEqual(result.dismissed, { closed: true, focus: 'prompt' });
    assert.equal(result.buttonClosed, true);
    assert.deepEqual(result.outside, { closed: true, focus: 'outside', acted: true });
  } finally {
    if (child && child.exitCode === null) child.kill('SIGTERM');
    await vite.close();
    rmSync(viteCacheDir, { recursive: true, force: true });
    rmSync(temporaryUserData, { recursive: true, force: true });
  }
});
