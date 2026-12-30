import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, lstatSync, openSync, readSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { artifactPaths, assertMacArchitecture, TARGET_ARCH, createDeterministicZip, packageRoot, readJson, sha256File, walkTree, writeJson } from './package-support.mjs';
import { assertDirectInputs, checkArchivedPayload } from './direct-release.mjs';

const team = 'AZ4AX7J833';
const authority = `Developer ID Application: Flare App, Inc. (${team})`;

export function assertFlareBuild(version, env = process.env) {
  assertDirectInputs(version, env);
  if (env.LINGXI_CREDENTIAL_BROKER_CHANNEL !== 'production' || env.LINGXI_MAC_TEAM_ID !== team
    || env.LINGXI_FLARE_DIRECT !== '1' || !/^[A-Fa-f0-9]{40}$/.test(env.LINGXI_CODESIGN_IDENTITY ?? '')
    || !env.LINGXI_MAC_NOTARY_PROFILE?.trim()) {
    throw new Error('Production packaging requires package:mac:flare -- --channel production --notarize');
  }
}

export function assertDeveloperSignature(details, path) {
  const lines = details.split(/\r?\n/);
  if (!lines.includes(`Authority=${authority}`) || !lines.includes(`TeamIdentifier=${team}`)
    || !lines.some(line => /^Timestamp=\S/.test(line))
    || !lines.some(line => /^CodeDirectory .*flags=0x[\da-f]+\([^)]*\bruntime\b/i.test(line))) {
    throw new Error(`Missing Flare Developer ID, secure timestamp or Hardened Runtime: ${path}`);
  }
}

// Inspect magic bytes before invoking codesign. IM dependencies contain
// thousands of ordinary source files and can also contain native addons.
const machMagic = new Set([0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca]);
export function nativeFiles(root) {
  const magic = Buffer.alloc(4);
  return walkTree(root).filter(path => {
    if (!lstatSync(path).isFile()) return false;
    const fd = openSync(path, 'r');
    try {
      return readSync(fd, magic, 0, 4, 0) === 4 && machMagic.has(magic.readUInt32BE());
    } finally {
      closeSync(fd);
    }
  });
}

function run(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${basename(command)} ${args[0]} failed: ${result.stderr || result.stdout}`);
  return result;
}

export function verifyDeveloperBundle(app, execute = run, files = nativeFiles) {
  execute('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);
  const binaries = files(app);
  if (!binaries.length) throw new Error('Missing signed macOS executables');
  for (const path of [app, ...binaries]) {
    if (path !== app) assertMacArchitecture(execute('/usr/bin/lipo', ['-archs', path]).stdout, path);
    execute('/usr/bin/codesign', ['--verify', '--strict', path]);
    const { stderr } = execute('/usr/bin/codesign', ['--display', '--verbose=4', path]);
    assertDeveloperSignature(stderr, path);
    const { stdout } = execute('/usr/bin/codesign', ['--display', '--xml', '--entitlements', '-', path]);
    if (/<key>(?:com\.apple\.security\.(?:get-task-allow|device\.camera|cs\.(?:disable-library-validation|allow-unsigned-executable-memory|allow-dyld-environment-variables|disable-executable-page-protection))|get-task-allow)<\/key>/.test(stdout)) {
      throw new Error(`Unsafe direct distribution entitlement: ${path}`);
    }
  }
}

export function verifyTicket(app, execute = run) {
  execute('/usr/bin/xcrun', ['stapler', 'validate', app]);
  execute('/usr/sbin/spctl', ['--assess', '--type', 'execute', '--verbose=4', app]);
}

export function notarize(app, zip, profile, execute = run) {
  const { stdout } = execute('/usr/bin/xcrun', [
    'notarytool', 'submit', zip, '--keychain-profile', profile, '--wait', '--output-format', 'json',
  ]);
  const { status, id } = JSON.parse(stdout);
  if (status !== 'Accepted' || !id) throw new Error(`Notary submission ${id} was not accepted (${status})`);
  execute('/usr/bin/xcrun', ['stapler', 'staple', app]);
  verifyTicket(app, execute);
  return id;
}

function finish() {
  if (process.argv.length !== 3 || process.argv[2] !== '--notarize') {
    throw new Error('Notarization requires explicit opt-in through package:mac:flare');
  }
  const metadata = readJson(join(packageRoot, 'package.json'));
  assertFlareBuild(metadata.version);
  const paths = artifactPaths(packageRoot, metadata);
  const record = join(paths.appContainer, 'build-metadata.json');
  const build = readJson(record);
  if (build.distribution !== 'pending-notarization' || build.version !== metadata.version || build.architecture !== TARGET_ARCH
    || build.bundleId !== 'com.lingxi.code' || build.sha256 !== sha256File(paths.zipPath)) {
    throw new Error('Unexpected pre-notarization candidate');
  }
  verifyDeveloperBundle(paths.appPath);
  checkArchivedPayload(paths.zipPath, paths.appPath, 'darwin');
  const submission = notarize(paths.appPath, paths.zipPath, process.env.LINGXI_MAC_NOTARY_PROFILE);
  createDeterministicZip(paths.appPath, paths.zipPath);
  const sha256 = sha256File(paths.zipPath);
  writeFileSync(paths.checksumPath, `${sha256}  ${basename(paths.zipPath)}\n`);
  execFileSync(process.execPath, [join(packageRoot, 'scripts/verify-package.mjs')], { stdio: 'inherit' });
  checkArchivedPayload(paths.zipPath, paths.appPath, 'darwin', app => {
    verifyDeveloperBundle(app);
    verifyTicket(app);
  });
  if (sha256File(paths.zipPath) !== sha256) throw new Error('ZIP changed during verification');
  writeJson(record, { ...build, distribution: 'direct', signer: process.env.LINGXI_CODESIGN_IDENTITY, submission, sha256 });
  console.log(`[package:mac:flare] notarized ZIP SHA-256 ${sha256}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) finish();
