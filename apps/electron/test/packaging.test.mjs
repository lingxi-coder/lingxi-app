import { extractFile } from '@electron/asar';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

import {
  DEFAULT_SECRET_CANARY,
  FIXED_MTIME_SECONDS,
  artifactPaths,
  assertMacArchitecture,
  macTargetTriple,
  bridgeClientFingerprint,
  buildMacBridgeClient,
  copyProductionDependencies,
  createAsarArchive,
  normalizeTimestamp,
  npmBuildCommand,
  preparePackageOutputRoot,
  resetMacPackageArtifacts,
  repoRoot,
  rewriteInfoPlist,
  runtimePackageJson,
  scanTreeForForbiddenContent,
  tarCommand,
  validatePackageOutputRoot,
  validateZipEntries,
} from '../scripts/package-support.mjs';
import { runningAppCommands, waitForPackagedAppExit } from '../scripts/packaged-app-smoke.mjs';
import { isImBuildInput } from '../scripts/stage-im.mjs';
import {
  BROKER_ALLOWED_CALLERS,
  brokerIdentifiers,
  brokerManifest,
  findMachOFiles,
  signTestElectronFrameworks,
  renderLaunchAgentTemplate,
  resolveSwiftTarget,
  validateProvisioningProfileMetadata,
  validateSignedEntitlements,
} from '../scripts/credential-broker.mjs';
import {
  AUDIO_HELPER_USAGE_DESCRIPTIONS,
  audioHelperIdentifiers,
  ensureAudioHelperResourceLayout,
  writeAudioHelperInfoPlist,
} from '../scripts/audio-helper.mjs';
import { assertSandboxedPreloadBundle, assertLingxiProtocolInfoPlist } from '../scripts/verify-package.mjs';

