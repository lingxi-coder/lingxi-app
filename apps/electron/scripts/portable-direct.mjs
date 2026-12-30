import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { APP_NAME, assertPortableBinaryArchitecture } from './package-support.mjs';
import { assertDirectInputs, checkArchivedPayload } from './direct-release.mjs';
import { TEAM_BINARIES } from './team-runtime.mjs';

export function portableSigningConfig(platform, version, env = process.env) {
  if (!['win32', 'linux'].includes(platform)) throw new Error('Use package:mac:flare for macOS direct distribution');
  assertDirectInputs(version, env);
  if (platform === 'win32') {
    const thumbprint = env.LINGXI_WINDOWS_SIGNING_THUMBPRINT;
    const timestamp = env.LINGXI_WINDOWS_TIMESTAMP_URL;
    if (!/^[\da-f]{40}$/i.test(thumbprint ?? '') || !/^https:\/\//i.test(timestamp ?? '')) {
      throw new Error('Set LINGXI_WINDOWS_SIGNING_THUMBPRINT and HTTPS LINGXI_WINDOWS_TIMESTAMP_URL');
    }
    const url = new URL(timestamp);
    if (url.username || url.password || url.search || url.hash) throw new Error('Use a public timestamp URL without credentials');
    return { thumbprint: thumbprint.toUpperCase(), timestamp };
  }
  const fingerprint = env.LINGXI_LINUX_SIGNING_FINGERPRINT;
  if (!/^(?:[\da-f]{40}|[\da-f]{64})$/i.test(fingerprint ?? '')) {
    throw new Error('Set LINGXI_LINUX_SIGNING_FINGERPRINT to the full signing key fingerprint');
  }
  return { fingerprint: fingerprint.toUpperCase() };
}

export function directExecutables(payload, platform) {
  const suffix = platform === 'win32' ? '.exe' : '';
  return [
    join(payload, suffix ? APP_NAME + suffix : 'lingxi-code'),
    ...['bridge-server', 'lingxi-cli', ...TEAM_BINARIES].map(name => join(payload, 'resources', 'bin', name + suffix)),
  ];
}

export function signWindows(path, config, execute = execFileSync) {
  execute('signtool.exe', [
    'sign', '/sha1', config.thumbprint, '/fd', 'SHA256', '/tr', config.timestamp, '/td', 'SHA256', path,
  ], { stdio: 'inherit' });
}

export function verifyWindows(path, config, execute = execFileSync) {
  execute('signtool.exe', ['verify', '/pa', '/all', '/tw', path], { stdio: 'inherit' });
  // Keep paths out of PowerShell source. Require both a trusted chain and
  // the certificate selected by the release owner.
  const result = execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '$ErrorActionPreference="Stop"; $s=Get-AuthenticodeSignature -LiteralPath $env:LINGXI_VERIFY_EXE; '
    + 'if ($s.Status -ne "Valid" -or !$s.TimeStamperCertificate) { throw "Invalid or untimestamped signature" }; '
    + '$s.SignerCertificate.Thumbprint',
  ], { encoding: 'utf8', env: { ...process.env, LINGXI_VERIFY_EXE: path } });
  if (result.trim().toUpperCase() !== config.thumbprint) throw new Error(`Unexpected Authenticode signer for ${path}`);
}

export function signLinux(artifact, { fingerprint }, execute = execFileSync) {
  const signature = artifact + '.asc';
  execute('gpg', ['--batch', '--armor', '--detach-sign', '--digest-algo', 'SHA256',
    '--local-user', fingerprint + '!', '--output', signature, artifact], { stdio: 'inherit' });
  const status = execute('gpg', ['--batch', '--no-auto-key-retrieve', '--status-fd', '1',
    '--verify', signature, artifact], { encoding: 'utf8' });
  const valid = status.split(/\r?\n/).filter(line => line.startsWith('[GNUPG:] VALIDSIG '));
  if (valid.length !== 1 || valid[0].split(' ')[2] !== fingerprint
    || /^\[GNUPG:\] (?:EXPKEYSIG|EXPSIG|REVKEYSIG|BADSIG|ERRSIG) /m.test(status)) {
    throw new Error('Invalid Linux archive signature or unexpected signing key');
  }
}

export function verifyPortableDirect(paths, config) {
  checkArchivedPayload(paths.artifactPath, paths.payloadRoot, paths.platform, extracted => {
    for (const path of directExecutables(extracted, paths.platform)) {
      assertPortableBinaryArchitecture(path, paths, 'Direct Desktop runtime');
      if (paths.platform === 'win32') verifyWindows(path, config);
    }
  });
  if (paths.platform === 'linux') signLinux(paths.artifactPath, config);
}
