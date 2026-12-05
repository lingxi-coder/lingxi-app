import { LRUCache } from 'lru-cache';
import { chatCron, dueChatScheduleSlot } from '../../../../firebase/src/chat-schedule-cron.mjs';

export interface HostSchedulePlan {
  id: string;
  conversationId: string;
  revision: number;
  clockVersion: number;
  cron: string;
  timeZone: string;
  nextRunAt: number;
  dispatchAt: number;
  pendingFor?: number;
  quotaRevision?: number;
  waitTaskId?: string;
}

export type HostScheduleFeedUpdate =
  | { kind: 'unavailable' }
  | { kind: 'reset'; plans: readonly HostSchedulePlan[] }
  | { kind: 'changes'; plans: readonly HostSchedulePlan[]; removed: readonly Pick<HostSchedulePlan, 'id' | 'clockVersion'>[] };

interface ClockEntry {
  bot: string;
  plan: HostSchedulePlan;
  calendar: ReturnType<typeof chatCron>;
  retryAt: number;
  botRevision: number;
  failures: number;
  consumedRelease?: string;
}

interface Feed {
  available: boolean;
  entries: Map<string, ClockEntry>;
  removedAt: LRUCache<string, number>;
}

const validId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{8,64}$/u.test(value);
const instant = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

/** The owning Host receives clock metadata and uses the same calendar as the service. */
export function readHostSchedulePlan(value: unknown): HostSchedulePlan {
  if (!value || typeof value !== 'object') throw new Error('INVALID_CHAT_SCHEDULE_FEED');
  const { id, conversationId, revision, clockVersion, cron, timeZone, nextRunAt, dispatchAt, pendingFor, quotaRevision, waitTaskId } = value as HostSchedulePlan;
  if (!validId(id) || !validId(conversationId) || !instant(revision) || !instant(clockVersion) || typeof cron !== 'string' || typeof timeZone !== 'string'
    || !instant(nextRunAt) || !instant(dispatchAt) || pendingFor !== undefined && !instant(pendingFor)
    || quotaRevision !== undefined && !instant(quotaRevision) || waitTaskId !== undefined && !validId(waitTaskId))
    throw new Error('INVALID_CHAT_SCHEDULE_FEED');
  return { id, conversationId, revision, clockVersion, cron, timeZone, nextRunAt, dispatchAt, pendingFor, quotaRevision, waitTaskId };
}

/** One timer on the owning Mac. A feed change only recomputes the minimum when it affects the head. */
export class ChatScheduleClock {
  private readonly feeds = new Map<string, Feed>();
  private readonly releasedTasks = new LRUCache<string, true>({ max: 256 });
  private readonly waiting = new Map<string, Set<ClockEntry>>();
  private timer?: ReturnType<typeof setTimeout>;
  private armedAt = Infinity;
  private head?: ClockEntry;
  private dirty = false;
  private serverOffset = 0;
  private offsetMeasuredAt = -Infinity;

  constructor(private readonly now: () => number, private readonly wake: () => void,
    private readonly canClaim: (bot: string, plan: HostSchedulePlan) => boolean) {}

  apply(bot: string, botRevision: number, update: HostScheduleFeedUpdate): void {
    const feed = this.feeds.get(bot) ?? {
      available: false, entries: new Map<string, ClockEntry>(), removedAt: new LRUCache<string, number>({ max: 512 }),
    };
    this.feeds.set(bot, feed);
    if (update.kind === 'unavailable') {
      if (!feed.available) return;
      feed.available = false;
      if (this.head?.bot === bot) this.dirty = true;
    } else if (update.kind === 'reset') {
      feed.available = true;
      const retained = new Set(update.plans.map(plan => plan.id));
      for (const id of feed.entries.keys()) if (!retained.has(id)) this.deleteEntry(feed, id);
      for (const plan of update.plans) this.upsert(bot, botRevision, feed, plan);
      this.dirty = true;
    } else if (feed.available) {
      for (const { id, clockVersion } of update.removed) this.removePlan(feed, id, clockVersion);
      for (const plan of update.plans) this.upsert(bot, botRevision, feed, plan);
    }
    this.arm();
  }