test('the tested bridge SDK can be reused only with matching source, settings, and emitted files', context => {
  const root = mkdtempSync(join(tmpdir(), 'bridge-fingerprint-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ['src', 'dist']) mkdirSync(join(root, name));
  const files = ['package.json', 'package-lock.json', 'tsconfig.json', 'src/index.ts', 'dist/index.js', 'dist/index.d.ts'];
  for (const file of files) writeFileSync(join(root, file), 'original');
  const built = bridgeClientFingerprint(root);
  assert.match(built, /^[a-f0-9]{64}$/);
  for (const file of files) {
    writeFileSync(join(root, file), 'modified');
    assert.notEqual(bridgeClientFingerprint(root), built, file);
    writeFileSync(join(root, file), 'original');
  }
  assert.equal(bridgeClientFingerprint(root), built);
  rmSync(join(root, 'dist'), { recursive: true });
  assert.equal(bridgeClientFingerprint(root), '');
});

/**
 * A minimal but structurally real Info.plist — the same shape Electron's own
 * template has (an executable name, a bundle identifier, and a permissive
 * usage-description key that `rewriteInfoPlist` is expected to strip). Used
 * instead of copying the actual `node_modules/electron` template so this
 * test does not depend on Electron having been installed, while still
 * exercising the REAL `rewriteInfoPlist` export through the REAL `plutil`
 * binary — the same tool `package-mac.mjs` shells out to when it packages
 * the app for real, and the same tool macOS itself uses to read the bundle.
 */
const SEED_INFO_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleExecutable</key>
	<string>Electron</string>
	<key>CFBundleIdentifier</key>
	<string>com.github.Electron</string>
	<key>NSCameraUsageDescription</key>
	<string>placeholder camera copy from the Electron template</string>
</dict>
</plist>
`;

test('single-path timestamp normalization does not retouch signed descendants', () => {
  const root = mkdtempSync(join(tmpdir(), 'lingxi-timestamp-test-'));
  try {
    const child = join(root, 'signed-resource');
    writeFileSync(child, 'signed payload');
    const childTime = new Date((FIXED_MTIME_SECONDS + 60) * 1000);
    utimesSync(child, childTime, childTime);

    normalizeTimestamp(root);

    assert.equal(Math.floor(statSync(root).mtimeMs / 1000), FIXED_MTIME_SECONDS);
    assert.equal(Math.floor(statSync(child).mtimeMs / 1000), FIXED_MTIME_SECONDS + 60);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('artifact names are versioned and architecture-specific', () => {
  for (const arch of ['arm64', 'x64']) {
    const paths = artifactPaths('/tmp/desktop', { version: '1.2.3' }, undefined, arch);
    const base = `/tmp/desktop/dist/LingXi-Code-1.2.3-mac-${arch}`;
    assert.equal(paths.appPath, join(base, 'LingXi Code.app'));
    assert.equal(paths.zipPath, join(base + '.zip'));
    assert.equal(paths.checksumPath, join(base + '.zip.sha256'));
  }
  assert.throws(() => artifactPaths('/tmp/desktop', { version: '1.2.3' }, undefined, 'ia32'), /unsupported/);
});

test('isolated Flare artifacts resolve under an external output root', () => {
  const outputRoot = mkdtempSync(join(tmpdir(), 'lingxi-flare-artifacts-'));
  try {
    const paths = artifactPaths('/tmp/desktop', { version: '1.2.3' }, outputRoot);
    const canonicalRoot = validatePackageOutputRoot(outputRoot);
    assert.equal(paths.releaseRoot, canonicalRoot);
    assert.equal(paths.appPath, join(canonicalRoot, `LingXi-Code-1.2.3-mac-${process.arch}`, 'LingXi Code.app'));
    assert.equal(paths.zipPath, join(canonicalRoot, `LingXi-Code-1.2.3-mac-${process.arch}.zip`));
    assert.throws(() => validatePackageOutputRoot('relative/output'), /absolute path/);
    assert.throws(() => validatePackageOutputRoot(join(repoRoot, 'dist')), /outside the Product checkout/);
  } finally {
    rmSync(outputRoot, { recursive: true, force: true });
  }
});

test('isolated packaging only resets its versioned app container and artifacts', () => {
  const outputRoot = mkdtempSync(join(tmpdir(), 'lingxi-flare-artifacts-'));
  try {
    const paths = artifactPaths('/tmp/desktop', { version: '1.2.3' }, outputRoot);
    const unrelated = join(outputRoot, 'keep-me.txt');
    writeFileSync(unrelated, 'preserved');
    assert.throws(() => preparePackageOutputRoot(paths), /unrelated entry/);
    assert.equal(readFileSync(unrelated, 'utf8'), 'preserved');
    rmSync(unrelated);

    preparePackageOutputRoot(paths);
    mkdirSync(paths.appContainer, { recursive: true });
    writeFileSync(join(paths.appContainer, 'old-bundle'), 'old');
    writeFileSync(paths.zipPath, 'old zip');
    writeFileSync(paths.checksumPath, 'old checksum');
    writeFileSync(unrelated, 'preserved');

    resetMacPackageArtifacts(paths);

    assert.equal(existsSync(paths.appContainer), true);
    assert.deepEqual(readdirSync(paths.appContainer), []);
    assert.equal(existsSync(paths.zipPath), false);
    assert.equal(existsSync(paths.checksumPath), false);
    assert.equal(readFileSync(unrelated, 'utf8'), 'preserved');
  } finally {
    rmSync(outputRoot, { recursive: true, force: true });
  }
});

test('packaged smoke refuses to continue when the process-list guard cannot run', () => {
  assert.throws(
    () => runningAppCommands(() => { throw new Error('ps denied'); }),
    /cannot inspect running LingXi Code processes; refusing packaged smoke: ps denied/,
  );
});

test('packaged smoke checks executable paths without matching shell arguments or Electron helpers', () => {
  const app = '/Volumes/Test Directory/LingXi Code.app/Contents/MacOS/LingXi Code';
  const rows = runningAppCommands((file, args) => {
    assert.equal(file, '/bin/ps');
    const includeArgs = args.includes('pid=,command=');
    assert.ok(args.includes('-axww'), 'long application paths must not be truncated');
    assert.ok(args.includes('pid=,comm='));
    return [
      `  34 ${app}`,
      `  35 /bin/zsh${includeArgs ? ` -c grep '${app}'` : ''}`,
      '  36 /Applications/LingXi Code.app/Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper',
      '  37 LingXi Code',
      `  38 ${app} Helper`,
      '',
    ].join('\n');
  });
  assert.deepEqual(rows, [`34 ${app}`, '37 LingXi Code']);
});

test('runtime packages omit README author paths while retaining legal notices', () => {
  for (const files of [undefined, ['runtime.js', 'readme.md', 'LICENSE', 'NOTICE']]) {
    const root = mkdtempSync(join(tmpdir(), 'lingxi-runtime-docs-'));
    try {
      const source = join(root, 'node_modules', 'fixture');
      mkdirSync(source, { recursive: true });
      writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', files }));
      writeFileSync(join(source, 'runtime.js'), 'export const ready = true;');
      writeFileSync(join(source, 'readme.md'), 'Example: /Users/example-author/project/');
      writeFileSync(join(source, 'LICENSE'), 'MIT license');
      writeFileSync(join(source, 'NOTICE'), 'Copyright fixture authors');
      const destination = join(root, 'output', 'node_modules');
      copyProductionDependencies({ fixture: '1.0.0' }, root, destination);
      assert.equal(existsSync(join(destination, 'fixture', 'readme.md')), false);
      assert.equal(existsSync(join(destination, 'fixture', 'runtime.js')), true);
      assert.equal(readFileSync(join(destination, 'fixture', 'LICENSE'), 'utf8'), 'MIT license');
      assert.equal(readFileSync(join(destination, 'fixture', 'NOTICE'), 'utf8'), 'Copyright fixture authors');
      scanTreeForForbiddenContent(destination);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('runtime dependency copy omits only verified Firebase debug maps', () => {
  const root = mkdtempSync(join(tmpdir(), 'lingxi-runtime-firebase-'));
  try {
    const destination = join(root, 'output', 'node_modules');
    const names = ['firebase', '@firebase/firestore', 'fixture'];
    for (const name of names) {
      const source = join(root, 'node_modules', name);
      mkdirSync(join(source, 'dist', 'nested'), { recursive: true });
      writeFileSync(join(source, 'package.json'), JSON.stringify({
        name, version: '1.0.0', files: ['/firebase*.map', '/firebase*.js', 'dist/**/*', './dist/nested/declared.js.map'],
      }));
      for (const file of ['firebase.js', 'firebase-firestore.js', 'firebase.js.map', 'dist/nested/runtime.cjs', 'dist/nested/runtime.cjs.map',
        'dist/nested/tiles.map', 'dist/nested/declared.js.map', 'LICENSE']) writeFileSync(join(source, file), 'fixture');
    }
    copyProductionDependencies(Object.fromEntries(names.map(name => [name, '1.0.0'])), root, destination);
    for (const name of names) {
      const installed = join(destination, name);
      assert.equal(existsSync(join(installed, 'firebase.js.map')), name !== 'firebase');
      assert.equal(existsSync(join(installed, 'dist/nested/runtime.cjs.map')), name !== '@firebase/firestore');
      for (const file of ['firebase.js', 'firebase-firestore.js', 'dist/nested/runtime.cjs', 'dist/nested/tiles.map', 'dist/nested/declared.js.map', 'LICENSE']) {
        assert.equal(readFileSync(join(installed, file), 'utf8'), 'fixture');
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runtime dependency copy expands package file globs by copying installed payload', () => {
  const root = mkdtempSync(join(tmpdir(), 'lingxi-dependency-test-'));
  try {
    const packageRoot = join(root, 'node_modules', 'fixture');
    mkdirSync(join(packageRoot, 'lib'), { recursive: true });
    writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({
      name: 'fixture',
      version: '1.0.0',
      files: ['/lib/*.js'],
    }));
    writeFileSync(join(packageRoot, 'lib', 'runtime.js'), 'export const ready = true;');

    const destination = join(root, 'output', 'node_modules');
    copyProductionDependencies({ fixture: '1.0.0' }, root, destination);

    assert.equal(existsSync(join(destination, 'fixture', 'lib', 'runtime.js')), true);
    writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({
      name: 'fixture', version: '1.0.0', files: ['/../outside'],
    }));
    assert.throws(
      () => copyProductionDependencies({ fixture: '1.0.0' }, root, join(root, 'unsafe')),
      /unsafe package files entry/,
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('runtime dependency copy omits conflicting declaration-only packages', () => {
  const root = mkdtempSync(join(tmpdir(), 'lingxi-types-test-'));
  try {
    for (const [name, version] of [['first', '3.0.3'], ['second', '2.0.11']]) {
      const packageRoot = join(root, 'node_modules', name);
      const typesRoot = join(packageRoot, 'node_modules', '@types', 'unist');
      mkdirSync(typesRoot, { recursive: true });
      writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({
        name, version: '1.0.0', dependencies: { '@types/unist': version },
      }));
      writeFileSync(join(packageRoot, 'index.js'), 'module.exports = 42;');
      writeFileSync(join(typesRoot, 'package.json'), JSON.stringify({ name: '@types/unist', version }));
    }
    const destination = join(root, 'output', 'node_modules');
    copyProductionDependencies({ first: '1.0.0', second: '1.0.0' }, root, destination);
    assert.equal(existsSync(join(destination, '@types')), false);
    for (const name of ['first', 'second']) {
      assert.equal(existsSync(join(destination, name, 'index.js')), true);
      assert.deepEqual(JSON.parse(readFileSync(join(destination, name, 'package.json'))).dependencies, {});
    }
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('renderer bundles stay out of the main process dependency tree and ASAR copy lists', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8')).packages;
  assert.deepEqual(lock[''].dependencies, manifest.dependencies);
  assert.deepEqual(lock[''].devDependencies, manifest.devDependencies);
  for (const name of ['@xterm/addon-fit', '@xterm/xterm', 'livekit-client', '@dnd-kit/dom', '@dnd-kit/react',
    'qrcode-generator', 'react-markdown', 'rehype-raw', 'rehype-sanitize', 'remark-gfm', 'highlight.js']) {
    assert.equal(manifest.dependencies[name], undefined, name);
    assert.ok(manifest.devDependencies[name], name);
    assert.equal(lock[`node_modules/${name}`].dev, true, name);
  }
  for (const name of ['@lingxi/bridge-client', '@lingxi/local-app-agui', '@modelcontextprotocol/sdk', 'firebase', 'lru-cache', 'zod']) {
    assert.ok(manifest.dependencies[name], name);
    assert.notEqual(lock[`node_modules/${name}`].dev, true, name);
  }
});

test('runtime manifests discard development-only install metadata', () => {
  const runtime = runtimePackageJson({
    name: 'fixture',
    version: '1.0.0',
    main: 'index.js',
    files: ['dist'],
    scripts: { test: 'false' },
    dependencies: { ws: '1.0.0', '@types/unist': '3.0.3' },
    devDependencies: { typescript: '1.0.0' },
  });
  assert.deepEqual(runtime, {
    name: 'fixture',
    version: '1.0.0',
    main: 'index.js',
    dependencies: { ws: '1.0.0' },
  });
});

test('sandboxed preload accepts Electron only and rejects package requires', () => {
  assert.doesNotThrow(() => assertSandboxedPreloadBundle(`const { ipcRenderer } = require("electron");`));
  assert.throws(
    () => assertSandboxedPreloadBundle(`require("electron"); require("@lingxi/bridge-client/protocol");`),
    /unsupported external require\(s\): @lingxi\/bridge-client\/protocol/,
  );
});

test('architecture validation requires the native Mach-O slice on Intel and Apple silicon', () => {
  for (const [arch, slice, other, triple] of [
    ['arm64', 'arm64', 'x86_64', 'aarch64-apple-darwin'],
    ['x64', 'x86_64', 'arm64', 'x86_64-apple-darwin'],
  ]) {
    assert.equal(macTargetTriple(arch), triple);
    assert.doesNotThrow(() => assertMacArchitecture([slice], 'fixture', arch));
    assert.doesNotThrow(() => assertMacArchitecture('x86_64 arm64', 'fixture', arch));
    assert.throws(() => assertMacArchitecture([other], 'fixture', arch), new RegExp(slice + ' is required'));
  }
  assert.throws(() => macTargetTriple('ia32'), /unsupported/);
});

test('credential broker packaging resolves Swift targets for both macOS CLI triples', () => {
  assert.equal(resolveSwiftTarget('aarch64-apple-darwin'), 'arm64-apple-macos13.0');
  assert.equal(resolveSwiftTarget('x86_64-apple-darwin'), 'x86_64-apple-macos13.0');
  assert.equal(resolveSwiftTarget('x86_64-unknown-linux-musl'), null);
});

test('credential broker requests cryptographic signing information before reading TeamIdentifier', () => {
  const source = readFileSync(join(
    repoRoot,
    'apps',
    'electron',
    'native',
    'credential-broker',
    'BrokerCommon.swift',
  ), 'utf8');
  assert.match(
    source,
    /SecCodeCopySigningInformation\([\s\S]{0,160}SecCSFlags\(rawValue: kSecCSSigningInformation\)/,
  );
  assert.doesNotMatch(source, /SecCodeCopySigningInformation\(staticCode, SecCSFlags\(\), &info\)/);
  assert.match(source, /current code signature does not contain a TeamIdentifier/);
});

test('credential broker replaces a same-version installed bundle when its signed code changes', () => {
  const commonSource = readFileSync(join(
    repoRoot,
    'apps',
    'electron',
    'native',
    'credential-broker',
    'BrokerCommon.swift',
  ), 'utf8');
  const clientSource = readFileSync(join(
    repoRoot,
    'apps',
    'electron',
    'native',
    'credential-broker',
    'CredentialClientMain.swift',
  ), 'utf8');

  assert.match(commonSource, /func codeDirectoryHash\([\s\S]*kSecCodeInfoUnique/);
  assert.match(
    clientSource,
    /case \.orderedSame:[\s\S]*codeDirectoryHash\(at: installedBundle\)[\s\S]*codeDirectoryHash\(at: packaged\.appBundle\)/,
  );
});

test('nested signing discovery includes Mach-O binaries and excludes ordinary resources', { skip: process.platform !== 'darwin' && 'requires native macOS binaries and plutil' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'lingxi-macho-test-'));
  try {
    const binary = join(root, 'helper');
    const resource = join(root, 'resource.txt');
    copyFileSync('/bin/echo', binary);
    writeFileSync(resource, 'not executable code');
    assert.deepEqual(findMachOFiles(root), [binary]);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('credential broker manifest stays metadata-only and caller allowlist stays narrow', () => {
  assert.deepEqual(brokerManifest('1.2.3'), {
    version: '1.2.3',
    protocol_version: 1,
    channel: 'production',
  });
  assert.deepEqual(BROKER_ALLOWED_CALLERS, [
    'com.lingxi.code',
    'com.lingxi.code.cli',
  ]);
  assert.deepEqual(brokerIdentifiers('development'), {
    brokerBundleId: 'com.lingxi.code.credential-broker.development',
    clientIdentifier: 'com.lingxi.code.credential-client.development',
    bridgeServerIdentifier: 'com.lingxi.code.bridge-server.development',
    desktopBundleId: 'com.lingxi.code.development',
    machService: 'com.lingxi.code.credential-broker.development',
    allowedCallers: [
      'com.lingxi.code.development',
      'com.lingxi.code.cli.development',
    ],
  });
});

test('credential broker admits only the plugin-secret service in its matching channel', () => {
  const source = readFileSync(join(
    repoRoot,
    'apps/electron/native/credential-broker/CredentialBrokerMain.swift',
  ), 'utf8');
  assert.match(source, /"com\.lingxi\.plugin-secrets\.v1"/);
  assert.match(source, /"com\.lingxi\.plugin-secrets\.v1\.development"/);
  assert.match(source, /service == pluginSecretService/);
  assert.doesNotMatch(source, /service\.hasPrefix\([^\n]*plugin/i);
});

test('audio helper identifiers follow the desktop packaging channel split', () => {
  assert.deepEqual(audioHelperIdentifiers('production'), {
    bundleId: 'com.lingxi.code.audio-helper',
    desktopBundleId: 'com.lingxi.code',
  });
  assert.deepEqual(audioHelperIdentifiers('development'), {
    bundleId: 'com.lingxi.code.audio-helper.development',
    desktopBundleId: 'com.lingxi.code.development',
  });
  assert.throws(() => audioHelperIdentifiers('staging'), /unsupported audio helper channel/);
});

test('audio helper resource layout and plist declare the expected macOS voice permissions', { skip: process.platform !== 'darwin' && 'requires native macOS binaries and plutil' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'lingxi-audio-helper-test-'));
  try {
    const contents = join(root, 'LingXiAudioHelper.app', 'Contents');
    const macOS = join(contents, 'MacOS');
    mkdirSync(macOS, { recursive: true });
    writeFileSync(join(macOS, 'LingXiAudioHelper'), 'placeholder');
    writeAudioHelperInfoPlist(contents, {
      bundleId: 'com.lingxi.code.audio-helper.development',
      version: '9.9.9',
    });

    ensureAudioHelperResourceLayout(root);

    const plist = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', join(contents, 'Info.plist')], {
      encoding: 'utf8',
    }));
    assert.equal(plist.CFBundleIdentifier, 'com.lingxi.code.audio-helper.development');
    assert.equal(plist.LSUIElement, true);
    assert.equal(plist.NSMicrophoneUsageDescription, AUDIO_HELPER_USAGE_DESCRIPTIONS.microphone);
    assert.equal(plist.NSSpeechRecognitionUsageDescription, AUDIO_HELPER_USAGE_DESCRIPTIONS.speechRecognition);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('audio helper release builds remap local source and debug paths', () => {
  const source = readFileSync(join(import.meta.dirname, '../scripts/audio-helper.mjs'), 'utf8');
  assert.match(source, /-file-prefix-map/);
  assert.match(source, /-debug-prefix-map/);
  assert.match(source, /\$\{repoRoot\}=\/workspace/);
  assert.match(source, /run\('\/usr\/bin\/strip', \['-S', '-x', helperBinary\]\)/);
});

test('Apple Speech is constrained to its on-device recognizer before audio is appended', () => {
  const source = readFileSync(join(import.meta.dirname, '../native/audio-helper/AudioHelperMain.swift'), 'utf8');
  assert.match(source, /recognizer\.supportsOnDeviceRecognition/);
  assert.match(source, /request\.requiresOnDeviceRecognition = true/);
  assert.doesNotMatch(source, /request\.requiresOnDeviceRecognition = false/);
});

test('credential broker launch agent template keeps an install-time executable placeholder', () => {
  const plist = renderLaunchAgentTemplate();
  assert.match(plist, /<key>ProcessType<\/key><string>Adaptive<\/string>/);
  assert.match(plist, /com\.lingxi\.code\.credential-broker/);
  assert.match(plist, /@BROKER_EXECUTABLE_PATH@/);
  assert.doesNotMatch(plist, /Application Support/);
});

test('signed entitlement validation requires the exact team and application identifier', () => {
  const entitlements = {
    'com.apple.application-identifier': 'ABCDEFGHIJ.com.lingxi.code.credential-broker',
    'com.apple.developer.team-identifier': 'ABCDEFGHIJ',
  };
  assert.doesNotThrow(() => validateSignedEntitlements(
    entitlements,
    'ABCDEFGHIJ',
    'com.lingxi.code.credential-broker',
  ));
  assert.throws(() => validateSignedEntitlements(
    entitlements,
    'ZZZZZZZZZZ',
    'com.lingxi.code.credential-broker',
  ), /signed entitlements/);
  assert.throws(() => validateSignedEntitlements(
    entitlements,
    'ABCDEFGHIJ',
    'com.lingxi.code.credential-broker',
    { 'com.apple.security.device.audio-input': true },
  ), /audio-input/);
  assert.doesNotThrow(() => validateSignedEntitlements(
    { ...entitlements, 'com.apple.security.device.audio-input': true },
    'ABCDEFGHIJ',
    'com.lingxi.code.credential-broker',
    { 'com.apple.security.device.audio-input': true },
  ));
});

test('provisioning profile validation rejects an iOS profile before macOS signing starts', () => {
  const profile = {
    TeamIdentifier: ['ABCDEFGHIJ'],
    Platform: ['OSX'],
    ExpirationDate: '2030-01-01T00:00:00Z',
    Entitlements: {
      'com.apple.application-identifier': 'ABCDEFGHIJ.com.lingxi.code.development',
    },
  };
  assert.doesNotThrow(() => validateProvisioningProfileMetadata(
    profile,
    'ABCDEFGHIJ',
    'com.lingxi.code.development',
    Date.parse('2029-01-01T00:00:00Z'),
  ));
  assert.throws(() => validateProvisioningProfileMetadata(
    { ...profile, Platform: ['iOS'] },
    'ABCDEFGHIJ',
    'com.lingxi.code.development',
    Date.parse('2029-01-01T00:00:00Z'),
  ), /macOS/);
});

test('ZIP validation rejects traversal and entries outside the app', () => {
  assert.doesNotThrow(() => validateZipEntries([
    'LingXi Code.app',
    'LingXi Code.app/Contents/Info.plist',
  ]));
  assert.throws(() => validateZipEntries(['../payload']), /unsafe ZIP entry/);
  assert.throws(() => validateZipEntries(['unrelated.txt']), /outside LingXi Code.app/);
});

test('Connect staging preserves runtime entries, manifests and license notices', () => {
  for (const path of ['zod/src/v4/classic/tests/array.test.ts', 'undici/docs/docs/api/Agent.md',
    '@modelcontextprotocol/sdk/dist/esm/examples/client/basic.js', 'sdk/types.d.cts', 'lib/index.js.map'])
    assert.ok(isImBuildInput(path), path);
  for (const path of ['zod/src/v4/index.ts', 'undici/docs/LICENSE', 'undici/lib/api/index.js',
    '@modelcontextprotocol/sdk/dist/esm/client/stdio.js', '@modelcontextprotocol/sdk/dist/esm/examples/LICENSE',
    'other/examples/client.js', '@larksuiteoapi/node-sdk/lib/index.js', 'zod/package.json'])
    assert.equal(isImBuildInput(path), false, path);
});

test('package scanning isolates files but detects content crossing the read buffer boundary', () => {
  const root = mkdtempSync(join(tmpdir(), 'connect-scan-'));
  try {
    const rules = [{ label: 'fixture', pattern: /left-right/g }];
    writeFileSync(join(root, 'a'), 'x'.repeat(1024 * 1024 - 5) + 'left-');
    writeFileSync(join(root, 'b'), 'right');
    assert.doesNotThrow(() => scanTreeForForbiddenContent(root, rules));
    writeFileSync(join(root, 'a'), 'right', { flag: 'a' });
    assert.throws(() => scanTreeForForbiddenContent(root, rules), /fixture found/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('package scanning rejects developer paths and an obvious secret canary', () => {
  const root = mkdtempSync(join(tmpdir(), 'lingxi-package-test-'));
  try {
    writeFileSync(join(root, 'safe.txt'), 'portable fixture');
    assert.doesNotThrow(() => scanTreeForForbiddenContent(root, [
      { label: 'secret canary', pattern: new RegExp(DEFAULT_SECRET_CANARY, 'g') },
    ]));
    writeFileSync(join(root, 'unsafe.txt'), DEFAULT_SECRET_CANARY);
    assert.throws(
      () => scanTreeForForbiddenContent(root, [
        { label: 'secret canary', pattern: new RegExp(DEFAULT_SECRET_CANARY, 'g') },
      ]),
      /secret canary found/,
    );
    writeFileSync(join(root, 'unsafe.txt'), '/Users/example/Projects/private/source.ts');
    assert.throws(
      () => scanTreeForForbiddenContent(root),
      /absolute macOS user path found/,
    );
    writeFileSync(join(root, 'unsafe.txt'), '/Users/example/.cargo/registry/src/private.rs');
    assert.throws(
      () => scanTreeForForbiddenContent(root),
      /absolute macOS user path found/,
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('package scanning permits the public source prefix embedded by the official sherpa archive', () => {
  const root = mkdtempSync(join(tmpdir(), 'lingxi-package-sherpa-path-'));
  try {
    writeFileSync(
      join(root, 'upstream.txt'),
      [
        '/Users/runner/work/sherpa-onnx/sherpa-onnx/sherpa-onnx/csrc/offline-recognizer.cc',
        '/Users/runner/work/onnxruntime-libs/onnxruntime-libs/onnxruntime/core/framework/session_state.cc',
      ].join('\n'),
    );
    assert.doesNotThrow(() => scanTreeForForbiddenContent(root));
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('the rewritten outer app Info.plist declares real native voice usage', { skip: process.platform !== 'darwin' && 'requires native macOS binaries and plutil' }, () => {
  // This does not read back a constant the implementation just wrote: it
  // runs the REAL `rewriteInfoPlist` export against a REAL plist file
  // through the REAL `plutil` binary (the same tool `package-mac.mjs` shells
  // out to when it packages the app, and the same format macOS itself reads
  // at install time), then reads the RESULT back the same way macOS would.
  // A typo, an un-set key, or an XML-unsafe character would surface here as
  // a `plutil` failure or a missing/garbled value, not as a passing test
  // that only inspects source text.
  const root = mkdtempSync(join(tmpdir(), 'lingxi-plist-test-'));
  try {
    const plistPath = join(root, 'Info.plist');
    writeFileSync(plistPath, SEED_INFO_PLIST);

    rewriteInfoPlist(plistPath, '9.9.9');

    const rewritten = execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plistPath], { encoding: 'utf8' });
    const plist = JSON.parse(rewritten);

    const microphoneDescription = plist.NSMicrophoneUsageDescription;
    const speechDescription = plist.NSSpeechRecognitionUsageDescription;
    assert.equal(
      microphoneDescription,
      'LingXi Code uses the microphone for voice input, Flow Mode, or a local app you explicitly authorize. '
      + 'Voice input is transcribed on this Mac. A local app controls how it uses audio after you grant access.',
    );
    assert.equal(
      speechDescription,
      'LingXi Code uses on-device speech recognition to transcribe spoken prompts while you actively use voice input or Flow Mode.',
      'macOS terminates a nested helper speech request when the responsible outer app omits this key',
    );

    // Sanity that this exercised the real rewrite, not a stub: other keys
    // landed, the version was substituted, and camera access describes the
    // Local App consent boundary instead of Electron's generic template.
    assert.equal(plist.CFBundleIdentifier, 'com.lingxi.code');
    assert.equal(plist.CFBundleShortVersionString, '9.9.9');
    assert.equal(plist.NSCameraUsageDescription, 'LingXi Code uses the camera only for a local app you explicitly authorize. You can revoke its access in Apps.');

    rewriteInfoPlist(plistPath, '9.9.9', 'com.lingxi.code', { direct: true });
    const direct = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plistPath], { encoding: 'utf8' }));
    assert.equal('NSCameraUsageDescription' in direct, false);
    assert.doesNotMatch(direct.NSMicrophoneUsageDescription, /local app/i);
    assert.match(direct.NSMicrophoneUsageDescription, /voice input/);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('ASAR is fully readable immediately before synchronous signing or archiving', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lingxi-asar-flush-'));
  try {
    const source = join(root, 'source');
    mkdirSync(source);
    const payload = Buffer.alloc(256 * 1024 + 113, 0x61);
    const manifest = JSON.stringify({ main: 'index.js' });
    writeFileSync(join(source, 'index.js'), payload);
    writeFileSync(join(source, 'package.json'), manifest);
    const archive = join(root, 'app.asar');
    await createAsarArchive(source, archive);
    // No event-loop yield: signing and ZIP creation also read synchronously.
    assert.deepEqual(extractFile(archive, 'index.js'), payload);
    assert.equal(extractFile(archive, 'package.json').toString(), manifest);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test('runtime dependency copy handles overlapping Firebase-style globs without copying nested dependencies twice', () => {
  const root = mkdtempSync(join(tmpdir(), 'lingxi-firebase-payload-'));
  try {
    const source = join(root, 'node_modules', 'fixture');
    mkdirSync(join(source, 'compat'), { recursive: true });
    mkdirSync(join(source, 'node_modules', 'unused'), { recursive: true });
    writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', files: ['**/dist/**/*', '**/package.json', 'compat/index.d.ts'] }));
    writeFileSync(join(source, 'compat', 'index.d.ts'), 'export {};');
    writeFileSync(join(source, 'firebase-auth.js'), 'export const ready = true;');
    writeFileSync(join(source, 'node_modules', 'unused', 'index.js'), 'must not be copied');
    const destination = join(root, 'output', 'node_modules');
    copyProductionDependencies({ fixture: '1.0.0' }, root, destination);
    assert.equal(readFileSync(join(destination, 'fixture', 'compat', 'index.d.ts'), 'utf8'), 'export {};');
    assert.equal(existsSync(join(destination, 'fixture', 'firebase-auth.js')), true);
    assert.equal(existsSync(join(destination, 'fixture', 'node_modules')), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('macOS package verification requires the actual signed bundle to declare lingxi', { skip: process.platform !== 'darwin' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'lingxi-protocol-plist-'));
  try {
    const plistPath = join(root, 'Info.plist');
    writeFileSync(plistPath, SEED_INFO_PLIST);
    rewriteInfoPlist(plistPath, '0.1.0');
    assertLingxiProtocolInfoPlist(plistPath);
    execFileSync('/usr/bin/plutil', ['-replace', 'CFBundleURLTypes', '-json', '[{"CFBundleURLSchemes":["wrong-scheme"]}]', plistPath]);
    assert.throws(() => assertLingxiProtocolInfoPlist(plistPath), /does not register lingxi/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test('packaged quit observes exit emitted while the quit request is awaiting CDP', async () => {
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
  await waitForPackagedAppExit(child, async () => {
    assert.equal(child.listenerCount('exit'), 1);
    child.emit('exit', 0, null);
    // Keep fields unset to ensure the already emitted event, rather than a
    // later state check, satisfies the wait.
    await Promise.resolve();
  });
  assert.equal(child.listenerCount('exit'), 0);
});

test('packaged quit skips exited processes and removes listeners when requesting quit fails', async () => {
  const exited = Object.assign(new EventEmitter(), { exitCode: 0, signalCode: null });
  await waitForPackagedAppExit(exited, () => { throw new Error('quit should not run'); });
  const running = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
  await assert.rejects(waitForPackagedAppExit(running, async () => { throw new Error('quit failed'); }), /quit failed/);
  assert.equal(running.listenerCount('exit'), 0);
});

test('runtime dependency copy preserves nested versions and their actual Node resolution', () => {
  const root = mkdtempSync(join(tmpdir(), 'lingxi-runtime-versions-'));
  const writePackage = (path, name, version, dependencies, code) => {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'package.json'), JSON.stringify({ name, version, main: 'index.cjs', dependencies }));
    writeFileSync(join(path, 'index.cjs'), code);
  };
  try {
    writePackage(join(root, 'node_modules', 'sdk'), 'sdk', '1.0.0', { shared: '^1' }, "module.exports = require('shared');");
    writePackage(join(root, 'node_modules', 'server'), 'server', '1.0.0', { shared: '^2' }, "module.exports = require('shared');");
    writePackage(join(root, 'node_modules', 'shared'), 'shared', '1.0.0', { sdk: '*' }, "module.exports = 'one';");
    writePackage(join(root, 'node_modules', 'server', 'node_modules', 'shared'), 'shared', '2.0.0', {}, "module.exports = 'two';");
    const target = join(root, 'output', 'node_modules');
    copyProductionDependencies({ sdk: '1.0.0', server: '1.0.0' }, root, target);
    const load = createRequire(join(root, 'output', 'entry.cjs'));
    assert.equal(load('sdk'), 'one');
    assert.equal(load('server'), 'two');
    assert.equal(JSON.parse(readFileSync(join(target, 'shared', 'package.json'))).version, '1.0.0');
    assert.equal(JSON.parse(readFileSync(join(target, 'server', 'node_modules', 'shared', 'package.json'))).version, '2.0.0');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('runtime dependency copy preserves linked workspace scopes and dependency cycles', () => {
  const root = mkdtempSync(join(tmpdir(), 'lingxi-workspace-runtime-'));
  const linked = join(root, 'workspace');
  const writePackage = (path, name, version, dependencies, code) => {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'package.json'), JSON.stringify({ name, version, main: 'index.cjs', dependencies }));
    writeFileSync(join(path, 'index.cjs'), code);
  };
  try {
    writePackage(linked, 'linked', '1.0.0', { shared: '^2' }, "module.exports = require('shared');");
    writePackage(join(linked, 'node_modules', 'shared'), 'shared', '2.0.0', { linked: '*' }, "module.exports = 'two';");
    writePackage(join(root, 'node_modules', 'shared'), 'shared', '1.0.0', {}, "module.exports = 'one';");
    symlinkSync(linked, join(root, 'node_modules', 'linked'), 'dir');
    symlinkSync(linked, join(linked, 'node_modules', 'linked'), 'dir');
    const target = join(root, 'output', 'node_modules');
    copyProductionDependencies({ linked: '1.0.0', shared: '1.0.0' }, root, target);
    const load = createRequire(join(root, 'output', 'entry.cjs'));
    assert.equal(load('linked'), 'two');
    assert.equal(load('shared'), 'one');
    assert.equal(existsSync(join(target, 'linked', 'node_modules', 'shared', 'node_modules', 'linked')), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ad hoc packaging seals an unsigned Electron renderer helper', { skip: process.platform !== 'darwin' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'electron-unsigned-'));
  try {
    const helper = join(root, 'Electron Helper (Renderer).app');
    const contents = join(helper, 'Contents');
    const binary = join(contents, 'MacOS', 'Renderer');
    mkdirSync(join(contents, 'MacOS'), { recursive: true });
    copyFileSync('/usr/bin/true', binary);
    writeFileSync(join(contents, 'Info.plist'), `<plist version="1.0"><dict>
      <key>CFBundleIdentifier</key><string>test.renderer</string>
      <key>CFBundleExecutable</key><string>Renderer</string>
      <key>CFBundlePackageType</key><string>APPL</string>
    </dict></plist>`);
    const verify = () => execFileSync('/usr/bin/codesign', ['--verify', '--strict', helper], { stdio: 'pipe' });
    execFileSync('/usr/bin/codesign', ['--remove-signature', binary]);
    assert.throws(verify);
    signTestElectronFrameworks(root);
    verify();
    assert.ok(existsSync(join(contents, '_CodeSignature', 'CodeResources')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Windows packaging runs npm via Node with a single unquoted script path', () => {
  const node = 'C:/Program Files/nodejs/node.exe';
  const cli = 'D:/User Tools/npm/bin/npm-cli.js';
  assert.deepEqual(npmBuildCommand('win32', node, cli), [node, [cli, 'run', 'build']]);
  for (const entry of [undefined, 'npm.cmd', './npm-cli.js']) {
    assert.deepEqual(npmBuildCommand('win32', node, entry),
      [node, ['C:/Program Files/nodejs/node_modules/npm/bin/npm-cli.js'.replaceAll('/', '\\'), 'run', 'build']]);
  }
  assert.deepEqual(npmBuildCommand('darwin', node), ['npm', ['run', 'build']]);
  assert.deepEqual(npmBuildCommand('linux', node), ['npm', ['run', 'build']]);
});

test('Windows packaging does not use the tar of Git Bash', () => {
  assert.equal(tarCommand('win32', 'C:\\WINDOWS'), 'C:\\WINDOWS\\System32\\tar.exe');
  assert.equal(tarCommand('darwin'), 'tar');
  assert.equal(tarCommand('linux'), 'tar');
});

test('fast mac bridge SDK reuse checks the compiler, installed dependencies and all emitted files', t => {
  const root = mkdtempSync(join(tmpdir(), 'bridge-mac-fast-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['src', 'dist', 'node_modules/.bin', 'node_modules/typescript/bin', 'node_modules/typescript/lib']) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  const files = ['package.json', 'package-lock.json', 'tsconfig.json', 'src/api.ts',
    'node_modules/.package-lock.json', 'node_modules/typescript/package.json',
    'node_modules/typescript/bin/tsc', 'node_modules/typescript/lib/tsc.js', 'node_modules/typescript/lib/_tsc.js'];
  for (const file of files) writeFileSync(join(root, file), 'original');
  symlinkSync('../typescript/bin/tsc', join(root, 'node_modules/.bin/tsc'));
  let calls = 0;
  const output = ['dist/index.js', 'dist/index.d.ts', 'dist/api.js', 'dist/api.d.ts.map'];
  const run = (fast = true) => buildMacBridgeClient(root, fast, () => {
    calls++;
    for (const file of output) writeFileSync(join(root, file), 'compiled');
  });
  run();
  run();
  assert.equal(calls, 1);
  for (const file of [...files, ...output]) {
    const count = calls;
    writeFileSync(join(root, file), 'changed!');
    run();
    run();
    assert.equal(calls, count + 1, file);
  }
  const count = calls;
  rmSync(join(root, 'dist/api.js'));
  run();
  assert.equal(calls, count + 1);
  run(false);
  run(false);
  assert.equal(calls, count + 3, 'release builds never consume the fast cache');
  writeFileSync(join(root, 'src/api.ts'), 'another change');
  assert.throws(() => buildMacBridgeClient(root, true, () => { throw new Error('tsc failed'); }), /tsc failed/);
  run();
  assert.equal(calls, count + 4, 'failed builds do not refresh the receipt');
  rmSync(join(root, 'node_modules/.package-lock.json'));
  run();
  run();
  assert.equal(calls, count + 6, 'missing installation identity disables reuse');
});
