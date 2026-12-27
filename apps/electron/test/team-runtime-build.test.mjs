import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const runtimeInputs = ['Cargo.toml', 'Cargo.lock', 'apps/bridge-server/Cargo.toml', 'apps/bridge-server/src/bin/team_host.rs',
  'apps/bridge-server/src/bin/team_worker.rs', 'apps/electron/scripts/team-runtime.mjs', 'apps/electron/scripts/fast-cargo.mjs',
  'apps/electron/scripts/cargo-binaries.mjs', 'apps/electron/scripts/package-support.mjs', 'apps/electron/scripts/stage-im.mjs'];

function isolateBuildEnvironment(context, fixture) {
  const previous = process.env;
  context.after(() => { process.env = previous; });
  process.env = { ...previous, CARGO_TARGET_DIR: join(fixture, 'isolated-target') };
  delete process.env.LINGXI_BRIDGE_SERVER_BIN;
  delete process.env.LINGXI_TEAM_RUNTIME_VALIDATION;
  delete process.env.LINGXI_TEAM_RUNTIME_REUSE;
  delete process.env.LINGXI_CREDENTIAL_BROKER_CHANNEL;
  return process.env.CARGO_TARGET_DIR;
}

function cargoArtifacts(args, directory) {
  assert.equal(args.at(-1), '--message-format=json-render-diagnostics');
  return args.flatMap((arg, i) => {
    if (arg !== '--bin') return [];
    const name = args[i + 1];
    const executable = join(directory, name);
    writeFileSync(executable, `synthetic ${name}`);
    return [JSON.stringify({ reason: 'compiler-artifact', target: { name, kind: ['bin'] }, executable })];
  }).join('\n');
}

test('product builds share one locked graph and reject stale Team binary provenance', async context => {
  const product = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
  const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'team-runtime-build-')));
  context.after(() => rmSync(fixture, { recursive: true, force: true }));
  for (const file of runtimeInputs) {
    mkdirSync(dirname(join(fixture, file)), { recursive: true });
    copyFileSync(join(product, file), join(fixture, file));
  }
  symlinkSync(join(product, 'apps/electron/node_modules'), join(fixture, 'apps/electron/node_modules'), 'junction');
  const revision = /harness-runtime\s*=\s*\{[^\n]*rev\s*=\s*"([a-f0-9]{40})"/u.exec(readFileSync(join(fixture, 'Cargo.toml'), 'utf8'))[1];
  const output = isolateBuildEnvironment(context, fixture);
  let source = { revision, development: false };
  const builds = [];
  context.mock.method(childProcess, 'execFileSync', (file, args, options) => {
    assert.equal(options.cwd, fixture);
    if (file !== 'cargo') return JSON.stringify(source);
    builds.push({ args: args.slice(0, -1), target: options.env.CARGO_TARGET_DIR });
    mkdirSync(join(output, 'release'), { recursive: true });
    return cargoArtifacts(args, join(output, 'release'));
  });
  syncBuiltinESMExports();
  context.after(() => { context.mock.restoreAll(); syncBuiltinESMExports(); });
  const runtime = await import(pathToFileURL(join(fixture, 'apps/electron/scripts/team-runtime.mjs')).href);
  const { prepareIm } = await import(pathToFileURL(join(fixture, 'apps/electron/scripts/stage-im.mjs')).href);
  prepareIm({ includeBridge: true });
  prepareIm();
  const cli = ['build', '--locked', '--release', '-p', 'cli', '--bin', 'lingxi-cli'];
  assert.deepEqual(builds.splice(0), [
    { args: [...cli, '-p', 'bridge-server', '--bin', 'bridge-server'], target: output },
    { args: cli, target: output },
  ]);
  runtime.buildTeamRuntime();
  assert.deepEqual(builds, [{ args: ['build', '--locked', '--release', '-p', 'bridge-server', '--bin', 'bridge-server', '--bin', 'harness-team-host', '--bin', 'harness-team-worker'], target: output }]);
  assert.equal(runtime.resolvePackagedTeamBinaries().length, 2);
  runtime.buildTeamRuntime({ includeCli: true });
  assert.deepEqual(builds.slice(1), [{ args: [...builds[0].args, '-p', 'cli', '--bin', 'lingxi-cli'], target: output }]);
  process.env.LINGXI_CREDENTIAL_BROKER_CHANNEL = 'production';
  assert.throws(runtime.resolvePackagedTeamBinaries, /provenance/u);
  process.env.LINGXI_CREDENTIAL_BROKER_CHANNEL = 'development';
  assert.equal(runtime.resolvePackagedTeamBinaries().length, 2);
  process.env.LINGXI_BRIDGE_SERVER_BIN = '/explicit/bridge-server';
  runtime.buildTeamRuntime({ includeCli: true });
  assert.deepEqual(builds[2].args, ['build', '--locked', '--release', '-p', 'bridge-server',
    '--bin', 'harness-team-host', '--bin', 'harness-team-worker', '-p', 'cli', '--bin', 'lingxi-cli']);
  delete process.env.LINGXI_BRIDGE_SERVER_BIN;
  writeFileSync(join(output, 'release/harness-team-host'), 'tampered');
  assert.throws(runtime.resolvePackagedTeamBinaries, /changed/u);
  runtime.buildTeamRuntime();
  const manifest = join(fixture, 'Cargo.toml'), original = readFileSync(manifest);
  writeFileSync(manifest, `${original}\n# graph changed\n`);
  assert.throws(runtime.resolvePackagedTeamBinaries, /provenance/u);
  writeFileSync(manifest, original);
  assert.equal(runtime.resolvePackagedTeamBinaries().length, 2);
  source = { revision: '0'.repeat(40), development: false };
  assert.throws(runtime.buildTeamRuntime, /authoritative/u);
  source = { revision, development: true };
  assert.throws(runtime.buildTeamRuntime, /authoritative/u);
  process.env.LINGXI_TEAM_RUNTIME_VALIDATION = '1';
  runtime.buildTeamRuntime();
  delete process.env.LINGXI_TEAM_RUNTIME_VALIDATION;
  assert.throws(runtime.resolvePackagedTeamBinaries, /provenance/u);
});

