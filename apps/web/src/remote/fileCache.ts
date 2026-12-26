export interface Access {
  read(bytes: Uint8Array, options: { at: number }): number;
  write(bytes: Uint8Array, options: { at: number }): number;
  getSize(): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
}

export async function access(handle: FileSystemFileHandle): Promise<Access> {
  return (handle as unknown as { createSyncAccessHandle(): Promise<Access> }).createSyncAccessHandle();
}

/** A regular checkpoint is exactly 8 bytes, even after the last chunk. Only
 * append this tag and timestamp after the whole-file checksum has passed. */
const tag = 0x52434631; // RCF1
export const completeBytes = 20;
const hour = 60 * 60 * 1000;
const maxBytes = 512 * 1024 * 1024;
const maxEntries = 128;
type Directory = FileSystemDirectoryHandle & { values(): AsyncIterable<FileSystemHandle> };
interface Completed {
  folder: FileSystemDirectoryHandle;
  marker: FileSystemFileHandle;
  id: string;
  size: number;
  used: number;
}

export function completionTag(): Uint8Array {
  const bytes = new Uint8Array(12);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, tag);
  view.setBigUint64(4, BigInt(Date.now()));
  return bytes;
}

function completed(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.byteLength !== completeBytes || view.getUint32(8) !== tag) return;
  const size = Number(view.getBigUint64(0)), used = Number(view.getBigUint64(12));
  if (Number.isSafeInteger(size) && Number.isSafeInteger(used) && used > 0) return { size, used };
}

/** Collect only verified copies in the private Remote Control namespace.
 * The checkpoint is the first exclusive handle acquired by every writer.
 * Revalidate its contents under that same lock before removing the data. */
export async function pruneFileCache(root: FileSystemDirectoryHandle, scope: string, active: string, incoming: number): Promise<void> {
  const now = Date.now();
  let total = incoming;
  const copies: Completed[] = [];
  for await (const folder of (root as Directory).values()) {
    if (folder.kind !== 'directory' || !/^rc-files-[0-9a-f]{64}$/u.test(folder.name)) continue;
    for await (const entry of (folder as Directory).values()) {
      if (entry.kind !== 'file' || !/^[0-9a-f]{32}\.offset$/u.test(entry.name)) continue;
      const id = entry.name.slice(0, 32);
      if (folder.name === scope && id === active) continue;
      const marker = entry as FileSystemFileHandle;
      try {
        const file = await marker.getFile();
        if (file.size !== completeBytes) continue;
        const item = completed(new Uint8Array(await file.arrayBuffer()));
        if (!item) continue;
        total += item.size;
        copies.push({ folder: folder as FileSystemDirectoryHandle, marker, id, ...item });
      } catch { /* Busy or removed by another tab. */ }
    }
  }
  let count = copies.length + 1;
  for (const { folder, marker, id, size, used } of copies.sort((a, b) => a.used - b.used)) {
    // A browser download can outlive the object URL (revoked after one minute).
    // Keep a grace period even under pressure and age out old copies after a week.
    if (now - used < hour || (now - used < 7 * 24 * hour && total <= maxBytes && count <= maxEntries)) break;
    try {
      const lock = await access(marker);
      try {
        const bytes = new Uint8Array(completeBytes);
        if (lock.getSize() !== completeBytes || lock.read(bytes, { at: 0 }) !== completeBytes) continue;
        const latest = completed(bytes);
        if (latest?.used !== used || latest.size !== size) continue;
        const data = await folder.getFileHandle(id);
        if ((await data.getFile()).size !== size) continue;
        await folder.removeEntry(id);
        total -= size;
        count--;
      } finally { lock.close(); }
      await folder.removeEntry(marker.name);
      // A scope usually contains just one transfer. Never remove recursively.
      if (folder.name !== scope) await root.removeEntry(folder.name);
    } catch { /* Skip locked, changed, or already removed copies. */ }
  }
}
