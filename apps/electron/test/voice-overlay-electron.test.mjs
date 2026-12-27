import { electronTestSwitches } from './fixtures/electron-test-environment.mjs';
import assert from 'node:assert/strict';
import { runSettingsScreenProcess as runFixture } from './fixtures/settings-screen-process.mjs';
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
    // Keep the renderer scheduled to deliver visibility IPC after owner.hide().
    // The overlay still controls backgroundThrottling and actual visibility.
    const result = await runFixture(electron, [...electronTestSwitches, '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', join(temp, 'main.cjs')], {
      cwd: root, env, scenario: 'voice-overlay', timeoutMs: 50_000,
    });
    assert.equal(result.passed, true, result.error);
    t.diagnostic(JSON.stringify(result));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
