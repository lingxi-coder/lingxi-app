// Stage a new, unsigned simulator-only app with the product bundle,
// packaged production dependencies, isolated entry and an in-process UI probe.
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { writeFileSync, cpSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import {
  copyProductionDependencies,
  copyElectronApp,
  createAsarArchive,
  packageRoot,
  renameElectronExecutable,
  rewriteInfoPlist,
  APP_NAME,
} from '../../../electron/scripts/package-support.mjs';
import assert from 'node:assert/strict';
const root = fileURLToPath(new URL('.', import.meta.url));
const require = createRequire(join(packageRoot, 'package.json'));
const { buildSync } = require('esbuild');
const output = resolve(process.argv[2]);
assert.ok(!existsSync(output));
mkdirSync(output);
const stage = join(output, 'stage');
const target = join(output, 'LingXi Room Test.app');
copyElectronApp(join(packageRoot, 'node_modules/electron/dist/Electron.app'), target);
const resources = join(target, 'Contents/Resources');
rmSync(join(resources, 'default_app.asar'), { force: true });
mkdirSync(stage);
const metadata = require('./package.json');
renameElectronExecutable(target);
rewriteInfoPlist(join(target, 'Contents/Info.plist'), metadata.version, 'invalid.lingxi.room.simulator');
assert.ok(existsSync(join(packageRoot, 'out/main/index.js')));
cpSync(join(packageRoot, 'out'), join(stage, 'out'), { recursive: true });
copyProductionDependencies(metadata.dependencies, packageRoot, join(stage, 'node_modules'));
writeFileSync(
  join(stage, 'package.json'),
  JSON.stringify({ name: 'lingxi-room-simulator', version: metadata.version, main: 'room.cjs', type: 'module' }),
);
writeFileSync(
  join(stage, 'room.cjs'),
  "import('./entry.mjs').catch(e=>{console.error(String(e.stack));require('electron').app.exit(1)});",
);
const shared = {
  absWorkingDir: packageRoot,
  bundle: true,
  nodePaths: [join(packageRoot, 'node_modules')],
  logLevel: 'warning',
  define: { 'process.env.NODE_ENV': '"production"' },
};
buildSync({
  ...shared,
  entryPoints: [join(root, 'main.ts')],
  outfile: join(stage, 'entry.mjs'),
  external: ['electron', ...Object.keys(metadata.dependencies)],
  platform: 'node',
  format: 'esm',
  target: 'node24',
});
buildSync({
  ...shared,
  entryPoints: [join(root, '../browser/room.jsx')],
  outfile: join(stage, 'room.js'),
  platform: 'browser',
  format: 'esm',
  jsx: 'automatic',
  tsconfig: 'tsconfig.web.json',
});
cpSync(join(packageRoot, '../../packages/teams/direct-voice-worklet.js'), join(stage, 'direct-voice-worklet.js'));
const head = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self';connect-src 'none';style-src 'self' 'unsafe-inline';script-src 'self';media-src 'self' blob:;object-src 'none';base-uri 'none'">`;
writeFileSync(
  join(stage, 'room.html'),
  head +
    '<link rel="stylesheet" href="./room.css"><div id="root"></div><script type="module" src="./room.js"></script>',
);
writeFileSync(join(stage, 'host.html'), head + '<h1>Planner</h1><p>Isolated team call</p>');
execFileSync('xcrun', [
  'clang++',
  '-std=c++17',
  '-fobjc-arc',
  '-framework',
  'Cocoa',
  '-bundle',
  '-undefined',
  'dynamic_lookup',
  '-I' + join(process.execPath, '../../include/node'),
  join(root, 'sheet.mm'),
  '-o',
  join(resources, 'room-sheet.node'),
]);
await createAsarArchive(stage, join(resources, 'app.asar'));
rmSync(stage, { recursive: true, force: true });
console.log(join(target, 'Contents/MacOS', APP_NAME));
