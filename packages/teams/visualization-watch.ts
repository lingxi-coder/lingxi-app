import { type VisualizationMode, visualizationAccessLost } from './visualization.js';

export type VisualizationSnapshot<T> = {
  canInsert?: boolean; partitions?: string[] | null; requiresLocalApp?: boolean;
  data: T; access: VisualizationMode; schemaVersion: number; cursors?: string[] | null; pageVersion?: string;
};
type WatchRequest = <R>(body: Record<string, unknown>, signal: AbortSignal) => Promise<R>;
type Changes<T> = { changed: false; cursors: string[]; schemaVersion: number; hasMore: boolean }
  | (VisualizationSnapshot<T> & { changed: true; cursors: string[] });

function pause(ms: number, signal: AbortSignal): Promise<void> {
  const waiting = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
  if (waiting.aborted) return Promise.resolve();
  return new Promise(resolve => waiting.addEventListener('abort', () => resolve(), { once: true }));
}

const restartsFromRead = new Set(['DATA_BACKFILL_REQUIRED', 'INVALID_DATA_REQUEST']);

export const visualizationWatchEnded = (error: unknown): error is Error =>
  error instanceof Error && (visualizationAccessLost(error) || error.message === 'INVALID_DATA_REQUEST' || error.message === 'LIVE_DATASET' || error.message === 'NOT_LIVE_DATASET');

export function visualizationPageChanged<T>(previous: VisualizationSnapshot<T> | undefined, fresh: VisualizationSnapshot<T>): boolean {
  if (!previous || previous.access !== fresh.access || previous.schemaVersion !== fresh.schemaVersion
      || previous.canInsert !== fresh.canInsert || previous.requiresLocalApp !== fresh.requiresLocalApp
      || JSON.stringify(previous.partitions) !== JSON.stringify(fresh.partitions)) return true;
  if (previous.pageVersion && fresh.pageVersion) return previous.pageVersion !== fresh.pageVersion;
  if (previous.data === fresh.data) return false;
  return JSON.stringify(previous.data) !== JSON.stringify(fresh.data);
}

async function readSnapshot<T>(request: WatchRequest, signal: AbortSignal): Promise<VisualizationSnapshot<T>> {
  const snapshot = await request<VisualizationSnapshot<T>>({ action: 'read', watch: true }, signal);
  signal.throwIfAborted();
  if (snapshot.data === undefined) throw new Error('DATA_UNAVAILABLE');
  return snapshot;
}

function retryDelay(ms: number): number { return Math.round(ms * (0.8 + Math.random() * 0.2)); }

export async function readVisualizationWatch<T>(request: WatchRequest, signal: AbortSignal): Promise<VisualizationSnapshot<T>> {
  let retryMs = 250;
  for (;;) {
    signal.throwIfAborted();
    try { return await readSnapshot<T>(request, signal); }
    catch (error) {
      signal.throwIfAborted();
      if (visualizationWatchEnded(error)) throw error;
      await pause(retryDelay(retryMs), signal);
      retryMs = Math.min(2 * retryMs, 2_000);
    }
  }
}

// One invocation per alias. Only the active caller can advance the checkpoint.
export async function watchVisualization<T>(snapshot: VisualizationSnapshot<T>, signal: AbortSignal,
  request: WatchRequest,
  update: (snapshot: VisualizationSnapshot<T>) => void, retire: (error: Error) => void,
  interrupted?: () => void): Promise<void> {
  let retryMs = 250;
  let waitBeforeRead = true;
  while (!signal.aborted) {
    try {
      if (!snapshot.cursors && waitBeforeRead) {
        waitBeforeRead = false;
        await pause(30_000, signal);
      }
      signal.throwIfAborted();
      const started = performance.now();
      let empty = false;
      let next: VisualizationSnapshot<T> | undefined;
      if (snapshot.cursors) {
        try {
          const result = await request<Changes<T>>({
            action: 'changes', cursors: snapshot.cursors, schemaVersion: snapshot.schemaVersion, wait: true,
          }, signal);
          if (result.changed) {
            if (result.data === undefined) throw new Error('DATA_UNAVAILABLE');
            next = result;
          } else if (result.schemaVersion === snapshot.schemaVersion) {
            next = { ...snapshot, cursors: result.cursors };
            empty = !result.hasMore;
          }
          // A new schema version falls through to a fresh read.
        } catch (error) {
          // The cursors no longer open (for example the grant's fields or partitions changed):
          // read again under the current grant, and end only if that read is refused too.
          if (!(error instanceof Error) || !restartsFromRead.has(error.message)) throw error;
        }
      }
      signal.throwIfAborted();
      next ??= await readSnapshot<T>(request, signal);
      if (signal.aborted) return;
      update(next);
      snapshot = next;
      retryMs = 250;
      waitBeforeRead = true;
      if (empty && performance.now() - started < 200) await pause(200, signal);
    } catch (error) {
      if (signal.aborted) return;
      if (visualizationWatchEnded(error)) {
        retire(error);
        return;
      }
      if (interrupted) { interrupted(); return; }
      await pause(retryDelay(retryMs), signal);
      retryMs = Math.min(2 * retryMs, 2_000);
    }
  }
}
