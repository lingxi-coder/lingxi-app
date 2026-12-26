import { constants, promises as fs } from 'node:fs';

/** Read only from a verified regular file. An explicit offset opts in to a
 * partial read. A full read that would exceed the limit returns undefined. */
export async function readBoundedFile(path: string, limit: number, offset?: number) {
  const before = await fs.lstat(path);
  if (before.isSymbolicLink()) throw new Error('Cannot read a symbolic link');
  if (!before.isFile()) throw new Error('Expected a regular file');
  const handle = await fs.open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino) throw new Error('File changed while opening');
    if (offset === undefined && stat.size > limit) return undefined;
    const start = offset ?? 0;
    if (!Number.isSafeInteger(start) || start < 0 || start > stat.size) throw new Error('Invalid file offset');
    const bytes = Buffer.alloc(Math.min(limit, stat.size - start));
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, start + length);
      if (!bytesRead) throw new Error('File changed while reading');
      length += bytesRead;
    }
    const after = await handle.stat();
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) {
      throw new Error('File changed while reading');
    }
    return { bytes, size: stat.size };
  } finally { await handle.close(); }
}
