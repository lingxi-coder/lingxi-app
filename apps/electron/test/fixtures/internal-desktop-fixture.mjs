import { electronTestSwitches } from './electron-test-environment.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import electronBinary from 'electron';
import { createServer } from 'vite';
import { freePort } from './local-app-source-host.mjs';
import { runSettingsScreenProcess } from './settings-screen-process.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const fixtures = join(root, 'test/fixtures');

// These interactions include Apps and Datasets. Match the development renderer
// without making an unpackaged window or an environment variable a feature gate.
export async function runInternalDesktopFixture(scenario, { args = [], fixtureEnv = {}, timeoutMs } = {}) {
  const temp = await mkdtemp(join(tmpdir(), `lingxi-${scenario}-`));
  const entry = `${scenario}-fixture.html`;
  let vite;
  try {
    vite = await createServer({
      root: fixtures, cacheDir: join(temp, 'vite'), configFile: false, logLevel: 'error',
      define: { __LINGXI_INTERNAL_BUILD__: 'true' },
      optimizeDeps: { entries: [entry] },
      // Vite embeds the configured port in its WebSocket fallback even
      // with HMR disabled. A renderer reload must reconnect to this fixture.
      server: { host: '127.0.0.1', port: await freePort(), strictPort: true, hmr: false,
        fs: { allow: [join(root, '../..')] } }, plugins: [react()],
      resolve: { alias: { '@renderer': join(root, 'src/renderer') }, dedupe: ['react', 'react-dom', 'qrcode-generator'] },
    });
    await vite.listen();
    const address = vite.httpServer?.address();
    assert.ok(address && typeof address === 'object' && address.port);
    const env = { ...process.env, ...fixtureEnv, ELECTRON_ENABLE_LOGGING: '0', ELECTRON_IS_DEV: '0',
      LINGXI_TEST_USER_DATA: join(temp, 'profile') };
    delete env.ELECTRON_RUN_AS_NODE;
    const url = `http://127.0.0.1:${address.port}/${entry}`;
    return await runSettingsScreenProcess(electronBinary, [...electronTestSwitches, join(fixtures, `${scenario}-electron.mjs`), ...args, url], {
      cwd: root, env, scenario, timeoutMs,
    });
  } finally {
    await vite?.close();
    await rm(temp, { recursive: true, force: true });
  }
}
