import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { validateDeveloperIdProfile, writeEntitlements } from '../scripts/credential-broker.mjs';
import { assertDirectInputs, checkArchivedPayload, payloadManifest } from '../scripts/direct-release.mjs';
import { assertDeveloperSignature, assertFlareBuild, nativeFiles, notarize, verifyDeveloperBundle } from '../scripts/mac-direct.mjs';
import { createDeterministicZip, macBinaryArchitecture, sha256File } from '../scripts/package-support.mjs';
import { directExecutables, portableSigningConfig, signLinux, signWindows, verifyWindows } from '../scripts/portable-direct.mjs';

const identity = 'A'.repeat(40);
const team = 'AZ4AX7J833';
const wrapper = fileURLToPath(new URL('../scripts/package-macos-flare.sh', import.meta.url));
const production = {
  LINGXI_CREDENTIAL_BROKER_CHANNEL: 'production', LINGXI_CODESIGN_IDENTITY: identity,
  LINGXI_MAC_TEAM_ID: team, LINGXI_FLARE_DIRECT: '1', LINGXI_MAC_NOTARY_PROFILE: 'fixture',
};

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'lingxi-direct-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('Flare direct opt-in and profile guards run before credential discovery', { skip: process.platform === 'win32' }, () => {
  const env = { PATH: process.env.PATH };
  const channel = ['--channel', 'production'];
  const output = execFileSync('/bin/bash', [wrapper, ...channel, '--print-config'], { encoding: 'utf8', env });
  assert.ok(output.includes('certificate=Developer ID Application: Flare App, Inc. (AZ4AX7J833)'));
  assert.match(output, /^desktop_bundle_id=com\.lingxi\.code$/m);
  assert.match(output, /^broker_bundle_id=com\.lingxi\.code\.credential-broker$/m);
  assert.match(output, /^audio_bundle_id=com\.lingxi\.code\.audio-helper$/m);
  for (const [args, pattern] of [
    [channel, /requires --notarize/],
    [['--notarize'], /requires --channel production/],
    [[...channel, '--notarize', '--reuse-existing', '--output-root', '/tmp/unread'], /fresh build/],
    [[...channel, '--check'], /three explicit Developer ID profiles/],
  ]) {
    const result = spawnSync('/bin/bash', [wrapper, ...args], { encoding: 'utf8', env });
    assert.equal(result.status, 1);
    assert.match(result.stderr, pattern);
  }
});

test('mock, internal, reuse and validation inputs cannot be signed for direct distribution', () => {
  assertFlareBuild('0.1.1', production);
  for (const key of Object.keys(production)) assert.throws(() => assertFlareBuild('0.1.1', { ...production, [key]: '' }));
  assert.throws(() => assertFlareBuild('0.1.1', { ...production, LINGXI_CODESIGN_IDENTITY: '-' }));
  assert.throws(() => assertDirectInputs('0.1.1-beta', {}));
  assert.throws(() => assertDirectInputs('0.1.1', { LINGXI_CREDENTIAL_BROKER_CHANNEL: 'development' }));
  for (const key of ['LINGXI_CREDENTIAL_BROKER_TEST_MOCK', 'LINGXI_TEAM_RUNTIME_VALIDATION', 'LINGXI_TEAM_RUNTIME_REUSE',
    'LINGXI_DATA_HOST_REUSE', 'LINGXI_IM_OFFLINE_SMOKE', 'LINGXI_BRIDGE_SERVER_BIN']) {
    assert.throws(() => assertDirectInputs('0.1.1', { [key]: '1' }), new RegExp(key));
  }
});

test('Developer ID profiles authorize this signing leaf on all devices without debugging', () => {
  const profile = { allDevices: true, debugging: false, certificateHashes: [identity] };
  validateDeveloperIdProfile(profile, identity.toLowerCase());
  for (const invalid of [{ allDevices: false }, { debugging: true }, { certificateHashes: ['B'.repeat(40)] }]) {
    assert.throws(() => validateDeveloperIdProfile({ ...profile, ...invalid }, identity), /Developer ID profile/);
  }
});

