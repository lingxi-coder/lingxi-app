#!/usr/bin/env node

import { execFileSync, spawnSync } from 'node:child_process';
import { directExecutables, portableSigningConfig, signWindows, verifyPortableDirect } from './portable-direct.mjs';
import { TEAM_BINARIES, verifyTeamRuntimeSource } from './team-runtime.mjs';
import { applyWindowsBrand } from './windows-brand.mjs';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import {
  APP_NAME,
  BUNDLE_ID,
  assertPortableBinaryArchitecture,
  binaryArchitectures,
  macBinaryArchitecture,
  macTargetTriple,
  bridgeClientFingerprint,
  commandAvailable,
  copyElectronApp,
  copyProductionDependencies,
  createAsarArchive,
  createDeterministicZip,
  desktopArtifactPaths,
  formatError,
  normalizeTimestamps,
  npmBuildCommand,
  assertBridgeEdition,
  packageRoot,
  parseDesktopTargetArgs,
  readJson,
  renameElectronExecutable,
  repoRoot,
  resetDirectory,
  rewriteInfoPlist,
  scanTreeForForbiddenContent,
  sha256File,
  tarCommand,
  unlinkIfPresent,
  writeJson,
} from './package-support.mjs';
import {
  BRIDGE_SERVER_IDENTIFIER,
  BROKER_CLIENT_IDENTIFIER,
  BROKER_RESOURCE_DIRNAME,
  buildCredentialBrokerResources,
  signBinary,
  signTestElectronFrameworks,
} from './credential-broker.mjs';
import { writeProtocolRegistration } from './protocol-registration.mjs';
import { stageIm, prepareIm } from './stage-im.mjs';
import { prepareModBun, sealModBun, stageModBun } from './mod-bun.mjs';
import { prepareMacGStreamerRuntime, signMacGStreamerRuntime, verifyMacGStreamerRuntime } from './gstreamer-macos.mjs';
import { bundlePortableGStreamerRuntime, preflightPortableGStreamerRuntime } from './gstreamer-portable.mjs';

function log(message) {
  process.stdout.write(`[package:desktop] ${message}\n`);
}

function buildPackage(cwd) {
  const [command, args] = npmBuildCommand(process.platform, process.execPath, process.env.npm_execpath);
  log(`${command} ${args.join(' ')}`);
  execFileSync(command, args, { cwd, stdio: 'inherit' });
}

function assertNativeHost(target) {
  if (process.platform !== target.platform || process.arch !== target.arch) {
    throw new Error(
      `native ${target.id} host required; received ${process.platform}-${process.arch}. `
      + 'Desktop sidecars are never cross-packaged.',
    );
  }
}

function assertBinaryArchitecture(path, target, label) {
  if (!existsSync(path)) throw new Error(`${label} is missing: ${path}`);
  if (target.platform !== 'win32' && (statSync(path).mode & 0o111) === 0) {
    throw new Error(`${label} is not executable: ${path}`);
  }
  if (target.platform === 'darwin') {
    const architectures = binaryArchitectures(path);
    const required = macBinaryArchitecture(target.arch);
    if (!architectures.includes(required)) {
      throw new Error(`${label} has ${architectures.join(', ') || 'unknown'}; ${required} is required`);
    }
    return;
  }
  assertPortableBinaryArchitecture(path, target, label);
}

async function createRuntimeAsar(resources, metadata) {
  const unpacked = join(resources, 'app');
  mkdirSync(unpacked, { recursive: true });
  cpSync(join(packageRoot, 'out'), join(unpacked, 'out'), { recursive: true });
  cpSync(join(packageRoot, 'src/main/local-apps/upstream/DYAD-LICENSE'), join(unpacked, 'Dyad-LICENSE'));
  const dependencies = Object.fromEntries(
    Object.keys(metadata.dependencies ?? {}).sort().map((name) => {
      const dependency = readJson(join(packageRoot, 'node_modules', ...name.split('/'), 'package.json'));
      return [name, dependency.version];
    }),
  );
  writeJson(join(unpacked, 'package.json'), {
    name: metadata.name,
    version: metadata.version,
    description: metadata.description,
    license: metadata.license,
    private: true,
    type: metadata.type,
    main: metadata.main,
    dependencies,
  });
  copyProductionDependencies(metadata.dependencies, packageRoot, join(unpacked, 'node_modules'));
  await createAsarArchive(unpacked, join(resources, 'app.asar'));
  rmSync(unpacked, { recursive: true, force: true });
}

