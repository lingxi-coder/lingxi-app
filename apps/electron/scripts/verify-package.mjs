#!/usr/bin/env node

import { verifyIm } from './stage-im.mjs';
import { extractAll } from '@electron/asar';
import { verifyCrashlytics } from './desktop-crashlytics.mjs';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

import {
  APP_NAME,
  TARGET_ARCH,
  NS_MICROPHONE_USAGE_DESCRIPTION,
  DIRECT_MICROPHONE_USAGE_DESCRIPTION,
  NS_CAMERA_USAGE_DESCRIPTION,
  NS_SPEECH_RECOGNITION_USAGE_DESCRIPTION,
  PACKAGE_OUTPUT_ROOT_ENV,
  artifactPaths,
  assertMacExecutable,
  assertBridgeEdition,
  commandAvailable,
  formatError,
  packageRoot,
  readJson,
  scanTreeForForbiddenContent, IM_AUTOMATION_USAGE,
  sha256File,
  validateZipEntries,
} from './package-support.mjs';
import {
  AUDIO_HELPER_APP,
  AUDIO_HELPER_EXECUTABLE,
  AUDIO_HELPER_MINIMUM_SYSTEM_VERSION,
  AUDIO_HELPER_USAGE_DESCRIPTIONS,
  audioHelperIdentifiers,
} from './audio-helper.mjs';
import {
  BROKER_RESOURCE_DIRNAME,
  brokerIdentifiers,
  findMachOFiles,
  validateProvisioningProfile,
  verifyIdentifier,
  verifySignedEntitlements,
  verifyTeamIdentifier,
} from './credential-broker.mjs';
import { verifyModBun } from './mod-bun.mjs';
import { verifyMacGStreamerRuntime } from './gstreamer-macos.mjs';
import { DATA_HOST_BINARY } from './data-host.mjs';
import { TEAM_BINARIES } from './team-runtime.mjs';

function requirePath(path, kind = 'path') {
  if (!existsSync(path)) throw new Error(`required ${kind} is missing: ${path}`);
}

function plistValue(plistPath, key) {
  return execFileSync('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, plistPath], {
    encoding: 'utf8',
  }).trim();
}

