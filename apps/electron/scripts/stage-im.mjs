import { execFileSync } from 'node:child_process';
import { copyFileSync, chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { TEAM_BINARIES } from './team-runtime.mjs';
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
  'bot-hooks.mjs',
  'vendor/BOTGO-LICENSE',
  'bridge.mjs',
  'sockets.mjs',
  'NOTICE.md',
  'README.md',
  'vendor/WEIXIN-LICENSE',
  'vendor/delivery.mjs',
  'vendor/telegram/polling.mjs',
  'vendor/imessage/queries.ts',
  ...['telegram', 'discord', 'imessage', 'fakechat'].flatMap((n) => [
    'vendor/' + n + '/LICENSE',
    'vendor/' + n + '/server.ts',
  ]),
];
export function prepareIm({ includeBridge = false, includeTeam = false } = {}) {
  const args = ['build', '--locked', '--release', '-p', 'cli', '--bin', 'lingxi-cli'];
  if (includeBridge) args.push('-p', 'bridge-server', '--bin', 'bridge-server');
  if (includeTeam) args.push(...TEAM_BINARIES.flatMap(name => ['--bin', name]));
  buildCargoBinaries(args, {
    cwd: repoRoot, directory: resolve(repoRoot, process.env.CARGO_TARGET_DIR || 'target', 'release'),
  });
}

// The pinned Lark SDK ships two complete bundles. Only omit the unused one
// when this exact Bun resolves both kinds of import to the other bundle.
function unusedLarkBundle(bun, cwd) {
  const pkg = '@larksuiteoapi/node-sdk';
  const root = join(cwd, 'node_modules', pkg);
  if (readJson(join(root, 'package.json')).version !== '1.78.0') return;
  const entry = execFileSync(bun, ['--no-install', '--no-env-file', '-e', `
    import { createRequire } from 'node:module'
    import { fileURLToPath } from 'node:url'
    const name = '@larksuiteoapi/node-sdk'
    const entry = fileURLToPath(import.meta.resolve(name))
    if (entry === createRequire(import.meta.url).resolve(name)) console.log(entry)
  `], { cwd, encoding: 'utf8' }).trim();
  if (entry === join(root, 'lib/index.js')) return join(root, 'es/index.js');
}

export function isImBuildInput(name) {
  return /\.(?:d\.[cm]?ts|map)$/.test(name) ||
    /^zod\/src\/.*\/tests\/.*\.ts$/.test(name) ||
    /^@modelcontextprotocol\/sdk\/dist\/(cjs|esm)\/examples\/.*\.js$/.test(name) ||
    /^undici\/docs\/.*\.md$/.test(name);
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
  const modules = join(dest, 'node_modules');
  const unused = unusedLarkBundle(bun, dest);
  for (const path of walkTree(modules)) {
    if (path === unused || isImBuildInput(relative(modules, path).split(sep).join('/'))) unlinkSync(path);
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
      'zod','jose','@slack/socket-mode','@wecom/aibot-node-sdk','@larksuiteoapi/node-sdk','dingtalk-stream','grammy','discord.js']) await import(name)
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
