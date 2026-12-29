import { execFileSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readdirSync, readlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { sha256File, tarCommand, walkTree } from './package-support.mjs';

export function assertDirectInputs(version, env = process.env) {
  if (!/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version)) {
    throw new Error('Direct distribution requires a stable Desktop version');
  }
  if (env.LINGXI_CREDENTIAL_BROKER_CHANNEL && env.LINGXI_CREDENTIAL_BROKER_CHANNEL !== 'production') {
    throw new Error('Direct distribution requires the production credential channel');
  }
  for (const key of [
    'LINGXI_CREDENTIAL_BROKER_TEST_MOCK', 'LINGXI_TEAM_RUNTIME_REUSE', 'LINGXI_TEAM_RUNTIME_VALIDATION',
    'LINGXI_DATA_HOST_REUSE', 'LINGXI_IM_OFFLINE_SMOKE', 'LINGXI_BRIDGE_SERVER_BIN',
  ]) {
    if (env[key] && !(env[key] === '0' && key !== 'LINGXI_BRIDGE_SERVER_BIN')) {
      throw new Error(`${key} cannot be used for direct distribution`);
    }
  }
}

// The package tests inspect the staging directory. Check that the bytes
// delivered to users (including helper binaries and symlinks) are the same.
export function payloadManifest(root, platform) {
  return walkTree(root).map(path => {
    const stat = lstatSync(path);
    const name = relative(root, path);
    if (stat.isSymbolicLink()) {
      const link = readlinkSync(path);
      const target = relative(root, resolve(path, '..', link));
      if (isAbsolute(link) || isAbsolute(target) || target === '..' || target.startsWith('..' + sep)) {
        throw new Error(`Link escapes Desktop payload: ${name}`);
      }
      return [name, 'link', link];
    }
    if (!stat.isDirectory() && !stat.isFile()) throw new Error(`Unsupported Desktop file: ${name}`);
    if (platform === 'linux' && (stat.mode & 0o6002)) throw new Error(`Unsafe Linux permissions: ${name}`);
    return [name, stat.isDirectory() ? 'dir' : sha256File(path), platform === 'win32' ? 0 : stat.mode & 0o111];
  });
}

export function checkArchivedPayload(archive, root, platform, inspect = () => {}) {
  const temp = mkdtempSync(join(tmpdir(), 'lingxi-direct-'));
  try {
    const expected = JSON.stringify(payloadManifest(root, platform));
    // Only called on the just-built archive after the ZIP/tar entry audit.
    if (platform === 'darwin') execFileSync('/usr/bin/ditto', ['-x', '-k', archive, temp]);
    else execFileSync(tarCommand(platform, process.env.SystemRoot), ['-xf', archive, '-C', temp]);
    const extracted = join(temp, basename(root));
    if (readdirSync(temp).length !== 1 || JSON.stringify(payloadManifest(extracted, platform)) !== expected) {
      throw new Error('Desktop archive differs from the verified staging tree');
    }
    inspect(extracted);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