test('production JIT does not implicitly require unsigned executable memory', t => {
  const path = join(temporary(t), 'entitlements.plist');
  writeEntitlements(path, { teamId: team, bundleId: 'com.lingxi.code', allowJit: true, allowUnsignedMemory: false });
  const plist = readFileSync(path, 'utf8');
  assert.match(plist, /allow-jit/);
  assert.doesNotMatch(plist, /unsigned-executable-memory|disable-library-validation|device.camera/);
});

const details = [
  'CodeDirectory v=20500 size=1024 flags=0x10000(runtime) hashes=1+7',
  'Authority=Developer ID Application: Flare App, Inc. (AZ4AX7J833)',
  'TeamIdentifier=AZ4AX7J833', 'Timestamp=Jan 1, 2026',
].join('\n');

test('all nested Mach-O files require Flare signatures, timestamps, runtime and restricted entitlements', t => {
  const app = temporary(t);
  const nested = join(app, 'helper');
  writeFileSync(nested, Buffer.from([0xcf, 0xfa, 0xed, 0xfe]));
  writeFileSync(join(app, 'asset'), 'fixture');
  assert.deepEqual(nativeFiles(app), [nested]);
  for (const key of ['runtime', 'Developer ID Application', 'TeamIdentifier', 'Timestamp']) {
    assert.throws(() => assertDeveloperSignature(details.replace(key, 'invalid'), nested), /Developer ID/);
  }
  const mock = (signature, entitlements = '', arch = macBinaryArchitecture(process.arch)) => (command, args) => ({
    stderr: args.at(-1) === nested ? signature : details,
    stdout: command === '/usr/bin/lipo' ? arch : args.at(-1) === nested ? entitlements : '',
  });
  verifyDeveloperBundle(app, mock(details));
  assert.throws(() => verifyDeveloperBundle(app, mock(details, '', 'wrong-slice')), /is required/);
  assert.throws(() => verifyDeveloperBundle(app, mock('adhoc')), /Developer ID/);
  assert.throws(() => verifyDeveloperBundle(app, mock(details, '<key>com.apple.security.get-task-allow</key><true/>')), /Unsafe/);
});

test('only Accepted submissions are stapled and the ticket and Gatekeeper assessment must pass', () => {
  const calls = [];
  const fixture = status => (command, args) => {
    calls.push([command, ...args]);
    return { stdout: JSON.stringify({ status, id: 'test-id' }) };
  };
  assert.throws(() => notarize('app', 'zip', 'keychain', fixture('Invalid')), /not accepted/);
  assert.equal(calls.length, 1);
  calls.length = 0;
  assert.equal(notarize('app', 'zip', 'keychain', fixture('Accepted')), 'test-id');
  assert.deepEqual(calls, [
    ['/usr/bin/xcrun', 'notarytool', 'submit', 'zip', '--keychain-profile', 'keychain', '--wait', '--output-format', 'json'],
    ['/usr/bin/xcrun', 'stapler', 'staple', 'app'],
    ['/usr/bin/xcrun', 'stapler', 'validate', 'app'],
    ['/usr/sbin/spctl', '--assess', '--type', 'execute', '--verbose=4', 'app'],
  ]);
  for (const fail of ['validate', '--assess']) {
    assert.throws(() => notarize('app', 'zip', 'keychain', (command, args) => {
      if (args.includes(fail)) throw new Error('denied');
      return fixture('Accepted')(command, args);
    }), /denied/);
  }
});

test('portable direct signing rejects unconfigured certificates, mock packages and all macOS targets', () => {
  assert.throws(() => portableSigningConfig('darwin', '1.0.0', {}), /package:mac:flare/);
  assert.throws(() => portableSigningConfig('linux', '1.0.0', {}), /FINGERPRINT/);
  assert.throws(() => portableSigningConfig('win32', '1.0.0', {}), /THUMBPRINT/);
  assert.throws(() => portableSigningConfig('win32', '1.0.0', { LINGXI_CREDENTIAL_BROKER_TEST_MOCK: '1' }), /MOCK/);
  assert.throws(() => portableSigningConfig('win32', '1.0.0', {
    LINGXI_WINDOWS_SIGNING_THUMBPRINT: identity, LINGXI_WINDOWS_TIMESTAMP_URL: 'https://user:pass@tsa.invalid',
  }), /credentials/);
});

