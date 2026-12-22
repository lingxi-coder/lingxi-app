import { randomUUID } from 'node:crypto';
import type { SideChatStore } from './sideChatStore.js';
import type { ClientCommand, ClientEvent } from '@lingxi/bridge-client';

export interface SideCheckpoint {
  context: string;
  events: string[];
}
// Older engines project explicit JSON null as a non-string prompt. Omit only
// this optional field, preserving raw tool payloads (including 64-bit numbers).
export function compatibleSideContext(raw: string): string {
  const key = '"append_system_prompt":null';
  const index = raw.indexOf(key);
  if (index < 0 || index !== raw.lastIndexOf(key)) return raw;
  const end = index + key.length;
  const candidate = raw[end] === ',' ? raw.slice(0, index) + raw.slice(end + 1)
    : raw.slice(0, raw[index - 1] === ',' ? index - 1 : index) + raw.slice(end);
  try {
    if (JSON.parse(raw)?.context?.config?.append_system_prompt === null &&
        JSON.parse(candidate)?.context?.config?.append_system_prompt === undefined) return candidate;
  } catch { /* The engine validates malformed checkpoints. */ }
  return raw;
}

/** A single invalid child must not abort a healthy transport. */
class ChildRestoreError extends Error {}

interface PendingRestore {
  resolve(): void;
  reject(error: Error): void;
}

/** Private model context stays in the host and never enters renderer/remote replay. */
export class SideChatRecovery {
  private readonly checkpoints = new Map<string, SideCheckpoint>();
  private readonly pending = new Map<string, PendingRestore>();

  private store?: SideChatStore;
  private readonly dirty = new Set<string>();
  private timer?: NodeJS.Timeout;
  private retries = 0;
  private retryTimer = false;
  private readonly expired = new Map<string, SideCheckpoint>();
  private generation = 0;
  private readonly changed = new Set<string>();
  private readonly failedRemovals = new Set<string>();
  private readonly ending = new Set<string>();

  requestEnd(id: string): void {
    this.ending.add(id);
  }
  cancelEnd(id: string): void {
    this.ending.delete(id);
  }

  attach(store: SideChatStore): void {
    this.store = store;
  }

  async resumeSaved(send: (command: ClientCommand) => void, warn: (phase: string) => void, loaded?: Map<string, SideCheckpoint>, detached?: ReadonlySet<string>): Promise<void> {
    if (!this.store) return;
    const generation = this.generation;
    const entries = loaded ?? await this.store.load();
    for (const [storedId, original] of entries) {
      // A previous engine-side end permanently retires its ID. Reopen only
      // after owner validation, without reserializing arbitrary tool payloads.
      if (this.failedRemovals.has(storedId)) continue;
      const id = detached?.has(storedId) ? randomUUID() : storedId;
      const checkpoint = id === storedId ? original : {
        ...original, context: original.context.replace('"side_id":"' + storedId + '"', '"side_id":"' + id + '"'),
      };
      if (generation !== this.generation) return;
      if (this.checkpoints.has(id) || this.failedRemovals.has(id) || this.ending.has(id)) continue;
      if (id !== storedId) {
        this.predecessors.set(id, storedId);
        this.store.replaces?.(id, storedId);
      }
      this.checkpoints.set(id, checkpoint);
      try {
        await this.restore(send, [[id, checkpoint]]);
        if (generation === this.generation && id !== storedId && this.store) {
          const current = this.checkpoints.get(id);
          if (current && !this.store.save(id, current)) this.schedule(id);
          else if (current) this.retirePredecessor(id);
        }
      } catch (error) {
        if (this.checkpoints.get(id) === checkpoint) this.checkpoints.delete(id);
        const message = error instanceof Error ? error.message : '';
        warn(message === 'Side Chat recovery timed out.' ? 'timeout'
          : message === 'invalid appended system prompt' ? 'append_prompt' : 'restore');
      }
    }
  }

  // A replacement is durable only after a successful save, including a retry.
  private readonly predecessors = new Map<string, string>();

  private retirePredecessor(id: string): void {
    const previous = this.predecessors.get(id);
    if (!previous || !this.store) return;
    this.predecessors.delete(id);
    if (!this.store.remove(previous)) {
      this.failedRemovals.add(previous);
      this.retries = 0;
      this.scheduleFlush();
    }
  }

