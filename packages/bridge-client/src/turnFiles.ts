/** Keep these limits aligned with session::file_history::turn. Bound an
 * entire batch, including UTF-8 encoded IDs, before serializing it. */
export const TURN_FILE_LIMITS = { entries: 16, ids: 4096, idBytes: 512, totalBytes: 256 * 1024 } as const;
export interface TurnFileKey { snapshot: string; ids: string[] }
export interface TurnFileState {
  turnAction: 'undo' | 'redo' | 'unavailable' | 'conflict' | 'partial';
  paths?: string[];
}

// The preload also imports the protocol for unrelated APIs. Allocate the
// reusable UTF-8 scratch space only when a non-ASCII ID needs it.
let encoder: InstanceType<typeof TextEncoder> | undefined;
let idBuffer: Uint8Array | undefined;

/** Reject a malformed key before queuing it and measure it only once. */
export function turnFileKeyBytes(key: TurnFileKey): number | undefined {
  if (!key || typeof key.snapshot !== 'string'
    || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(key.snapshot)
    || !Array.isArray(key.ids) || !key.ids.length || key.ids.length > TURN_FILE_LIMITS.ids) return;
  let bytes = 0;
  for (const id of key.ids) {
    if (typeof id !== 'string' || !id || id.length > TURN_FILE_LIMITS.idBytes) return;
    if (/^[\x00-\x7f]+$/.test(id)) bytes += id.length;
    else {
      encoder ??= new TextEncoder();
      idBuffer ??= new Uint8Array(TURN_FILE_LIMITS.idBytes);
      const { read, written } = encoder.encodeInto(id, idBuffer);
      if (read !== id.length || /[\ud800-\udfff]/u.test(id)) return;
      bytes += written;
    }
    if (bytes > TURN_FILE_LIMITS.totalBytes) return;
  }
  return bytes;
}

export function validTurnFileKeys(entries: unknown): entries is TurnFileKey[] {
  if (!Array.isArray(entries) || !entries.length || entries.length > TURN_FILE_LIMITS.entries) return false;
  let count = 0;
  let bytes = 0;
  for (const key of entries) {
    const size = turnFileKeyBytes(key);
    if (size === undefined) return false;
    count += key.ids.length;
    bytes += size;
    if (count > TURN_FILE_LIMITS.ids || bytes > TURN_FILE_LIMITS.totalBytes) return false;
  }
  return true;
}

export function parseTurnFileState(response: unknown): TurnFileState {
  if (response && typeof response === 'object') {
    const { turnAction, paths } = response as Record<string, unknown>;
    if (turnAction === 'undo' || turnAction === 'redo' || turnAction === 'unavailable' || turnAction === 'conflict') return { turnAction };
    if (turnAction === 'partial' && Array.isArray(paths) && paths.length && paths.every(path => typeof path === 'string')) {
      return { turnAction, paths };
    }
  }
  throw new Error('Invalid turn file response');
}
