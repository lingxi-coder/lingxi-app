/** Only the bundled directory-handle helper opens task source and inbox files. */
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { resolveServerBin } from '../bridgeDiscovery.js';
import { isInside, TASK_TRANSFER_DIRECTORY } from './files.js';

export const MAX_TRANSFER_FILES = 16;
export const MAX_FILE_BYTES = 32 * 1024 * 1024;
export const MAX_TRANSFER_BYTES = 64 * 1024 * 1024;
const MAX_NAME_CHARS = 200;
const CONTROL = /[\u0000-\u001f\u007f]/g;

export class FileRefusal extends Error {
  constructor(message: string) { super(message); this.name = 'FileRefusal'; }
}

export interface CopiedFile {
  name: string;
  path: string;
  size: number;
  sha256: string;
}

export interface TransferLimits {
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}

export const TRANSFER_LIMITS: TransferLimits = {
  maxFiles: MAX_TRANSFER_FILES,
  maxFileBytes: MAX_FILE_BYTES,
  maxTotalBytes: MAX_TRANSFER_BYTES,
};

function input(spellings: string[], path: string) {
  if (typeof path !== 'string' || !path || path.includes('\0')) throw new FileRefusal('Name the file by its path in your workspace.');
  if (path.split(/[\\/]+/).includes('..')) throw new FileRefusal(path + ': a path may not contain "..".');
  let below = path;
  if (isAbsolute(path)) {
    const root = spellings.find(candidate => isInside(path, candidate));
    if (!root) throw new FileRefusal(path + ' is outside your workspace.');
    below = relative(root, path);
  }
  // Windows accepts either separator; elsewhere a backslash is part of a file name.
  const parts = below.split(process.platform === 'win32' ? /[\\/]+/ : sep).filter(part => part !== '' && part !== '.');
  if (!parts.length) throw new FileRefusal(path + ' is not a file.');
  const cleaned = basename(parts.at(-1)!).replace(CONTROL, '').replace(/[\\/]/g, '_').trim().slice(0, MAX_NAME_CHARS);
  return { parts, name: ['', '.', '..'].includes(cleaned) ? 'file' : cleaned };
}

type NativeBatch = {
  files: Array<Omit<CopiedFile, 'path'>>;
};

function finishRequest(to: string, task: string, transfer: string, files: readonly CopiedFile[]) {
  return { action: 'finish', to, task, transfer, keep: files.map(({ name, size, sha256 }) => ({ name, size, sha256 })) };
}

export function recoverTaskFileTransfers(workspace: string, filesByTask: ReadonlyMap<string, readonly CopiedFile[]>, binary: () => string,
  warn: (error: unknown) => void): void {
  let names: string[];
  try { names = readdirSync(join(dirname(workspace), TASK_TRANSFER_DIRECTORY)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') warn(error); return; }
  for (const name of names) {
    const [, task, transfer] = /^([a-zA-Z0-9_-]{22})\.([a-f0-9]{32})$/u.exec(name) ?? [];
    if (!task || !transfer) continue;
    try {
      execFileSync(binary(), ['--bot-task-files'], {
        input: JSON.stringify(finishRequest(workspace, task, transfer, filesByTask.get(task) ?? [])),
        stdio: ['pipe', 'pipe', 'pipe'], timeout: 30_000, windowsHide: true,
      });
    } catch (error) { warn(error); }
  }
}

function invoke(binary: string, request: object): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(binary, ['--bot-task-files'], { encoding: 'utf8', maxBuffer: 64 * 1024, timeout: 30_000, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          const detail = /^Error: ([^\n]+)/u.exec(stderr)?.[1];
          reject(detail ? new FileRefusal(detail) : error);
        } else resolve(stdout);
      });
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(JSON.stringify(request));
  });
}

/** Caller-supplied roots are already authorized. BotStore supplies canonical
 * paths built from its trusted profile root, never a Bot's workspace symlink.
 * The commit callback can reject a copy whose task ended while it was in I/O. */
export async function transferFiles(
  fromWorkspace: string, paths: readonly string[], toWorkspace: string, task: string,
  limits: TransferLimits = TRANSFER_LIMITS,
  options?: { rootsAreCanonical: true; binary: string; commit?: (files: CopiedFile[]) => void; warn?: (error: unknown) => void },
): Promise<CopiedFile[]> {
  if (paths.length > limits.maxFiles) throw new FileRefusal('A task carries at most ' + limits.maxFiles + ' files.');
  if (!paths.length) return [];
  const [from, to] = options?.rootsAreCanonical
    ? [fromWorkspace, toWorkspace] : await Promise.all([realpath(fromWorkspace), realpath(toWorkspace)]);
  const inputs = paths.map(path => input([fromWorkspace, from], path));
  const binary = options?.binary ?? resolveServerBin();
  const transfer = randomBytes(16).toString('hex');
  let keep: CopiedFile[] = [];
  try {
    const batch = JSON.parse(await invoke(binary, { action: 'copy', from, to, task, transfer, inputs, limits })) as NativeBatch;
    const files = batch.files.map(({ name, size, sha256 }) => ({ name, size, sha256, path: 'inbox/' + task + '/' + name }));
    options?.commit?.(files);
    keep = files;
    return files;
  } catch (error) {
    // Diagnose a removed workspace after the anchored operation refuses it.
    // These stats authorize no path and only preserve the missing-root error.
    if (error instanceof FileRefusal && options?.rootsAreCanonical) {
      const roots = await Promise.allSettled([lstat(from), lstat(to)]);
      const missing = roots.find(root => root.status === 'rejected' && root.reason.code === 'ENOENT');
      if (missing?.status === 'rejected') throw missing.reason;
    }
    throw error;
  } finally {
    try { await invoke(binary, finishRequest(to, task, transfer, keep)); }
    catch (error) { options?.warn?.(error); }
  }
}
