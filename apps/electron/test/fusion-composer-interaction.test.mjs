import assert from 'node:assert/strict';
import { runFusionFixture } from './fixtures/run-fusion-fixture.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import react from '@vitejs/plugin-react';
import { createServer } from 'vite';

test('Electron respects Fusion availability and protects composer drafts', { timeout: 40_000 }, async () => {
  const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const fixture = join(root, 'test/fixtures');
  const userData = mkdtempSync(join(tmpdir(), 'lingxi-fusion-composer-'));
  const server = await createServer({ root: fixture, cacheDir: join(userData, 'vite-cache'), configFile: false, logLevel: 'error', plugins: [react()], resolve: { alias: { '@renderer': join(root, 'src/renderer') }, dedupe: ['react', 'react-dom', 'firebase', 'qrcode-generator'] }, server: { host: '127.0.0.1', port: 0, hmr: false } });
  try {
    await server.listen();
    const address = server.httpServer.address();
    assert(address && typeof address !== 'string');
    const output = await runFusionFixture(join(fixture, 'fusion-composer-electron.mjs'),
      `http://127.0.0.1:${address.port}/composer-draft-fixture.html`, root, userData);
    assert.match(output, /Fusion composer interactions passed/);
  } finally {
    await server.close();
    rmSync(userData, { recursive: true, force: true });
  }
});
