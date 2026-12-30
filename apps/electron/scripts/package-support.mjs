import { createPackage } from '@electron/asar';
import { finished } from 'node:stream/promises';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  cpSync,
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';

export const APP_NAME = 'LingXi Code';
export const BUNDLE_ID = 'com.lingxi.code';
export const TARGET_ARCH = process.arch;
export const DEFAULT_SECRET_CANARY = 'LINGXI_SECRET_CANARY_DO_NOT_PACKAGE';

/**
 * macOS shows this string verbatim in the microphone permission dialog, so
 * it has to be concrete about what the app actually does — vague copy
 * ("this app needs microphone access") is both bad UX and a common App
 * Store rejection reason.
 *
 * Native voice requests execute in the bundled helper, but macOS can assign
 * the TCC responsibility chain to this outer application. Both bundles must
 * therefore carry accurate microphone and Speech usage descriptions.
 *
 * Exported (rather than inlined into `rewriteInfoPlist`'s replacement map)
 * so `verify-package.mjs`'s static check on the ACTUAL packaged
 * `Info.plist` asserts against this same constant instead of a second,
 * independently-typed copy that could silently drift from it.
 */
export const NS_MICROPHONE_USAGE_DESCRIPTION =
  'LingXi Code uses the microphone for voice input, Flow Mode, or a local app you explicitly authorize. '
  + 'Voice input is transcribed on this Mac. A local app controls how it uses audio after you grant access.';
export const DIRECT_MICROPHONE_USAGE_DESCRIPTION =
  'LingXi Code uses the microphone for voice input, Flow Mode and voice conversations when you start them.';
export const IM_AUTOMATION_USAGE = 'LingXi uses Messages to reply to allowed contacts when you enable the iMessage channel.';
export const NS_CAMERA_USAGE_DESCRIPTION =
  'LingXi Code uses the camera only for a local app you explicitly authorize. You can revoke its access in Apps.';
export const NS_SPEECH_RECOGNITION_USAGE_DESCRIPTION =
  'LingXi Code uses on-device speech recognition to transcribe spoken prompts while you actively use voice input or Flow Mode.';
export const FIXED_MTIME_SECONDS = Number(process.env['SOURCE_DATE_EPOCH'] ?? 946684800);
export const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const repoRoot = resolve(packageRoot, '..', '..');
export const PACKAGE_OUTPUT_ROOT_ENV = 'LINGXI_PACKAGE_OUTPUT_ROOT';
const PACKAGE_OUTPUT_ROOT_MARKER = '.lingxi-package-output-root';
const PACKAGE_OUTPUT_ROOT_MARKER_CONTENT = 'lingxi-package-output-root-v1\n';

export function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function isPathWithin(parent, candidate) {
  const relativePath = relative(parent, candidate);
  return relativePath === ''
    || (relativePath !== '..' && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath));
}

function resolvePossiblyMissingPath(path) {
  const absolute = resolve(path);
  let ancestor = absolute;
  const suffix = [];
  for (;;) {
    try {
      const metadata = lstatSync(ancestor);
      if (ancestor === absolute && metadata.isSymbolicLink()) {
        throw new Error('package output root must not be a symbolic link');
      }
      if (suffix.length > 0 && !metadata.isDirectory()) {
        throw new Error('package output root has a non-directory path component');
      }
      return resolve(realpathSync.native(ancestor), ...suffix);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      const parent = dirname(ancestor);
      if (parent === ancestor) throw new Error('cannot resolve package output root');
      suffix.unshift(basename(ancestor));
      ancestor = parent;
    }
  }
}

export function validatePackageOutputRoot(outputRoot, projectRoot = repoRoot) {
  if (
    typeof outputRoot !== 'string'
    || outputRoot.length === 0
    || outputRoot.includes('\0')
    || outputRoot.includes('\n')
    || outputRoot.includes('\r')
  ) {
    throw new Error('package output root must be a non-empty absolute path');
  }
  if (!isAbsolute(outputRoot)) {
    throw new Error('package output root must be an absolute path');
  }
  const resolvedRoot = resolvePossiblyMissingPath(outputRoot);
  const canonicalProjectRoot = realpathSync.native(projectRoot);
  if (
    isPathWithin(canonicalProjectRoot, resolvedRoot)
    || isPathWithin(resolvedRoot, canonicalProjectRoot)
  ) {
    throw new Error('package output root must be isolated outside the Product checkout');
  }
  return resolvedRoot;
}