function createArchive(paths) {
  unlinkIfPresent(paths.artifactPath);
  if (paths.platform === 'darwin') {
    createDeterministicZip(paths.payloadRoot, paths.artifactPath);
    return;
  }
  const args = paths.platform === 'win32'
    ? ['-a', '-c', '-f', paths.artifactPath, basename(paths.payloadRoot)]
    : ['-czf', paths.artifactPath, basename(paths.payloadRoot)];
  const tar = tarCommand(process.platform, process.env.SystemRoot);
  const result = spawnSync(tar, args, { cwd: dirname(paths.payloadRoot), encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`archive creation failed: ${(result.stderr || result.stdout || '').trim()}`);
  }
}

async function assembleDarwin(paths, metadata, electronDist, sidecar, modCompiler) {
  if (process.env['LINGXI_CREDENTIAL_BROKER_TEST_MOCK'] !== '1') {
    throw new Error(
      'generic macOS packaging is test-only; use npm run package:mac:flare for signed packages',
    );
  }
  const electronApp = join(electronDist, 'Electron.app');
  const sourceExecutable = join(electronApp, 'Contents', 'MacOS', 'Electron');
  assertBinaryArchitecture(sourceExecutable, paths, 'Electron runtime');
  copyElectronApp(electronApp, paths.payloadRoot);
  const contents = join(paths.payloadRoot, 'Contents');
  if (!commandAvailable('/usr/bin/codesign')) throw new Error('codesign is required for macOS package tests');
  signTestElectronFrameworks(join(contents, 'Frameworks'));
  const resources = join(contents, 'Resources');
  rmSync(join(resources, 'default_app.asar'), { force: true });
  await createRuntimeAsar(resources, metadata);
  const binDir = join(resources, 'bin');
  mkdirSync(binDir, { recursive: true });
  const packagedSidecar = join(binDir, 'bridge-server');
  cpSync(join(packageRoot, 'browser-extension'), join(resources, 'browser-extension'), { recursive: true });
  copyFileSync(sidecar, packagedSidecar);
  stageIm(resources);
  chmodSync(packagedSidecar, 0o755);
  prepareMacGStreamerRuntime(packagedSidecar, join(contents, 'Frameworks'), macBinaryArchitecture(paths.arch));
  const packagedModCompiler = stageModBun(resources, modCompiler);
  const brokerResourceRoot = join(resources, BROKER_RESOURCE_DIRNAME);
  buildCredentialBrokerResources(brokerResourceRoot, {
    version: metadata.version,
    targetTriple: macTargetTriple(paths.arch),
    target: paths.arch,
  });
  copyFileSync(join(packageRoot, 'assets', 'icons', 'icon.icns'), join(resources, 'icon.icns'));
  copyFileSync(join(packageRoot, 'assets', 'icons', 'icon.png'), join(resources, 'icon.png'));
  copyFileSync(join(packageRoot, 'INTERNAL_BETA.md'), join(resources, 'INTERNAL_BETA.md'));
  const executable = renameElectronExecutable(paths.payloadRoot);
  rewriteInfoPlist(join(contents, 'Info.plist'), metadata.version);
  assertBinaryArchitecture(executable, paths, `${APP_NAME} executable`);
  assertBinaryArchitecture(packagedSidecar, paths, 'packaged bridge-server sidecar');
  signBinary(packagedSidecar, '-', BRIDGE_SERVER_IDENTIFIER);
  const cliName = 'lingxi-cli';
  signBinary(join(binDir, cliName), '-', `${BUNDLE_ID}.${cliName}`);
  signMacGStreamerRuntime(join(contents, 'Frameworks'), '-');
  signBinary(packagedModCompiler, '-', `${BUNDLE_ID}.mod-compiler`);
  sealModBun(resources);
  signBinary(
    join(brokerResourceRoot, 'bin', 'lingxi-credential-client'),
    '-',
    BROKER_CLIENT_IDENTIFIER,
  );
  execFileSync('/usr/bin/codesign', [
    '--force', '--sign', '-', '--timestamp=none',
    join(brokerResourceRoot, 'LingXiCredentialBroker.app'),
  ], { stdio: 'inherit' });
  execFileSync('/usr/bin/codesign', [
    '--force', '--sign', '-', '--timestamp=none', paths.payloadRoot,
  ], { stdio: 'inherit' });
  verifyMacGStreamerRuntime(join(contents, 'Frameworks'), packagedSidecar);
  return packagedSidecar;
}

