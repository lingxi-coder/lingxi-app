import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import { assertBridgeEdition } from '../scripts/package-support.mjs';
import { assertConversationDataRuntime, TEAM_BINARIES } from '../scripts/team-runtime.mjs';

async function bundle(contents, internal, electron = {}) {
  const result = await build({
    stdin: { contents, resolveDir: process.cwd() }, bundle: true, write: false,
    platform: 'node', format: 'cjs', external: ['electron'], logLevel: 'silent',
    define: { __LINGXI_INTERNAL_BUILD__: JSON.stringify(internal) },
  });
  const module = { exports: {} };
  runInNewContext(result.outputFiles[0].text, {
    module, exports: module.exports, require(name) { assert.equal(name, 'electron'); return electron; },
    // An inherited test environment and a hostile argv must never change a compiled edition.
    process: { platform: 'darwin', argv: ['--mode', 'internal'], env: { NODE_TEST_CONTEXT: 'child-v8', LINGXI_DATA_BIN: '/fake' } },
    console, setTimeout, clearTimeout, Buffer, URL,
  });
  return module.exports;
}

for (const internal of [false, true]) {
  const edition = internal ? 'internal' : 'release';
  test(edition + ' preload exposes exactly its capabilities while retaining cloud, Bots, Teams and Visualize', async () => {
    let api;
    const calls = [];
    await bundle("import './src/preload/index.ts'", internal, {
      contextBridge: { exposeInMainWorld(name, value) { assert.equal(name, 'lingxi'); api = value; } },
      ipcRenderer: { on() {}, removeListener() {}, invoke(...args) { calls.push(args); return Promise.resolve({ value: true }); }, send() {} },
    });
    for (const entry of [api.localApps, api.defaultAppProjectFolder, api.onLocalAppEdit, api.bots.reach.localApp, api.teams.dataProviders]) {
      assert.equal(Boolean(entry), internal);
    }
    assert.equal(typeof api.bots.market, 'function');
    assert.equal(typeof api.visualization.mount, 'function');
    assert.equal(typeof api.teams.localBots, 'function');
    await api.teams.datasets('owner', { action: 'conversationData', request: { action: 'list' } });
    assert.equal(calls.at(-1)[1].type, 'datasets');
    assert.equal(calls.at(-1)[1].request.action, 'conversationData');
  });

  test(edition + ' restores only allowed navigation, rejects direct provider/app requests and retains cloud writes', async () => {
    const exposed = await bundle(`
      export * from './src/main/teams/datasetAvailability.ts';
      export * from './src/renderer/bridge/sidebarMode.ts';
      export * from './src/shared/teamVisualizationRead.ts';
      export * from './src/main/applicationMenu.ts';
    `, internal);
    assert.equal(exposed.restoredSidebarMode('apps', true), internal ? 'apps' : 'home');
    assert.equal(exposed.pageForMode('apps', { page: 'chat', botChat: false }), internal ? 'apps' : 'chat');
    assert.equal(exposed.restoredSidebarMode('bots', true), 'bots');
    const menu = exposed.applicationMenuTemplate('darwin', () => {}, true);
    assert.equal(menu.some(item => item.submenu?.some(entry => entry.accelerator === 'CommandOrControl+4')), internal);
    for (const action of ['claimAppAction', 'finishAppAction', 'registerProvider', 'removeProvider', 'updateProvider',
      'openLive', 'liveHost', 'liveAnswer', 'liveStatus', 'liveClose', 'publishCapture', 'approveTask', 'create']) {
      const request = action.endsWith('AppAction') ? { action: 'teamVisualization', request: { action } }
        : { command: { action, ...(action === 'approveTask' ? { plan: { executor: 'localAppAgent' } } : {}),
          ...(action === 'create' ? { mode: 'live' } : {}) } };
      if (internal) assert.doesNotThrow(() => exposed.assertDesktopDatasetRequest(request));
      else assert.throws(() => exposed.assertDesktopDatasetRequest(request), /UNAVAILABLE/);
    }
    for (const action of ['put', 'patch', 'describe', 'query', 'create', 'openSnapshot']) {
      exposed.assertDesktopDatasetRequest({ command: { action } });
      exposed.assertDesktopDatasetRequest({ action: 'teamVisualization', request: { action: 'data', request: { action } } });
    }
    for (const action of ['botDataset', 'botDataOperation', 'botDataOffers']) {
      assert.throws(() => exposed.assertDesktopDatasetRequest({ action }), /DATA_ACCESS_REQUIRED/);
    }
    assert.equal(exposed.isVisualizationRead({ action: 'conversationData', request: { action: 'list' } }), true);
    assert.equal(exposed.isVisualizationRead({ action: 'conversationData', request: { action: 'decide' } }), false);
  });
}

test('packaging rejects an internal or pre-policy bridge in release output', { skip: process.platform === 'win32' }, t => {
  const directory = mkdtempSync(join(tmpdir(), 'lingxi-edition-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'bridge-server');
  const stage = value => writeFileSync(file, '#!/bin/sh\n[ "$1" = "--desktop-edition" ] || exit 1\necho ' + value + '\n', { mode: 0o700 });
  stage('internal'); assert.throws(() => assertBridgeEdition(file), /release/); assertBridgeEdition(file, true);
  stage('legacy'); assert.throws(() => assertBridgeEdition(file), /release/);
  stage('release'); assertBridgeEdition(file); assert.throws(() => assertBridgeEdition(file, true), /internal/);
});

test('a public Mac package must have a compatible Bot host and worker', { skip: process.platform === 'win32' }, t => {
  const directory = mkdtempSync(join(tmpdir(), 'lingxi-team-data-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const stage = (file, version) => writeFileSync(join(directory, file),
    '#!/bin/sh\n[ "$1" = "--team-dataset-capability" ] || exit 1\necho ' + version + '\n', { mode: 0o700 });
  const [host, worker] = TEAM_BINARIES;
  stage(host, 'team-dataset-v3');
  assert.throws(() => assertConversationDataRuntime(directory), /worker/);
  stage(worker, 'legacy');
  assert.throws(() => assertConversationDataRuntime(directory), /worker/);
  stage(worker, 'team-dataset-v3');
  assertConversationDataRuntime(directory);
  stage(host, 'legacy');
  assert.throws(() => assertConversationDataRuntime(directory), /host/);
});
