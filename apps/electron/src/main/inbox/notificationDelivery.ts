import type { InboxCursor, InboxNotice, NotificationBadgeSnapshot, NotificationPage } from '../../../../../packages/inbox/contracts.js';
import type { InboxNotification } from '../../shared/inbox.js';
import type { DeliveryLedger } from './deliveryLedger.js';
import type { CloudRequest } from './publisher.js';

type Alert = InboxNotification & { key: string; generation: number };
const recentMs = 60 * 60_000;
const foregroundGraceMs = 500;

export class NoticeDelivery {
  private timer?: ReturnType<typeof setTimeout>;
  private wakeAt = Infinity;
  private version = 0;
  private running = false;
  private scan = false;
  private previous?: NotificationBadgeSnapshot;
  private pending = new Map<string, number>();
  private foregroundUntil = new Map<string, number>();
  private changedDuringRead = new Set<string>();
  constructor(
    private readonly post: CloudRequest,
    private readonly ledger: DeliveryLedger,
    private readonly live: (uid: string, epoch: number) => boolean,
    private readonly visible: (key: string) => boolean,
    private readonly enabled: (kind?: string) => boolean,
    private readonly deliver: (notice: Alert, expiresAt: number) => boolean,
    private readonly deviceId: string,
  ) {}
  changed(uid: string, epoch: number, snapshot: NotificationBadgeSnapshot) {
    const previous = this.previous;
    this.previous = snapshot;
    if (!previous) this.scan = true;
    else {
      const now = Date.now();
      for (const key of new Set([...Object.keys(previous.shards), ...Object.keys(snapshot.shards)])) {
        const shard = snapshot.shards[key], revision = previous.shards[key]?.revision ?? 0;
        if (shard?.revision === revision) continue;
        if (!shard?.changes || shard.revision !== revision + 1) { this.scan = true; continue; }
        for (const { id, state } of shard.changes) {
          if (this.running) this.changedDuringRead.add(id);
          if (state === 'changed' && !this.ledger.has('notification:' + id, now)) this.pending.set(id, now);
          else {
            this.pending.delete(id);
            this.foregroundUntil.delete(id);
          }
        }
      }
    }
    if (!this.running && (this.scan || this.pending.size)) this.schedule(uid, epoch, 125);
  }
  private schedule(uid: string, epoch: number, delay: number) {
    const next = Date.now() + delay;
    if (this.timer && this.wakeAt <= next) return;
    clearTimeout(this.timer);
    this.wakeAt = next;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.wakeAt = Infinity;
      void this.read(uid, epoch);
    }, delay);
    this.timer.unref?.();
  }
  private accept(notice: InboxNotice) {
    const now = Date.now(), event = 'notification:' + notice.id;
    if (!notice.deliverable || !this.enabled(notice.kind) || typeof notice.deliverAfter !== 'number' || !Number.isSafeInteger(notice.deliverAfter) ||
      notice.lastActivityAt < now - recentMs || this.ledger.has(event, now)) {
      this.foregroundUntil.delete(notice.id);
      return;
    }
    if (notice.deliverAfter > now) {
      this.pending.set(notice.id, notice.deliverAfter);
      return;
    }
    if (this.visible(notice.key)) {
      const until = this.foregroundUntil.get(notice.id) ?? now + foregroundGraceMs;
      if (until > now) {
        this.foregroundUntil.set(notice.id, until);
        this.pending.set(notice.id, until);
        return;
      }
    }
    this.foregroundUntil.delete(notice.id);
    const accepted = this.deliver({
      id: notice.id, key: notice.key, generation: notice.generation, kind: notice.kind,
      ...(typeof notice.through === 'number' && Number.isSafeInteger(notice.through) && notice.through >= 0
        ? { through: notice.through } : {}),
      ...(typeof notice.messageId === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(notice.messageId)
        ? { messageId: notice.messageId } : {}),
      ...(typeof notice.taskId === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(notice.taskId)
        ? { taskId: notice.taskId } : {}),
      title: 'LingXi', body: notice.kind === 'invite' ? 'Team invitation' : 'Conversation update',
    }, notice.lastActivityAt + recentMs);
    if (accepted) this.ledger.remember([event], now);
  }
  private async read(uid: string, epoch: number) {
    if (!this.live(uid, epoch) || !this.enabled()) return;
    const version = this.version;
    const current = () => this.live(uid, epoch) && version === this.version && this.enabled();
    this.running = true;
    let retryScan = false;
    try {
      if (this.scan) {
        this.scan = false;
        let after: InboxCursor | undefined;
        for (let pageIndex = 0; pageIndex < 20; pageIndex++) {
          this.changedDuringRead.clear();
          const page: NotificationPage = await this.post(uid, epoch, {
            action: 'notificationCandidates', deviceId: this.deviceId, ...(after ? { after } : {}),
          });
          if (!current()) return;
          if (this.scan) break;
          for (const notice of page.items) if (!this.changedDuringRead.has(notice.id)) this.accept(notice);
          after = page.next ?? undefined;
          if (!after || after.lastActivityAt < Date.now() - recentMs) break;
        }
      }
      for (const [id, at] of [...this.pending]) {
        if (this.scan) break;
        if (at > Date.now() || this.pending.get(id) !== at) continue;
        this.pending.delete(id);
        if (this.ledger.has('notification:' + id, Date.now())) continue;
        this.changedDuringRead.clear();
        try {
          const { item } = await this.post<{ item: InboxNotice }>(uid, epoch, {
            action: 'notice', id, deviceId: this.deviceId,
          });
          if (!current()) return;
          if (!this.scan && !this.changedDuringRead.has(id)) this.accept(item);
        } catch (error) {
          if (!current()) return;
          if (!this.changedDuringRead.has(id)) {
            if (error instanceof Error && ['NOTICE_MISSING', 'SOURCE_ACCESS_REQUIRED', 'STALE_MEMBERSHIP'].includes(error.message))
              this.foregroundUntil.delete(id);
            else this.pending.set(id, Date.now() + 30_000);
          }
        }
      }
    } catch {
      retryScan = true;
    } finally {
      if (version === this.version) {
        this.changedDuringRead.clear();
        this.running = false;
        let due = this.scan ? Date.now() + 125 : Infinity;
        if (retryScan) { this.scan = true; due = Math.min(due, Date.now() + 30_000); }
        for (const at of this.pending.values()) due = Math.min(due, at);
        if (current() && Number.isFinite(due)) this.schedule(uid, epoch, Math.max(1, due - Date.now()));
      }
    }
  }
  reset() {
    this.version++;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.wakeAt = Infinity;
    this.running = false;
    this.scan = false;
    this.previous = undefined;
    this.pending.clear();
    this.foregroundUntil.clear();
    this.changedDuringRead.clear();
  }
}
