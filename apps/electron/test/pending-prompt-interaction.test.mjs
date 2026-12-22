import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import electron from 'electron';
import react from '@vitejs/plugin-react';
import { createServer } from 'vite';

test('Electron protects newer drafts and retires pending prompts on withdrawal and reconnect', async () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const fixtures = join(root, 'test/fixtures');
  const temp = await mkdtemp(join(tmpdir(), 'lingxi-pending-edit-'));
  const vite = await createServer({
    root: fixtures, configFile: false, logLevel: 'error', cacheDir: join(temp, 'vite'),
    server: { host: '127.0.0.1', port: 0, hmr: false, fs: { allow: [resolve(root, '../..'), join(root, 'node_modules')] } },
    optimizeDeps: { entries: ['side-chat-fixture.html'] },
    plugins: [react()],
    resolve: { dedupe: ['react', 'react-dom', 'livekit-client'], alias: {
      'qrcode-generator': join(root, 'node_modules/qrcode-generator'), '@renderer': join(root, 'src/renderer'),
    } },
  });
  try {
    await vite.listen();
    const url = `http://127.0.0.1:${vite.httpServer.address().port}/side-chat-fixture.html`;
    await promisify(execFile)(electron, [join(fixtures, 'pending-prompt-electron.mjs'), url], {
      cwd: root, timeout: 60_000, env: { ...process.env, LINGXI_TEST_USER_DATA: join(temp, 'user-data') },
    });
  } finally {
    await vite.close();
    await rm(temp, { recursive: true, force: true });
  }
});
