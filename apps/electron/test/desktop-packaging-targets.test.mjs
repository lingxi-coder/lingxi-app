import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DESKTOP_TARGETS,
  assertPortableBinaryArchitecture,
  desktopArtifactPaths,
  desktopTarget,
  macBinaryArchitecture,
  parseDesktopTargetArgs,
} from '../scripts/package-support.mjs';

const windows = process.platform === 'win32';
const bash = windows ? join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : '/bin/bash';
const electronRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function flareScript(t) {
  const script = join(electronRoot, 'scripts', 'package-macos-flare.sh');
  if (!windows) return script;
  // A Git for Windows checkout may have CRLF even for Bash sources.
  const scratch = mkdtempSync(join(tmpdir(), 'lingxi-flare-script-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const copy = join(scratch, 'package-macos-flare.sh');
  writeFileSync(copy, readFileSync(script, 'utf8').replaceAll('\r\n', '\n'));
  return copy.replaceAll('\\', '/');
}

test('the internal-beta package matrix has exactly the four native targets', () => {
  assert.deepEqual(Object.keys(DESKTOP_TARGETS), [
    'darwin-arm64',
    'darwin-x64',
    'win32-x64',
    'linux-x64',
  ]);
});

test('desktop artifacts use the requested target names and companion files', () => {
  for (const [id, expected] of Object.entries(DESKTOP_TARGETS)) {
    const paths = desktopArtifactPaths('/tmp/desktop', expected.platform, expected.arch);
    assert.equal(paths.artifactName, `${id}.${expected.extension}`);
    assert.ok(paths.checksumPath.endsWith(`${paths.artifactName}.sha256`));
    assert.ok(paths.metadataPath.endsWith(`${id}.build-metadata.json`));
  }
});

test('package target arguments are explicit and reject cross-matrix values', () => {
  assert.deepEqual(
    parseDesktopTargetArgs(['--platform', 'linux', '--arch', 'x64']),
    { platform: 'linux', arch: 'x64', extension: 'tar.gz', id: 'linux-x64' },
  );
  assert.throws(() => parseDesktopTargetArgs([]), /both --platform and --arch are required/);
  assert.throws(() => desktopTarget('win32', 'arm64'), /unsupported Desktop target/);
  assert.throws(() => parseDesktopTargetArgs(['--target', 'linux-x64']), /unknown package argument/);
});

test('the Flare macOS wrapper pins the iOS team and isolated development identifiers', t => {
  const script = flareScript(t);
  const output = execFileSync(bash, [
    script,
    '--print-config',
  ], { encoding: 'utf8' });
  assert.match(output, /^team_id=AZ4AX7J833$/m);
  assert.match(output, /^channel=development$/m);
  assert.match(output, /^desktop_bundle_id=com\.lingxi\.code\.development$/m);
  assert.match(output, /^broker_bundle_id=com\.lingxi\.code\.credential-broker\.development$/m);
  assert.match(output, /^audio_bundle_id=com\.lingxi\.code\.audio-helper\.development$/m);

  const packageJson = JSON.parse(readFileSync(join(electronRoot, 'package.json'), 'utf8'));
  assert.equal(packageJson.scripts['package:mac:flare'], 'bash scripts/package-macos-flare.sh');

  const help = execFileSync(bash, [
    script,
    '--help',
  ], { encoding: 'utf8' });
  assert.match(help, /Xcode Automatic Signing/);
  assert.match(help, /--no-register/);
  assert.match(help, /--output-root DIR/);
  assert.match(help, /LINGXI_MAC_AUDIO_PROVISIONING_PROFILE/);
  assert.match(help, /LINGXI_BRIDGE_SERVER_BIN/);
});

test('Flare wrapper rejects invalid explicit bridge paths before signing', t => {
  const script = flareScript(t);
  for (const bridge of ['relative/bridge-server', '/does-not-exist/bridge-server']) {
    const result = spawnSync(bash, [script], {
      encoding: 'utf8', env: { ...process.env, LINGXI_BRIDGE_SERVER_BIN: bridge },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /LINGXI_BRIDGE_SERVER_BIN must be/);
  }
});

test('Flare wrapper parses and prints an explicit isolated output root', t => {
  const script = flareScript(t);
  const outputRoot = mkdtempSync(join(tmpdir(), 'lingxi-flare-artifacts-'));
  try {
    const output = execFileSync(bash, [
      script,
      '--output-root',
      outputRoot,
      '--print-config',
    ], { encoding: 'utf8' });
    assert.match(output, new RegExp(`^output_root=${outputRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
  } finally {
    rmSync(outputRoot, { recursive: true, force: true });
  }
});

test('native Mac checks match the lipo slice without changing the Electron target', () => {
  const intel = desktopTarget('darwin', 'x64');
  assert.equal(macBinaryArchitecture(intel.arch), 'x86_64');
  assert.equal(intel.arch, 'x64');
  assert.equal(macBinaryArchitecture(desktopTarget('darwin', 'arm64').arch), 'arm64');
  assert.throws(() => macBinaryArchitecture('ia32'), /unsupported macOS architecture/);
});

test('portable architecture checks read ELF and offset PE headers and reject short files', t => {
  const dir = mkdtempSync(join(tmpdir(), 'architecture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'binary');
  const check = (platform, arch) => assertPortableBinaryArchitecture(path, { platform, arch }, 'binary');
  const elf = Buffer.alloc(20);
  elf.writeUInt32BE(0x7f454c46);
  elf.writeUInt16LE(0xb7, 18);
  writeFileSync(path, elf);
  check('linux', 'arm64');
  assert.throws(() => check('linux', 'x64'), /linux-x64/);
  writeFileSync(path, elf.subarray(0, 19));
  assert.throws(() => check('linux', 'arm64'), /ELF/);
  const pe = Buffer.alloc(518);
  pe.write('MZ');
  pe.writeUInt32LE(512, 0x3c);
  pe.write('PE', 512);
  pe.writeUInt16LE(0x8664, 516);
  writeFileSync(path, pe);
  check('win32', 'x64');
  assert.throws(() => check('win32', 'arm64'), /win32-arm64/);
  writeFileSync(path, pe.subarray(0, 517));
  assert.throws(() => check('win32', 'x64'), /invalid PE header/);
});
