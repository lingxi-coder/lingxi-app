import fusionEnabled from '../../../config/fusion-enabled.json' with { type: 'json' };
import assert from 'node:assert/strict';
import { runFusionFixture } from './fixtures/run-fusion-fixture.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

import react from '@vitejs/plugin-react';
import { createServer } from 'vite';

const electronRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const fixtureRoot = join(electronRoot, 'test', 'fixtures');
const electronDriver = join(fixtureRoot, 'fusion-scroll-electron.mjs');

test('Fusion settings honor availability before mounting the strategy editor', async () => {
  const viteCacheDir = mkdtempSync(join(tmpdir(), 'lingxi-fusion-scroll-vite-'));
  const temporaryUserData = mkdtempSync(join(tmpdir(), 'lingxi-fusion-scroll-electron-'));
  const vite = await createServer({
    root: fixtureRoot,
    cacheDir: viteCacheDir,
    configFile: false,
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false },
    plugins: [react()],
    resolve: {
      alias: { '@renderer': resolve(electronRoot, 'src/renderer') },
      dedupe: ['react', 'react-dom', 'firebase', 'qrcode-generator'],
    },
  });

  try {
    await vite.listen();
    const address = vite.httpServer?.address();
    assert.ok(address && typeof address === 'object' && address.port);
    const fixtureUrl = `http://127.0.0.1:${address.port}/fusion-scroll-fixture.html`;
    const result = JSON.parse(await runFusionFixture(electronDriver, fixtureUrl, electronRoot, temporaryUserData));
    if (!fusionEnabled) {
      assert.deepEqual(result, { hidden: true, commands: [] });
      return;
    }
    assert.equal(result.options, 73);
    assert.ok(result.height <= 280 && result.height > 100);
    assert.equal(result.overflow, 'auto');
    assert.equal(result.scrollable, true);
    assert.match(result.clicked, /Model 71/);
    assert.match(result.keyboard, /Model 71/);
    for (const key of ['searchName', 'searchId', 'searchProvider', 'empty']) assert.equal(result[key], true, key);
    assert.equal(result.escapeClosed, true);
    assert.equal(result.focusReturned, true);
    const placement = result.upwardPlacement;
    assert.ok(placement.spaceBelow < placement.menuHeight, 'the analyst menu cannot fit below its trigger');
    assert.ok(placement.menuHeight > 100, 'upward placement must keep a usable model list');
    assert.ok(placement.menuTop >= 12, 'the upward menu stays inside the viewport');
    assert.ok(placement.menuBottom <= placement.triggerTop, 'the analyst menu opens above its trigger');
    assert.equal(result.excludedLabel, true);
    assert.equal(result.excludedEditable, true);
    assert.equal(result.closeGuard, true);
    assert.equal(result.navigationGuard, true);
    assert.equal(result.created.config.panelModels.length, 2);
    assert.equal(result.created.config.analystModel.model, 'model-69');
    assert.equal(result.scopeImmutable, true);
    assert.equal(result.renamed.id, result.created.id, 'renaming preserves strategy identity');
    assert.deepEqual(result.defaultSet, { scope: 'user', id: result.created.id });
    assert.equal(result.copyNewScope, true);
    assert.notEqual(result.copied.id, result.created.id);
    assert.equal(result.crossScopeNames, 2);
    assert.equal(result.scopeFilter, true);
    assert.equal(result.narrowOverflow, false);
    assert.equal(result.narrowEditorOverflow, false);
    assert.equal(result.scopeLabelsVisible, true);
    assert.equal(result.namedRepairNoReplacement, true);
    assert.equal(result.namedRepairPreservedScope, true);
    assert.equal(result.conflictKeepsDraft, true);
    assert.equal(result.deletedDefault, true);
    assert.equal(result.oldScopeWriteSettled, true);
    assert.equal(result.staleProjectWriteBlocked, true);
    assert.equal(result.oldScopeWriteCanExit, true);
    assert.equal(result.sessionRemountsEditor, true);
    assert.equal(result.closeCount, 0);


  } finally {
    await vite.close();
    rmSync(viteCacheDir, { recursive: true, force: true });
    rmSync(temporaryUserData, { recursive: true, force: true });
  }
});
