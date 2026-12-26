import type { TranscriptHistoryCursor, TranscriptHistoryRead } from '../../shared/sessionHistory';

const TTL = 30_000;

// A slot belongs to one resume cursor. A new resume can reuse both the
// persisted UUID and the physical offset, but never the cursor object.
export function historyReadAhead(
  sessionId: string,
  cursor: TranscriptHistoryCursor,
  read: (requestId: string) => Promise<TranscriptHistoryRead>,
  cancel?: (requestId: string) => Promise<void>,
) {
  let pending: Promise<TranscriptHistoryRead | undefined> | undefined;
  let requestId: string | undefined;
  let consumed = false;
  let expiresAt = Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function release() {
    clearTimeout(timer);
    timer = undefined;
    pending = undefined;
    expiresAt = Infinity;
    if (requestId && cancel) void cancel(requestId).catch(() => {});
    requestId = undefined;
  }
  return {
    prepare() {
      if (consumed) return;
      if (performance.now() >= expiresAt) release();
      if (pending) return;
      const id = crypto.randomUUID();
      requestId = id;
      pending = read(id).then(page => {
        if (requestId === id) {
          requestId = undefined;
          expiresAt = performance.now() + TTL;
          timer = setTimeout(release, TTL);
          timer.unref?.();
        }
        return page;
      }, () => {
        // Suppress repeated wheel events, then let renewed intent try again.
        if (requestId === id) {
          requestId = undefined;
          expiresAt = performance.now() + 1_000;
          timer = setTimeout(release, 1_000);
          timer.unref?.();
        }
        return undefined;
      });
    },
    take(id: string, before: TranscriptHistoryCursor) {
      if (id !== sessionId || before !== cursor || consumed) return;
      consumed = true;
      const page = pending;
      const deadline = expiresAt;
      requestId = undefined; // The foreground reader now owns the pending IPC.
      release();
      if (page && performance.now() < deadline) return { page, ready: Number.isFinite(deadline) };
    },
    release,
  };
}