test('explicit Team runtime reuse validates exact artifacts and never falls back to Cargo', async context => {
  const product = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
  const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'team-runtime-reuse-')));
  context.after(() => rmSync(fixture, { recursive: true, force: true }));
  for (const file of runtimeInputs) {
    mkdirSync(dirname(join(fixture, file)), { recursive: true });
    copyFileSync(join(product, file), join(fixture, file));
  }
  symlinkSync(join(product, 'apps/electron/node_modules'), join(fixture, 'apps/electron/node_modules'), 'junction');
  const revision = /harness-runtime\s*=\s*\{[^\n]*rev\s*=\s*"([a-f0-9]{40})"/u.exec(readFileSync(join(fixture, 'Cargo.toml'), 'utf8'))[1];
  const output = isolateBuildEnvironment(context, fixture);
  let source = { revision, development: false };
  let builds = 0;
  context.mock.method(childProcess, 'execFileSync', (file, args, options) => {
    assert.equal(options.cwd, fixture);
    if (file !== 'cargo') return JSON.stringify(source);
    assert.notEqual(process.env.LINGXI_TEAM_RUNTIME_REUSE, '1', 'reuse must never invoke Cargo, including on validation failure');
    builds++;
    mkdirSync(join(output, 'release'), { recursive: true });
    return cargoArtifacts(args, join(output, 'release'));
  });
  syncBuiltinESMExports();
  context.after(() => { context.mock.restoreAll(); syncBuiltinESMExports(); });
  const runtime = await import(pathToFileURL(join(fixture, 'apps/electron/scripts/team-runtime.mjs')).href);
  runtime.buildTeamRuntime();
  assert.equal(builds, 1);
  process.env.LINGXI_TEAM_RUNTIME_REUSE = '1';
  assert.deepEqual(runtime.buildTeamRuntime(), runtime.resolvePackagedTeamBinaries());
  const provenanceFile = join(output, 'team-runtime-provenance.json');
  const provenance = readFileSync(provenanceFile);
  for (const change of [{ version: 1 }, { inputs: 'stale' }, { revision: '0'.repeat(40) }, { development: true }]) {
    writeFileSync(provenanceFile, JSON.stringify({ ...JSON.parse(provenance), ...change }));
    assert.throws(runtime.buildTeamRuntime, /provenance/u);
  }
  writeFileSync(provenanceFile, provenance);
  const input = join(fixture, 'apps/bridge-server/src/bin/team_worker.rs'), originalInput = readFileSync(input);
  writeFileSync(input, `${originalInput}\n// source changed\n`);
  assert.throws(runtime.buildTeamRuntime, /provenance/u);
  writeFileSync(input, originalInput);
  for (const name of ['bridge-server', ...runtime.TEAM_BINARIES]) {
    const binary = join(output, 'release', name), original = readFileSync(binary);
    writeFileSync(binary, 'tampered');
    assert.throws(runtime.buildTeamRuntime, /changed/u);
    rmSync(binary);
    assert.throws(runtime.buildTeamRuntime, /changed/u);
    writeFileSync(binary, original);
  }
  rmSync(provenanceFile);
  assert.throws(runtime.buildTeamRuntime, /ENOENT/u);
  writeFileSync(provenanceFile, provenance);
  source = { revision: '0'.repeat(40), development: false };
  assert.throws(runtime.buildTeamRuntime, /authoritative/u);
  source = { revision, development: true };
  assert.throws(runtime.buildTeamRuntime, /authoritative/u);
  process.env.LINGXI_TEAM_RUNTIME_VALIDATION = '1';
  writeFileSync(provenanceFile, JSON.stringify({ ...JSON.parse(provenance), development: true }));
  assert.deepEqual(runtime.buildTeamRuntime(), runtime.resolvePackagedTeamBinaries());
  assert.equal(builds, 1);
});
