import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The `lingxi-data` program that Desktop runs as the host of the signed-in account's data providers. It is built in release
 * mode from exactly the Core commit in `apps/firebase/deploy/core-revision.txt` (the commit the cloud Data service ships), out of
 * a `git archive` of that commit, never out of a working tree. `resolvePackagedDataHost()` is what packaging trusts.
 */
const productRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
export const DATA_HOST_BINARY = 'lingxi-data';
const SOURCES = ['Cargo.toml', 'Cargo.lock', 'src'];
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const output = () => resolve(productRoot, process.env.CARGO_TARGET_DIR || 'target');
const provenancePath = () => join(output(), 'data-host-provenance.json');
const sourceDirectory = () => join(output(), 'data-host-source');
const binaryPath = () => join(output(), 'release', DATA_HOST_BINARY);

export function pinnedCoreRevision() {
  const revision = readFileSync(join(productRoot, 'apps/firebase/deploy/core-revision.txt'), 'utf8').trim();
  if (!/^[a-f0-9]{40}$/u.test(revision)) throw new Error('Missing immutable Core revision');
  return revision;
}

function files(root, directory = root) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error('Unexpected link in pinned Data host sources');
    return entry.isDirectory() ? files(root, path) : [relative(root, path)];
  }).sort();
}

/** The digest of every archived input file, name and bytes, in a fixed order. */
function inputsDigest(source) {
  const digest = createHash('sha256');
  for (const file of files(source)) digest.update(file).update('\0').update(readFileSync(join(source, file))).update('\0');
  return digest.digest('hex');
}

export function resolvePackagedDataHost() {
  const provenance = JSON.parse(readFileSync(provenancePath(), 'utf8'));
  if (provenance.version !== 1 || provenance.revision !== pinnedCoreRevision() || !existsSync(sourceDirectory())
    || provenance.inputs !== inputsDigest(sourceDirectory())) throw new Error('Data host provenance does not match the pinned Core revision');
  const binary = binaryPath();
  if (!existsSync(binary) || provenance.sha256 !== hash(binary)) throw new Error('Data host binary changed after its pinned build');
  return binary;
}

// Only the isolated development build can keep its verified staging tree.
function fastBuildKey() {
  const flags = ['CARGO_BUILD_TARGET', 'RUSTUP_TOOLCHAIN', 'SDKROOT', 'DEVELOPER_DIR', 'MACOSX_DEPLOYMENT_TARGET',
    'RUSTFLAGS', 'CARGO_ENCODED_RUSTFLAGS', 'CC', 'CXX', 'CFLAGS', 'CXXFLAGS'];
  const key = [process.platform, process.arch, SOURCES, hash(fileURLToPath(import.meta.url)),
    execFileSync('rustc', ['-vV'], { encoding: 'utf8' }), execFileSync('cargo', ['-V'], { encoding: 'utf8' }),
    ...flags.map(name => process.env[name])];
  return createHash('sha256').update(JSON.stringify(key)).digest('hex');
}

function canKeepSources(buildKey) {
  try {
    if (!lstatSync(sourceDirectory()).isDirectory() || !lstatSync(binaryPath()).isFile()) return false;
    if (JSON.parse(readFileSync(provenancePath(), 'utf8')).buildKey !== buildKey) return false;
    resolvePackagedDataHost();
    return true;
  } catch {
    return false;
  }
}

export function buildDataHost({ fast = false } = {}) {
  if (process.env.LINGXI_DATA_HOST_REUSE === '1') return resolvePackagedDataHost();
  const revision = pinnedCoreRevision();
  const checkout = resolve(productRoot, process.env.LINGXI_DATA_CHECKOUT || '../lingxi-data');
  try { execFileSync('git', ['-C', checkout, 'cat-file', '-e', `${revision}^{commit}`], { stdio: 'pipe' }); }
  catch { throw new Error(`The Core checkout ${checkout} does not hold the pinned revision ${revision}`); }
  const source = sourceDirectory();
  const target = output();
  mkdirSync(target, { recursive: true });
  const buildKey = fast ? fastBuildKey() : undefined;
  const keep = fast && canKeepSources(buildKey);
  // A failed Cargo invocation must never leave a usable build receipt.
  rmSync(provenancePath(), { force: true });
  if (!keep) {
    rmSync(source, { recursive: true, force: true });
    rmSync(binaryPath(), { force: true });
    mkdirSync(source);
    const archive = join(target, 'data-host-source.tar');
    execFileSync('git', ['-C', checkout, 'archive', `--output=${archive}`, revision, ...SOURCES], { stdio: 'inherit' });
    // GNU tar interprets a Windows drive prefix in the archive name as a remote host.
    execFileSync('tar', ['-xf', relative(target, archive), '-C', relative(target, source)], { cwd: target, stdio: 'inherit' });
    rmSync(archive);
    // The source sits under the product's target directory, inside the product's Cargo workspace, where Cargo refuses a crate
    // that is not a member. An empty table makes the archived Core crate the root of its own workspace.
    appendFileSync(join(source, 'Cargo.toml'), '\n[workspace]\n');
  }
  // Nothing on this machine may reach the binary: Rust remaps paths, the C dependencies need their own flags.
  const remaps = [[source, '.'], [process.env.CARGO_HOME || join(homedir(), '.cargo'), '/cargo-home'],
    [process.env.RUSTUP_HOME || join(homedir(), '.rustup'), '/rustup'], [target, '/cargo-target']];
  const native = remaps.map(([from, to]) => `-ffile-prefix-map=${from}=${to}`).join(' ');
  const rust = remaps.map(([from, to]) => `--remap-path-prefix=${from}=${to}`).join(' ');
  execFileSync('cargo', ['build', '--locked', '--release', '--bin', DATA_HOST_BINARY], {
    cwd: source, stdio: 'inherit',
    env: { ...process.env, CARGO_TARGET_DIR: target, RUSTFLAGS: `${process.env.RUSTFLAGS ? `${process.env.RUSTFLAGS} ` : ''}${rust}`,
      CFLAGS: `${process.env.CFLAGS ? `${process.env.CFLAGS} ` : ''}${native}`, CXXFLAGS: `${process.env.CXXFLAGS ? `${process.env.CXXFLAGS} ` : ''}${native}` },
  });
  writeFileSync(provenancePath(), JSON.stringify({ version: 1, revision, buildKey, inputs: inputsDigest(source), sha256: hash(binaryPath()) }, null, 2));
  return resolvePackagedDataHost();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) console.log(buildDataHost());
