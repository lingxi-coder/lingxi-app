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
const CLOCK_RECHECK_MS = 30_000;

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
  private armedDue = false;
  private head?: ClockEntry;
  private dirty = false;
  private serverEpoch?: number;
  private localEpoch?: number;
  private offsetMeasuredAt = -Infinity;

  constructor(private readonly now: () => number, private readonly wake: () => void,
    private readonly canClaim: (bot: string, plan: HostSchedulePlan) => boolean,
    private readonly elapsed: () => number) {}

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
      const reconnecting = !feed.available && feed.entries.size > 0;
      feed.available = true;
      const retained = new Set(update.plans.map(plan => plan.id));
      for (const id of feed.entries.keys()) if (!retained.has(id)) this.deleteEntry(feed, id);
      // upsert considers changed entries and deleteEntry invalidates a
      // displaced head. Only unchanged reconnects need reconsideration.
      for (const plan of update.plans) {
        const prior = feed.entries.get(plan.id);
        this.upsert(bot, botRevision, feed, plan);
        if (reconnecting && prior && feed.entries.get(plan.id) === prior) this.consider(prior);
      }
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
    if ((feed.entries.get(id)?.plan.clockVersion ?? 0) > clockVersion) return;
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

  private consider(entry: ClockEntry, epoch = this.epoch()): void {
    if (this.feeds.get(entry.bot)?.available && this.canClaim(entry.bot, entry.plan)
      && (!this.head || this.when(entry, epoch) < this.when(this.head, epoch))) this.head = entry;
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
    this.serverEpoch = undefined;
    this.localEpoch = undefined;
    this.offsetMeasuredAt = -Infinity;
    this.armedAt = Infinity;
    this.armedDue = false;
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
    const now = this.elapsed(), epoch = this.epoch(), due: ClockEntry[] = [];
    for (const feed of this.feeds.values()) {
      if (!feed.available) continue;
      for (const entry of feed.entries.values()) {
        if (this.when(entry, epoch) <= now && this.canClaim(entry.bot, entry.plan)) due.push(entry);
      }
    }
    due.sort((a, b) => this.when(a, epoch) - this.when(b, epoch));
    const selected = [], chats = new Set<string>();
    for (const entry of due) {
      const chat = JSON.stringify([entry.bot, entry.plan.conversationId]);
      if (chats.has(chat)) continue;
      const scheduledFor = dueChatScheduleSlot({ ...entry.plan, dispatchAt: this.dispatchAt(entry) }, Math.floor(now + epoch), () => entry.calendar);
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
    this.calibrate(serverNow, sentAt);
    if (plan) {
      this.upsert(bot, expected.botRevision, feed, plan);
      const current = feed.entries.get(id);
      if (current && releasedTaskId && current.plan.waitTaskId === releasedTaskId) {
        current.consumedRelease = releasedTaskId;
        if (this.head === current) this.dirty = true;
      }
      if (current === expected || current?.plan.clockVersion === plan.clockVersion) {
        current.retryAt = this.elapsed() + 1_000;
        if (this.head === current) this.dirty = true;
      }
    } else {
      const floor = typeof version === 'number' ? version : expected.plan.clockVersion;
      if (floor >= (previous?.plan.clockVersion ?? 0)) this.removePlan(feed, id, floor);
    }
    this.arm();
  }

  calibrate(serverNow: unknown, sentAt: number): boolean {
    const receivedAt = this.elapsed();
    if (!instant(serverNow) || receivedAt < sentAt || receivedAt - sentAt > 10_000 || sentAt < this.offsetMeasuredAt) return false;
    const epoch = serverNow - (receivedAt + sentAt) / 2;
    this.offsetMeasuredAt = sentAt;
    if (this.serverEpoch !== undefined && Math.abs(epoch - this.serverEpoch) < 1_000) return false;
    this.serverEpoch = epoch;
    this.dirty = true;
    return true;
  }

  defer(entry: ClockEntry): void {
    if (this.feeds.get(entry.bot)?.entries.get(entry.plan.id) !== entry) return;
    entry.failures = Math.min(entry.failures + 1, 7);
    entry.retryAt = this.elapsed() + Math.min(300_000, 2 ** (entry.failures - 1) * 5_000);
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

  /** Before the first server sample the Mac wall clock initializes the calendar. */
  private epoch(): number {
    if (this.serverEpoch !== undefined) return this.serverEpoch;
    const local = this.now() - this.elapsed();
    if (this.localEpoch === undefined || Math.abs(local - this.localEpoch) >= 1_000) {
      this.localEpoch = local;
      this.dirty = true;
    }
    return this.localEpoch;
  }

  private when(entry: ClockEntry, epoch: number): number {
    return Math.max(this.dispatchAt(entry) - epoch, entry.retryAt);
  }

  private arm(): void {
    const epoch = this.epoch();
    if (this.dirty) {
      this.head = undefined;
      for (const feed of this.feeds.values()) {
        if (feed.available) for (const entry of feed.entries.values()) this.consider(entry, epoch);
      }
      this.dirty = false;
    }
    const at = this.head ? this.when(this.head, epoch) : Infinity;
    const delay = at - this.elapsed();
    const due = delay <= 0;
    if (at === this.armedAt && due === this.armedDue) return;
    clearTimeout(this.timer);
    this.armedAt = at;
    this.armedDue = due;
    if (at === Infinity) return;
    // Recheck the local calendar before a server sample, even if the feed is quiet.
    this.timer = setTimeout(() => {
      this.armedAt = Infinity;
      this.armedDue = false;
      const currentEpoch = this.epoch();
      if (!this.dirty && this.head && this.when(this.head, currentEpoch) <= this.elapsed()) this.wake();
      else this.arm();
    }, Math.max(250, Math.min(delay, CLOCK_RECHECK_MS)));
    this.timer.unref();
  }
}
