import {
  INBOX_PAGE_SIZE, type InboxCursor, type InboxNotice, type NotificationBadgeSnapshot, type NotificationItems, type NotificationPage,
} from '../../../../../packages/inbox/contracts.js';
import type { InboxNotification } from '../../shared/inbox.js';
import type { DeliveryLedger } from './deliveryLedger.js';
import type { CloudRequest } from './publisher.js';

type Alert = InboxNotification & { key: string; generation: number };
const recentMs = 60 * 60_000;
const foregroundGraceMs = 500;
const retryMs = 30_000;
type PendingAlert = { at: number; expiresAt: number };

export class NoticeDelivery {
  private timer?: ReturnType<typeof setTimeout>;
  private wakeAt = Infinity;
  private version = 0;
  private running = false;
  private scan = false;
  private scanRetryAt = 0;
  private batchSize = INBOX_PAGE_SIZE;
  private previous?: NotificationBadgeSnapshot;
  private pending = new Map<string, PendingAlert>();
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
          if (state === 'changed' && !this.ledger.has('notification:' + id, now))
            this.pending.set(id, { at: now, expiresAt: now + recentMs });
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
    const now = Date.now();
    const next = Math.max(now + delay, this.scanRetryAt);
    if (this.timer && this.wakeAt <= next) return;
    clearTimeout(this.timer);
    this.wakeAt = next;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.wakeAt = Infinity;
      void this.read(uid, epoch);
    }, next - now);
    this.timer.unref?.();
  }
  private accept(notice: InboxNotice) {
    const now = Date.now(), event = 'notification:' + notice.id;
    this.pending.delete(notice.id);
    if (!notice.deliverable || !this.enabled(notice.kind) || typeof notice.deliverAfter !== 'number' || !Number.isSafeInteger(notice.deliverAfter) ||
      notice.lastActivityAt < now - recentMs || this.ledger.has(event, now)) {
      this.foregroundUntil.delete(notice.id);
      return;
    }
    if (notice.deliverAfter > now) {
      this.pending.set(notice.id, { at: notice.deliverAfter, expiresAt: notice.lastActivityAt + recentMs });
      return;
    }
    if (this.visible(notice.key)) {
      const until = this.foregroundUntil.get(notice.id) ?? now + foregroundGraceMs;
      if (until > now) {
        this.foregroundUntil.set(notice.id, until);
        this.pending.set(notice.id, { at: until, expiresAt: notice.lastActivityAt + recentMs });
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
  private async checkPending(uid: string, epoch: number, current: () => boolean) {
    const now = Date.now();
    const due = new Map<string, PendingAlert>();
    for (const [id, alert] of this.pending) {
      if (alert.at > now && alert.expiresAt > now) continue;
      if (alert.expiresAt <= now || this.ledger.has('notification:' + id, now)) {
        this.pending.delete(id);
        this.foregroundUntil.delete(id);
        continue;
      }
      due.set(id, alert);
      if (due.size === this.batchSize) break;
    }
    if (!due.size) return;
    const ids = [...due.keys()], deviceId = this.deviceId;
    let items: InboxNotice[];
    try {
      if (ids.length === 1) {
        const { item } = await this.post<{ item: InboxNotice }>(uid, epoch, { action: 'notice', id: ids[0], deviceId });
        if (item?.id !== ids[0]) throw new Error('INVALID_NOTICE_RESPONSE');
        items = [item];
      } else {
        const result = await this.post<NotificationItems>(uid, epoch, { action: 'notificationItems', ids, deviceId });
        if (!Array.isArray(result.items)) throw new Error('INVALID_NOTICE_RESPONSE');
        items = result.items;
      }
    } catch (error) {
      if (!current() || this.scan) return;
      // A server predating device-aware batches rejects the extra field.
      if (ids.length > 1 && error instanceof Error && error.message === 'INVALID_INPUT') {
        this.batchSize = 1;
        return;
      }
      if (!(error instanceof Error && ['NOTICE_MISSING', 'SOURCE_ACCESS_REQUIRED', 'STALE_MEMBERSHIP'].includes(error.message))) {
        const retryAt = Date.now() + retryMs;
        for (const alert of due.values()) alert.at = retryAt;
        return;
      }
      items = [];
    }
    if (!current() || this.scan) return;
    const returned = new Map(items.map(item => [item.id, item]));
    for (const [id, alert] of due) {
      // A live change replaces or removes the entry while the request is in flight.
      if (this.pending.get(id) !== alert) continue;
      const item = returned.get(id);
      if (item) this.accept(item);
      else {
        this.pending.delete(id);
        this.foregroundUntil.delete(id);
      }
    }
  }
  private async read(uid: string, epoch: number) {
    if (!this.live(uid, epoch) || !this.enabled()) return;
    const version = this.version;
    const current = () => this.live(uid, epoch) && version === this.version && this.enabled();
    this.running = true;
    try {
      if (this.scan) {
        this.scan = false;
        this.scanRetryAt = 0;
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
      if (!this.scan) await this.checkPending(uid, epoch, current);
    } catch {
      if (current()) {
        this.scan = true;
        this.scanRetryAt = Date.now() + retryMs;
      }
    } finally {
      if (version === this.version) {
        this.changedDuringRead.clear();
        this.running = false;
        let due = this.scan ? Date.now() + 125 : Infinity;
        if (!this.scan) for (const alert of this.pending.values()) due = Math.min(due, alert.at, alert.expiresAt);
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
    this.scanRetryAt = 0;
    this.batchSize = INBOX_PAGE_SIZE;
    this.previous = undefined;
    this.pending.clear();
    this.foregroundUntil.clear();
    this.changedDuringRead.clear();
  }
}
