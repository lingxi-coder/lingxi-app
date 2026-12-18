import { spawnSync } from 'node:child_process';
import { isAbsolute, join } from 'node:path';
import { resolveServerBin } from '../bridgeDiscovery.js';

function invoke(args: string[]): string {
  const packaged = Boolean(process.versions.electron && !process.defaultApp);
  const executable = packaged
    ? join(process.resourcesPath, 'bin', 'bridge-server.exe')
    : resolveServerBin();
  if (!isAbsolute(executable)) throw new Error('Invalid Bridge path');
  const result = spawnSync(executable, args, {
    windowsHide: true, encoding: 'utf8', timeout: 15_000, maxBuffer: 4096,
  });
  return result.status === 0 ? result.stdout.trim() : '';
}

let probed = false;
export function windowsBotAvailable(): boolean {
  if (process.platform !== 'win32') return false;
  try {
    probed ||= invoke(['--windows-bot-probe']) === 'OK';
    return probed;
  } catch { return false; }
}

/** Native creation sets the DACL before any descendant can be written. */
export function windowsPrivateStorage(path: string, kind: 'create' | 'directory' | 'file'): string {
  if (process.platform !== 'win32') throw new Error('UNSAFE_TEAM_STORAGE');
  const identity = invoke(['--windows-bot-storage', kind, path]);
  if (!/^[0-9]+:[0-9]+$/u.test(identity)) throw new Error('UNSAFE_TEAM_STORAGE');
  return identity;
}