async function assemblePortable(paths, metadata, electronDist, sidecar, modCompiler, gstreamerPlan, direct) {
  cpSync(electronDist, paths.payloadRoot, { recursive: true });
  const resources = join(paths.payloadRoot, 'resources');
  rmSync(join(resources, 'default_app.asar'), { force: true });
  await createRuntimeAsar(resources, metadata);
  const binDir = join(resources, 'bin');
  mkdirSync(binDir, { recursive: true });
  const sidecarName = paths.platform === 'win32' ? 'bridge-server.exe' : 'bridge-server';
  const packagedSidecar = join(binDir, sidecarName);
  cpSync(join(packageRoot, 'browser-extension'), join(resources, 'browser-extension'), { recursive: true });
  copyFileSync(sidecar, packagedSidecar);
  stageIm(resources);
  bundlePortableGStreamerRuntime(gstreamerPlan, resources);
  stageModBun(resources, modCompiler);
  if (direct) {
    for (const name of TEAM_BINARIES) {
      const file = name + (paths.platform === 'win32' ? '.exe' : '');
      copyFileSync(join(dirname(sidecar), file), join(binDir, file));
    }
  } else copyFileSync(join(packageRoot, 'INTERNAL_BETA.md'), join(resources, 'INTERNAL_BETA.md'));
  copyFileSync(join(packageRoot, 'assets', 'icons', 'icon.png'), join(resources, 'icon.png'));
  copyFileSync(join(packageRoot, 'assets', 'icons', 'icon.ico'), join(resources, 'icon.ico'));
  const sourceExecutable = join(paths.payloadRoot, paths.platform === 'win32' ? 'electron.exe' : 'electron');
  const executable = join(paths.payloadRoot, paths.platform === 'win32' ? `${APP_NAME}.exe` : 'lingxi-code');
  renameSync(sourceExecutable, executable);
  if (paths.platform === 'win32') applyWindowsBrand(executable, join(resources, 'icon.ico'), APP_NAME);
  if (paths.platform !== 'win32') {
    chmodSync(executable, 0o755);
    chmodSync(packagedSidecar, 0o755);
  }
  writeProtocolRegistration(paths.payloadRoot, paths.platform);
  if (direct) {
    for (const path of directExecutables(paths.payloadRoot, paths.platform)) {
      assertBinaryArchitecture(path, paths, 'Direct Desktop runtime');
      if (paths.platform === 'win32') signWindows(path, direct);
    }
  }
  assertBinaryArchitecture(executable, paths, `${APP_NAME} executable`);
  assertBinaryArchitecture(packagedSidecar, paths, 'packaged bridge-server sidecar');
  return packagedSidecar;
}

