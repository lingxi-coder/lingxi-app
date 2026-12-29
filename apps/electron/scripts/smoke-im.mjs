// Run from apps/electron with its dev dependencies and Bun installed.
import { buildSync } from 'esbuild';
import electron from 'electron';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { packageRoot } from './package-support.mjs';
import { stageIm } from './stage-im.mjs';
import { runSettingsScreenProcess } from '../test/fixtures/settings-screen-process.mjs';

const temp = mkdtempSync(join(tmpdir(), 'lingxi-im-smoke-'));
try {
  stageIm(join(temp, 'resources'), join(packageRoot, '../cli/channels/mock-cli.sh'));
  buildSync({
    absWorkingDir: packageRoot,
    entryPoints: ['scripts/im-window.cjs'],
    external: ['electron'],
    platform: 'node',
    format: 'cjs',
    bundle: true,
    outfile: join(temp, 'im-window.cjs'),
  });
  buildSync({
    stdin: {
      contents: `
    import {createRoot} from 'react-dom/client'
    import './src/renderer/components/settings/SettingsScreen.css'
    import {ImConnections} from './src/renderer/components/settings/pages/ImConnections'
    import {Theme} from './src/renderer/theme/ThemeContext'
    import {tokens} from './src/renderer/theme/tokens'
    localStorage.setItem('lingxi.desktop.language', 'en')
    Object.defineProperty(document, 'hidden', {configurable:true, value:true})
    createRoot(document.getElementById('root')).render(<Theme.Provider value={tokens(false)}><ImConnections/></Theme.Provider>)
  `,
      resolveDir: packageRoot,
      loader: 'tsx',
    },
    jsx: 'automatic',
    format: 'esm',
    bundle: true,
    platform: 'browser',
    outfile: join(temp, 'ui.js'),
  });
  writeFileSync(
    join(temp, 'test.html'),
    '<meta charset=utf-8><link rel="stylesheet" href="./ui.css"><div id="root"></div><script type="module" src="./ui.js"></script>',
  );
  writeFileSync(
    join(temp, 'preload.cjs'),
    `
    const {contextBridge,ipcRenderer}=require('electron')
    contextBridge.exposeInMainWorld('lingxi',{imChannels:cmd=>ipcRenderer.invoke('lingxi:im:command',cmd)})
  `,
  );
  const result = await runSettingsScreenProcess(electron, [join(temp, 'im-window.cjs')], {
    cwd: packageRoot,
    scenario: 'Connect / Fakechat',
    env: { ...process.env, IM_TEST_BUN: process.env.LINGXI_MOD_BUN_EXECUTABLE || 'bun' },
  });
  assert.deepEqual(result, { channelCount: 20, replyIds: ['1', '3'] });
  console.log('pass: 20 channels, save start reply pause resume reset stop remove');
} finally {
  rmSync(temp, { recursive: true, force: true });
}
