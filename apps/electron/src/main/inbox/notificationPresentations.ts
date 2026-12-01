import { randomUUID } from 'node:crypto';
import type { InboxNotification } from '../../shared/inbox.js';

export interface ForegroundPresentation {
  key: string;
  eligible: () => boolean | Promise<boolean>;
  acknowledge: () => boolean | void;
  expiresAt: number;
}

type Queued = ForegroundPresentation & {
  notice: InboxNotification;
  claim?: { sender: number; id: string };
};

export class NotificationPresentations {
  private readonly queue = new Map<string, Queued>();

  enqueue(notice: InboxNotification, work: ForegroundPresentation): boolean {
    this.prune();
    if (work.expiresAt <= Date.now() || this.queue.has(work.key)) return false;
    this.queue.set(work.key, { ...work, notice });
    return true;
  }

  async next(sender: number, foreground: () => boolean): Promise<InboxNotification | null> {
    this.prune();
    while (foreground()) {
      const work = this.queue.values().next().value;
      if (!work) return null;
      const eligible = await work.eligible();
      if (!foreground()) return null;
      if (this.queue.get(work.key) !== work) continue;
      if (!eligible || work.expiresAt <= Date.now()) {
        this.queue.delete(work.key);
        continue;
      }
      if (work.claim?.sender !== sender) work.claim = { sender, id: randomUUID() };
      return { ...work.notice, presentationId: work.claim.id };
    }
    return null;
  }

  acknowledge(sender: number, id: string): boolean {
    this.prune();
    const work = this.queue.values().next().value;
    if (!work || work.claim?.sender !== sender || work.claim.id !== id) return false;
    const accepted = work.acknowledge();
    this.queue.delete(work.key);
    return accepted !== false;
  }

  release(sender: number): void {
    const work = this.queue.values().next().value;
    if (work?.claim?.sender === sender) work.claim = undefined;
  }

  has(key: string): boolean {
    return (this.queue.get(key)?.expiresAt ?? 0) > Date.now();
  }

  reset(): void { this.queue.clear(); }

  private prune(): void {
    const now = Date.now();
    for (const [key, value] of this.queue) if (value.expiresAt <= now) this.queue.delete(key);
  }
}