  private deleteEntry(feed: Feed, id: string): void {
    const previous = feed.entries.get(id);
    if (!previous) return;
    if (this.head === previous) this.dirty = true;
    if (previous.plan.waitTaskId) {
      const key = JSON.stringify([previous.bot, previous.plan.waitTaskId]);
      const entries = this.waiting.get(key);
      entries?.delete(previous);
      if (!entries?.size) this.waiting.delete(key);
    }
    feed.entries.delete(id);
  }

  private removePlan(feed: Feed, id: string, clockVersion: number): void {
    // A deletion comes from the SDK's last visible document or a versioned
    // server reply. A later active version can have arrived first over HTTP.
    if (clockVersion > (feed.removedAt.peek(id) ?? 0)) feed.removedAt.set(id, clockVersion);
    this.deleteEntry(feed, id);
  }

  private upsert(bot: string, botRevision: number, feed: Feed, plan: HostSchedulePlan): void {
    const previous = feed.entries.get(plan.id);
    if (plan.clockVersion <= (previous?.plan.clockVersion ?? feed.removedAt.get(plan.id) ?? 0)) return;
    const calendar = previous?.plan.cron === plan.cron && previous.plan.timeZone === plan.timeZone
      ? previous.calendar : chatCron(plan.cron, plan.timeZone);
    this.deleteEntry(feed, plan.id);
    feed.removedAt.delete(plan.id);
    const entry = { bot, plan, calendar, botRevision, retryAt: 0, failures: 0,
      consumedRelease: previous?.consumedRelease === plan.waitTaskId ? previous?.consumedRelease : undefined };
    feed.entries.set(plan.id, entry);
    if (plan.waitTaskId) {
      const key = JSON.stringify([bot, plan.waitTaskId]);
      const waiting = this.waiting.get(key) ?? new Set<ClockEntry>();
      waiting.add(entry);
      this.waiting.set(key, waiting);
    }
    this.consider(entry);
  }

  private consider(entry: ClockEntry): void {
    if (this.feeds.get(entry.bot)?.available && this.canClaim(entry.bot, entry.plan)
      && (!this.head || this.when(entry) < this.when(this.head))) this.head = entry;
  }

  remove(bot: string): void {
    const feed = this.feeds.get(bot);
    if (!feed) return;
    for (const id of feed.entries.keys()) this.deleteEntry(feed, id);
    this.feeds.delete(bot);
    this.arm();
  }

  clear(): void {
    this.feeds.clear();
    this.waiting.clear();
    this.releasedTasks.clear();
    this.head = undefined;
    this.dirty = false;
    this.serverOffset = 0;
    this.offsetMeasuredAt = -Infinity;
    this.armedAt = Infinity;
    clearTimeout(this.timer);
  }

  capacityChanged(): void {
    this.dirty = true;
    this.arm();
  }

  released(bot: string, taskId: string): void {
    const key = JSON.stringify([bot, taskId]);
    this.releasedTasks.set(key, true);
    for (const entry of this.waiting.get(key) ?? []) this.consider(entry);
    this.arm();
  }

  due(limit: number): Array<{ entry: ClockEntry; scheduledFor: number | null; releasedTaskId?: string }> {
    if (limit <= 0) return [];
    const now = this.now(), due: ClockEntry[] = [];
    for (const feed of this.feeds.values()) {
      if (!feed.available) continue;
      for (const entry of feed.entries.values()) {
        if (this.when(entry) <= now && this.canClaim(entry.bot, entry.plan)) due.push(entry);
      }
    }
    due.sort((a, b) => this.when(a) - this.when(b));
    const selected = [], chats = new Set<string>();
    for (const entry of due) {
      const chat = JSON.stringify([entry.bot, entry.plan.conversationId]);
      if (chats.has(chat)) continue;
      const scheduledFor = dueChatScheduleSlot({ ...entry.plan, dispatchAt: this.dispatchAt(entry) }, now + this.serverOffset, () => entry.calendar);
      if (scheduledFor === undefined) continue;
      chats.add(chat);
      selected.push({ entry, scheduledFor, releasedTaskId: this.releasedTask(entry) });
      if (selected.length === limit) break;
    }
    return selected;
  }

