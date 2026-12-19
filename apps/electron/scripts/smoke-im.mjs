// Run from apps/electron with its dev dependencies and Bun installed.
import { buildSync } from 'esbuild';
import electron from 'electron';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { packageRoot } from './package-support.mjs';
import { stageIm } from './stage-im.mjs';

const temp = mkdtempSync(join(tmpdir(), 'lingxi-im-smoke-'));
try {
  stageIm(join(temp, 'resources'), join(packageRoot, '../cli/channels/mock-cli.sh'));
  buildSync({
    absWorkingDir: packageRoot,
    entryPoints: ['src/main/imChannels.ts'],
    platform: 'node',
    format: 'cjs',
    bundle: true,
    outfile: join(temp, 'host.cjs'),
  });
  buildSync({
    stdin: {
      contents: `
    import {createRoot} from 'react-dom/client'
    import {ImConnections} from './src/renderer/components/settings/pages/ImConnections'
    import {Theme} from './src/renderer/theme/ThemeContext'
    import {tokens} from './src/renderer/theme/tokens'
    createRoot(document.getElementById('root')).render(<Theme.Provider value={tokens(false)}><ImConnections/></Theme.Provider>)
  `,
      resolveDir: packageRoot,
      loader: 'tsx',
    },
    jsx: 'automatic',
    bundle: true,
    platform: 'browser',
    outfile: join(temp, 'ui.js'),
  });
  writeFileSync(
    join(temp, 'test.html'),
    '<meta charset=utf-8><div id="root"></div><script src="./ui.js"></script>',
  );
  writeFileSync(
    join(temp, 'preload.cjs'),
    `
    const {contextBridge,ipcRenderer}=require('electron')
    contextBridge.exposeInMainWorld('lingxi',{imChannels:cmd=>ipcRenderer.invoke('lingxi:im:command',cmd)})
  `,
  );
  copyFileSync(join(packageRoot, 'scripts/im-window.cjs'), join(temp, 'im-window.cjs'));
  execFileSync(electron, [join(temp, 'im-window.cjs')], {
    stdio: 'inherit',
    timeout: 60000,
    env: { ...process.env, IM_TEST_BUN: process.env.LINGXI_MOD_BUN_EXECUTABLE || 'bun' },
  });
} finally {
  rmSync(temp, { recursive: true, force: true });
}
