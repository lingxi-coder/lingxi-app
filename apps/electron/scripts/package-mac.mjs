#!/usr/bin/env node

import { chmodSync, copyFileSync, cpSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';


import {
  APP_NAME,
  TARGET_ARCH,
  macBinaryArchitecture,
  macTargetTriple,
  artifactPaths,
  buildMacBridgeClient,
  assertMacExecutable,
  assertBridgeEdition,
  commandAvailable,
  copyElectronApp,
  copyProductionDependencies,
  createAsarArchive,
  createDeterministicZip,
  formatError,
  normalizeTimestamp,
  normalizeTimestamps,
  packageRoot,
  preparePackageOutputRoot,
  readJson,
  renameElectronExecutable,
  repoRoot,
  resetMacPackageArtifacts,
  rewriteInfoPlist,
  scanTreeForForbiddenContent,
  sha256File,
  writeJson,
} from './package-support.mjs';
import {
  BROKER_RESOURCE_DIRNAME,
  brokerIdentifiers,
  buildCredentialBrokerResources,
  ensureBrokerResourceLayout,
  findMachOFiles,
  signAppBundle,
  signBinary,
  validateProvisioningProfile,
  verifyIdentifier,
  verifySignedEntitlements,
  verifyTeamIdentifier,
  writeEntitlements,
} from './credential-broker.mjs';
import {
  AUDIO_HELPER_APP,
  AUDIO_HELPER_EXECUTABLE,
  audioHelperIdentifiers,
  buildAudioHelperApp,
  ensureAudioHelperResourceLayout,
} from './audio-helper.mjs';
import { assertFlareBuild } from './mac-direct.mjs';
import { stageIm, prepareIm } from './stage-im.mjs';
import { prepareModBun, sealModBun, stageModBun } from './mod-bun.mjs';
import { stageCrashlytics, signCrashlytics } from './desktop-crashlytics.mjs';
import { preflightMacGStreamerRuntime, prepareMacGStreamerRuntime, verifyMacGStreamerRuntime } from './gstreamer-macos.mjs';
import { buildDataHost, DATA_HOST_BINARY, resolvePackagedDataHost } from './data-host.mjs';
import { buildTeamRuntime, resolvePackagedTeamBinaries, runtimeDirectory, TEAM_BINARIES } from './team-runtime.mjs';

function log(message) {
  process.stdout.write(`[package:mac] ${message}\n`);
}

function run(command, args, cwd = packageRoot) {
  log(`${command} ${args.join(' ')}`);
  execFileSync(command, args, { cwd, stdio: 'inherit' });
}

function writeHelperEntitlements(path, plugin = false) {
  const pluginRows = plugin ? `
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>
  <key>com.apple.security.cs.disable-library-validation</key><true/>` : '';
  writeFileSync(path, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>com.apple.security.cs.allow-jit</key><true/>${pluginRows}
</dict></plist>
`, 'utf8');
}

function signNestedFrameworks(frameworksDir, identity, helperEntitlementsPath, pluginEntitlementsPath) {
  const timestamp = identity === '-' ? '--timestamp=none' : '--timestamp';
  const nestedBinaries = findMachOFiles(frameworksDir);
  for (const path of nestedBinaries) {
    execFileSync('/usr/bin/codesign', ['--force', '--sign', identity, timestamp, '--options', 'runtime', path], { stdio: 'inherit' });
  }
  for (const entry of readdirSync(frameworksDir, { withFileTypes: true })) {
    const path = join(frameworksDir, entry.name);
    if (entry.isDirectory() && entry.name.endsWith('.framework')) {
      execFileSync('/usr/bin/codesign', ['--force', '--sign', identity, timestamp, '--options', 'runtime', path], { stdio: 'inherit' });
      continue;
    }
    if (entry.isDirectory() && entry.name.endsWith('.app')) {
      const entitlementsPath = entry.name.includes('(Plugin).app')
        ? pluginEntitlementsPath
        : helperEntitlementsPath;
      execFileSync('/usr/bin/codesign', [
        '--force', '--sign', identity, '--options', 'runtime', timestamp,
        '--entitlements', entitlementsPath, path,
      ], { stdio: 'inherit' });
    }
  }
  return nestedBinaries;
}

function signApplication(appPath, contents, appContainer, packagedSidecar, brokerResourceRoot, version, channel) {
  if (!commandAvailable('/usr/bin/codesign')) {
    throw new Error('codesign not found; signed macOS packaging requires Xcode command line tools');
  }
  const identity = process.env['LINGXI_CODESIGN_IDENTITY']?.trim();
  if (!identity) throw new Error('LINGXI_CODESIGN_IDENTITY is required for macOS packaging');
  const teamId = process.env['LINGXI_MAC_TEAM_ID']?.trim();
  const profilePath = process.env['LINGXI_MAC_PROVISIONING_PROFILE']?.trim();
  const brokerProfilePath = process.env['LINGXI_MAC_BROKER_PROVISIONING_PROFILE']?.trim() ?? profilePath;
  const audioProfilePath = process.env['LINGXI_MAC_AUDIO_PROVISIONING_PROFILE']?.trim();
  if (!teamId || !/^[A-Z0-9]{10}$/.test(teamId)) {
    throw new Error('LINGXI_MAC_TEAM_ID must be the 10-character team identifier for signed builds');
  }
  if (!profilePath) throw new Error('LINGXI_MAC_PROVISIONING_PROFILE is required for signed builds');
  if (!brokerProfilePath) throw new Error('LINGXI_MAC_BROKER_PROVISIONING_PROFILE is required for the credential broker app');
  if (!audioProfilePath) throw new Error('LINGXI_MAC_AUDIO_PROVISIONING_PROFILE is required for the audio helper app');
  const absoluteProfilePath = resolve(profilePath);
  const absoluteBrokerProfilePath = resolve(brokerProfilePath);
  const absoluteAudioProfilePath = resolve(audioProfilePath);
  const identifiers = brokerIdentifiers(channel);
  const audioIdentifiers = audioHelperIdentifiers(channel);
  validateProvisioningProfile(absoluteProfilePath, teamId, identifiers.desktopBundleId);
  validateProvisioningProfile(absoluteBrokerProfilePath, teamId, identifiers.brokerBundleId);
  validateProvisioningProfile(absoluteAudioProfilePath, teamId, audioIdentifiers.bundleId);
  copyFileSync(absoluteProfilePath, join(contents, 'embedded.provisionprofile'));
  copyFileSync(
    absoluteBrokerProfilePath,
    join(brokerResourceRoot, 'LingXiCredentialBroker.app', 'Contents', 'embedded.provisionprofile'),
  );
  const appEntitlementsPath = join(appContainer, 'LingXi-Code.entitlements.plist');
  writeEntitlements(appEntitlementsPath, {
    teamId,
    bundleId: identifiers.desktopBundleId,
    allowJit: true,
    allowUnsignedMemory: channel === 'development',
    disableLibraryValidation: channel === 'development',
    audioInput: true,
    camera: channel === 'development', automation: true,
  });
  const brokerEntitlementsPath = join(appContainer, 'LingXiCredentialBroker.entitlements.plist');
  writeEntitlements(brokerEntitlementsPath, {
    teamId,
    bundleId: identifiers.brokerBundleId,
  });
  const audioEntitlementsPath = join(appContainer, 'LingXiAudioHelper.entitlements.plist');
  writeEntitlements(audioEntitlementsPath, {
    teamId,
    bundleId: audioIdentifiers.bundleId,
    audioInput: true,
  });
  const helperEntitlementsPath = join(appContainer, 'Electron-Helper.entitlements.plist');
  const pluginEntitlementsPath = join(appContainer, 'Electron-Plugin-Helper.entitlements.plist');
  writeHelperEntitlements(helperEntitlementsPath);
  writeHelperEntitlements(pluginEntitlementsPath, channel === 'development');
  ensureBrokerResourceLayout(brokerResourceRoot);
  ensureAudioHelperResourceLayout(join(contents, 'Resources'));
  const nestedFrameworkBinaries = signNestedFrameworks(
    join(contents, 'Frameworks'),
    identity,
    helperEntitlementsPath,
    pluginEntitlementsPath,
  );
  const audioHelperAppPath = join(contents, 'Resources', AUDIO_HELPER_APP);
  const modCompilerPath = join(contents, 'Resources', 'bin', 'bun');
  signBinary(modCompilerPath, identity, `${identifiers.desktopBundleId}.mod-compiler`, helperEntitlementsPath);
  sealModBun(join(contents, 'Resources'));
  signBinary(packagedSidecar, identity, identifiers.bridgeServerIdentifier);
  for (const name of [...TEAM_BINARIES, 'lingxi-cli']) signBinary(join(contents, 'Resources', 'bin', name), identity, `${identifiers.desktopBundleId}.${name}`);
  if (channel === 'development') signBinary(join(contents, 'Resources', 'bin', DATA_HOST_BINARY), identity, `${identifiers.desktopBundleId}.${DATA_HOST_BINARY}`);
  signBinary(join(brokerResourceRoot, 'bin', 'lingxi-credential-client'), identity, identifiers.clientIdentifier);
  signAppBundle(audioHelperAppPath, identity, audioEntitlementsPath);
  signAppBundle(join(brokerResourceRoot, 'LingXiCredentialBroker.app'), identity, brokerEntitlementsPath);
  signCrashlytics(join(contents, 'Resources'), identity);
  signAppBundle(appPath, identity, appEntitlementsPath);
  verifyIdentifier(packagedSidecar, identifiers.bridgeServerIdentifier, teamId);
  for (const name of [...TEAM_BINARIES, 'lingxi-cli']) verifyIdentifier(join(contents, 'Resources', 'bin', name), `${identifiers.desktopBundleId}.${name}`, teamId);
  if (channel === 'development') verifyIdentifier(join(contents, 'Resources', 'bin', DATA_HOST_BINARY), `${identifiers.desktopBundleId}.${DATA_HOST_BINARY}`, teamId);
  verifyIdentifier(modCompilerPath, `${identifiers.desktopBundleId}.mod-compiler`, teamId);
  verifyIdentifier(join(brokerResourceRoot, 'bin', 'lingxi-credential-client'), identifiers.clientIdentifier, teamId);
  verifyIdentifier(audioHelperAppPath, audioIdentifiers.bundleId, teamId);
  verifyIdentifier(join(brokerResourceRoot, 'LingXiCredentialBroker.app'), identifiers.brokerBundleId, teamId);
  verifyIdentifier(appPath, identifiers.desktopBundleId, teamId);
  verifySignedEntitlements(audioHelperAppPath, teamId, audioIdentifiers.bundleId, {
    'com.apple.security.device.audio-input': true,
  });
  verifySignedEntitlements(join(brokerResourceRoot, 'LingXiCredentialBroker.app'), teamId, identifiers.brokerBundleId);
  verifySignedEntitlements(appPath, teamId, identifiers.desktopBundleId, {
    'com.apple.security.device.audio-input': true,
  });
  verifyTeamIdentifier(join(audioHelperAppPath, 'Contents', 'MacOS', AUDIO_HELPER_EXECUTABLE), teamId);
  for (const path of nestedFrameworkBinaries) verifyTeamIdentifier(path, teamId);
  log(`signed app, audio helper, and credential broker with ${identity} (${version})`);
}

async function main() {
  if (process.platform !== 'darwin' || !['arm64', 'x64'].includes(TARGET_ARCH)) {
    throw new Error(`native arm64 or x64 macOS host required; received ${process.platform} ${process.arch}`);
  }

  const metadata = readJson(join(packageRoot, 'package.json'));
  const brokerChannel = process.env['LINGXI_CREDENTIAL_BROKER_CHANNEL']?.trim() || 'production';
  const internal = brokerChannel === 'development';
  const fast = process.argv.includes('--fast');
  const buildRuntime = process.argv.includes('--build-runtime');
  if (!internal) {
    assertFlareBuild(metadata.version);
    if (!buildRuntime) throw new Error('Production requires a fresh runtime build');
  }
  if (fast && (!buildRuntime || brokerChannel !== 'development' || !process.env.LINGXI_PACKAGE_OUTPUT_ROOT
    || process.env.LINGXI_DATA_HOST_REUSE === '1')) {
    throw new Error('Fast packaging requires an isolated development build through the Flare wrapper');
  }
  const identifiers = brokerIdentifiers(brokerChannel);
  const paths = artifactPaths(packageRoot, metadata);
  if (process.env['LINGXI_PACKAGE_OUTPUT_ROOT']) {
    preparePackageOutputRoot(paths);
  }
  const electronApp = join(packageRoot, 'node_modules', 'electron', 'dist', 'Electron.app');
  const electronExecutable = join(electronApp, 'Contents', 'MacOS', 'Electron');
  const runtimeRoot = runtimeDirectory(fast);
  const sidecar = resolve(
    process.env['LINGXI_BRIDGE_SERVER_BIN'] ??
      join(runtimeRoot, 'bridge-server'),
  );

  assertMacExecutable(electronExecutable, 'Electron runtime');
  const reuseTeam = process.env.LINGXI_TEAM_RUNTIME_REUSE === '1';
  const buildBridge = buildRuntime && !reuseTeam && !process.env.LINGXI_BRIDGE_SERVER_BIN;
  function checkBridge() {
    assertMacExecutable(sidecar, 'release bridge-server sidecar');
    preflightMacGStreamerRuntime(sidecar);
  }
  if (!buildBridge) checkBridge();
  console.time('[package:mac] Rust runtime and IM');
  // Keep the production CLI's original dependency features separate.
  const combinedCli = buildRuntime && !reuseTeam && brokerChannel === 'development';
  if (buildRuntime) buildTeamRuntime({ includeCli: combinedCli, fast, internal });
  if (buildBridge) checkBridge();
  // Team provenance covers only host and worker. A reused Team still needs a fresh CLI.
  if (!combinedCli) prepareIm();
  assertMacExecutable(join(runtimeRoot, 'lingxi-cli'), 'IM CLI');
  console.timeEnd('[package:mac] Rust runtime and IM');
  console.time('[package:mac] pinned Data host');
  const dataHost = internal ? (buildRuntime ? buildDataHost({ fast }) : resolvePackagedDataHost()) : undefined;
  console.timeEnd('[package:mac] pinned Data host');
  console.time('[package:mac] validate inputs and build UI');
  const teamBinaries = resolvePackagedTeamBinaries({ fast });
  for (const path of teamBinaries) { assertMacExecutable(path, 'Team runtime sidecar'); scanTreeForForbiddenContent(path); }
  if (dataHost) {
    assertMacExecutable(dataHost, 'LingXi Data host');
    scanTreeForForbiddenContent(dataHost);
  }
  const modCompiler = await prepareModBun({ platform: 'darwin', arch: TARGET_ARCH });
  assertMacExecutable(modCompiler.executable, 'Mod Bun compiler');
  try {
    scanTreeForForbiddenContent(sidecar);
  } catch (error) {
    throw new Error(
      `release bridge-server sidecar is not portable: ${formatError(error)}. ` +
      'Rebuild it with RUSTFLAGS entries that remap both the repository root and Cargo home ' +
      'cargo build --locked --release -p bridge-server --bin bridge-server.',
    );
  }

  const sdkRoot = join(repoRoot, 'packages', 'bridge-client');
  buildMacBridgeClient(sdkRoot, fast, () => run('npm', ['run', 'build'], sdkRoot));
  run('npm', ['run', 'build', '--', '--mode', internal ? 'internal' : 'production'], packageRoot);

  console.timeEnd('[package:mac] validate inputs and build UI');
  console.time('[package:mac] stage app and helpers');
  resetMacPackageArtifacts(paths);
  copyElectronApp(electronApp, paths.appPath);

  const contents = join(paths.appPath, 'Contents');
  const resources = join(contents, 'Resources');
  const packagedApp = join(resources, 'app');
  rmSync(join(resources, 'default_app.asar'), { force: true });
  mkdirSync(packagedApp, { recursive: true });
  cpSync(join(packageRoot, 'out'), join(packagedApp, 'out'), { recursive: true });
  cpSync(join(packageRoot, 'src/main/local-apps/upstream/DYAD-LICENSE'), join(packagedApp, 'Dyad-LICENSE'));

  const runtimeMetadata = {
    name: metadata.name,
    version: metadata.version,
    description: metadata.description,
    license: metadata.license,
    private: true,
    type: metadata.type,
    main: metadata.main,
    dependencies: Object.fromEntries(
      Object.keys(metadata.dependencies ?? {}).sort().map((name) => {
        const dependencyManifest = readJson(join(packageRoot, 'node_modules', ...name.split('/'), 'package.json'));
        return [name, dependencyManifest.version];
      }),
    ),
  };
  writeJson(join(packagedApp, 'package.json'), runtimeMetadata);
  copyProductionDependencies(metadata.dependencies, packageRoot, join(packagedApp, 'node_modules'));
  const asarPath = join(resources, 'app.asar');
  await createAsarArchive(packagedApp, asarPath);
  rmSync(packagedApp, { recursive: true, force: true });
  const binDir = join(resources, 'bin');
  mkdirSync(binDir, { recursive: true });
  const packagedSidecar = join(binDir, 'bridge-server');
  cpSync(join(packageRoot, 'browser-extension'), join(resources, 'browser-extension'), { recursive: true });
  copyFileSync(sidecar, packagedSidecar);
  stageIm(resources, join(runtimeRoot, 'lingxi-cli'));
  chmodSync(packagedSidecar, 0o755);
  for (const [index, path] of teamBinaries.entries()) {
    const target = join(binDir, TEAM_BINARIES[index]);
    copyFileSync(path, target); chmodSync(target, 0o755);
  }
  if (dataHost) {
    const packagedDataHost = join(binDir, DATA_HOST_BINARY);
    copyFileSync(dataHost, packagedDataHost);
    chmodSync(packagedDataHost, 0o755);
    assertMacExecutable(packagedDataHost, 'packaged LingXi Data host');
  }
  prepareMacGStreamerRuntime(packagedSidecar, join(contents, 'Frameworks'), macBinaryArchitecture(TARGET_ARCH));
  stageModBun(resources, modCompiler);
  const brokerResourceRoot = join(resources, BROKER_RESOURCE_DIRNAME);
  buildCredentialBrokerResources(brokerResourceRoot, {
    channel: brokerChannel,
    profilePath: process.env['LINGXI_MAC_BROKER_PROVISIONING_PROFILE']?.trim()
      ? resolve(process.env['LINGXI_MAC_BROKER_PROVISIONING_PROFILE'])
      : (process.env['LINGXI_MAC_PROVISIONING_PROFILE']?.trim()
        ? resolve(process.env['LINGXI_MAC_PROVISIONING_PROFILE'])
        : undefined),
    version: metadata.version,
    targetTriple: macTargetTriple(TARGET_ARCH),
    target: TARGET_ARCH,
  });
  const audioHelperStageRoot = join(paths.appContainer, 'audio-helper-resource');
  const builtAudioHelperApp = buildAudioHelperApp(audioHelperStageRoot, {
    channel: brokerChannel,
    profilePath: process.env['LINGXI_MAC_AUDIO_PROVISIONING_PROFILE']?.trim()
      ? resolve(process.env['LINGXI_MAC_AUDIO_PROVISIONING_PROFILE'])
      : undefined,
    version: metadata.version,
    targetTriple: macTargetTriple(TARGET_ARCH),
    target: TARGET_ARCH,
  });
  cpSync(builtAudioHelperApp, join(resources, AUDIO_HELPER_APP), { recursive: true });
  ensureAudioHelperResourceLayout(resources);

  copyFileSync(join(packageRoot, 'assets', 'icons', 'icon.icns'), join(resources, 'icon.icns'));
  copyFileSync(join(packageRoot, 'assets', 'icons', 'icon.png'), join(resources, 'icon.png'));
  if (internal) copyFileSync(join(packageRoot, 'INTERNAL_BETA.md'), join(resources, 'INTERNAL_BETA.md'));
  const mainExecutable = renameElectronExecutable(paths.appPath);
  rewriteInfoPlist(join(contents, 'Info.plist'), metadata.version, identifiers.desktopBundleId, { direct: !internal });
  execFileSync('/usr/bin/plutil', ['-replace', 'NSApplicationCrashOnExceptions', '-bool', 'YES', join(contents, 'Info.plist')]);
  execFileSync('/usr/bin/plutil', ['-replace', 'FirebaseCrashlyticsCollectionEnabled', '-bool', 'YES', join(contents, 'Info.plist')]);
  stageCrashlytics(resources, { channel: brokerChannel, bundleId: identifiers.desktopBundleId, symbolsDirectory: join(paths.appContainer, 'symbols') });

  assertMacExecutable(mainExecutable, `${APP_NAME} executable`);
  assertMacExecutable(packagedSidecar, 'packaged bridge-server sidecar');
  console.timeEnd('[package:mac] stage app and helpers');
  console.time('[package:mac] sign and verify');
  signApplication(
    paths.appPath,
    contents,
    paths.appContainer,
    packagedSidecar,
    brokerResourceRoot,
    metadata.version,
    brokerChannel,
  );
  verifyMacGStreamerRuntime(join(contents, 'Frameworks'), packagedSidecar);
  assertBridgeEdition(packagedSidecar, internal);

  console.timeEnd('[package:mac] sign and verify');
  console.time('[package:mac] ZIP and SHA-256');
  normalizeTimestamps(paths.appPath);
  createDeterministicZip(paths.appPath, paths.zipPath);
  const checksum = sha256File(paths.zipPath);
  console.timeEnd('[package:mac] ZIP and SHA-256');
  const metadataPath = join(paths.appContainer, 'build-metadata.json');
  writeJson(metadataPath, {
    distribution: internal ? 'development' : 'pending-notarization',
    ...(fast && { rustProfile: 'desktop-fast' }),
    app: `${APP_NAME}.app`,
    architecture: TARGET_ARCH,
    bundleId: identifiers.desktopBundleId,
    version: metadata.version,
    zip: paths.zipPath.split('/').at(-1),
    sha256: checksum,
  });
  // The metadata is for the unpacked staging directory, not the signed app or ZIP.
  // Do not recursively touch the signed app again after the ZIP has been created.
  normalizeTimestamp(metadataPath);
  normalizeTimestamp(paths.appContainer);
  writeFileSync(paths.checksumPath, `${checksum}  ${paths.zipPath.split('/').at(-1)}\n`, 'utf8');

  log(`app: ${paths.appPath}`);
  log(`zip: ${paths.zipPath}`);
  log(`sha256: ${checksum}`);
}

main().catch((error) => {
  process.stderr.write(`[package:mac] ERROR: ${formatError(error)}\n`);
  process.exitCode = 1;
});
