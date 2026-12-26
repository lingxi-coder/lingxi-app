import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const git = (cwd, ...args) => childProcess.execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

test('the data host is built from the pinned Core commit and a changed binary or source is rejected', async context => {
  const product = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
  const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'data-host-build-')));
  context.after(() => rmSync(fixture, { recursive: true, force: true }));
  // A Core checkout whose working tree differs from the pinned commit: only the commit may be built.
  const core = join(fixture, 'lingxi-data');
  mkdirSync(join(core, 'src'), { recursive: true });
  writeFileSync(join(core, 'Cargo.toml'), '[package]\nname = "lingxi-data"\n');
  writeFileSync(join(core, 'Cargo.lock'), '# lock\n');
  writeFileSync(join(core, 'src/main.rs'), 'fn main() {}\n');
  git(core, 'init', '-q');
  git(core, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'add', '.');
  git(core, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'pin');
  const revision = git(core, 'rev-parse', 'HEAD');
  writeFileSync(join(core, 'src/main.rs'), 'fn main() { /* dirty */ }\n');
  // The product tree the script resolves its root from: product/apps/electron/scripts/data-host.mjs.
  const root = join(fixture, 'product');
  mkdirSync(join(root, 'apps/electron/scripts'), { recursive: true });
  mkdirSync(join(root, 'apps/firebase/deploy'), { recursive: true });
  copyFileSync(join(product, 'apps/electron/scripts/data-host.mjs'), join(root, 'apps/electron/scripts/data-host.mjs'));
  writeFileSync(join(root, 'apps/firebase/deploy/core-revision.txt'), `${revision}\n`);
  const variables = ['CARGO_TARGET_DIR', 'LINGXI_DATA_CHECKOUT', 'LINGXI_DATA_HOST_REUSE'];
  const previous = Object.fromEntries(variables.map(name => [name, process.env[name]]));
  context.after(() => { for (const name of variables) { if (previous[name] === undefined) delete process.env[name]; else process.env[name] = previous[name]; } });
  const output = join(fixture, 'target');
  process.env.CARGO_TARGET_DIR = output;
  process.env.LINGXI_DATA_CHECKOUT = core;
  delete process.env.LINGXI_DATA_HOST_REUSE;
  const real = childProcess.execFileSync;
  const builds = [];
  let archives = 0, toolchain = "local-1";
  context.mock.method(childProcess, 'execFileSync', (file, args, options) => {
    if (file === 'rustc' || (file === 'cargo' && args[0] === '-V')) return toolchain;
    if (file === 'git' && args.includes('archive')) archives++;
    if (file !== 'cargo') return real(file, args, options);
    builds.push({ args, cwd: options.cwd, target: options.env.CARGO_TARGET_DIR, rustflags: options.env.RUSTFLAGS });
    mkdirSync(join(output, 'release'), { recursive: true });
    writeFileSync(join(output, 'release/lingxi-data'), 'synthetic lingxi-data');
  });
  syncBuiltinESMExports();
  context.after(() => { context.mock.restoreAll(); syncBuiltinESMExports(); });
  const host = await import(pathToFileURL(join(root, 'apps/electron/scripts/data-host.mjs')).href);

  assert.equal(host.buildDataHost(), join(output, 'release/lingxi-data'));
  assert.equal(builds.length, 1);
  assert.deepEqual(builds[0].args, ['build', '--locked', '--release', '--bin', 'lingxi-data']);
  assert.equal(builds[0].cwd, join(output, 'data-host-source'));
  assert.equal(builds[0].target, output);
  assert.match(builds[0].rustflags, /--remap-path-prefix=.*data-host-source=\./u);
  assert.equal(host.resolvePackagedDataHost(), join(output, 'release/lingxi-data'));
  // Reuse validates the existing build and never invokes Cargo.
  process.env.LINGXI_DATA_HOST_REUSE = '1';
  assert.equal(host.buildDataHost(), join(output, 'release/lingxi-data'));
  assert.equal(builds.length, 1);
  delete process.env.LINGXI_DATA_HOST_REUSE;

  // The dirty working tree never reached the build directory.
  const { readFileSync } = await import('node:fs');
  assert.equal(readFileSync(join(output, 'data-host-source/src/main.rs'), 'utf8'), 'fn main() {}\n');
  // Core builds as its own workspace even though the target directory lies inside the product's.
  assert.equal(readFileSync(join(output, 'data-host-source/Cargo.toml'), 'utf8'), '[package]\nname = "lingxi-data"\n\n[workspace]\n');

  // A modified binary, then modified sources, are rejected.
  writeFileSync(join(output, 'release/lingxi-data'), 'tampered');
  assert.throws(host.resolvePackagedDataHost, /changed/u);
  host.buildDataHost();
  writeFileSync(join(output, 'data-host-source/src/main.rs'), 'fn main() { evil() }\n');
  assert.throws(host.resolvePackagedDataHost, /provenance/u);
  host.buildDataHost();
  assert.equal(host.resolvePackagedDataHost(), join(output, 'release/lingxi-data'));

  host.buildDataHost({ fast: true });
  const cold = archives, cargo = builds.length;
  host.buildDataHost({ fast: true });
  assert.equal(archives, cold, 'verified fast builds keep sources');
  assert.equal(builds.length, cargo + 1, 'Cargo still validates the build');
  toolchain = 'local-2';
  host.buildDataHost({ fast: true });
  assert.equal(archives, cold + 1);
  writeFileSync(join(output, 'data-host-source/src/main.rs'), 'changed');
  host.buildDataHost({ fast: true });
  assert.equal(archives, cold + 2);
  writeFileSync(join(output, 'release/lingxi-data'), 'changed');
  host.buildDataHost({ fast: true });
  assert.equal(archives, cold + 3);
  host.buildDataHost();
  assert.equal(archives, cold + 4, 'release always extracts clean sources');

  // A pin that the checkout does not hold is refused before anything is built.
  writeFileSync(join(root, 'apps/firebase/deploy/core-revision.txt'), `${'0'.repeat(40)}\n`);
  const count = builds.length;
  assert.throws(host.buildDataHost, /does not hold the pinned revision/u);
  assert.equal(builds.length, count);
  assert.throws(host.resolvePackagedDataHost, /provenance/u);
});
