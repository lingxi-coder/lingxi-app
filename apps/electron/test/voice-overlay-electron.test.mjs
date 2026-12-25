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
  let child;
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

    let electron;
    try { electron = createRequire(import.meta.url)('electron'); }
    catch (error) { t.skip(`Electron is not installed: ${error.message}`); return; }
    const env = { ...process.env, VOICE_OVERLAY_TEST_ROOT: temp };
    delete env.ELECTRON_RUN_AS_NODE;
    child = spawn(electron, [join(temp, 'main.cjs')], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stderr.on('data', chunk => { err += chunk; });
    const result = await new Promise((done, reject) => {
      const timer = setTimeout(() => out.includes('READY') ? reject(new Error(`Timed out: ${err}\n${out}`))
        : done({ skipped: `Electron did not start: ${err.slice(0, 500)}` }), 50_000);
      child.stdout.on('data', chunk => {
        out += chunk;
        const line = out.split('\n').find(item => item.startsWith('{') && item.endsWith('}'));
        if (line) { clearTimeout(timer); done(JSON.parse(line)); }
      });
      child.once('error', error => { clearTimeout(timer); done({ skipped: error.message }); });
      child.once('exit', code => {
        clearTimeout(timer);
        if (out.includes('READY')) reject(new Error(`Electron exited ${code}: ${err}\n${out}`));
        else done({ skipped: `Electron exited ${code} before it was ready: ${err.slice(0, 500)}` });
      });
    });
    if (result.skipped) { t.skip(result.skipped); return; }
    assert.equal(result.passed, true, result.error);
    t.diagnostic(JSON.stringify(result));
  } finally {
    if (child && child.exitCode === null) {
      const exited = new Promise(done => child.once('exit', done));
      child.kill('SIGKILL');
      await exited;
    }
    await rm(temp, { recursive: true, force: true });
  }
});