test('Windows Authenticode verification pins the selected certificate and a trusted timestamp', () => {
  const config = portableSigningConfig('win32', '1.0.0', {
    LINGXI_WINDOWS_SIGNING_THUMBPRINT: identity, LINGXI_WINDOWS_TIMESTAMP_URL: 'https://tsa.invalid/',
  });
  const paths = directExecutables('fixture', 'win32');
  assert.equal(paths.length, 5);
  for (const path of paths) {
    const calls = [];
    const mock = (command, args) => { calls.push([command, ...args]); return identity; };
    signWindows(path, config, mock);
    verifyWindows(path, config, mock);
    assert.deepEqual(calls[0], ['signtool.exe', 'sign', '/sha1', identity, '/fd', 'SHA256', '/tr', config.timestamp, '/td', 'SHA256', path]);
    assert.deepEqual(calls[1], ['signtool.exe', 'verify', '/pa', '/all', '/tw', path]);
    assert.match(calls[2].at(-1), /TimeStamperCertificate/);
    assert.throws(() => verifyWindows(path, config, () => 'B'.repeat(40)), /Unexpected Authenticode/);
  }
});

test('Linux signs the delivered tarball and requires a matching non-expired signing key', () => {
  const config = portableSigningConfig('linux', '1.0.0', { LINGXI_LINUX_SIGNING_FINGERPRINT: identity });
  const good = '[GNUPG:] VALIDSIG ' + identity + ' 2026-01-01';
  const calls = [];
  signLinux('desktop.tar.gz', config, (command, args) => { calls.push([command, ...args]); return good; });
  assert.deepEqual(calls[0].slice(-4), [identity + '!', '--output', 'desktop.tar.gz.asc', 'desktop.tar.gz']);
  assert.deepEqual(calls[1].slice(-3), ['--verify', 'desktop.tar.gz.asc', 'desktop.tar.gz']);
  for (const status of ['', good.replace(identity, 'B'.repeat(40)), good + '\n[GNUPG:] EXPKEYSIG bad']) {
    assert.throws(() => signLinux('desktop.tar.gz', config, () => status), /Invalid Linux/);
  }
});

test('archive verification rejects changed contents, escaping links and unsafe Linux modes',
  { skip: process.platform === 'win32' }, t => {
    const dir = temporary(t);
    const root = join(dir, 'Desktop');
    mkdirSync(root);
    const file = join(root, 'fixture');
    writeFileSync(file, 'initial');
    const archive = join(dir, 'fixture.tar.gz');
    execFileSync('tar', ['-czf', archive, 'Desktop'], { cwd: dir, env: { ...process.env, COPYFILE_DISABLE: '1' } });
    checkArchivedPayload(archive, root, 'linux');
    writeFileSync(file, 'changed');
    assert.throws(() => checkArchivedPayload(archive, root, 'linux'), /differs/);
    chmodSync(file, 0o777);
    assert.throws(() => payloadManifest(root, 'linux'), /Unsafe Linux/);
    chmodSync(file, 0o644);
    symlinkSync('../outside', join(root, 'escape'));
    assert.throws(() => payloadManifest(root, 'linux'), /escapes/);
  });

test('macOS re-archiving retains the ticket fixture, executable modes and relative links',
  { skip: process.platform !== 'darwin' }, t => {
    const dir = temporary(t);
    const root = join(dir, 'fixture.app');
    const contents = join(root, 'Contents');
    const zip = join(dir, 'fixture.zip');
    mkdirSync(contents, { recursive: true });
    writeFileSync(join(contents, 'launcher'), 'fixture', { mode: 0o755 });
    symlinkSync('launcher', join(contents, 'link'));
    createDeterministicZip(root, zip);
    const before = sha256File(zip);
    writeFileSync(join(contents, 'ticket'), 'ticket fixture');
    createDeterministicZip(root, zip);
    assert.notEqual(sha256File(zip), before);
    checkArchivedPayload(zip, root, 'darwin', extracted => {
      assert.equal(readFileSync(join(extracted, 'Contents/ticket'), 'utf8'), 'ticket fixture');
    });
  });
