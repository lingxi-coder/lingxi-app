import { spawnSync } from 'node:child_process';
import { basename, dirname, isAbsolute, join } from 'node:path';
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

function createStorageWorker(): Worker {
  const source = fileURLToPath(import.meta.url);
  // The settings worker and main can share a Rollup chunk. Entries still
  // live in out/main even when this module runs from out/main/chunks.
  const folder = dirname(source);
  const root = basename(folder) === 'chunks' ? dirname(folder) : folder;
  const worker = new Worker(join(root, source.endsWith('.ts')
    ? 'windowsStorageWorker.mjs' : 'windowsStorageWorker.js'), {
    workerData: bridgeExecutable(), execArgv: [],
  });
  worker.unref();
  return worker;
}

function storageChannel(): Worker {
  if (storageWorker) return storageWorker;
  const worker = createStorageWorker();
  const reset = () => { if (storageWorker === worker) storageWorker = undefined; };
  worker.on('error', reset);
  worker.on('exit', reset);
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

type StorageKind = 'create' | 'directory' | 'file';
const unsafe = () => new Error('UNSAFE_TEAM_STORAGE');

/** The native protocol has no request IDs and accepts a single pending check.
 * Keep this worker separate from the synchronous constructors so neither lane
 * can take the other's reply. A timeout retires the entire stdio connection. */
export class AsyncStorageChecks {
  private worker?: Worker;
  private serial = Promise.resolve();
  private outstanding = 0;
  private sequence = 0;

  constructor(private readonly create: () => Worker = createStorageWorker, private readonly timeout = 15_000) {}

  check(path: string, kind: StorageKind): Promise<string> {
    if (this.outstanding >= 256) return Promise.reject(unsafe());
    ++this.outstanding;
    const deadline = Date.now() + this.timeout;
    const result = this.serial.then(() => this.send(path, kind, deadline));
    const finish = () => { --this.outstanding; };
    this.serial = result.then(finish, finish);
    return result;
  }

  private send(path: string, kind: StorageKind, deadline: number): Promise<string> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw unsafe();
    if (!this.worker) {
      const created = this.create();
      const reset = () => { if (this.worker === created) this.worker = undefined; };
      created.on('error', reset);
      created.on('exit', reset);
      this.worker = created;
    }
    const worker = this.worker;
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        worker.off('message', onReply);
        worker.off('error', fail);
        worker.off('exit', fail);
        worker.unref();
      };
      const fail = () => {
        cleanup();
        if (this.worker === worker) this.worker = undefined;
        void worker.terminate().catch(() => undefined);
        reject(unsafe());
      };
      const onReply = (reply: { id: number; value: string; failed: boolean }) => {
        if (reply?.id !== id || reply.failed || typeof reply.value !== 'string') return fail();
        cleanup();
        if (/^[0-9]{1,10}:[0-9]{1,20}$/u.test(reply.value)) resolve(reply.value);
        else reject(unsafe());
      };
      const timer = setTimeout(fail, remaining);
      worker.on('message', onReply);
      worker.once('error', fail);
      worker.once('exit', fail);
      worker.ref();
      try { worker.postMessage({ id, kind, path }); } catch { fail(); }
    });
  }
}

const asyncChecks = new AsyncStorageChecks();
export async function windowsPrivateStorageAsync(path: string, kind: StorageKind): Promise<string> {
  if (process.platform !== 'win32') throw unsafe();
  return asyncChecks.check(path, kind);
}
