import { electronTestSwitches } from './fixtures/electron-test-environment.mjs';
import assert from 'node:assert/strict';
import { runSettingsScreenProcess } from './fixtures/settings-screen-process.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { build } from 'esbuild';
import electron from 'electron';
import react from '@vitejs/plugin-react';
import { createServer } from 'vite';

const electronRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const fixtureRoot = join(electronRoot, 'test', 'fixtures');

async function runVisualizationFixture(teamReport = false) {
  const temporary = mkdtempSync(join(tmpdir(), 'lingxi-visualization-ui-'));
  const guestPreload = join(temporary, 'visualization-preload.cjs');
  await build({ entryPoints: [join(electronRoot, 'src/preload/visualization.ts')], outfile: guestPreload, bundle: true, platform: 'node', format: 'cjs', external: ['electron'] });
  const vite = await createServer({
    root: fixtureRoot, cacheDir: join(temporary, 'vite'), configFile: false, logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false,
      fs: { allow: [resolve(electronRoot, '../..'), temporary] } },
    plugins: [react()],
    resolve: { alias: { '@renderer': resolve(electronRoot, 'src/renderer') }, dedupe: ['react', 'react-dom', 'qrcode-generator'] },
  });
  try {
    await vite.listen();
    const address = vite.httpServer?.address();
    assert.ok(address && typeof address === 'object' && address.port);
    const fixtureUrl = `http://127.0.0.1:${address.port}/visualization-ui-fixture.html`;
    const env = { ...process.env, ELECTRON_ENABLE_LOGGING: '0', ELECTRON_IS_DEV: '0',
      LINGXI_TEST_USER_DATA: join(temporary, 'profile'), LINGXI_VISUALIZATION_GUEST_PRELOAD: guestPreload };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = await runSettingsScreenProcess(electron, [
      ...electronTestSwitches,
      '--disable-gpu', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
      join(fixtureRoot, 'visualization-ui-electron.mjs'), ...(teamReport ? ['--team-report'] : []), fixtureUrl,
    ], { cwd: electronRoot, env, scenario: teamReport ? 'team-report' : 'visualization-ui', timeoutMs: 150_000 });
    assert.equal(result.passed, true);
    return result;
  } finally {
    await vite.close();
    rmSync(temporary, { recursive: true, force: true });
  }
}

test('visualization panels preserve a real guest through expansion, keyboard dismissal and theme changes', async () => {
  assert.equal((await runVisualizationFixture()).preservedGuest, true);
});

test('Team report writes require confirmation and read-only viewers cannot write', async () => {
  assert.equal((await runVisualizationFixture(true)).teamConfirmation, true);
});
