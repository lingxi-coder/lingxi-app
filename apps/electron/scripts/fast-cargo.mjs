import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';

export const FAST_PROFILE = 'desktop-fast';

// npm prepends a .bin entry for each ancestor plus node-gyp-bin on every
// nested run. Native build scripts track PATH, even for an identical toolchain.
export function nativePath(root, path) {
  const injected = new Set();
  for (let dir = join(root, 'apps/electron'); ; dir = dirname(dir)) {
    injected.add(join(dir, 'node_modules/.bin'));
    if (dir === dirname(dir)) break;
  }
  return path.split(delimiter).filter(entry => !injected.has(entry)
    && !entry.endsWith('/@npmcli/run-script/lib/node-gyp-bin')).join(delimiter);
}

// Only Cargo intermediates are shared. Keep Cargo's own locking and fingerprints,
// and never use this directory as a source of ready-to-sign executables.
export function fastCargoEnvironment(root, env = process.env) {
  if (env.CARGO_ENCODED_RUSTFLAGS || env.RUSTC_WORKSPACE_WRAPPER || env.CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER) {
    throw new Error('Fast builds require control of workspace remapping and Cargo fingerprints');
  }
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    { cwd: root, encoding: 'utf8' }).trim();
  const id = createHash('sha256').update(realpathSync(common)).digest('hex').slice(0, 24);
  const home = homedir();
  const base = resolve(env.LINGXI_DESKTOP_FAST_CACHE || join(home, 'Library', 'Caches', 'LingXi', 'desktop-fast'));
  const cache = join(base, id);
  mkdirSync(cache, { recursive: true, mode: 0o700 });
  const stat = lstatSync(cache);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw new Error('Expected a private, user-owned Desktop build cache');
  }
  // Absolute worktree paths in global RUSTFLAGS invalidate every dependency.
  // Remap the checkout only for workspace crates in the per-tree wrapper.
  const maps = [[home, '/dev-home'], [env.CARGO_HOME || join(home, '.cargo'), '/cargo-home'],
    [env.RUSTUP_HOME || join(home, '.rustup'), '/rustup'], [cache, '/cargo-build']];
  if (maps.some(([path]) => /\s/u.test(path))) throw new Error('Use a cache path without whitespace');
  const flags = (existing, prefix) => [existing, ...maps.map(([from, to]) => prefix + from + '=' + to)].filter(Boolean).join(' ');
  return {
    ...env,
    ...(env.npm_lifecycle_event && env.PATH ? { PATH: nativePath(root, env.PATH) } : {}),
    CARGO_TARGET_DIR: join(root, 'target'),
    CARGO_BUILD_BUILD_DIR: cache,
    RUSTC_WORKSPACE_WRAPPER: join(root, 'apps/electron/scripts/fast-workspace-rustc.sh'),
    RUSTFLAGS: flags(env.RUSTFLAGS, '--remap-path-prefix='),
    CFLAGS: flags(env.CFLAGS, '-ffile-prefix-map='),
    CXXFLAGS: flags(env.CXXFLAGS, '-ffile-prefix-map='),
  };
}
