import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { createServer, searchForWorkspaceRoot } from 'vite';
import { electronTestSwitches } from '../fixtures/electron-test-environment.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const fixtures = join(root, 'test', 'fixtures');
const electronCli = join(root, 'node_modules/electron/cli.js');
// Resolve shared packages/teams imports from the app, as in electron.vite.config.ts.
export const rendererDedupe = ['react', 'react-dom', 'firebase', 'qrcode-generator', 'livekit-client'];

// Each driver emits one JSON result on the last line of stdout. Drivers with
// their own quit handshake use settings-screen-process.mjs instead.
function readResult(child, name, timeoutMs) {
  const output = [];
  const errors = [];
  child.stdout.on('data', chunk => output.push(String(chunk)));
  child.stderr.on('data', chunk => errors.push(String(chunk)));
  return new Promise((resolveResult, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Electron ${name} fixture timed out\n${errors.join('')}`));
    }, timeoutMs);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      const line = output.join('').trim().split('\n').at(-1);
      if (code !== 0 || !line) {
        reject(new Error(`Electron ${name} fixture exited ${code ?? signal}\n${errors.join('')}`));
        return;
      }
      try { resolveResult(JSON.parse(line)); }
      catch (cause) { reject(new Error(`Invalid Electron ${name} fixture output: ${line}`, { cause })); }
    });
  });
}

export async function runRendererFixture(name, {
  driver = `${name}-electron.mjs`,
  timeoutMs = 20_000,
  optimizeEntry = false,
  dedupe = [],
  executable,
  runProcess,
  switches = [],
  args = [],
} = {}) {
  const page = `${name}-fixture.html`;
  const cacheDir = mkdtempSync(join(tmpdir(), `lingxi-${name}-vite-`));
  const userData = mkdtempSync(join(tmpdir(), `lingxi-${name}-electron-`));
  let vite;
  let child;
  try {
    vite = await createServer({
      root: fixtures,
      cacheDir,
      configFile: false,
      logLevel: 'error',
      server: {
        host: '127.0.0.1', port: 0, strictPort: false, hmr: false,
        fs: { allow: [
          searchForWorkspaceRoot(fixtures),
          resolve(root, '../../assets/brand/provider-icons'),
          resolve(root, '../../resources/extension-artwork/drawable-nodpi'),
        ] },
      },
      plugins: [react()],
      ...(optimizeEntry ? { optimizeDeps: { entries: [page] } } : {}),
      resolve: {
        alias: { '@renderer': resolve(root, 'src/renderer') },
        dedupe: [...new Set([...rendererDedupe, ...dedupe])],
      },
    });
    await vite.listen();
    const address = vite.httpServer?.address();
    assert.ok(address && typeof address === 'object' && address.port, 'Vite fixture server did not bind a port');
    const url = `http://127.0.0.1:${address.port}/${page}`;
    const launch = [...electronTestSwitches, ...switches, join(fixtures, driver), url, ...args];
    if (!executable) launch.unshift(electronCli);
    const env = { ...process.env, ELECTRON_ENABLE_LOGGING: '0', ELECTRON_IS_DEV: '0', LINGXI_TEST_USER_DATA: userData };
    const binary = executable ?? process.execPath;
    if (runProcess) {
      if (executable) delete env.ELECTRON_RUN_AS_NODE;
      return await runProcess(binary, launch, { cwd: root, env, scenario: name, timeoutMs });
    }
    child = spawn(binary, launch, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    return await readResult(child, name, timeoutMs);
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      await new Promise(resolveExit => {
        const forceKill = setTimeout(() => child.kill('SIGKILL'), 3_000);
        child.once('exit', () => { clearTimeout(forceKill); resolveExit(); });
        child.kill('SIGTERM');
      });
    }
    await vite?.close();
    for (const dir of [cacheDir, userData]) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
}