  claimed(expected: ClockEntry, plan: HostSchedulePlan | null, version: unknown, serverNow: number, sentAt: number, releasedTaskId?: string): void {
    if (!instant(serverNow) || version !== undefined && !instant(version)
      || plan && (plan.clockVersion !== version || plan.id !== expected.plan.id || plan.conversationId !== expected.plan.conversationId))
      throw new Error('INVALID_CHAT_SCHEDULE_FEED');
    const { bot } = expected, feed = this.feeds.get(bot), id = expected.plan.id;
    const previous = feed?.entries.get(id);
    if (!feed || plan && !previous) return;
    const localNow = this.now(), offset = serverNow - Math.floor((localNow + sentAt) / 2);
    if (localNow - sentAt <= 10_000 && sentAt >= this.offsetMeasuredAt && Math.abs(offset - this.serverOffset) >= 1_000) {
      this.offsetMeasuredAt = sentAt;
      this.serverOffset = offset;
      this.dirty = true;
    }
    if (plan) {
      this.upsert(bot, expected.botRevision, feed, plan);
      const current = feed.entries.get(id);
      if (current && releasedTaskId && current.plan.waitTaskId === releasedTaskId) {
        current.consumedRelease = releasedTaskId;
        if (this.head === current) this.dirty = true;
      }
      if (current === expected || current?.plan.clockVersion === plan.clockVersion) {
        current.retryAt = this.now() + 1_000;
        if (this.head === current) this.dirty = true;
      }
    } else {
      const floor = typeof version === 'number' ? version : expected.plan.clockVersion;
      if (floor >= (previous?.plan.clockVersion ?? 0)) this.removePlan(feed, id, floor);
    }
    this.arm();
  }

  defer(entry: ClockEntry): void {
    if (this.feeds.get(entry.bot)?.entries.get(entry.plan.id) !== entry) return;
    entry.failures = Math.min(entry.failures + 1, 7);
    entry.retryAt = this.now() + Math.min(300_000, 2 ** (entry.failures - 1) * 5_000);
    if (this.head === entry) this.dirty = true;
    this.arm();
  }

  private releasedTask({ bot, plan, consumedRelease }: ClockEntry): string | undefined {
    const task = plan.waitTaskId;
    return task && task !== consumedRelease && this.releasedTasks.has(JSON.stringify([bot, task])) ? task : undefined;
  }

  private dispatchAt(entry: ClockEntry): number {
    const { plan, botRevision } = entry;
    return this.releasedTask(entry) || plan.quotaRevision !== undefined && plan.quotaRevision < botRevision ? 0 : plan.dispatchAt;
  }

  private when(entry: ClockEntry): number {
    return Math.max(this.dispatchAt(entry) - this.serverOffset, entry.retryAt);
  }

  private arm(): void {
    if (this.dirty) {
      this.head = undefined;
      for (const feed of this.feeds.values()) {
        if (feed.available) for (const entry of feed.entries.values()) this.consider(entry);
      }
      this.dirty = false;
    }
    const at = this.head ? this.when(this.head) : Infinity;
    if (at === this.armedAt) return;
    clearTimeout(this.timer);
    this.armedAt = at;
    if (at === Infinity) return;
    this.timer = setTimeout(() => {
      this.armedAt = Infinity;
      this.wake();
    }, Math.max(250, Math.min(at - this.now(), 2_147_483_647)));
    this.timer.unref();
  }
}
