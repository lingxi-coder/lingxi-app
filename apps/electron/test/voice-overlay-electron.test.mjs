import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';

import { assertSandboxedPreloadBundle } from '../scripts/verify-package.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const node = (entry, out) => build({ entryPoints: [join(root, entry)], outfile: out, bundle: true, platform: 'node', format: 'cjs', external: ['electron'], logLevel: 'error' });

// The production window, preload and page; only the main window's page is a stand-in.
test('real Electron voice overlay: top of the screen, above every app, and the conversation ends with it', { timeout: 60_000 }, async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'lingxi-voice-overlay-'));
  let child, closed;
  try {
    await Promise.all([
      node('test/fixtures/voice-overlay-electron.ts', join(temp, 'main.cjs')),
      node('test/fixtures/voice-overlay-owner.ts', join(temp, 'owner.cjs')),
      node('src/preload/voiceOverlay.ts', join(temp, 'voiceOverlay.cjs')),
      build({ entryPoints: [join(root, 'src/renderer/voiceOverlay/main.ts')], outfile: join(temp, 'page.js'), bundle: true, format: 'esm', logLevel: 'error' }),
    ]);
    assertSandboxedPreloadBundle(await readFile(join(temp, 'voiceOverlay.cjs'), 'utf8'));
    const html = await readFile(join(root, 'src/renderer/voice-overlay.html'), 'utf8');
    assert.ok(html.includes('src="./voiceOverlay/main.ts"'));
    await writeFile(join(temp, 'page.html'), html.replace('./voiceOverlay/main.ts', './page.js'));
    await writeFile(join(temp, 'owner.html'), '<!doctype html><title>Owner</title>');

    if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      t.skip('Electron needs a display');
      return;
    }
    const electron = createRequire(import.meta.url)('electron');
    const env = { ...process.env, VOICE_OVERLAY_TEST_ROOT: temp };
    delete env.ELECTRON_RUN_AS_NODE;
    child = spawn(electron, [join(temp, 'main.cjs')], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    closed = new Promise(done => child.once('close', done));
    let out = '', err = '';
    child.stderr.on('data', chunk => { err += chunk; if (env.VOICE_OVERLAY_TRACE) process.stderr.write(chunk); });
    const result = await new Promise((done, reject) => {
      const timer = setTimeout(() => reject(new Error(`Electron stalled ${out.includes('READY') ? 'after' : 'before'} READY: ${err}\n${out}`)), 50_000);
      child.stdout.on('data', chunk => {
        out += chunk;
        const line = out.split('\n').find(item => item.startsWith('{') && item.endsWith('}'));
        if (line) { clearTimeout(timer); done(JSON.parse(line)); }
      });
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('close', (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`Electron exited ${code ?? signal} without a result: ${err}\n${out}`));
      });
    });
    assert.equal(result.passed, true, result.error);
    t.diagnostic(JSON.stringify(result));
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    // Descendant utility processes can inherit these descriptors and outlive Electron.
    child?.stdout?.destroy();
    child?.stderr?.destroy();
    await closed;
    await rm(temp, { recursive: true, force: true });
  }
});
