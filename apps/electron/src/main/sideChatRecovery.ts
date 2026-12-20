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

interface PendingRestore {
  resolve(): void;
  reject(error: Error): void;
}

/** Private model context stays in the host and never enters renderer/remote replay. */
export class SideChatRecovery {
  private readonly checkpoints = new Map<string, SideCheckpoint>();
  private readonly pending = new Map<string, PendingRestore>();

  private store?: SideChatStore;
  private loading?: Set<string>;
  private readonly dirty = new Set<string>();
  private timer?: NodeJS.Timeout;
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

  async resumeSaved(send: (command: ClientCommand) => void, warn: (phase: string) => void,
    onRead?: () => void): Promise<void> {
    if (!this.store) return;
    // Ignore a disk snapshot if its owner changed or a newer lifecycle event
    // arrived while reading a file or awaiting an earlier sibling's snapshot.
    const store = this.store;
    const superseded = new Set<string>();
    this.loading = superseded;
    const current = () => store === this.store && this.loading === superseded;
    try {
      const entries = await store.load(current);
      onRead?.();
      for (const [id, checkpoint] of entries) {
        if (!current()) return;
        if (superseded.has(id) || this.checkpoints.has(id) || this.failedRemovals.has(id) || this.ending.has(id)) continue;
        this.checkpoints.set(id, checkpoint);
        try {
          await this.restore(send, [[id, checkpoint]]);
        } catch (error) {
          if (this.checkpoints.get(id) === checkpoint) this.checkpoints.delete(id);
          const message = error instanceof Error ? error.message : '';
          warn(message === 'Side Chat recovery timed out.' ? 'timeout'
            : message === 'invalid appended system prompt' ? 'append_prompt' : 'restore');
        }
      }
    } finally {
      if (current()) this.loading = undefined;
    }
  }

  private schedule(id: string): void {
    if (!this.store || !this.checkpoints.has(id)) return;
    this.dirty.add(id);
    this.timer ??= setTimeout(() => this.flush(), 500).unref();
  }

  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const id of this.failedRemovals) {
      if (this.store?.remove(id)) this.failedRemovals.delete(id);
    }
    for (const id of this.dirty) {
      const checkpoint = this.checkpoints.get(id);
      if (checkpoint && this.store && !this.store.save(id, checkpoint)) continue;
      this.dirty.delete(id);
      this.changed.delete(id);
    }
  }

  get size(): number {
    return this.checkpoints.size;
  }

  observe(event: ClientEvent): boolean {
    if (event.type === 'side_chat_checkpoint') {
      this.checkpoints.set(event.side_id, {
        context: event.checkpoint_json,
        events: event.events_json,
      });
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
      this.pending.get(event.side_id)?.reject(new Error(event.message));
    }
    if (event.type === 'side_chat_ended') {
      this.loading?.add(event.side_id);
      this.dirty.delete(event.side_id);
      this.changed.delete(event.side_id);
      // The engine also emits ended on idle expiry. Only an acknowledged
      // user action deletes the durable copy, never an idle eviction.
      if (this.ending.delete(event.side_id)) {
        if (this.store && !this.store.remove(event.side_id)) this.failedRemovals.add(event.side_id);
      } else {
        const last = this.checkpoints.get(event.side_id);
        if (last) this.store?.save(event.side_id, last);
      }
      this.checkpoints.delete(event.side_id);
      this.pending.get(event.side_id)?.reject(new Error('Side Chat ended during recovery.'));
    }
    return false;
  }

  async restore(send: (command: ClientCommand) => void, entries = [...this.checkpoints]): Promise<void> {
    for (const [id, checkpoint] of entries) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => finish(new Error('Side Chat recovery timed out.')), 15_000);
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

  interrupt(): void {
    this.loading = undefined;
    for (const pending of this.pending.values())
      pending.reject(new Error('Side Chat recovery was interrupted.'));
    this.pending.clear();
  }

  clear(): void {
    this.interrupt();
    for (const id of this.changed) this.dirty.add(id);
    this.flush();
    this.dirty.clear();
    this.changed.clear();
    this.ending.clear();
    this.checkpoints.clear();
  }
}