  private schedule(id: string): void {
    if (!this.store || !this.checkpoints.has(id)) return;
    this.dirty.add(id);
    this.retries = 0;
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    // New work should never wait behind a previous failure's long backoff.
    if (this.retries === 0 && this.retryTimer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.retryTimer = this.retries > 0;
    this.timer ??= setTimeout(() => this.flush(), 500 * 2 ** this.retries).unref();
  }

  flush(final = false): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const id of this.failedRemovals) {
      if (this.store?.remove(id)) this.failedRemovals.delete(id);
    }
    for (const [id, checkpoint] of this.expired) {
      if (this.store?.save(id, checkpoint)) { this.retirePredecessor(id); this.expired.delete(id); }
    }
    for (const id of this.dirty) {
      const checkpoint = this.checkpoints.get(id);
      if (checkpoint && this.store && !this.store.save(id, checkpoint)) continue;
      if (checkpoint) this.retirePredecessor(id);
      this.dirty.delete(id);
      this.changed.delete(id);
    }
    if (!this.dirty.size && !this.failedRemovals.size && !this.expired.size) this.retries = 0;
    else if (!final && this.retries < 4) {
      this.retries++;
      this.scheduleFlush();
    }
  }

  get size(): number {
    return this.checkpoints.size;
  }

  observe(event: ClientEvent): boolean {
    if (event.type === 'side_chat_checkpoint') {
      this.expired.delete(event.side_id);
      this.checkpoints.set(event.side_id, {
        context: event.checkpoint_json,
        events: event.events_json,
      });
      this.store?.stage?.(event.side_id, this.checkpoints.get(event.side_id)!);
      this.schedule(event.side_id);
      return true;
    }
    if (event.type === 'side_chat_event') {
      const checkpoint = this.checkpoints.get(event.side_id);
      if (checkpoint) {
        checkpoint.events.push(event.event_json);
        this.changed.add(event.side_id);
      }
    }
    if (event.type === 'side_chat_permission')
      this.checkpoints.get(event.side_id)?.events.push(JSON.stringify(event));
    if (event.type === 'side_chat_snapshot') {
      const checkpoint = this.checkpoints.get(event.side_id);
      if (checkpoint) checkpoint.events = event.events_json;
      this.pending.get(event.side_id)?.resolve();
    }
    if (event.type === 'side_chat_error' && event.side_id) {
      if (!event.request_id) this.cancelEnd(event.side_id);
      this.pending.get(event.side_id)?.reject(new ChildRestoreError(event.message));
    }
    if (event.type === 'side_chat_ended') {
      this.dirty.delete(event.side_id);
      this.changed.delete(event.side_id);
      // The engine also emits ended on idle expiry. Only an acknowledged
      // user action deletes the durable copy, never an idle eviction.
      if (this.ending.delete(event.side_id)) {
        this.retirePredecessor(event.side_id);
        this.expired.delete(event.side_id);
        if (this.store && !this.store.remove(event.side_id)) {
          this.failedRemovals.add(event.side_id);
          this.retries = 0;
          this.scheduleFlush();
        }
      } else {
        const last = this.checkpoints.get(event.side_id);
        if (last && this.store && !this.store.save(event.side_id, last)) {
          this.expired.set(event.side_id, last);
          this.retries = 0;
          this.scheduleFlush();
        }
      }
      this.checkpoints.delete(event.side_id);
      this.pending.get(event.side_id)?.reject(new Error('Side Chat ended during recovery.'));
    }
    return false;
  }

  /** Reconcile a live transport without replaying turns or replacing
   * children that the same engine retained. */
  get ids(): string[] { return [...this.checkpoints.keys()]; }

  async restoreMissing(live: ReadonlySet<string>, send: (command: ClientCommand) => void,
    failed?: (id: string, error: Error) => void): Promise<void> {
    const generation = this.generation;
    for (const [id, checkpoint] of [...this.checkpoints]) {
      if (generation !== this.generation) return;
      if (live.has(id) || this.ending.has(id) || this.pending.has(id) || !this.checkpoints.has(id)) continue;
      try {
        await this.restore(send, [[id, checkpoint]]);
      } catch (error) {
        if (generation !== this.generation) return;
        if (!(error instanceof ChildRestoreError)) throw error;
        // Preserve the checkpoint for a later retry with a compatible engine.
        failed?.(id, error);
      }
    }
  }

  async restore(send: (command: ClientCommand) => void, entries = [...this.checkpoints]): Promise<void> {
    for (const [id, checkpoint] of entries) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => finish(new ChildRestoreError('Side Chat recovery timed out.')), 15_000);
        timer.unref();
        const finish = (error?: Error): void => {
          clearTimeout(timer);
          this.pending.delete(id);
          if (error) reject(error);
          else resolve();
        };
        this.pending.set(id, { resolve: () => finish(), reject: finish });
        try {
          send({
            type: 'side_chat_restore',
            side_id: id,
            checkpoint_json: compatibleSideContext(checkpoint.context),
            events_json: checkpoint.events,
          });
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      });
    }
  }

  async retry(id: string, send: (command: ClientCommand) => void): Promise<void> {
    const checkpoint = this.checkpoints.get(id);
    if (!checkpoint || this.pending.has(id)) throw new Error('Side Chat recovery is unavailable');
    await this.restore(send, [[id, checkpoint]]);
  }

  discard(id: string): void {
    if (this.pending.has(id)) throw new Error('Side Chat is still restoring');
    this.requestEnd(id);
    this.observe({ type: 'side_chat_ended', side_id: id });
  }

  interrupt(): void {
    this.generation++;
    for (const pending of this.pending.values())
      pending.reject(new Error('Side Chat recovery was interrupted.'));
    this.pending.clear();
  }

  clear(): void {
    this.interrupt();
    for (const id of this.changed) this.dirty.add(id);
    this.flush(true);
    this.failedRemovals.clear();
    this.predecessors.clear();
    this.expired.clear();
    this.retries = 0;
    this.store = undefined;
    this.dirty.clear();
    this.changed.clear();
    this.ending.clear();
    this.checkpoints.clear();
  }
}
