import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { buildCargoBinaries } from '../scripts/cargo-binaries.mjs';
import { fastCargoEnvironment, nativePath } from '../scripts/fast-cargo.mjs';

const scripts = join(dirname(fileURLToPath(import.meta.url)), '../scripts');

test('Cargo sees the same native tool search path through nested npm scripts', { skip: process.platform === 'win32' }, () => {
  const user = '/opt/homebrew/bin:/usr/bin:/tools/node_modules/.bin';
  const injected = tree => tree + '/apps/electron/node_modules/.bin:' + tree + '/apps/node_modules/.bin:'
    + tree + '/node_modules/.bin:/node_modules/.bin:/opt/npm/node_modules/@npmcli/run-script/lib/node-gyp-bin:';
  assert.equal(nativePath('/a', injected('/a') + user), user);
  assert.equal(nativePath('/b', injected('/b').repeat(2) + user), user);
});

test('fast signing rejects production, unisolated output and reuse before credentials are accessed', { skip: process.platform === 'win32' }, () => {
  for (const [options, extra, message] of [
    [['--channel', 'production'], {}, /development signing channel/],
    [[], {}, /requires --output-root/],
    [['--output-root', '/tmp/unused', '--reuse-existing'], {}, /cannot reuse/],
    [['--output-root', '/tmp/unused'], { LINGXI_TEAM_RUNTIME_REUSE: '1' }, /cannot reuse/],
    [['--output-root', '/tmp/unused'], { LINGXI_BRIDGE_SERVER_BIN: '/external' }, /cannot reuse/],
  ]) {
    const result = spawnSync('/bin/bash', [join(scripts, 'package-macos-flare.sh'), '--fast', ...options],
      { encoding: 'utf8', env: { PATH: process.env.PATH, ...extra } });
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  }
});

test('release wrapper refuses fast output via a symlink', { skip: process.platform === 'win32' }, t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'fast-release-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  mkdirSync(join(base, 'desktop-fast'));
  const binary = join(base, 'desktop-fast/bridge-server');
  writeFileSync(binary, '', { mode: 0o755 });
  symlinkSync(binary, join(base, 'alias'));
  const result = spawnSync('/bin/bash', [join(scripts, 'package-macos-flare.sh'), '--channel', 'production'],
    { encoding: 'utf8', env: { PATH: process.env.PATH, LINGXI_BRIDGE_SERVER_BIN: join(base, 'alias') } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /desktop-fast sidecar/);
});

test('linked checkouts share dependency storage but never workspace artifacts or release flags',
  { skip: process.platform === 'win32' }, t => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'fast-runtime-')));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const env = { ...process.env, LINGXI_DESKTOP_FAST_CACHE: join(base, 'cache'), CARGO_NET_OFFLINE: 'true' };
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'RUSTC_WORKSPACE_WRAPPER',
      'CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER', 'CARGO_ENCODED_RUSTFLAGS', 'RUSTFLAGS']) delete env[key];
    const a = join(base, 'one'), b = join(base, 'two');
    const git = (...args) => execFileSync('git', args, { cwd: base, env, stdio: 'pipe' });
    git('init', '-q', a);
    git('-C', a, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
      'commit', '-q', '--allow-empty', '-m', 'fixture');
    git('-C', a, 'worktree', 'add', '--detach', b);
    // Both files predate the first build, the case in which relying on mtimes alone fails.
    for (const root of [a, b]) {
      mkdirSync(join(root, 'apps/electron/scripts'), { recursive: true });
      copyFileSync(join(scripts, 'fast-workspace-rustc.sh'), join(root, 'apps/electron/scripts/fast-workspace-rustc.sh'));
      writeFileSync(join(root, 'Cargo.toml'), '[package]\nname="probe"\nversion="0.1.0"\nedition="2021"\n'
        + '[workspace]\nmembers=["local"]\n[dependencies]\nlocal={path="local"}\n[profile.desktop-fast]\ninherits="release"\nlto="off"\n');
      mkdirSync(join(root, 'src'));
      mkdirSync(join(root, 'local/src'), { recursive: true });
      writeFileSync(join(root, 'local/Cargo.toml'), '[package]\nname="local"\nversion="0.1.0"\nedition="2021"\n');
      writeFileSync(join(root, 'local/src/lib.rs'), 'pub const VALUE: &str = "' + (root === a ? 'A' : 'B') + '";');
      writeFileSync(join(root, 'src/main.rs'), 'fn main(){print!("{}", local::VALUE)}');
    }
    const first = fastCargoEnvironment(a, env), second = fastCargoEnvironment(b, env);
    assert.equal(first.CARGO_BUILD_BUILD_DIR, second.CARGO_BUILD_BUILD_DIR);
    assert.equal(first.RUSTFLAGS, second.RUSTFLAGS);
    assert.notEqual(first.CARGO_TARGET_DIR, second.CARGO_TARGET_DIR);
    assert.notEqual(first.RUSTC_WORKSPACE_WRAPPER, second.RUSTC_WORKSPACE_WRAPPER);
    assert.throws(() => fastCargoEnvironment(a, { ...env, RUSTC_WORKSPACE_WRAPPER: 'external' }), /fingerprints/);
    if (spawnSync('cargo', ['--version'], { env }).status === 0) {
      const args = ['build', '--offline', '--quiet', '--profile', 'desktop-fast', '--bin', 'probe'];
      for (const [cwd, build, expected] of [[a, first, 'A'], [b, second, 'B'], [a, first, 'A']]) {
        const directory = join(cwd, 'target/desktop-fast');
        buildCargoBinaries(args, { cwd, env: build, directory });
        assert.equal(execFileSync(join(directory, 'probe'), { encoding: 'utf8' }), expected);
      }
      // The old executable still exists, but this invocation produced a different path.
      const version = execFileSync('rustc', ['-vV'], { cwd: a, env, encoding: 'utf8' });
      const triple = /^host: (.+)$/mu.exec(version)[1];
      const redirected = { ...first, CARGO_BUILD_TARGET: triple };
      assert.throws(() => buildCargoBinaries(args, {
        cwd: a, env: redirected, directory: join(a, 'target/desktop-fast'),
      }), /Unexpected Cargo output for probe/);
    }
    chmodSync(first.CARGO_BUILD_BUILD_DIR, 0o755);
    assert.throws(() => fastCargoEnvironment(b, env), /private/);
  });