export function preparePackageOutputRoot(paths) {
  const outputRoot = validatePackageOutputRoot(paths.releaseRoot);
  mkdirSync(outputRoot, { recursive: true });
  const rootMetadata = lstatSync(outputRoot);
  if (!rootMetadata.isDirectory() || rootMetadata.isSymbolicLink()) {
    throw new Error('package output root must be a real directory');
  }
  const markerPath = join(outputRoot, PACKAGE_OUTPUT_ROOT_MARKER);
  const allowedEntries = new Set([
    PACKAGE_OUTPUT_ROOT_MARKER,
    paths.stem,
    `${paths.stem}.zip`,
    `${paths.stem}.zip.sha256`,
  ]);
  const entries = readdirSync(outputRoot);
  for (const entry of entries) {
    if (!allowedEntries.has(entry)) {
      throw new Error(`package output root contains an unrelated entry: ${entry}`);
    }
  }
  if (existsSync(markerPath)) {
    if (lstatSync(markerPath).isSymbolicLink()
      || readFileSync(markerPath, 'utf8') !== PACKAGE_OUTPUT_ROOT_MARKER_CONTENT) {
      throw new Error('package output root marker is invalid');
    }
  } else {
    if (entries.length !== 0) {
      throw new Error('unmarked package output root must be empty');
    }
    writeFileSync(markerPath, PACKAGE_OUTPUT_ROOT_MARKER_CONTENT, { flag: 'wx' });
  }
  return outputRoot;
}