export function assertLingxiProtocolInfoPlist(plistPath) {
  const urlTypes = JSON.parse(execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleURLTypes', 'json', '-o', '-', plistPath], { encoding: 'utf8' }));
  if (!Array.isArray(urlTypes) || !urlTypes.some(entry => entry.CFBundleURLSchemes?.includes('lingxi'))) throw new Error('The packaged app does not register lingxi:');
}

function plistHasKey(plistPath, key) {
  try {
    plistValue(plistPath, key);
    return true;
  } catch {
    return false;
  }
}

export function assertSandboxedPreloadBundle(source) {
  const externalRequires = [...source.matchAll(/\brequire\(["']([^"']+)["']\)/g)]
    .map((match) => match[1])
    .filter((dependency) => dependency !== 'electron');
  if (externalRequires.length > 0) {
    throw new Error(
      `sandboxed preload contains unsupported external require(s): ${[...new Set(externalRequires)].join(', ')}`,
    );
  }
}

export function verifyPackage(root = packageRoot, outputRoot = process.env[PACKAGE_OUTPUT_ROOT_ENV]) {
  if (process.platform !== 'darwin') {
    throw new Error(`package verification requires macOS; received ${process.platform}`);
  }
  const metadata = readJson(join(root, 'package.json'));
  const paths = artifactPaths(root, metadata, outputRoot);
  requirePath(paths.appPath, 'application bundle');
  requirePath(paths.zipPath, 'ZIP artifact');
  requirePath(paths.checksumPath, 'SHA-256 file');

  const contents = join(paths.appPath, 'Contents');
  const resources = join(contents, 'Resources');
  const packagedAsar = join(resources, 'app.asar');
  const packagedApp = join(resources, 'app');
  requirePath(packagedAsar, 'application asar');
  if (existsSync(packagedApp)) {
    throw new Error('unpacked Resources/app must not remain beside app.asar');
  }
  if (existsSync(join(resources, 'default_app.asar'))) {
    throw new Error('Electron default_app.asar must not be present');
  }
  const extractedApp = mkdtempSync(join(tmpdir(), 'lingxi-asar-'));
  extractAll(packagedAsar, extractedApp);
  const expected = [
    join(contents, 'Info.plist'),
    join(contents, 'MacOS', APP_NAME),
    join(resources, 'bin', 'bridge-server'),
    ...[...TEAM_BINARIES, 'lingxi-cli'].map(name => join(resources, 'bin', name)),
    join(resources, 'bin', 'bun'),
    join(resources, 'mod-bun.json'),
    join(resources, 'Bun-LICENSE.md'),
    join(resources, AUDIO_HELPER_APP),
    join(resources, AUDIO_HELPER_APP, 'Contents', 'Info.plist'),
    join(resources, AUDIO_HELPER_APP, 'Contents', 'MacOS', AUDIO_HELPER_EXECUTABLE),
    join(resources, AUDIO_HELPER_APP, 'Contents', 'embedded.provisionprofile'),
    join(resources, BROKER_RESOURCE_DIRNAME, 'broker-manifest.json'),
    join(resources, BROKER_RESOURCE_DIRNAME, 'LingXiCredentialBroker.launchd.plist'),
    join(resources, BROKER_RESOURCE_DIRNAME, 'bin', 'lingxi-credential-client'),
    join(resources, BROKER_RESOURCE_DIRNAME, 'LingXiCredentialBroker.app'),
    join(resources, 'icon.icns'),
    join(extractedApp, 'package.json'),
    join(extractedApp, 'out', 'main', 'index.js'),
    join(extractedApp, 'out', 'preload', 'index.cjs'),
    join(extractedApp, 'out', 'preload', 'remoteRtc.cjs'),
    join(extractedApp, 'out', 'preload', 'voiceOverlay.cjs'),
    join(extractedApp, 'Dyad-LICENSE'),
    join(extractedApp, 'out', 'renderer', 'index.html'),
    join(extractedApp, 'out', 'renderer', 'remote-rtc.html'),
    join(extractedApp, 'out', 'renderer', 'voice-overlay.html'),
    join(extractedApp, 'node_modules', '@lingxi', 'bridge-client', 'dist', 'index.js'),
  ];
  try {
  for (const path of expected) requirePath(path);
  assertSandboxedPreloadBundle(readFileSync(join(extractedApp, 'out', 'preload', 'index.cjs'), 'utf8'));
  assertSandboxedPreloadBundle(readFileSync(join(extractedApp, 'out', 'preload', 'remoteRtc.cjs'), 'utf8'));
  assertSandboxedPreloadBundle(readFileSync(join(extractedApp, 'out', 'preload', 'voiceOverlay.cjs'), 'utf8'));
  const manifest = readJson(join(resources, BROKER_RESOURCE_DIRNAME, 'broker-manifest.json'));
  const identifiers = brokerIdentifiers(manifest.channel);
  const internal = manifest.channel === 'development';
  const requestedChannel = process.env.LINGXI_CREDENTIAL_BROKER_CHANNEL;
  if (requestedChannel && requestedChannel !== manifest.channel) throw new Error('Unexpected packaged Broker channel');
  if (internal) requirePath(join(resources, 'INTERNAL_BETA.md'));
  else if (existsSync(join(resources, 'INTERNAL_BETA.md'))) throw new Error('Internal beta guide in release');
  const appPreload = join(extractedApp, 'out', 'preload', 'localApp.cjs');
  if (internal) assertSandboxedPreloadBundle(readFileSync(appPreload, 'utf8'));
  else if (existsSync(appPreload) || existsSync(join(resources, 'bin', DATA_HOST_BINARY))) {
    throw new Error('A release package contains an internal-only preload or provider host');
  }
  assertBridgeEdition(join(resources, 'bin', 'bridge-server'), internal);
  verifyCrashlytics(resources, identifiers.desktopBundleId);
  const audioIdentifiers = audioHelperIdentifiers(manifest.channel);

  assertMacExecutable(join(contents, 'MacOS', APP_NAME), `${APP_NAME} executable`);
  assertMacExecutable(join(resources, 'bin', 'bridge-server'), 'packaged bridge-server sidecar');
  for (const name of [...TEAM_BINARIES, 'lingxi-cli']) assertMacExecutable(join(resources, 'bin', name), `packaged ${name} sidecar`);
  if (internal) assertMacExecutable(join(resources, 'bin', DATA_HOST_BINARY), 'packaged LingXi Data host');
  assertMacExecutable(join(resources, 'bin', 'bun'), 'packaged Mod compiler');
  verifyIm(resources);
  verifyModBun(resources, 'darwin', TARGET_ARCH);
  verifyMacGStreamerRuntime(join(contents, 'Frameworks'), join(resources, 'bin', 'bridge-server'));
  assertMacExecutable(
    join(resources, AUDIO_HELPER_APP, 'Contents', 'MacOS', AUDIO_HELPER_EXECUTABLE),
    'packaged audio helper app',
  );
  assertMacExecutable(
    join(resources, BROKER_RESOURCE_DIRNAME, 'bin', 'lingxi-credential-client'),
    'packaged credential broker client',
  );
  assertMacExecutable(
    join(resources, BROKER_RESOURCE_DIRNAME, 'LingXiCredentialBroker.app', 'Contents', 'MacOS', 'LingXiCredentialBroker'),
    'packaged credential broker app',
  );

  const plistPath = join(contents, 'Info.plist');
  const expectedPlist = {
    CFBundleDisplayName: APP_NAME,
    CFBundleExecutable: APP_NAME,
    CFBundleIdentifier: identifiers.desktopBundleId,
    CFBundleName: APP_NAME,
    CFBundleShortVersionString: metadata.version,
    CFBundleVersion: metadata.version,
    NSMicrophoneUsageDescription: internal ? NS_MICROPHONE_USAGE_DESCRIPTION : DIRECT_MICROPHONE_USAGE_DESCRIPTION,
    NSAppleEventsUsageDescription: IM_AUTOMATION_USAGE,
    ...(internal && { NSCameraUsageDescription: NS_CAMERA_USAGE_DESCRIPTION }),
    NSSpeechRecognitionUsageDescription: NS_SPEECH_RECOGNITION_USAGE_DESCRIPTION,
  };
  for (const [key, value] of Object.entries(expectedPlist)) {
    const actual = plistValue(plistPath, key);
    if (actual !== value) throw new Error(`${key} is ${actual}; expected ${value}`);
  }
  assertLingxiProtocolInfoPlist(plistPath);
  const helperPlistPath = join(resources, AUDIO_HELPER_APP, 'Contents', 'Info.plist');
  const expectedHelperPlist = {
    CFBundleExecutable: AUDIO_HELPER_EXECUTABLE,
    CFBundleIdentifier: audioIdentifiers.bundleId,
    CFBundleName: 'LingXiAudioHelper',
    CFBundleShortVersionString: metadata.version,
    CFBundleVersion: metadata.version,
    LSMinimumSystemVersion: AUDIO_HELPER_MINIMUM_SYSTEM_VERSION,
    LSUIElement: 'true',
    NSMicrophoneUsageDescription: AUDIO_HELPER_USAGE_DESCRIPTIONS.microphone,
    NSSpeechRecognitionUsageDescription: AUDIO_HELPER_USAGE_DESCRIPTIONS.speechRecognition,
  };
  for (const [key, value] of Object.entries(expectedHelperPlist)) {
    const actual = plistValue(helperPlistPath, key);
    if (actual !== value) throw new Error(`audio helper ${key} is ${actual}; expected ${value}`);
  }
  for (const key of [
    ...(!internal ? ['NSCameraUsageDescription'] : []),
    'NSAppTransportSecurity',
    'NSAudioCaptureUsageDescription',
    'NSBluetoothAlwaysUsageDescription',
    'NSBluetoothPeripheralUsageDescription',
  ]) {
    if (plistHasKey(plistPath, key)) throw new Error(`unused or permissive plist key remains: ${key}`);
  }

  const runtimeMetadata = readJson(join(extractedApp, 'package.json'));
  if (runtimeMetadata.version !== metadata.version || manifest.version !== metadata.version) throw new Error('Packaged runtime or Broker version mismatch');
  if (runtimeMetadata.main !== 'out/main/index.js') throw new Error('runtime package main is incorrect');
  if ('devDependencies' in runtimeMetadata) throw new Error('runtime package contains devDependencies');
  const expectedDependencies = Object.keys(metadata.dependencies ?? {}).sort();
  if (Object.keys(runtimeMetadata.dependencies ?? {}).sort().join(',') !== expectedDependencies.join(',')) {
    throw new Error('runtime package contains unexpected production dependencies');
  }
  for (const dependency of expectedDependencies) {
    const dependencyMetadata = readJson(join(extractedApp, 'node_modules', ...dependency.split('/'), 'package.json'));
    if ('devDependencies' in dependencyMetadata) {
      throw new Error(`${dependency} package contains devDependencies`);
    }
  }

  execFileSync(join(contents, 'MacOS', APP_NAME), [
    '--input-type=module',
    '-e',
    `import { createRequire } from 'node:module';
     import { dirname, join } from 'node:path';
     import { existsSync } from 'node:fs';
     const bridgeLoad = createRequire(import.meta.resolve('@lingxi/bridge-client'));
     const wsManifest = bridgeLoad.resolve('ws/package.json');
     if (!existsSync(join(dirname(wsManifest), 'lib', 'stream.js'))) {
       throw new Error('ws stream implementation is missing');
     }
     if ('devDependencies' in bridgeLoad('ws/package.json')) {
       throw new Error('ws package contains devDependencies');
     }
     const { BridgeClient } = await import('@lingxi/bridge-client');
     if (typeof BridgeClient !== 'function') throw new Error('BridgeClient export is missing');`,
  ], {
    cwd: extractedApp,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: 'pipe',
  });

  scanTreeForForbiddenContent(paths.appPath);

  const zipEntries = execFileSync('/usr/bin/unzip', ['-Z1', paths.zipPath], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
    .split('\n')
    .filter(Boolean);
  validateZipEntries(zipEntries);
  if (!internal && zipEntries.includes(`${APP_NAME}.app/Contents/Resources/bin/${DATA_HOST_BINARY}`)) {
    throw new Error('A release archive contains an internal-only provider host');
  }
  for (const path of [
    `${APP_NAME}.app/Contents/Info.plist`,
    `${APP_NAME}.app/Contents/MacOS/${APP_NAME}`,
    `${APP_NAME}.app/Contents/Resources/bin/bridge-server`,
    ...[...TEAM_BINARIES, 'lingxi-cli'].map(name => `${APP_NAME}.app/Contents/Resources/bin/${name}`),
    ...(internal ? [`${APP_NAME}.app/Contents/Resources/bin/${DATA_HOST_BINARY}`] : []),
    `${APP_NAME}.app/Contents/Resources/bin/bun`,
    ...['main.mjs','sessions.mjs','bot-hooks.mjs','NOTICE.md','vendor/BOTGO-LICENSE','node_modules/jose/LICENSE.md','vendor/WEIXIN-LICENSE','vendor/telegram/LICENSE','vendor/discord/LICENSE','vendor/imessage/LICENSE','vendor/fakechat/LICENSE'].map(name => `${APP_NAME}.app/Contents/Resources/bin/channels/${name}`),
    `${APP_NAME}.app/Contents/Resources/mod-bun.json`,
    `${APP_NAME}.app/Contents/Resources/Bun-LICENSE.md`,
    `${APP_NAME}.app/Contents/Resources/${AUDIO_HELPER_APP}/Contents/Info.plist`,
    `${APP_NAME}.app/Contents/Resources/${AUDIO_HELPER_APP}/Contents/MacOS/${AUDIO_HELPER_EXECUTABLE}`,
    `${APP_NAME}.app/Contents/Resources/${BROKER_RESOURCE_DIRNAME}/broker-manifest.json`,
    `${APP_NAME}.app/Contents/Resources/${BROKER_RESOURCE_DIRNAME}/LingXiCredentialBroker.launchd.plist`,
    `${APP_NAME}.app/Contents/Resources/${BROKER_RESOURCE_DIRNAME}/bin/lingxi-credential-client`,
    `${APP_NAME}.app/Contents/Resources/${BROKER_RESOURCE_DIRNAME}/LingXiCredentialBroker.app/Contents/Info.plist`,
    ...(internal ? [`${APP_NAME}.app/Contents/Resources/INTERNAL_BETA.md`] : []),
    `${APP_NAME}.app/Contents/Resources/app.asar`,
  ]) {
    if (!zipEntries.includes(path)) throw new Error(`required ZIP entry is missing: ${path}`);
  }

  const actualChecksum = sha256File(paths.zipPath);
  const checksumLine = readFileSync(paths.checksumPath, 'utf8').trim();
  const expectedChecksumLine = `${actualChecksum}  ${paths.zipPath.split('/').at(-1)}`;
  if (checksumLine !== expectedChecksumLine) throw new Error('SHA-256 file does not match ZIP artifact');

  if (commandAvailable('/usr/bin/codesign')) {
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', paths.appPath], { stdio: 'pipe' });
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', join(resources, 'bin', 'bridge-server')], { stdio: 'pipe' });
    for (const name of [...TEAM_BINARIES, 'lingxi-cli']) execFileSync('/usr/bin/codesign', ['--verify', '--strict', join(resources, 'bin', name)], { stdio: 'pipe' });
    if (internal) execFileSync('/usr/bin/codesign', ['--verify', '--strict', join(resources, 'bin', DATA_HOST_BINARY)], { stdio: 'pipe' });
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', join(resources, 'bin', 'bun')], { stdio: 'pipe' });
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', join(resources, AUDIO_HELPER_APP)], { stdio: 'pipe' });
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', join(resources, BROKER_RESOURCE_DIRNAME, 'bin', 'lingxi-credential-client')], { stdio: 'pipe' });
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', join(resources, BROKER_RESOURCE_DIRNAME, 'LingXiCredentialBroker.app')], { stdio: 'pipe' });
    const helperBinary = join(resources, AUDIO_HELPER_APP, 'Contents', 'MacOS', AUDIO_HELPER_EXECUTABLE);
    const helperDependencies = execFileSync('/usr/bin/otool', ['-L', helperBinary], { encoding: 'utf8' })
      .split('\n')
      .slice(1)
      .map((line) => line.trim().split(/\s+/)[0])
      .filter(Boolean);
    const externalDependency = helperDependencies.find((dependency) => (
      !dependency.startsWith('/System/Library/') && !dependency.startsWith('/usr/lib/')
    ));
    if (externalDependency) {
      throw new Error(`audio helper has an unbundled dynamic dependency: ${externalDependency}`);
    }
    const teamId = process.env['LINGXI_MAC_TEAM_ID']?.trim();
    if (teamId) {
      verifyIdentifier(paths.appPath, identifiers.desktopBundleId, teamId);
      verifyIdentifier(join(resources, 'bin', 'bridge-server'), identifiers.bridgeServerIdentifier, teamId);
      for (const name of [...TEAM_BINARIES, 'lingxi-cli']) verifyIdentifier(join(resources, 'bin', name), `${identifiers.desktopBundleId}.${name}`, teamId);
      if (internal) verifyIdentifier(join(resources, 'bin', DATA_HOST_BINARY), `${identifiers.desktopBundleId}.${DATA_HOST_BINARY}`, teamId);
      verifyIdentifier(join(resources, 'bin', 'bun'), `${identifiers.desktopBundleId}.mod-compiler`, teamId);
      if (!internal) {
        validateProvisioningProfile(join(contents, 'embedded.provisionprofile'), teamId, identifiers.desktopBundleId);
        validateProvisioningProfile(join(resources, BROKER_RESOURCE_DIRNAME, 'LingXiCredentialBroker.app', 'Contents', 'embedded.provisionprofile'), teamId, identifiers.brokerBundleId);
      }
      validateProvisioningProfile(
        join(resources, AUDIO_HELPER_APP, 'Contents', 'embedded.provisionprofile'),
        teamId,
        audioIdentifiers.bundleId,
      );
      verifyIdentifier(join(resources, AUDIO_HELPER_APP), audioIdentifiers.bundleId, teamId);
      verifyIdentifier(join(resources, BROKER_RESOURCE_DIRNAME, 'bin', 'lingxi-credential-client'), identifiers.clientIdentifier, teamId);
      verifyIdentifier(join(resources, BROKER_RESOURCE_DIRNAME, 'LingXiCredentialBroker.app'), identifiers.brokerBundleId, teamId);
      verifySignedEntitlements(join(resources, AUDIO_HELPER_APP), teamId, audioIdentifiers.bundleId, {
        'com.apple.security.device.audio-input': true,
      });
      verifySignedEntitlements(join(resources, BROKER_RESOURCE_DIRNAME, 'LingXiCredentialBroker.app'), teamId, identifiers.brokerBundleId);
      verifySignedEntitlements(paths.appPath, teamId, identifiers.desktopBundleId, {
        'com.apple.security.device.audio-input': true,
        ...(internal && { 'com.apple.security.device.camera': true }),
        'com.apple.security.automation.apple-events': true,
      });
      verifyTeamIdentifier(join(resources, AUDIO_HELPER_APP, 'Contents', 'MacOS', AUDIO_HELPER_EXECUTABLE), teamId);
      for (const path of findMachOFiles(join(contents, 'Frameworks'))) {
        verifyTeamIdentifier(path, teamId);
      }
    }
  }

  return {
    appPath: paths.appPath,
    appBytes: statSync(paths.appPath).size,
    checksum: actualChecksum,
    zipPath: paths.zipPath,
    zipBytes: statSync(paths.zipPath).size,
  };
  } finally {
    rmSync(extractedApp, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const result = verifyPackage();
    process.stdout.write(`[verify:package] OK ${result.appPath}\n`);
    process.stdout.write(`[verify:package] ZIP ${result.zipBytes} bytes, SHA-256 ${result.checksum}\n`);
  } catch (error) {
    process.stderr.write(`[verify:package] ERROR: ${formatError(error)}\n`);
    process.exitCode = 1;
  }
}
