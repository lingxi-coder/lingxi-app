import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCargoBinaries } from './cargo-binaries.mjs';
import { FAST_PROFILE, fastCargoEnvironment } from './fast-cargo.mjs';
import { assertArm64Executable, sha256File } from './package-support.mjs';

const productRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
export const TEAM_BINARIES = ['harness-team-host', 'harness-team-worker'];

// TeamDataset is an optional wire capability for mixed installations. A new
// macOS release must actually contain it in both halves of the private protocol.
export function assertConversationDataRuntime(directory) {
  for (const name of TEAM_BINARIES) {
    let capability;
    try {
      capability = execFileSync(join(directory, name), ['--team-dataset-capability'], {
        encoding: 'utf8', timeout: 10_000, maxBuffer: 1024, stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: '/usr/bin:/bin', LANG: 'C' },
      }).trim();
    } catch {
      throw new Error(name + ' cannot report TeamDataset support. Verify the Harness pin and rebuild both binaries.');
    }
    if (capability !== 'team-dataset-v3') throw new Error(name + ' is missing TeamDataset v3');
  }
}
const output = () => resolve(productRoot, process.env.CARGO_TARGET_DIR || 'target');
export const runtimeDirectory = fast => fast ? join(productRoot, 'target', FAST_PROFILE) : join(output(), 'release');
const provenancePath = fast => join(fast ? runtimeDirectory(true) : output(), 'team-runtime-provenance.json');
function pinnedRevision() {
  const manifest = readFileSync(join(productRoot, 'Cargo.toml'), 'utf8');
  const entry = /^harness-runtime\s*=\s*\{([^\n]+)\}/mu.exec(manifest)?.[1];
  const revision = /rev\s*=\s*"([a-f0-9]{40})"/u.exec(entry ?? '')?.[1];
  if (!revision || !entry.includes('https://github.com/lingxi-coder/harness-runtime.git')) throw new Error('Missing immutable Harness pin');
  return revision;
}
function buildInputs() {
  const files = ['Cargo.toml', 'Cargo.lock', 'apps/bridge-server/Cargo.toml', 'apps/bridge-server/src/bin/team_host.rs', 'apps/bridge-server/src/bin/team_worker.rs'];
  const input = createHash('sha256');
  for (const file of files) input.update(file).update('\0').update(readFileSync(join(productRoot, file))).update('\0');
  return input.digest('hex');
}
export function resolvePackagedTeamBinaries({ fast = false } = {}) {
  const provenance = JSON.parse(readFileSync(provenancePath(fast), 'utf8'));
  const expectedProfile = fast ? FAST_PROFILE : 'release';
  if (provenance.version !== 2 || (provenance.profile ?? 'release') !== expectedProfile
    || (provenance.combinedCli && process.env.LINGXI_CREDENTIAL_BROKER_CHANNEL !== 'development')
    || provenance.inputs !== buildInputs() || provenance.revision !== pinnedRevision()
    || (provenance.development && process.env.LINGXI_TEAM_RUNTIME_VALIDATION !== '1')) throw new Error('Team binary provenance does not match the product Harness pin');
  // Reusing Team also skips the implicit bridge build. An explicit override
  // is verified separately by the packager and need not exist in this target.
  if (process.env.LINGXI_TEAM_RUNTIME_REUSE === '1' && !process.env.LINGXI_BRIDGE_SERVER_BIN) {
    const bridge = join(runtimeDirectory(fast), 'bridge-server');
    if (!existsSync(bridge) || provenance.sha256['bridge-server'] !== sha256File(bridge)) {
      throw new Error('Bridge binary changed or missing from the pinned Team build');
    }
  }
  const binaries = TEAM_BINARIES.map(name => join(runtimeDirectory(fast), name));
  for (const [index, binary] of binaries.entries()) if (!existsSync(binary) || provenance.sha256[TEAM_BINARIES[index]] !== sha256File(binary)) throw new Error('Team binary changed after its pinned build');
  return binaries;
}
export function buildTeamRuntime({ includeCli = false, fast = false, internal = fast } = {}) {
  if (fast && (process.env.LINGXI_BRIDGE_SERVER_BIN || process.env.LINGXI_TEAM_RUNTIME_REUSE === '1'
    || process.env.LINGXI_TEAM_RUNTIME_VALIDATION === '1')) {
    throw new Error('Fast builds require a fresh Cargo check of all pinned runtime targets');
  }
  const source = JSON.parse(execFileSync(process.env.PYTHON || 'python3', [join(productRoot, 'scripts/lib/runtime_source.py'), '--json'], {
    cwd: productRoot, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
  }));
  if (source.revision !== pinnedRevision() || (source.development && process.env.LINGXI_TEAM_RUNTIME_VALIDATION !== '1')) throw new Error('Team runtime requires the authoritative pinned Harness source');
  if (process.env.LINGXI_TEAM_RUNTIME_REUSE === '1') return resolvePackagedTeamBinaries();
  // The product bridge and both private executables resolve the same immutable
  // Git SDK and share one target directory, feature graph and portable flags.
  const binaries = process.env.LINGXI_BRIDGE_SERVER_BIN ? TEAM_BINARIES : ['bridge-server', ...TEAM_BINARIES];
  // Build the IM CLI in the same Cargo graph so shared Harness crates are
  // optimized once. Keep the standalone Team build unchanged on other platforms.
  const profile = fast ? ['--profile', FAST_PROFILE] : ['--release'];
  const args = ['build', '--locked', ...profile, '-p', 'bridge-server', ...binaries.flatMap(name => ['--bin', name])];
  if (internal) args.push('--features', 'bridge-server/internal-desktop');
  if (includeCli || fast) args.push('-p', 'cli', '--bin', 'lingxi-cli');
  buildCargoBinaries(args, {
    cwd: productRoot, directory: runtimeDirectory(fast),
    env: fast ? fastCargoEnvironment(productRoot) : { ...process.env, CARGO_TARGET_DIR: output() },
  });
  // rust-objcopy can warn and still return Cargo success after a short write.
  // Never publish provenance for a truncated executable.
  if (fast && process.platform === 'darwin') {
    for (const name of [...binaries, 'lingxi-cli']) assertArm64Executable(join(runtimeDirectory(true), name), name);
  }
  writeFileSync(provenancePath(fast), JSON.stringify({
    version: 2, ...(fast ? { profile: FAST_PROFILE } : {}),
    ...(includeCli && !fast ? { combinedCli: true } : {}),
    inputs: buildInputs(), revision: source.revision, development: source.development,
    sha256: Object.fromEntries(binaries.map(name => [name, sha256File(join(runtimeDirectory(fast), name))])) }, null, 2));
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const fast = process.argv.includes('--fast');
  buildTeamRuntime({ fast });
  if (fast && process.argv.includes('--dev')) {
    execFileSync('npm', ['run', 'dev'], {
      cwd: join(productRoot, 'apps/electron'), stdio: 'inherit',
      env: { ...process.env, LINGXI_BRIDGE_SERVER_BIN: join(runtimeDirectory(true), 'bridge-server') },
    });
  }
}