async function main() {
  const release = process.argv[2] === '--direct';
  const target = parseDesktopTargetArgs(process.argv.slice(release ? 3 : 2));
  const metadata = readJson(join(packageRoot, 'package.json'));
  const direct = release ? portableSigningConfig(target.platform, metadata.version) : null;
  assertNativeHost(target);
  const paths = desktopArtifactPaths(packageRoot, target.platform, target.arch);
  const electronDist = join(packageRoot, 'node_modules', 'electron', 'dist');
  // Rebuild the public bridge after the internal Electron tests. One Cargo
  // invocation shares optimized dependencies and validates every requested executable.
  if (direct) verifyTeamRuntimeSource();
  prepareIm({ includeBridge: !process.env.LINGXI_BRIDGE_SERVER_BIN, includeTeam: release });
  const cargoTargetDir = resolve(repoRoot, process.env['CARGO_TARGET_DIR'] || 'target');
  const sidecar = resolve(
    process.env['LINGXI_BRIDGE_SERVER_BIN']
      ?? join(cargoTargetDir, 'release', target.platform === 'win32' ? 'bridge-server.exe' : 'bridge-server'),
  );
  assertBinaryArchitecture(sidecar, target, 'release bridge-server sidecar');
  // Validate the explicit portable SDK before downloads, artifact resets, or
  // staging. macOS uses its separately signed runtime bundle below.
  const portableGStreamerPlan = target.platform === 'darwin'
    ? null
    : preflightPortableGStreamerRuntime(sidecar, target.platform, target.arch);
  const modCompiler = await prepareModBun(target);
  assertBinaryArchitecture(modCompiler.executable, target, 'Mod Bun compiler');
  scanTreeForForbiddenContent(sidecar);

  const expected = process.env.LINGXI_BRIDGE_CLIENT_FINGERPRINT;
  if (release || !expected || expected !== bridgeClientFingerprint()) {
    buildPackage(join(repoRoot, 'packages', 'bridge-client'));
  }
  buildPackage(packageRoot);
  resetDirectory(paths.stageRoot);
  unlinkIfPresent(paths.checksumPath);
  unlinkIfPresent(paths.metadataPath);
  if (target.platform === 'linux') unlinkIfPresent(paths.artifactPath + '.asc');

  const packagedSidecar = target.platform === 'darwin'
    ? await assembleDarwin(paths, metadata, electronDist, sidecar, modCompiler)
    : await assemblePortable(paths, metadata, electronDist, sidecar, modCompiler, portableGStreamerPlan, direct);
  assertBridgeEdition(packagedSidecar);
  scanTreeForForbiddenContent(paths.payloadRoot);
  normalizeTimestamps(paths.payloadRoot);
  createArchive(paths);
  const checksum = sha256File(paths.artifactPath);
  writeFileSync(paths.checksumPath, `${checksum}  ${paths.artifactName}\n`, 'utf8');
  const build = {
    distribution: release ? 'pending-verification' : 'test',
    app: APP_NAME,
    artifact: paths.artifactName,
    architecture: target.arch,
    bundleId: BUNDLE_ID,
    platform: target.platform,
    sha256: checksum,
    sidecar: basename(packagedSidecar),
    version: metadata.version,
  };
  writeJson(paths.metadataPath, build);
  if (direct) {
    const args = ['--platform', target.platform, '--arch', target.arch];
    for (const script of ['verify-desktop-package.mjs', 'packaged-sidecar-smoke.mjs']) {
      execFileSync(process.execPath, [join(packageRoot, 'scripts', script), ...args], { stdio: 'inherit' });
    }
    verifyPortableDirect(paths, direct);
    if (sha256File(paths.artifactPath) !== checksum) throw new Error('Archive changed during verification');
    writeJson(paths.metadataPath, { ...build, distribution: 'direct', signer: direct.thumbprint ?? direct.fingerprint });
  }
  log(`artifact: ${paths.artifactPath}`);
  log(`sha256: ${checksum}`);
}

main().catch((error) => {
  process.stderr.write(`[package:desktop] ERROR: ${formatError(error)}\n`);
  process.exitCode = 1;
});
