import { execFileSync } from 'node:child_process';
import { copyFileSync, chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildCargoBinaries } from './cargo-binaries.mjs';
import { repoRoot, readJson, scanTreeForForbiddenContent, walkTree } from './package-support.mjs';

const root = join(repoRoot, 'apps', 'cli', 'channels');
const executable = process.platform === 'win32' ? 'lingxi-cli.exe' : 'lingxi-cli';
const files = [
  'main.mjs',
  'sessions.mjs',
  'bun.lock',
  'package.json',
  'mcp.mjs',
  'polling.mjs',
  'webhooks.mjs',
  'bridge.mjs',
  'sockets.mjs',
  'NOTICE.md',
  'README.md',
  'vendor/WEIXIN-LICENSE',
  'vendor/telegram/polling.mjs',
  ...['telegram', 'discord', 'imessage', 'fakechat'].flatMap((n) => [
    'vendor/' + n + '/LICENSE',
    'vendor/' + n + '/server.ts',
  ]),
];
export function prepareIm() {
  buildCargoBinaries(['build', '--locked', '--release', '-p', 'cli', '--bin', 'lingxi-cli'], {
    cwd: repoRoot, directory: resolve(repoRoot, process.env.CARGO_TARGET_DIR || 'target', 'release'),
  });
}
export function stageIm(
  resources,
  cli = resolve(repoRoot, process.env.CARGO_TARGET_DIR || 'target', 'release', executable),
) {
  const bin = join(resources, 'bin'),
    dest = join(bin, 'channels');
  scanTreeForForbiddenContent(cli);
  mkdirSync(dest, { recursive: true });
  copyFileSync(cli, join(bin, executable));
  chmodSync(join(bin, executable), 0o755);
  for (const file of files) {
    mkdirSync(resolve(dest, file, '..'), { recursive: true });
    copyFileSync(join(root, file), join(dest, file));
  }
  // Install into the pristine staging tree. Re-filtering npm's files allowlists
  // drops implicit entrypoints (retry/index.js and discord-api-types/v10).
  const bun = process.env.LINGXI_MOD_BUN_EXECUTABLE || 'bun';
  execFileSync(bun, ['install', '--frozen-lockfile', '--ignore-scripts', '--backend=copyfile'], {
    cwd: dest,
    stdio: 'inherit',
  });
  // Type declarations and source maps are build inputs, not runtime assets.
  for (const path of walkTree(join(dest, 'node_modules'))) {
    if (/\.(?:d\.[cm]?ts|map)$/.test(path)) unlinkSync(path);
  }
  scanTreeForForbiddenContent(dest);
  execFileSync(
    bun,
    [
      '--no-install',
      '--no-env-file',
      '-e',
      `
    for (const name of ['@modelcontextprotocol/sdk/client/stdio.js','@modelcontextprotocol/sdk/server/index.js',
      'zod','@slack/socket-mode','@wecom/aibot-node-sdk','@larksuiteoapi/node-sdk','dingtalk-stream','grammy','discord.js']) await import(name)
  `,
    ],
    { cwd: dest, stdio: 'inherit' },
  );
  verifyIm(resources);
}
export function verifyIm(resources, platform = process.platform) {
  const executable = platform === 'win32' ? 'lingxi-cli.exe' : 'lingxi-cli';
  const bin = join(resources, 'bin'),
    dest = join(bin, 'channels');
  const required = Object.keys(readJson(join(root, 'package.json')).dependencies).map((n) =>
    join('node_modules', n, 'package.json'),
  );
  for (const path of [join(bin, executable), ...[...files, ...required].map((f) => join(dest, f))]) {
    if (!existsSync(path)) throw Error('Missing IM runtime file ' + path);
  }
}