export function resetMacPackageArtifacts(paths) {
  const releaseRoot = resolve(paths.releaseRoot);
  const expectedContainer = join(releaseRoot, paths.stem);
  const expectedAppPath = join(expectedContainer, `${APP_NAME}.app`);
  const expectedZipPath = join(releaseRoot, `${paths.stem}.zip`);
  const expectedChecksumPath = join(releaseRoot, `${paths.stem}.zip.sha256`);
  if (
    resolve(paths.appContainer) !== expectedContainer
    || resolve(paths.appPath) !== expectedAppPath
    || resolve(paths.zipPath) !== expectedZipPath
    || resolve(paths.checksumPath) !== expectedChecksumPath
  ) {
    throw new Error('refusing to reset package paths outside the versioned artifact container');
  }
  for (const path of [paths.appContainer, paths.zipPath, paths.checksumPath]) {
    try {
      if (lstatSync(path).isSymbolicLink()) {
        throw new Error(`refusing to reset a symbolic-link package artifact: ${path}`);
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  resetDirectory(paths.appContainer);
  unlinkIfPresent(paths.zipPath);
  unlinkIfPresent(paths.checksumPath);
}

export function artifactPaths(
  root = packageRoot,
  packageJson = readJson(join(root, 'package.json')),
  outputRoot = process.env[PACKAGE_OUTPUT_ROOT_ENV],
  arch = TARGET_ARCH,
) {
  desktopTarget('darwin', arch);
  const stem = `LingXi-Code-${packageJson.version}-mac-${arch}`;
  const releaseRoot = outputRoot
    ? validatePackageOutputRoot(outputRoot)
    : join(root, 'dist');
  return {
    stem,
    releaseRoot,
    appContainer: join(releaseRoot, stem),
    appPath: join(releaseRoot, stem, `${APP_NAME}.app`),
    zipPath: join(releaseRoot, `${stem}.zip`),
    checksumPath: join(releaseRoot, `${stem}.zip.sha256`),
  };
}

export const DESKTOP_TARGETS = Object.freeze({
  'darwin-arm64': { platform: 'darwin', arch: 'arm64', extension: 'zip' },
  'darwin-x64': { platform: 'darwin', arch: 'x64', extension: 'zip' },
  'win32-x64': { platform: 'win32', arch: 'x64', extension: 'zip' },
  'linux-x64': { platform: 'linux', arch: 'x64', extension: 'tar.gz' },
});

// Electron names Intel Macs x64, while lipo reports the Mach-O slice as x86_64.
export function macBinaryArchitecture(arch) {
  if (arch === 'x64') return 'x86_64';
  if (arch === 'arm64') return arch;
  throw new Error(`unsupported macOS architecture ${arch}`);
}

export function macTargetTriple(arch) {
  return macBinaryArchitecture(arch) === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin';
}

export function desktopTarget(platform, arch) {
  const id = `${platform}-${arch}`;
  const target = DESKTOP_TARGETS[id];
  if (!target) {
    throw new Error(`unsupported Desktop target ${id}; expected ${Object.keys(DESKTOP_TARGETS).join(', ')}`);
  }
  return { ...target, id };
}

export function desktopArtifactPaths(
  root = packageRoot,
  platform,
  arch,
) {
  const target = desktopTarget(platform, arch);
  const releaseRoot = join(root, 'dist');
  const artifactName = `${target.id}.${target.extension}`;
  return {
    ...target,
    releaseRoot,
    stageRoot: join(releaseRoot, 'stage', target.id),
    payloadRoot: join(releaseRoot, 'stage', target.id, target.platform === 'darwin' ? `${APP_NAME}.app` : APP_NAME),
    artifactName,
    artifactPath: join(releaseRoot, artifactName),
    checksumPath: join(releaseRoot, `${artifactName}.sha256`),
    metadataPath: join(releaseRoot, `${target.id}.build-metadata.json`),
  };
}

export function parseDesktopTargetArgs(argv) {
  let platform;
  let arch;
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === '--platform') platform = argv[++index];
    else if (value === '--arch') arch = argv[++index];
    else throw new Error(`unknown package argument: ${value}`);
  }
  if (!platform || !arch) throw new Error('both --platform and --arch are required');
  return desktopTarget(platform, arch);
}

export function runtimePackageJson(source) {
  const {
    devDependencies: _devDependencies,
    scripts: _scripts,
    files: _files,
    packageManager: _packageManager,
    ...runtime
  } = source;
  for (const field of ['dependencies', 'optionalDependencies']) {
    if (runtime[field]) {
      runtime[field] = Object.fromEntries(
        Object.entries(runtime[field]).filter(([name]) => !name.startsWith('@types/')),
      );
    }
  }
  return runtime;
}

// Uploaded overrides and reused artifacts must have the same build-time
// policy as the shell. Probe the staged, signed binary with its actual dylibs.
export function assertBridgeEdition(path, internal = false) {
  const env = { ...process.env };
  const runtime = join(dirname(path), '..', 'gstreamer');
  if (process.platform === 'linux') env.LD_LIBRARY_PATH = join(runtime, 'lib');
  if (process.platform === 'win32') env.PATH = [join(runtime, 'bin'), env.PATH].filter(Boolean).join(';');
  const edition = execFileSync(path, ['--desktop-edition'], {
    env, encoding: 'utf8', timeout: 10_000, windowsHide: true, maxBuffer: 4096, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const required = internal ? 'internal' : 'release';
  if (edition !== required) throw new Error(`Expected a ${required} bridge-server build`);
}

export function assertMacArchitecture(architectures, label, arch = TARGET_ARCH) {
  const expected = macBinaryArchitecture(arch);
  const values = Array.isArray(architectures)
    ? architectures
    : String(architectures).trim().split(/\s+/).filter(Boolean);
  if (!values.includes(expected)) {
    throw new Error(`${label} has architecture ${values.join(', ') || 'unknown'}; ${expected} is required`);
  }
}

function readHeader(fd, position, size) {
  const bytes = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const count = readSync(fd, bytes, offset, size - offset, position + offset);
    if (!count) return null;
    offset += count;
  }
  return bytes;
}

export function assertPortableBinaryArchitecture(path, target, label) {
  const fd = openSync(path, 'r');
  try {
    if (target.platform === 'linux') {
      const elf = readHeader(fd, 0, 20);
      if (!elf || elf.readUInt32BE(0) !== 0x7f454c46) throw new Error(`${label} is not an ELF executable`);
      const expected = target.arch === 'arm64' ? 0xb7 : 0x3e;
      if (elf.readUInt16LE(18) !== expected) throw new Error(`${label} is not linux-${target.arch}`);
      return;
    }
    const dos = readHeader(fd, 0, 64);
    if (!dos || dos.readUInt16BE(0) !== 0x4d5a) throw new Error(`${label} is not a PE executable`);
    const pe = readHeader(fd, dos.readUInt32LE(0x3c), 6);
    if (!pe || pe.readUInt32BE(0) !== 0x50450000) throw new Error(`${label} has an invalid PE header`);
    const expected = target.arch === 'arm64' ? 0xaa64 : 0x8664;
    if (pe.readUInt16LE(4) !== expected) throw new Error(`${label} is not win32-${target.arch}`);
  } finally {
    closeSync(fd);
  }
}

export function binaryArchitectures(path) {
  try {
    return execFileSync('/usr/bin/lipo', ['-archs', path], { encoding: 'utf8' }).trim().split(/\s+/);
  } catch (error) {
    const detail = error?.stderr?.toString().trim() || error?.message || String(error);
    throw new Error(`cannot inspect Mach-O architecture for ${path}: ${detail}`);
  }
}

export function assertMacExecutable(path, label, arch = TARGET_ARCH) {
  if (!existsSync(path)) {
    throw new Error(`${label} is missing: ${path}`);
  }
  const mode = statSync(path).mode;
  if ((mode & 0o111) === 0) {
    throw new Error(`${label} is not executable: ${path}`);
  }
  assertMacArchitecture(binaryArchitectures(path), label, arch);
}

export function commandAvailable(path) {
  try {
    return existsSync(path) && (statSync(path).mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function packageRootFor(name, fromRoot) {
  let candidate = realpathSync.native(fromRoot);
  for (;;) {
    const dependencyRoot = join(candidate, 'node_modules', ...name.split('/'));
    const manifest = join(dependencyRoot, 'package.json');
    if (existsSync(manifest) && readJson(manifest).name === name) {
      return realpathSync.native(dependencyRoot);
    }
    const parent = dirname(candidate);
    if (parent === candidate) {
      throw new Error(`cannot locate package root for ${name} from ${fromRoot}`);
    }
    candidate = parent;
  }
}

// Only the two standalone app/auth scripts are served by account-browser.
// Node imports use dist modules. Re-audit the file set before adding a version.
const UNUSED_FIREBASE_13_BROWSER_SCRIPTS = new Set([
  'firebase-ai.js', 'firebase-analytics-compat.js', 'firebase-analytics.js',
  'firebase-app-check-compat.js', 'firebase-app-check.js', 'firebase-app-compat.js',
  'firebase-auth-compat.js', 'firebase-auth-cordova.js', 'firebase-auth-web-extension.js',
  'firebase-compat.js', 'firebase-data-connect.js', 'firebase-database-compat.js',
  'firebase-database.js', 'firebase-firestore-compat.js', 'firebase-firestore-lite-pipelines.js',
  'firebase-firestore-lite.js', 'firebase-firestore-pipelines.js', 'firebase-firestore.js',
  'firebase-functions-compat.js', 'firebase-functions.js', 'firebase-installations-compat.js',
  'firebase-installations.js', 'firebase-messaging-compat.js', 'firebase-messaging-sw.js',
  'firebase-messaging.js', 'firebase-performance-compat.js', 'firebase-performance-standalone-compat.js',
  'firebase-performance.js', 'firebase-remote-config-compat.js', 'firebase-remote-config.js',
  'firebase-storage-compat.js', 'firebase-storage.js',
]);

const OMIT_FROM_RUNTIME_PACKAGE = new Set([
  '.git',
  '.github',
  '.npmrc',
  'coverage',
  'docs',
  'examples',
  'node_modules',
  'test',
  'tests',
]);

function copyPath(source, destination, filter) {
  if (filter && !filter(source)) return;
  const sourceStat = lstatSync(source);
  mkdirSync(dirname(destination), { recursive: true });
  if (sourceStat.isSymbolicLink()) {
    symlinkSync(readlinkSync(source), destination);
    return;
  }
  cpSync(source, destination, {
    ...(filter && { filter }),
    dereference: false,
    errorOnExist: true,
    force: false,
    preserveTimestamps: true,
    recursive: sourceStat.isDirectory(),
    verbatimSymlinks: true,
  });
}

function copyPackagePayload(sourceRoot, destinationRoot, manifest) {
  mkdirSync(destinationRoot, { recursive: true });
  // npm's `files` field accepts glob patterns (for example `lib/*.js`). Copy
  // the complete top-level directory containing a nested glob so the runtime
  // cannot be silently truncated, while still honoring a package's allowlist.
  const entries = Array.isArray(manifest.files) && manifest.files.length > 0
    ? [...new Set(manifest.files.flatMap((entry) => {
        // Installed npm manifests can anchor entries at the package root (/cjs).
        const normalized = String(entry).replaceAll('\\', '/').replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '');
        if (!normalized || normalized.split('/').includes('..')) {
          throw new Error(`unsafe package files entry in ${manifest.name}: ${entry}`);
        }
        if (!/[?*[]/.test(normalized)) return [normalized];
        const [topLevel] = normalized.split('/');
        if (!/[?*[]/.test(topLevel)) return [topLevel];
        const pattern = new RegExp(`^${topLevel
          .replace(/[.+^${}()|\\]/g, '\\$&')
          .replaceAll('*', '.*')
          .replaceAll('?', '.')}$`);
        return readdirSync(sourceRoot).filter((candidate) => !OMIT_FROM_RUNTIME_PACKAGE.has(candidate) && pattern.test(candidate));
      }))]
    : readdirSync(sourceRoot).filter((entry) => !OMIT_FROM_RUNTIME_PACKAGE.has(entry));

  // Some packages (including Firebase) list a directory via a glob and also
  // explicitly list a file inside it. Copy the directory once; copying its child
  // a second time fails with EEXIST under the deliberately strict copy policy.
  const uniqueEntries = entries.filter((entry) => !entries.some((parent) =>
    parent !== entry && entry.startsWith(`${parent}/`)
      && existsSync(join(sourceRoot, parent)) && lstatSync(join(sourceRoot, parent)).isDirectory(),
  ));
  // Only these two installed Firebase payloads ship known debug-only JS
  // source maps. Keep unrelated maps and resources outside those paths.
  const debugMaps = manifest.name === 'firebase' ? /^[^/]+\.[cm]?js\.map$/
    : manifest.name === '@firebase/firestore' ? /^dist\/.*\.[cm]?js\.map$/ : undefined;
  const explicit = new Set(debugMaps && Array.isArray(manifest.files)
    ? manifest.files.map(entry => String(entry).replaceAll('\\', '/').replace(/^\.?\/+/, '')) : []);
  const auditedFirebase = manifest.name === 'firebase' && manifest.version === '13.0.0';
  const entryPoints = auditedFirebase ? JSON.stringify([manifest.exports, manifest.browser, manifest.main, manifest.module]) : '';
  const keep = debugMaps && (path => {
    const file = relative(sourceRoot, path).split(sep).join('/');
    if (auditedFirebase && UNUSED_FIREBASE_13_BROWSER_SCRIPTS.has(file) && !explicit.has(file) && !entryPoints.includes(file)) return false;
    return !debugMaps.test(file) || explicit.has(file);
  });
  for (const entry of uniqueEntries) {
    // Dependency README examples can contain author workstation paths. They
    // are documentation, not runtime payload; retain license/notice files.
    if (/^readme(?:\..*)?$/i.test(basename(entry))) continue;
    const source = join(sourceRoot, entry);
    if (existsSync(source) && basename(source) !== 'package.json') {
      copyPath(source, join(destinationRoot, entry), keep);
    }
  }
  for (const entry of readdirSync(sourceRoot)) {
    if (/^(?:licen[cs]e|notice)(?:\..*)?$/i.test(entry)) {
      const destination = join(destinationRoot, entry);
      if (!existsSync(destination)) {
        copyPath(join(sourceRoot, entry), destination);
      }
    }
  }
  writeJson(join(destinationRoot, 'package.json'), runtimePackageJson(manifest));
}

// These exact AG-UI entries contain their SDK implementations. Keep the SDKs in
// the development manifest for tsc and upstream checks. A new manifest or bundle
// falls back to full dependency traversal until its self-contained build is verified.
const bundledAgUiFiles = {
  'package.json': 'eed3cf58a65e96fa990caabc67b3a09e93bce049f9a20ff165e8f6e04f325593',
  'dist/client.bundle.js': 'be13b6712184880c187bfe8fa91471a1fb49bb2a92680de2eb780bfdf12437e4',
  'dist/browser.entry.js': '29aace82e46cbc1b1d2c768bee1755fba1658c432242ec1a0ba92306c3e5810d',
  'dist/browser.global.js': '97558f2db60de7a45fd5efc7a49f2b577144f4a4733b4e27d25ebc6e3a5c85b9',
  'dist/browser.source.js': 'f080992eac662aa9a4169fa696624f1fa6815ffdc7a35f7003ae4cf816f15db8',
};

function runtimeDependencyManifest(root, manifest) {
  if (manifest.name !== '@lingxi/local-app-agui' ||
      !Object.entries(bundledAgUiFiles).every(([file, digest]) => {
        const path = join(root, file);
        return existsSync(path) && lstatSync(path).isFile() && sha256File(path) === digest;
      })) return manifest;
  const { '@ag-ui/client': _client, '@ag-ui/core': _core, ...dependencies } = manifest.dependencies;
  return { ...manifest, dependencies };
}

export function copyProductionDependencies(dependencies, sourceRoot, targetNodeModules) {
  const copied = new Map();
  const sources = new Map();
  const sourceModules = resolvePossiblyMissingPath(join(sourceRoot, 'node_modules'));

  function copyOne(name, fromRoot, optional = false, parentTarget) {
    // DefinitelyTyped declarations are build inputs, even when a library
    // lists them as production dependencies. They have no runtime payload.
    if (name.startsWith('@types/')) return;
    let dependencyRoot;
    try {
      dependencyRoot = packageRootFor(name, fromRoot);
    } catch (error) {
      if (optional) return;
      throw error;
    }
    const manifest = runtimeDependencyManifest(dependencyRoot, readJson(join(dependencyRoot, 'package.json')));
    const key = `${manifest.name}@${manifest.version}`;
    // Preserve npm's installed scopes. Hoisting every version to one directory
    // changes Node resolution and cannot represent valid nested dependencies.
    let destination = isPathWithin(sourceModules, dependencyRoot)
      ? join(targetNodeModules, relative(sourceModules, dependencyRoot))
      : join(parentTarget ? join(parentTarget, 'node_modules') : targetNodeModules, ...name.split('/'));
    // Linked workspace packages live outside the installation root. Reuse a
    // matching visible ancestor, including cycles back to a workspace package.
    if (!isPathWithin(sourceModules, dependencyRoot) && parentTarget) {
      for (let scope = parentTarget; isPathWithin(dirname(targetNodeModules), scope); scope = dirname(scope)) {
        const visible = join(scope, 'node_modules', ...name.split('/'));
        if (sources.has(visible)) {
          if (sources.get(visible) === dependencyRoot) destination = visible;
          break;
        }
        if (scope === dirname(scope)) break;
      }
    }
    const location = relative(targetNodeModules, destination);
    if (copied.has(location)) {
      if (copied.get(location) !== key || sources.get(destination) !== dependencyRoot) {
        throw new Error(`conflicting runtime dependency at ${location}`);
      }
      return;
    }
    copied.set(location, key);
    sources.set(destination, dependencyRoot);
    copyPackagePayload(dependencyRoot, destination, manifest);
    for (const child of Object.keys(manifest.dependencies ?? {}).sort()) {
      copyOne(child, dependencyRoot, false, destination);
    }
    for (const child of Object.keys(manifest.optionalDependencies ?? {}).sort()) {
      copyOne(child, dependencyRoot, true, destination);
    }
  }

  mkdirSync(targetNodeModules, { recursive: true });
  for (const name of Object.keys(dependencies ?? {}).sort()) {
    copyOne(name, sourceRoot);
  }
  return copied;
}

export function resetDirectory(path) {
  rmSync(path, { force: true, recursive: true });
  mkdirSync(path, { recursive: true });
}

export function renameElectronExecutable(appPath) {
  const oldPath = join(appPath, 'Contents', 'MacOS', 'Electron');
  const newPath = join(appPath, 'Contents', 'MacOS', APP_NAME);
  if (!existsSync(oldPath)) {
    throw new Error(`Electron executable is missing: ${oldPath}`);
  }
  renameSync(oldPath, newPath);
  chmodSync(newPath, 0o755);
  return newPath;
}

export function rewriteInfoPlist(plistPath, version, bundleId = BUNDLE_ID, { direct = false } = {}) {
  const replacements = {
    CFBundleDisplayName: APP_NAME,
    CFBundleExecutable: APP_NAME,
    CFBundleIconFile: 'icon.icns',
    CFBundleIdentifier: bundleId,
    CFBundleName: APP_NAME,
    CFBundleShortVersionString: version,
    CFBundleVersion: version,
    NSMicrophoneUsageDescription: direct ? DIRECT_MICROPHONE_USAGE_DESCRIPTION : NS_MICROPHONE_USAGE_DESCRIPTION,
    NSAppleEventsUsageDescription: IM_AUTOMATION_USAGE,
    ...(!direct && { NSCameraUsageDescription: NS_CAMERA_USAGE_DESCRIPTION }),
    NSSpeechRecognitionUsageDescription: NS_SPEECH_RECOGNITION_USAGE_DESCRIPTION,
  };
  for (const [key, value] of Object.entries(replacements)) {
    execFileSync('/usr/bin/plutil', ['-replace', key, '-string', value, plistPath], { stdio: 'pipe' });
  }
  execFileSync('/usr/bin/plutil', ['-replace', 'CFBundleURLTypes', '-json', JSON.stringify([{ CFBundleURLName: 'LingXi', CFBundleURLSchemes: ['lingxi'] }]), plistPath], { stdio: 'pipe' });
  try {
    execFileSync('/usr/bin/plutil', ['-remove', 'ElectronAsarIntegrity', plistPath], { stdio: 'pipe' });
  } catch {
    // Electron may eventually omit this key; its absence is the desired state.
  }
  for (const key of [
    ...(direct ? ['NSCameraUsageDescription'] : []),
    'NSAppTransportSecurity',
    'NSAudioCaptureUsageDescription',
    'NSBluetoothAlwaysUsageDescription',
    'NSBluetoothPeripheralUsageDescription',
  ]) {
    try {
      execFileSync('/usr/bin/plutil', ['-remove', key, plistPath], { stdio: 'pipe' });
    } catch {
      // These keys come from the Electron template and may disappear upstream.
    }
  }
}

export function walkTree(root) {
  const result = [];
  function visit(path) {
    result.push(path);
    if (!lstatSync(path).isDirectory()) return;
    for (const entry of readdirSync(path).sort()) {
      visit(join(path, entry));
    }
  }
  visit(root);
  return result;
}

const BRIDGE_INPUTS = ['package.json', 'package-lock.json', 'tsconfig.json', 'src'];

/** Match the SDK that was built before the test steps, including all emitted files and relative paths. */
export function bridgeClientFingerprint(root = join(repoRoot, 'packages', 'bridge-client')) {
  return bridgeFingerprint(root, [...BRIDGE_INPUTS, 'dist']);
}

function bridgeFingerprint(root, entries) {
  const hash = createHash('sha256');
  try {
    for (const entry of entries) {
      for (const path of walkTree(join(root, entry))) {
        const stat = lstatSync(path);
        if (stat.isDirectory()) continue;
        if (!stat.isFile()) return '';
        hash.update(JSON.stringify([relative(root, path), stat.size])).update(readFileSync(path));
      }
    }
    return hash.digest('hex');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

// Reuse is local to this dependency installation and opt-in for development.
// Keep the receipt outside dist so it cannot be bundled with the SDK.
function fastBridgeInputs(root) {
  const npm = join(root, 'node_modules');
  try {
    if (!lstatSync(npm).isDirectory() || realpathSync(join(npm, '.bin', 'tsc')) !== realpathSync(join(npm, 'typescript/bin/tsc'))) return '';
    const lock = statSync(join(npm, '.package-lock.json'), { bigint: true });
    const digest = bridgeFingerprint(root, [...BRIDGE_INPUTS, 'node_modules/.package-lock.json',
      'node_modules/typescript/package.json', 'node_modules/typescript/bin/tsc',
      'node_modules/typescript/lib/tsc.js', 'node_modules/typescript/lib/_tsc.js']);
    return digest && [process.version, lock.ino, lock.mtimeNs, digest].join(':');
  } catch {
    return ''; // Nonstandard or incomplete toolchain: always let npm build it.
  }
}

export function buildMacBridgeClient(root, fast, build) {
  const before = fast && fastBridgeInputs(root);
  if (!before) return build();
  const receipt = join(root, 'node_modules', '.lingxi-bridge-fast-v1');
  const fingerprint = () => {
    const output = bridgeFingerprint(root, ['dist']);
    return output && before + ':' + output;
  };
  try {
    const stat = lstatSync(receipt);
    if (stat.isFile() && stat.size > 0 && stat.size < 512 && readFileSync(receipt, 'utf8') === fingerprint()) return;
  } catch {
    // Missing or unreadable receipt is a cold build.
  }
  build();
  if (before !== fastBridgeInputs(root)) return;
  const temp = receipt + '.' + process.pid;
  try {
    const result = fingerprint();
    if (!result || !existsSync(join(root, 'dist/index.js')) || !existsSync(join(root, 'dist/index.d.ts'))) return;
    writeFileSync(temp, result, { flag: 'wx', mode: 0o600 });
    renameSync(temp, receipt);
  } catch {
    // A read-only node_modules must not prevent a successful build.
  }
}

export function normalizeTimestamps(root, epochSeconds = FIXED_MTIME_SECONDS) {
  for (const path of walkTree(root).reverse()) {
    normalizeTimestamp(path, epochSeconds);
  }
}

export function normalizeTimestamp(path, epochSeconds = FIXED_MTIME_SECONDS) {
  const time = new Date(epochSeconds * 1000);
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) lutimesSync(path, time, time);
  else utimesSync(path, time, time);
}

export function createDeterministicZip(appPath, zipPath) {
  if (!commandAvailable('/usr/bin/zip')) {
    throw new Error('/usr/bin/zip is required to produce the macOS artifact');
  }
  unlinkIfPresent(zipPath);
  const parent = dirname(appPath);
  const entries = walkTree(appPath).map((path) => relative(parent, path).split(sep).join('/'));
  const result = spawnSync('/usr/bin/zip', ['-q', '-X', '-y', zipPath, '-@'], {
    cwd: parent,
    encoding: 'utf8',
    input: `${entries.join('\n')}\n`,
  });
  if (result.status !== 0) {
    throw new Error(`zip failed: ${(result.stderr || result.stdout).trim()}`);
  }
}

export function sha256File(path) {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    for (;;) {
      const count = readSync(fd, buffer, 0, buffer.length, null);
      if (count === 0) break;
      hash.update(buffer.subarray(0, count));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

export function unlinkIfPresent(path) {
  try {
    unlinkSync(path);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

export function forbiddenContentRules(root = packageRoot) {
  const escaped = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const canary = process.env['LINGXI_PACKAGE_SECRET_CANARY'] || DEFAULT_SECRET_CANARY;
  const extraPaths = (process.env['LINGXI_PACKAGE_FORBIDDEN_PATHS'] ?? '')
    .split(':')
    .map((value) => value.trim())
    .filter(Boolean);
  const paths = [root, ...extraPaths];
  const home = homedir();
  if (home && home !== '/') {
    paths.push(join(home, 'Projects'), join(home, 'Developer'), join(home, 'workspace'), join(home, 'worktrees'));
  }
  return [
    ...new Set(paths.map((value) => resolve(value))),
  ].map((value) => ({ label: `absolute developer path ${value}`, pattern: new RegExp(escaped(value), 'g') })).concat([
    // The official prebuilt sherpa-onnx static archive embeds its public
    // GitHub Actions checkout prefix in C++ assertion strings. Bun's compiler
    // likewise embeds the upstream lol-html and WebKit build prefixes. The
    // escalade README that Firebase's gRPC loader ships shows its author's
    // checkout in example output.
    { label: 'absolute macOS user path', pattern: /\/Users\/(?!runner\/work\/(?:sherpa-onnx\/sherpa-onnx|onnxruntime-libs\/onnxruntime-libs)\/|runner\/work\/_temp\/webkit-release\/(?:WTF\/Headers\/wtf\/|JavaScriptCore\/DerivedSources\/)|administrator\/Library\/Services\/buildkite-agent\/builds\/darwin-(?:aarch64|x64)-\d+-\d+\/bun\/bun\/vendor\/lolhtml\/src\/|lukeed\/oss\b)[A-Za-z0-9._-]+\//g },
    { label: 'package secret canary', pattern: new RegExp(escaped(canary), 'g') },
    { label: 'API secret', pattern: /(?:sk-ant-api\d{2}|sk-proj|sk-svcacct)-[A-Za-z0-9_-]{16,}/g },
    { label: 'API secret assignment', pattern: /(?:ANTHROPIC|OPENAI|LINGXI)_API_KEY\s*[=:]\s*["']?[A-Za-z0-9_-]{12,}/g },
  ]);
}

export function scanTreeForForbiddenContent(root, rules = forbiddenContentRules()) {
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  for (const path of walkTree(root)) {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) {
      const target = readlinkSync(path);
      if (isAbsolute(target)) {
        throw new Error(`absolute symlink target found in ${path}: ${target}`);
      }
      continue;
    }
    if (!stat.isFile()) continue;
    const fd = openSync(path, 'r');
    let carry = '';
    try {
      for (;;) {
        const count = readSync(fd, buffer, 0, buffer.length, null);
        if (count === 0) break;
        const text = carry + buffer.subarray(0, count).toString('utf8');
        for (const rule of rules) {
          rule.pattern.lastIndex = 0;
          if (rule.pattern.test(text)) {
            throw new Error(`${rule.label} found in ${path}`);
          }
        }
        carry = text.slice(-4096);
      }
    } finally {
      closeSync(fd);
    }
  }
}

export function validateZipEntries(entries, appName = `${APP_NAME}.app`) {
  if (entries.length === 0) throw new Error('ZIP contains no entries');
  for (const entry of entries) {
    if (entry.startsWith('/') || entry.includes('\\') || entry.split('/').includes('..')) {
      throw new Error(`unsafe ZIP entry: ${entry}`);
    }
    if (entry !== appName && !entry.startsWith(`${appName}/`)) {
      throw new Error(`ZIP entry is outside ${appName}: ${entry}`);
    }
  }
}

export function copyElectronApp(source, destination) {
  if (!existsSync(source)) {
    throw new Error(`Electron.app is missing; run npm install first: ${source}`);
  }
  cpSync(source, destination, {
    dereference: false,
    errorOnExist: true,
    force: false,
    preserveTimestamps: true,
    recursive: true,
    verbatimSymlinks: true,
  });
}

export function formatError(error) {
  return error instanceof Error ? error.message : String(error);
}

/** ASAR 3 resolves with a WriteStream before its final bytes reach disk. */
export async function createAsarArchive(source, destination) {
  const output = await createPackage(source, destination);
  // Newer ASAR releases may await completion themselves and return void.
  if (output) await finished(output);
}

// Windows distributes npm as a command shim. Pass its JS entry point to
// node directly so paths with spaces never need shell quoting.
export function npmBuildCommand(platform, node, npmEntry) {
  if (platform !== 'win32') return ['npm', ['run', 'build']];
  const cli = npmEntry && win32.isAbsolute(npmEntry) && win32.basename(npmEntry) === 'npm-cli.js'
    ? npmEntry
    : win32.join(win32.dirname(node), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  return [node, [cli, 'run', 'build']];
}

// In Git Bash `tar` is GNU tar, which interprets a Windows drive prefix as a remote
// host and cannot write a zip. The tar of Windows can do both.
export function tarCommand(platform, systemRoot) {
  return platform === 'win32' ? win32.join(systemRoot, 'System32', 'tar.exe') : 'tar';
}
