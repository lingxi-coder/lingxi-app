import { spawnSync } from 'node:child_process';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { resolveServerBin } from '../bridgeDiscovery.js';

function bridgeExecutable(): string {
  const packaged = Boolean(process.versions.electron && !process.defaultApp);
  const executable = packaged
    ? join(process.resourcesPath, 'bin', 'bridge-server.exe')
    : resolveServerBin();
  if (!isAbsolute(executable)) throw new Error('Invalid Bridge path');
  return executable;
}

function probe(): boolean {
  const result = spawnSync(bridgeExecutable(), ['--windows-bot-probe'], {
    windowsHide: true, encoding: 'utf8', timeout: 15_000, maxBuffer: 4096,
  });
  return result.status === 0 && result.stdout.trim() === 'OK';
}

let probed = false;
export function windowsBotAvailable(): boolean {
  if (process.platform !== 'win32') return false;
  try {
    probed ||= probe();
    return probed;
  } catch { return false; }
}

let storageWorker: Worker | undefined;

function storageChannel(): Worker {
  if (storageWorker) return storageWorker;
  const source = fileURLToPath(import.meta.url);
  const worker = new Worker(join(dirname(source), source.endsWith('.ts')
    ? 'windowsStorageWorker.mjs' : 'windowsStorageWorker.js'), {
    workerData: bridgeExecutable(), execArgv: [],
  });
  const reset = () => { if (storageWorker === worker) storageWorker = undefined; };
  worker.on('error', reset);
  worker.on('exit', reset);
  worker.unref();
  storageWorker = worker;
  return worker;
}

/** Native creation sets the DACL before any descendant can be written. */
export function windowsPrivateStorage(path: string, kind: 'create' | 'directory' | 'file'): string {
  if (process.platform !== 'win32') throw new Error('UNSAFE_TEAM_STORAGE');
  const worker = storageChannel();
  const words = new Int32Array(new SharedArrayBuffer(40 * Int32Array.BYTES_PER_ELEMENT));
  worker.postMessage({ kind, path, words });
  if (Atomics.wait(words, 0, 0, 15_000) === 'timed-out') {
    storageWorker = undefined;
    void worker.terminate();
    throw new Error('UNSAFE_TEAM_STORAGE');
  }
  const size = Atomics.load(words, 0);
  if (size === -2) {
    storageWorker = undefined;
    void worker.terminate();
  }
  if (size < 1 || size >= words.length) throw new Error('UNSAFE_TEAM_STORAGE');
  const identity = String.fromCharCode(...words.subarray(1, size + 1));
  if (!/^[0-9]+:[0-9]+$/u.test(identity)) throw new Error('UNSAFE_TEAM_STORAGE');
  return identity;
}
