import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, sep } from 'node:path';

export const TASK_TRANSFER_DIRECTORY = '.bot-task-transfers';

function syncDirectory(path: string): void {
  if (process.platform === 'win32') return;
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Write a private file so that a reader sees the old contents or the new, never half of either. */
export function writeFileAtomic(path: string, contents: string, durable = false): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, contents, { mode: 0o600, flag: 'wx', flush: durable });
    renameSync(temporary, path);
    if (durable) {
      syncDirectory(dirname(path));
      syncDirectory(dirname(dirname(path)));
    }
  } finally {
    try { unlinkSync(temporary); } catch { /* Renamed, or never created. */ }
  }
}

/** Whether `child` is `parent` or lies inside it. Both must be absolute and normalized. */
export function isInside(child: string, parent: string): boolean {
  if (child === parent) return true;
  return child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);
}
