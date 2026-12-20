import { INBOX_PAGE_SIZE } from './contracts.js';
import type {
  InboxCommand, InboxCursor, InboxNotice, InboxRequest, NotificationBadgeChange, NotificationBadgeSnapshot,
  NotificationCount, NotificationItems, NotificationMutation, NotificationMutationResult, NotificationPage, NotificationReceiptPage,
} from './contracts.js';
import {
  browserNotificationStorage, type CachedNotification, type NotificationIntent, type ReceiptPageIntent, type NotificationStorage,
} from './notification-storage.js';

export type { NotificationStorage } from './notification-storage.js';
const cacheLease = 5 * 60_000;
const watchRetryMs = 5000;
const fallbackPollMs = 10_000;

export type OpenedNotification = InboxNotice & { cached?: true };

const errCode = (error: unknown) => error instanceof Error ? error.message : 'NOTIFICATION_REQUEST_FAILED';
const denied = (error: unknown) => [
  'SOURCE_ACCESS_REQUIRED', 'STALE_MEMBERSHIP', 'INVALID_INPUT', 'NOTICE_MISSING',
].includes(errCode(error));
const authenticationRequired = (error: unknown) => [
  'INVALID_SESSION', 'NOT_AUTHENTICATED', 'SIGN_IN_REQUIRED', 'unauthenticated', 'auth/user-token-expired', 'auth/id-token-expired',
].includes(errCode(error));
const signedOut = (error: unknown) => authenticationRequired(error) || errCode(error) === 'permission-denied';
const seenKey = (id: string) => 'seen/' + id;
const observedKey = (key: string, generation: number, messageId: string) => `observed/${key}/${generation}/${messageId}`;

type ExactIntent = Exclude<NotificationIntent, ReceiptPageIntent>;
function commandFor(items: ExactIntent[]): NotificationMutation {
  const first = items[0]!;
  if (first.action === 'notificationSeen') {
    return { action: first.action, ids: items.flatMap(item => item.action === first.action ? [item.noticeId] : []) };
  }
  return { action: first.action, key: first.key, generation: first.generation,
    messageIds: items.flatMap(item => item.action === first.action ? [item.messageId] : []) };
}

function sameCommand(a: ExactIntent, b: NotificationIntent): b is ExactIntent {
  return a.action === 'notificationSeen' ? b.action === a.action :
    b.action === a.action && a.key === b.key && a.generation === b.generation;
}

function compare(item: InboxNotice, time: number, id: string) {
  return time - item.lastActivityAt || (item.id === id ? 0 : item.id < id ? -1 : 1);
}

type Watch = (change: (snapshot?: NotificationBadgeSnapshot) => void, error: (error: Error) => void) => () => void;

export interface NotificationSnapshot {
  items: InboxNotice[];
  count: number;
  sessionSummaryPending?: boolean;
  sessions?: NotificationCount['localSessions'];
  busy: boolean;
  loaded: boolean;
  hasMore: boolean;
  offline: boolean;
  /** Only history and pagination failures belong in the load alert. */
  loadError: string;
  error: string;
}
export const emptyNotifications: NotificationSnapshot = {
  items: [], count: 0, busy: false, loaded: false, hasMore: false, offline: false, loadError: '', error: '',
};

export class NotificationsController {
  private state = emptyNotifications;
  private readonly failures: Partial<Record<'head' | 'more' | 'count' | 'items' | 'cache' | 'receipt' | 'observe', string>> = {};
  private cacheRetry?: ReturnType<typeof setTimeout>;
  private readonly rows = new Map<string, CachedNotification>();
  private readonly pending = new Set<string>();
  private readonly confirming = new Map<string, number>();
  private readonly countUnverified = new Set<string>();
  private readonly observations = new Map<string, NotificationIntent>();
  private projection?: { items: InboxNotice[]; locallySeen: number };
  private sessionProjection?: { sessions: NonNullable<NotificationCount['localSessions']>; count?: number };
  private messageRows?: Map<string, string[]>;
  private readonly listeners = new Set<() => void>();
  private readonly owner = crypto.randomUUID();
  private readonly lifetime = new AbortController();
  private readonly invalidated = new Map<string, { local: boolean; sequence: number }>();
  private readonly live = new Map<string, { change: NotificationBadgeChange['state']; sequence: number; seenAt?: number }>();
  private sequence = 0;
  private epoch = 0;
  private cloudCount = 0;
  private localCount = 0;
  private localSessions?: NotificationCount['localSessions'];
  private cloudSessions?: NotificationCount['cloudSessions'];
  private badgeVersion = 0;
  private countAt = 0;
  private revisions?: Record<string, number>;
  private liveCount = false;
  // Only history knows which cursor (local or merged) can be continued.
  private pageOffline?: boolean;
  private cacheChanges = new Map<string, CachedNotification | undefined>();
  private next: NotificationPage['next'];
  private localNext: NotificationPage['next'];
  private paged = false;
  private ready = false;
  private starting?: Promise<void>;
  private closed = false;
  private active = false;
  private headNeeded = false;
  private countNeeded = false;
  private counting = false;
  private readonly observedDuringCount = new Set<string>();
  private countRetry?: ReturnType<typeof setTimeout>;
  private stopped?: () => void;
  private watchRetry?: ReturnType<typeof setTimeout>;
  private watchVersion = 0;
  private reading?: Promise<void>;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private nextReadAt = 0;
  private countFallback?: ReturnType<typeof setTimeout>;
  private expiry?: ReturnType<typeof setTimeout>;
  private savingObservations = false;
  private observationRetry?: ReturnType<typeof setTimeout>;
  private draining = false;
  private pageNeedsAuthentication = false;
  private pageRetryAt = 0;
  private drainRequested = false;
  private drainTimer?: ReturnType<typeof setTimeout>;
  constructor(
    private readonly uid: string,
    private readonly request: InboxRequest,
    private readonly watch?: Watch,
    private readonly storage: NotificationStorage = browserNotificationStorage,
    private readonly localPage?: (after?: InboxCursor) => Promise<NotificationPage>,
    private readonly cloudSessionReceipts = !!localPage,
  ) {}

  getSnapshot = () => this.state;
  getCount = () => this.state.count;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private awaiting(row: InboxNotice, operations: ReadonlySet<string>) {
    return operations.has(seenKey(row.id)) ||
      (row.messageId !== undefined && operations.has(observedKey(row.key, row.generation, row.messageId)));
  }

  // One source message can have several notifications. Build the lookup only
  // when observations arrive, and reuse it across receipt-only updates.
  private receiptIds(intent: NotificationIntent): readonly string[] {
    if (intent.action === 'notificationSeen') return [intent.noticeId];
    if (intent.action === 'notificationReceiptPage') return [];
    if (!this.messageRows) {
      this.messageRows = new Map();
      for (const { item } of this.rows.values()) {
        if (item.messageId === undefined) continue;
        const key = observedKey(item.key, item.generation, item.messageId);
        const ids = this.messageRows.get(key);
        if (ids) ids.push(item.id);
        else this.messageRows.set(key, [item.id]);
      }
    }
    return this.messageRows.get(intent.id) ?? [];
  }

  private affectsUnread(intents: readonly NotificationIntent[]) {
    return intents.some(intent => this.receiptIds(intent).some(id => this.rows.get(id)?.item.seenAt === null));
  }

  private emit(patch: Partial<NotificationSnapshot> = {}) {
    if (this.closed) return;
    if (!this.projection) {
      let locallySeen = 0;
      const items = [...this.rows.values()].map(({ item }) => {
        const pending = item.seenAt === null && this.awaiting(item, this.pending);
        // Desktop counts use the session summaries and their read receipts below.
        if (!this.localPage && (pending || this.confirming.has(item.id)) &&
            !this.countUnverified.has(item.id)) locallySeen++;
        return pending ? { ...item, seenAt: 0 } : item;
      }).sort((a, b) => compare(a, b.lastActivityAt, b.id));
      this.projection = { items, locallySeen };
    }
    if (!this.sessionProjection && (this.localSessions || this.localPage)) {
      const sessions = { ...this.localSessions };
      for (const [key, cloud] of Object.entries(this.cloudSessions ?? {})) {
        const local = sessions[key];
        sessions[key] = {
          unread: !!local?.unread || cloud.unread,
          pending: [...new Set([...(local?.pending ?? []), ...cloud.pending])],
        };
      }
      const count = this.cloudSessions
        ? Object.values(sessions).reduce((sum, session) => sum + Number(session.unread), 0) : undefined;
      this.sessionProjection = { sessions, count };
    }
    const count = this.sessionProjection?.count ?? Math.max(0, this.cloudCount + this.localCount - this.projection.locallySeen);
    const offline = patch.offline ?? this.state.offline;
    const loadError = this.failures.head || this.failures.more || '';
    const error = loadError || this.failures.count || this.failures.items || this.failures.cache ||
      this.failures.observe || this.failures.receipt || '';
    const next = { ...this.state, ...patch, loadError, error, items: this.projection.items, offline, count, sessions: this.sessionProjection?.sessions,
      sessionSummaryPending: !!this.localPage && !this.cloudSessions,
      hasMore: Boolean(offline ? this.localNext : this.next) };
    if (next.items === this.state.items && next.count === this.state.count &&
        next.sessions === this.state.sessions && next.offline === this.state.offline &&
        next.busy === this.state.busy && next.loaded === this.state.loaded && next.hasMore === this.state.hasMore &&
        next.sessionSummaryPending === this.state.sessionSummaryPending &&
        next.error === this.state.error && next.loadError === this.state.loadError) return;
    this.state = next;
    this.listeners.forEach(fn => fn());
  }

  private saveCache() {
    const upsert: CachedNotification[] = [], remove: string[] = [];
    for (const [id, row] of this.cacheChanges) {
      if (row) upsert.push(row);
      else remove.push(id);
    }
    this.cacheChanges.clear();
    const epoch = this.epoch;
    return this.storage.cache(this.uid, { upsert, remove, metadata: {
      next: this.next, paged: this.paged,
      cloudCount: this.cloudCount, localCount: this.localCount, localSessions: this.localSessions, cloudSessions: this.cloudSessions, countAt: this.countAt, revisions: this.revisions,
      countUnverifiedIds: this.countUnverified.size ? [...this.countUnverified] : undefined,
      confirmingIds: this.confirming.size ? [...this.confirming.keys()] : undefined,
      invalidated: this.invalidated.size
        ? [...this.invalidated].map(([id, { local }]) => ({ id, local })) : undefined,
    } }).then(() => {
      if (epoch === this.epoch && this.failures.cache && !this.cacheChanges.size) {
        clearTimeout(this.cacheRetry);
        this.cacheRetry = undefined;
        delete this.failures.cache;
        this.emit();
      }
      return true;
    }, error => {
      if (this.closed || this.epoch !== epoch) return false;
      for (const row of upsert) this.cacheChanges.set(row.item.id, this.rows.get(row.item.id));
      for (const id of remove) this.cacheChanges.set(id, this.rows.get(id));
      this.cacheFailed(error);
      return false;
    });
  }
  private cacheFailed(error: unknown) {
    this.failures.cache = errCode(error);
    this.emit();
    if (!this.cacheRetry && !this.closed) this.cacheRetry = setTimeout(() => {
      this.cacheRetry = undefined;
      if (!this.closed) void this.saveCache();
    }, 5000);
  }
  private keepUntil() {
    clearTimeout(this.expiry);
    if (this.liveCount && !this.state.offline) return;
    let nextAt = this.countAt || Infinity;
    for (const row of this.rows.values()) if (!row.local) nextAt = Math.min(nextAt, row.verifiedAt);
    if (Number.isFinite(nextAt))
      this.expiry = setTimeout(() => this.expire(), Math.max(0, nextAt + cacheLease - Date.now()));
  }
  private expire() {
    if (this.liveCount && !this.state.offline) return;
    const stale = Date.now() - cacheLease;
    for (const [id, row] of this.rows) if (!row.local && row.verifiedAt <= stale) {
      this.remove(id);
      this.next = undefined;
      this.paged = false;
      this.headNeeded = true;
      this.projection = undefined;
    }
    if (this.countAt && this.countAt <= stale) {
      this.cloudCount = this.countAt = 0;
      this.cloudSessions = undefined;
      this.sessionProjection = undefined;
      this.countNeeded ||= !this.liveCount;
    }
    this.emit();
    this.keepUntil();
    if (!this.state.offline) this.scheduleRefresh();
  }

  start() {
    return this.starting ??= this.restore();
  }
  private async restore() {
    try {
      const { cache, queue } = await this.storage.read(this.uid);
      if (this.closed) return;
      for (const item of queue) this.pending.add(item.id);
      if (cache) {
        const time = Date.now();
        for (const row of cache.rows)
          if (row.verifiedAt + cacheLease > time) this.rows.set(row.item.id, row);
          else this.cacheChanges.set(row.item.id, undefined);
        if (this.rows.size === cache.rows.length) {
          this.next = cache.next;
          this.paged = cache.paged;
        }
        for (const id of cache.countUnverifiedIds ?? []) this.countUnverified.add(id);
        for (const id of cache.confirmingIds ?? []) if (this.rows.has(id)) this.confirming.set(id, 0);
        for (const { id, local } of cache.invalidated ?? [])
          this.invalidated.set(id, { local, sequence: 0 });
        this.revisions = cache.revisions;
        if (cache.countAt + cacheLease > Date.now()) {
          this.countAt = cache.countAt;
          this.cloudSessions = cache.cloudSessions;
          // Badge revisions and the separately fetched session tally are not an atomic
          // snapshot. A shutdown between their writes can leave an old count with current
          // revisions. Revalidate once on Desktop without fetching history.
          if (this.localPage && this.cloudSessions) this.countNeeded = true;
          this.cloudCount = !this.localPage || this.cloudSessions ? cache.cloudCount : 0;
        }
        this.localCount = cache.localCount;
        this.localSessions = cache.localSessions;
        this.sessionProjection = undefined;
        this.messageRows = undefined;
        this.projection = undefined;
        // A background badge write also creates metadata without fetching history.
        this.emit({ offline: true, loaded: this.rows.size > 0 });
        this.keepUntil();
      }
    } catch (error) {
      this.failures.cache = errCode(error);
      this.emit();
    }
    if (this.closed) return;
    this.ready = true;
    this.subscribeWatch();
    globalThis.addEventListener?.('online', this.reconnect);
    globalThis.addEventListener?.('offline', this.goOffline);
    if (!this.watch) this.changed();
    this.pollFallback(this.watch ? 750 : fallbackPollMs);
    if (this.pending.size) this.scheduleDrain(0);
    this.scheduleRefresh();
  }

  private send<T>(command: InboxCommand) {
    return this.request<T>(command, { signal: this.lifetime.signal });
  }
  private goOffline = () => {
    this.pageOffline = undefined;
    this.liveCount = false;
    this.emit({ offline: true });
    this.expire();
    this.pollFallback();
  };
  private reconnect = () => {
    clearTimeout(this.watchRetry);
    this.watchRetry = undefined;
    this.subscribeWatch();
    clearTimeout(this.countRetry);
    this.countRetry = undefined;
    this.changed();
    if (this.pending.size) this.scheduleDrain(0);
  };
  private subscribeWatch() {
    if (this.closed || this.stopped || !this.watch) return;
    const version = ++this.watchVersion;
    const change = (snapshot?: NotificationBadgeSnapshot) => {
      if (version === this.watchVersion) this.changed(snapshot);
    };
    const failure = (error: Error) => {
      if (version !== this.watchVersion || this.closed) return;
      this.liveCount = false;
      // An SDK cache transition leaves the listener attached. A listener error terminates it.
      if (error.message !== 'INBOX_OFFLINE') {
        this.watchVersion++;
        this.stopped?.();
        this.stopped = undefined;
        this.watchRetry = setTimeout(() => {
          this.watchRetry = undefined;
          this.subscribeWatch();
        }, watchRetryMs);
      }
      if (signedOut(error)) this.failed(error);
      else this.goOffline();
      this.changed();
    };
    try {
      const stop = this.watch(change, failure);
      if (version === this.watchVersion) this.stopped = stop;
      else stop();
    } catch (error) {
      failure(error instanceof Error ? error : new Error('NOTIFICATION_REQUEST_FAILED'));
    }
  }
  private pollFallback(delay = fallbackPollMs) {
    if (this.liveCount || this.closed || this.countFallback) return;
    this.countFallback = setTimeout(() => {
      this.countFallback = undefined;
      if (this.liveCount || this.closed) return;
      this.changed();
    }, delay);
  }
  private failed(error: unknown, source: 'head' | 'more' | 'receipt' = 'head') {
    if (this.closed) return;
    if (signedOut(error)) {
      if (authenticationRequired(error)) {
        this.pageNeedsAuthentication = true;
        clearTimeout(this.drainTimer);
        this.drainTimer = undefined;
        this.drainRequested = false;
      }
      this.epoch++;
      clearTimeout(this.countRetry);
      this.countRetry = undefined;
      this.countNeeded = false;
      this.headNeeded = false;
      this.liveCount = false;
      clearTimeout(this.cacheRetry);
      this.cacheRetry = undefined;
      this.rows.clear();
      this.messageRows = undefined;
      this.sessionProjection = undefined;
      this.cacheChanges.clear();
      this.confirming.clear();
      this.countUnverified.clear();
      this.invalidated.clear();
      this.projection = undefined;
      this.revisions = undefined;
      this.cloudCount = this.localCount = this.countAt = 0;
      this.localSessions = this.cloudSessions = undefined;
      this.next = this.localNext = undefined;
      this.paged = false;
      this.emit({ loaded: false });
      void this.storage.cache(this.uid).catch(() => {});
    }
    if (signedOut(error)) source = 'head';
    this.failures[source] = errCode(error);
    if (source === 'head') this.pageOffline = !denied(error);
    this.emit(source === 'head' ? { busy: false, offline: this.pageOffline } : source === 'more' ? { busy: false } : {});
    this.expire();
  }

  setActive(active: boolean) {
    this.active = active;
    if (active) {
      this.headNeeded = true;
      this.scheduleRefresh();
    }
  }
  changed = (snapshot?: NotificationBadgeSnapshot) => {
    if (this.closed) return;
    if (!snapshot) {
      if (this.nextReadAt) {
        this.nextReadAt = 0;
        clearTimeout(this.refreshTimer);
        this.refreshTimer = undefined;
      }
      this.countNeeded = true;
      this.headNeeded ||= this.active;
      this.scheduleRefresh();
      if (this.pending.size) this.scheduleDrain(0);
      this.pollFallback();
      return;
    }
    const previous = this.revisions;
    const revisions = { ...previous };
    let cloudGap = !previous && this.rows.size > 0 && !snapshot.partialOffline;
    let localGap = false;
    for (const key of Object.keys(revisions)) {
      if ((key === 'local' || !snapshot.partialOffline) && !snapshot.shards[key]) {
        if (key === 'local') localGap = true;
        else cloudGap = true;
        delete revisions[key];
      }
    }
    for (const [key, shard] of Object.entries(snapshot.shards)) {
      if (key !== 'local' && snapshot.partialOffline) continue;
      const prior = revisions[key] ?? 0;
      revisions[key] = shard.revision;
      if (prior === shard.revision) continue;
      if (prior + 1 !== shard.revision || !shard.changes) {
        if (key === 'local') localGap = true;
        else cloudGap = true;
        continue;
      }
      for (const change of shard.changes) this.applyChange(change, key === 'local');
    }
    if (this.invalidated.size > 200) {
      // Restart affected pages rather than retaining old rows whose changes we would drop.
      for (const { local } of this.invalidated.values()) {
        if (local) localGap = true;
        else cloudGap = true;
      }
    }
    this.revisions = revisions;
    const changedShards = [...new Set([...Object.keys(previous ?? {}), ...Object.keys(revisions)])]
      .filter(key => previous?.[key] !== revisions[key]);
    if (changedShards.length) this.badgeVersion++;
    if (this.localPage && !snapshot.partialOffline &&
        (!this.cloudSessions || changedShards.some(key => key !== 'local'))) this.countNeeded = true;
    if (cloudGap || localGap) {
      this.epoch++;
      this.countNeeded ||= !!this.localPage && this.counting;
      for (const [id, { local }] of this.invalidated)
        if (local ? localGap : cloudGap) this.invalidated.delete(id);
      for (const [id, row] of this.rows)
        if (row.local ? localGap : cloudGap) this.remove(id);
      if (cloudGap) { this.next = undefined; this.paged = false; }
      if (localGap) this.localNext = undefined;
      this.projection = undefined;
      this.headNeeded ||= this.active;
    }
    const countChanged = this.setCount(snapshot);
    this.liveCount = !snapshot.partialOffline;
    if (this.liveCount) {
      if (this.countUnverified.size) {
        this.countUnverified.clear();
        this.projection = undefined;
      }
      if (!this.localPage) {
        this.countNeeded = false;
        delete this.failures.count;
      }
      clearTimeout(this.countFallback);
      this.countFallback = undefined;
    } else {
      this.pollFallback();
    }
    if (countChanged || previous === undefined || cloudGap || localGap || this.live.size) this.saveCache();
    this.emit({ offline: this.pageOffline ?? !!snapshot.partialOffline });
    this.expire();
    this.scheduleRefresh();
    this.clearLiveWhenIdle();
  };

  private remove(id: string) {
    this.cacheChanges.set(id, undefined);
    if (this.rows.delete(id)) {
      this.projection = undefined;
      this.messageRows = undefined;
    }
    this.confirming.delete(id);
    this.countUnverified.delete(id);
  }
  private applyChange(change: NotificationBadgeChange, local: boolean) {
    const seenAt = change.seenAt;
    const exact = change.state === 'seen' && typeof seenAt === 'number' && Number.isSafeInteger(seenAt) && seenAt >= 0;
    this.live.set(change.id, { change: change.state, sequence: ++this.sequence, ...(exact ? { seenAt } : {}) });
    if (change.state === 'removed') {
      this.remove(change.id);
      this.invalidated.delete(change.id);
      return;
    }
    const previous = this.rows.get(change.id);
    if (change.state === 'seen') {
      if (this.confirming.delete(change.id)) this.projection = undefined;
      this.countUnverified.delete(change.id);
      if (previous && (previous.item.seenAt === null || (exact && previous.item.seenAt === 0))) {
        const updated = { ...previous, item: { ...previous.item, seenAt: exact ? seenAt : 0 } };
        this.rows.set(change.id, updated);
        this.cacheChanges.set(change.id, updated);
        this.projection = undefined;
      }
      if (exact && !this.invalidated.has(change.id)) return;
    }
    this.invalidated.set(change.id, { local, sequence: this.sequence });
  }

  private setCount(value: NotificationCount) {
    const local = value.localCount ?? 0;
    const sessions = value.cloudSessions ?? this.cloudSessions;
    const localSessions = value.localSessions;
    const cloud = sessions ? (sessions === this.cloudSessions ? this.cloudCount :
      Object.values(sessions).reduce((sum, session) => sum + Number(session.unread), 0))
      : this.localPage ? 0 : value.partialOffline ? this.cloudCount : Math.max(0, value.count - local);
    const changed = local !== this.localCount || cloud !== this.cloudCount ||
      localSessions !== this.localSessions || sessions !== this.cloudSessions;
    if (localSessions !== this.localSessions || sessions !== this.cloudSessions) this.sessionProjection = undefined;
    this.localSessions = localSessions;
    this.cloudSessions = sessions;
    this.localCount = local;
    this.cloudCount = cloud;
    if (!value.partialOffline) this.countAt = Date.now();
    return changed;
  }

  private *refreshableIds() {
    for (const [id, item] of this.invalidated)
      if (item.local || !this.localPage || !this.state.offline) yield id;
  }

  private canCount() {
    return this.countNeeded && !this.counting && !this.countRetry;
  }

  private scheduleRefresh() {
    if (!this.ready || this.closed || this.reading || this.refreshTimer) return;
    if (!this.canCount() && !(this.active && (this.headNeeded || !this.refreshableIds().next().done))) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      if (!this.closed && !this.reading) this.read(this.refresh());
    }, Math.max(55, this.nextReadAt - Date.now()));
  }
  private read(task: Promise<void>) {
    this.reading = task.finally(() => {
      this.reading = undefined;
      this.clearLiveWhenIdle();
      this.scheduleRefresh();
    });
    return this.reading;
  }
  private clearLiveWhenIdle() {
    if (!this.reading && !this.singleReads) this.live.clear();
  }

  // A background tally can already be pending when the panel opens. It
  // must neither hold the page lock nor impose its backoff on history.
  private async refreshCount() {
    this.countNeeded = false;
    this.counting = true;
    const epoch = this.epoch, sequence = this.sequence, badgeVersion = this.badgeVersion;
    const superseded = () => this.localPage ? badgeVersion !== this.badgeVersion : this.liveCount;
    let retry = false;
    try {
      const tally = await this.send<NotificationCount>({ action: 'notificationCount' });
      if (this.closed || this.epoch !== epoch) return;
      if (superseded()) {
        this.countNeeded ||= !!this.localPage;
        return;
      }
      if (!Number.isSafeInteger(tally.count) || tally.count < 0) throw new Error('NOTIFICATION_COUNT_INVALID');
      // Before history loads, an observation may be a pre-receipt for a message
      // that never generated a notification. Only recheck affected unread keys.
      for (const key of this.observedDuringCount) {
        if (tally.cloudSessions?.[key]?.unread) { this.countNeeded = true; break; }
      }
      this.setCount(tally);
      for (const [id, confirmedAt] of this.confirming) {
        if (confirmedAt <= sequence && (!tally.partialOffline || this.rows.get(id)?.local)) {
          this.confirming.delete(id);
          this.countUnverified.delete(id);
          if (!this.localPage) this.projection = undefined;
        }
      }
      // An unpaired total may already include a read made by another device.
      // Keep the optimistic row, and suspend its deduction until it can be reconciled.
      if (!this.localPage && (this.confirming.size || this.pending.size)) for (const { item, local } of this.rows.values()) {
        if (item.seenAt === null && (!tally.partialOffline || local) && !this.countUnverified.has(item.id) &&
            (this.confirming.has(item.id) || this.awaiting(item, this.pending))) {
          this.countUnverified.add(item.id);
          this.projection = undefined;
        }
      }
      retry = !!tally.partialOffline;
      if (!retry) delete this.failures.count;
      this.saveCache();
      this.emit({ offline: this.pageOffline ?? retry });
      this.expire();
    } catch (error) {
      if (this.closed || this.epoch !== epoch) return;
      if (signedOut(error)) return this.failed(error);
      if (superseded()) {
        this.countNeeded ||= !!this.localPage;
        return;
      }
      retry = true;
      this.failures.count = errCode(error);
      this.emit();
    } finally {
      this.observedDuringCount.clear();
      this.counting = false;
      if (retry && !this.closed && epoch === this.epoch) {
        this.countNeeded = true;
        this.countRetry = setTimeout(() => {
          this.countRetry = undefined;
          if (this.countNeeded && !this.closed) void this.refreshCount();
        }, 5000);
      }
      this.scheduleRefresh();
    }
  }

  private async refresh() {
    const head = this.active && this.headNeeded;
    const ids: string[] = [];
    if (this.active || this.countNeeded) for (const id of this.refreshableIds()) {
      ids.push(id);
      if (ids.length === INBOX_PAGE_SIZE) break;
    }
    if (this.canCount()) void this.refreshCount();
    const epoch = this.epoch, sequence = this.sequence;
    if (head) this.headNeeded = false;
    this.nextReadAt = 0;
    const current = () => !this.closed && this.epoch === epoch;
    let previewPending = head;
    if (head && this.localPage) void this.localPage().then(page => {
      if (current() && previewPending && page.items.length) {
        this.applyPage(page, sequence, false);
        this.emit({ loaded: true });
      }
    }).catch(() => {});

    // Each source owns its result and retry. A session tally may take much
    // longer than the page, and a local-only page is not a cloud recovery.
    const retry = (source: 'head' | 'items') => {
      this.nextReadAt = Date.now() + 5000;
      if (source === 'head') this.headNeeded = true;
    };
    const run = async <T extends NotificationItems>(
      source: 'head' | 'items', command: InboxCommand, apply: (value: T) => void,
    ) => {
      try {
        const value = await this.send<T>(command);
        if (!current()) return;
        if (!Array.isArray(value.items)) throw new Error('NOTIFICATION_PAGE_INVALID');
        if (source === 'head') previewPending = false;
        else if (pageRequest) {
          // Details override the matching history row regardless of response order.
          await pageRequest;
          if (!current()) return;
        }
        apply(value);
        if (value.partialOffline) retry(source);
        else delete this.failures[source];
        this.saveCache();
        if (source === 'head') this.pageOffline = !!value.partialOffline;
        this.emit(source === 'head' ? { loaded: true, offline: this.pageOffline } : {});
        this.expire();
      } catch (error) {
        if (!current()) return;
        if (signedOut(error)) return this.failed(error);
        retry(source);
        if (source === 'head') this.failed(error);
        else {
          this.failures[source] = errCode(error);
          this.emit();
        }
      }
    };
    const pageRequest = head && run<NotificationPage>('head', { action: 'notices' }, page => this.applyPage(page, sequence, false));
    await Promise.all([
      pageRequest,
      ids.length && run<NotificationItems>('items', { action: 'notificationItems', ids }, updates => {
        this.applyItems(updates, sequence, ids);
        for (const id of ids) {
          const item = this.invalidated.get(id);
          if (item && item.sequence <= sequence && (!updates.partialOffline || item.local)) this.invalidated.delete(id);
        }
      }),
    ]);
    previewPending = false;
  }

  private insert(item: InboxNotice, local: boolean, sequence: number) {
    const newer = this.live.get(item.id);
    const previous = this.rows.get(item.id)?.item;
    if (newer && newer.sequence > sequence) {
      if (newer.change === 'removed') return;
      if (newer.change === 'seen' && item.seenAt === null) item = { ...item, seenAt: newer.seenAt ?? previous?.seenAt ?? 0 };
    }
    if (previous?.seenAt != null && item.seenAt === null) item = { ...item, seenAt: previous.seenAt };
    if (previous?.result && previous.result !== 'pending' && item.result === 'pending')
      item = { ...item, result: previous.result };
    if (!item.route && previous?.route && item.key === previous.key && item.generation === previous.generation)
      item = { ...item, route: previous.route };
    // The fallback total can arrive before a queued receipt's row. Apply
    // the same reconciliation as refreshCount when the order is reversed.
    if (!previous && !this.localPage && !this.liveCount && this.countAt && item.seenAt === null &&
        this.awaiting(item, this.pending)) this.countUnverified.add(item.id);
    const row = { item, local, verifiedAt: Date.now() };
    this.messageRows = undefined;
    this.rows.set(item.id, row);
    this.cacheChanges.set(item.id, row);
    if (item.seenAt !== null && !this.confirming.has(item.id)) this.countUnverified.delete(item.id);
    this.projection = undefined;
  }
  private applyItems(result: NotificationItems, sequence: number, ids: readonly string[]) {
    const returned = new Set(result.items.map(item => item.id));
    const local = new Set(result.localIds);
    if (!result.partialOffline) for (const id of ids) {
      if (!returned.has(id) && (this.live.get(id)?.sequence ?? 0) <= sequence) {
        this.remove(id);
      }
    }
    for (const item of result.items) {
      const boundary = local.has(item.id) && result.partialOffline ? this.localNext : this.next;
      if (this.rows.has(item.id) || !boundary || compare(item, boundary.lastActivityAt, boundary.key) <= 0)
        this.insert(item, local.has(item.id), sequence);
    }
  }
  private applyPage(page: NotificationPage, sequence: number, append: boolean) {
    const incoming = new Set(page.items.map(item => item.id)), local = new Set(page.localIds);
    if (!append) for (const [id, row] of this.rows) {
      if (incoming.has(id) || (this.live.get(id)?.sequence ?? 0) > sequence || page.partialOffline && !row.local) continue;
      if (!this.paged || !page.next || compare(row.item, page.next.lastActivityAt, page.next.key) <= 0) this.remove(id);
    }
    for (const item of page.items) this.insert(item, local.has(item.id), sequence);
    if (page.partialOffline) this.localNext = page.next;
    else if (append || !this.paged || !page.next) {
      if (!page.next || page.next.key !== this.next?.key || page.next.lastActivityAt !== this.next?.lastActivityAt)
        delete this.failures.more;
      this.next = page.next;
    }
    if (append && !page.partialOffline) this.paged = true;
  }

  more = async () => {
    await this.reading;
    if (this.closed || this.state.busy) return;
    const local = this.state.offline && !!this.localPage;
    const cursor = local ? this.localNext : this.next;
    if (!cursor) return;
    this.emit({ busy: true });
    const epoch = this.epoch, sequence = this.sequence;
    await this.read((async () => {
      try {
        const page = local ? await this.localPage!(cursor) : await this.send<NotificationPage>({ action: 'notices', after: cursor });
        if (this.closed || epoch !== this.epoch) { this.emit({ busy: false }); return; }
        this.applyPage(page, sequence, true);
        this.saveCache();
        if (local || !page.partialOffline) delete this.failures.more;
        this.pageOffline = !!page.partialOffline;
        if (!local && page.partialOffline) {
          this.headNeeded = true;
          this.nextReadAt = Date.now() + 5000;
        }
        this.emit({ busy: false, offline: this.pageOffline });
        this.expire();
      } catch (error) {
        if (epoch === this.epoch) this.failed(error, 'more');
      }
    })());
  };

  private singleReads = 0;
  private usableItem(id: string) {
    const cached = this.rows.get(id);
    return cached && Date.now() < cached.verifiedAt + cacheLease ? cached.item : undefined;
  }
  private verifyOpen(id: string, epoch: number, isCurrent: () => boolean) {
    if (!isCurrent()) throw new Error('NOTICE_OPEN_CANCELLED');
    if (this.closed || this.epoch !== epoch || this.live.get(id)?.change === 'removed')
      throw new Error('NOTICE_MISSING');
  }
  private readNoticeIds(item: InboxNotice) {
    const ids = new Set<string>();
    if (item.seenAt === null || (this.rows.get(item.id)?.local && this.localSessions?.[item.key]?.unread))
      ids.add(item.id);
    // Older cloud receipts are resolved by the scoped, paginated request.
    const through = (cursor: InboxCursor) => cursor.lastActivityAt < item.lastActivityAt ||
      (cursor.lastActivityAt === item.lastActivityAt && cursor.key >= item.id);
    const local = this.localSessions?.[item.key]?.latestUnread;
    if (local && (local.generation ?? this.rows.get(local.key)?.item.generation) === item.generation && through(local))
      ids.add(local.key);
    return [...ids].filter(id => !this.pending.has(seenKey(id)));
  }

  private async receiptPage(intent: ReceiptPageIntent) {
    const { key, generation, through, after } = intent;
    const validCursor = (cursor: InboxCursor | undefined) => cursor && Number.isSafeInteger(cursor.lastActivityAt) &&
      cursor.lastActivityAt >= 0 && typeof cursor.key === 'string' && /^[a-f0-9]{64}$/.test(cursor.key);
    if (typeof key !== 'string' || !/^(team|assistant|service):[A-Za-z0-9_-]{1,128}:[A-Za-z0-9_-]{1,128}$/.test(key) ||
        !Number.isSafeInteger(generation) || generation < 1 || !validCursor(through) ||
        (after !== undefined && (typeof after !== 'string' || !/^[a-f0-9]{64}$/.test(after))))
      throw new Error('NOTIFICATION_CURSOR_INVALID');
    const result = await this.send<NotificationReceiptPage>({
      action: 'notificationReceiptPage', key, generation,
      through: { key: through.key, lastActivityAt: through.lastActivityAt },
      ...(after ? { after } : {}),
    });
    if (!Array.isArray(result?.ids) || result.ids.length > INBOX_PAGE_SIZE ||
        !result.ids.every(id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)) ||
        !(result.next === null || (typeof result.next === 'string' && /^[a-f0-9]{64}$/.test(result.next) &&
          (!intent.after || result.next > intent.after)))) throw new Error('NOTIFICATION_ACK_INVALID');
    const next: ReceiptPageIntent | undefined = result.next === null ? undefined : {
      ...intent, after: result.next, id: `session/${intent.key}/${intent.generation}/${intent.through.lastActivityAt}/${intent.through.key}/${result.next}`,
    };
    return { ids: result.ids, next };
  }

  async open(id: string, includeRoute = false, isCurrent = () => true): Promise<OpenedNotification> {
    await this.start();
    const epoch = this.epoch, sequence = this.sequence;
    this.verifyOpen(id, epoch, isCurrent);
    this.singleReads++;
    try {
      const cached = this.rows.get(id);
      let item = this.usableItem(id);
      let verified = false;
      if (!this.state.offline || !item || cached?.local || globalThis.navigator?.onLine === true) {
        try {
          const result = await this.send<{ item: InboxNotice; local?: boolean }>({ action: 'notice', id, ...(includeRoute ? { includeRoute: true } : {}) });
          this.verifyOpen(id, epoch, isCurrent);
          if (result.item?.id !== id) throw new Error('NOTICE_MISSING');
          this.insert(result.item, result.local ?? cached?.local ?? false, sequence);
          item = this.usableItem(id);
          verified = true;
          this.saveCache();
          this.emit();
        } catch (error) {
          this.verifyOpen(id, epoch, isCurrent);
          if (signedOut(error)) this.failed(error);
          if (denied(error)) {
            this.remove(id);
            this.saveCache();
            this.emit();
          }
          this.verifyOpen(id, epoch, isCurrent);
          item = this.usableItem(id);
          if (!item || denied(error) || signedOut(error)) throw error;
        }
      }
      this.verifyOpen(id, epoch, isCurrent);
      if (!item) throw new Error('NOTICE_MISSING');
      const ids = this.readNoticeIds(item);
      // A signed-in Desktop session can mix a local head with older cloud events.
      // Its receipt boundary is independent of which source supplied the first row.
      const range: ReceiptPageIntent | undefined = this.cloudSessionReceipts && !item.offerId ? {
        id: `session/${item.key}/${item.generation}/${item.lastActivityAt}/${item.id}`, action: 'notificationReceiptPage',
        key: item.key, generation: item.generation, through: { lastActivityAt: item.lastActivityAt, key: item.id },
      } : undefined;
      if (ids.length || range) {
        try {
          const intents: NotificationIntent[] = ids.map(noticeId => ({ id: seenKey(noticeId), action: 'notificationSeen', noticeId }));
          if (range) intents.push(range);
          await this.admit(intents);
        } catch (error) {
          this.verifyOpen(id, epoch, isCurrent);
          // The online receipt can still be committed before opening if local storage is disabled.
          if (!verified) throw error;
          let cursor = range;
          while (cursor) {
            const page = await this.receiptPage(cursor);
            this.verifyOpen(id, epoch, isCurrent);
            if (!page.ids.length && !page.next) this.recheckSession(cursor.key);
            if (page.ids.length) {
              const result = await this.send<NotificationMutationResult>({ action: 'notificationSeen', ids: page.ids });
              this.verifyOpen(id, epoch, isCurrent);
              const expected = new Set(page.ids);
              await this.applyReceipts(this.seenReceipts(result, expected), expected);
            }
            cursor = page.next;
          }
          for (let start = 0; start < ids.length; start += INBOX_PAGE_SIZE) {
            const batch = ids.slice(start, start + INBOX_PAGE_SIZE);
            const result = await this.send<NotificationMutationResult>({ action: 'notificationSeen', ids: batch });
            this.verifyOpen(id, epoch, isCurrent);
            const expected = new Set(batch);
            const receipts = this.seenReceipts(result, expected);
            this.applyReceipts(receipts, expected);
            if (expected.has(id) && !receipts.has(id)) throw new Error('NOTICE_MISSING');
          }
        }
      }
      this.verifyOpen(id, epoch, isCurrent);
      const current = this.usableItem(id);
      if (!current) throw new Error('NOTICE_MISSING');
      return verified ? current : { ...current, cached: true };
    } finally {
      this.singleReads--;
      this.clearLiveWhenIdle();
    }
  }
  observe(key: string, generation: number, messageIds: string[]) {
    if (this.closed) return;
    for (const messageId of messageIds) {
      const id = observedKey(key, generation, messageId);
      if (!this.pending.has(id)) this.observations.set(id, {
        id, action: 'notificationObserved', key, generation, messageId,
      });
    }
    if (!this.observationRetry) void this.persistObservations();
  }
  private async persistObservations() {
    if (this.savingObservations || this.closed) return;
    this.savingObservations = true;
    try {
      while (this.observations.size && !this.closed) {
        const batch = [];
        for (const item of this.observations.values()) {
          batch.push(item);
          if (batch.length === INBOX_PAGE_SIZE) break;
        }
        await this.admit(batch);
        for (const item of batch) this.observations.delete(item.id);
      }
    } catch (error) {
      if (!this.closed) {
        this.failures.observe = errCode(error);
        this.emit();
        this.observationRetry = setTimeout(() => {
          this.observationRetry = undefined;
          void this.persistObservations();
        }, 5000);
      }
    } finally {
      this.savingObservations = false;
      if (!this.observations.size && this.failures.observe) {
        delete this.failures.observe;
        this.emit();
      }
    }
  }
  private async admit(intents: NotificationIntent[]) {
    if (this.closed) throw new Error('INVALID_SESSION');
    if (!intents.length) return;
    await this.storage.admit(this.uid, intents);
    if (this.closed) return;
    for (const item of intents) this.pending.add(item.id);
    if (this.affectsUnread(intents)) {
      this.projection = undefined;
      this.emit();
    }
    this.scheduleDrain();
  }
  private scheduleDrain(wait = 55) {
    if (!this.ready || this.closed || this.pageNeedsAuthentication) return;
    wait = Math.max(wait, this.pageRetryAt - Date.now());
    if (this.draining) { this.drainRequested = true; return; }
    if (this.drainTimer && wait > 0) return;
    clearTimeout(this.drainTimer);
    this.drainTimer = setTimeout(() => {
      this.drainTimer = undefined;
      void this.drain();
    }, wait);
  }
  private seenReceipts(result: NotificationMutationResult, expected: ReadonlySet<string>) {
    if (!Array.isArray(result?.seen)) throw new Error('NOTIFICATION_ACK_INVALID');
    const seen = new Map<string, number>();
    for (const entry of result.seen) {
      if (entry && expected.has(entry.id) && Number.isSafeInteger(entry.seenAt) && entry.seenAt >= 0)
        seen.set(entry.id, entry.seenAt);
    }
    return seen;
  }
  // Exact acknowledgements can arrive before any history (or its first tally).
  // Reconcile the session rather than deducting one: it may have other unseen events.
  private recheckSession(key: string) {
    if (this.closed || !this.cloudSessionReceipts) return;
    if (this.counting) {
      this.observedDuringCount.add(key);
      return;
    }
    if (!this.cloudSessions?.[key]?.unread) return;
    this.countNeeded = true;
    this.scheduleRefresh();
  }
  private applyReceipts(seen: ReadonlyMap<string, number>, expected: ReadonlySet<string>) {
    if (this.localPage && seen.size) this.badgeVersion++;
    for (const id of expected) {
      const row = this.rows.get(id), seenAt = seen.get(id);
      if (seenAt === undefined) {
        this.invalidated.set(id, { local: Boolean(row?.local), sequence: this.sequence });
        this.countNeeded = true;
      } else if (row && (row.item.seenAt === null || row.item.seenAt === 0)) {
        if (row.item.seenAt === null && this.live.get(id)?.change !== 'seen')
          this.confirming.set(id, ++this.sequence);
        const confirmed = { ...row, item: { ...row.item, seenAt } };
        this.rows.set(id, confirmed);
        this.cacheChanges.set(id, confirmed);
        this.projection = undefined;
      }
    }
    if (!this.liveCount || this.localPage) this.countNeeded = true;
    this.scheduleRefresh();
    this.emit();
    return this.saveCache();
  }
  private async drain() {
    if (this.closed || this.draining || this.pageNeedsAuthentication) return;
    this.draining = true;
    this.drainRequested = false;
    let retry: number | undefined;
    let completed = false;
    try {
      while (!this.closed && !this.pageNeedsAuthentication) {
        const { items = [], until } = await this.storage.claim(this.uid, this.owner);
        if (this.closed || this.pageNeedsAuthentication) break;
        if (until) { retry = Math.max(1, until - Date.now()); break; }
        const first = items[0];
        if (!first) {
          if (this.pending.size) { this.pending.clear(); this.projection = undefined; }
          break;
        }
        if (first.action === 'notificationReceiptPage') {
          // Persist exact receipts and continuation before acknowledging this page.
          // Replaying after a crash upserts the same account-scoped intent IDs.
          const epoch = this.epoch;
          let page: Awaited<ReturnType<NotificationsController['receiptPage']>>;
          try {
            page = await this.receiptPage(first);
          } catch (error) {
            if (this.closed) break;
            const code = errCode(error);
            if (authenticationRequired(error)) {
              this.failed(error);
              break;
            }
            if (['INBOX_OFFLINE', 'unavailable', 'deadline-exceeded', 'resource-exhausted',
              'auth/network-request-failed'].includes(code) || (error instanceof Error && error.name === 'TimeoutError')) {
              retry = 5000;
              this.pageRetryAt = Date.now() + retry;
              this.failures.receipt = code;
              this.emit({ offline: true });
              break;
            }
            if (!['SOURCE_ACCESS_REQUIRED', 'STALE_MEMBERSHIP', 'NOTICE_MISSING', 'PERMISSION_DENIED',
              'permission-denied'].includes(code)) {
              console.warn('Notification receipt page discarded:', code);
              this.failures.receipt = code;
              this.emit();
            }
            await this.storage.finish(this.uid, this.owner, [first.id]);
            this.pending.delete(first.id);
            continue;
          }
          if (this.closed) break;
          if (this.pageNeedsAuthentication || epoch !== this.epoch) {
            this.drainRequested = true;
            break;
          }
          const { ids, next } = page;
          // A different device may already have acknowledged the whole range.
          if (!ids.length && !next) this.recheckSession(first.key);
          const intents: NotificationIntent[] = ids.map(noticeId => ({ id: seenKey(noticeId), action: 'notificationSeen', noticeId }));
          if (next) intents.push(next);
          await this.admit(intents);
          await this.storage.finish(this.uid, this.owner, [first.id]);
          this.pending.delete(first.id);
          completed = true;
          continue;
        }
        const batch = items.filter((item): item is ExactIntent => sameCommand(first, item));
        const consumed = new Set(batch.map(item => item.id));
        const receiptIds = () => new Set(batch.flatMap(intent => this.receiptIds(intent)));
        let seen: ReadonlyMap<string, number>, expected: Set<string>;
        try {
          const result = await this.send<NotificationMutationResult>(commandFor(batch));
          expected = receiptIds();
          seen = this.seenReceipts(result, expected);
          if (first.action === 'notificationObserved' && !expected.size &&
              result.seen.some(entry => entry && Number.isSafeInteger(entry.seenAt) && entry.seenAt >= 0))
            this.recheckSession(first.key);
        } catch (error) {
          if (this.closed || !denied(error)) {
            if (!this.closed) {
              this.failed(error, 'receipt');
              if (!signedOut(error)) retry = 5000;
            }
            break;
          }
          expected = receiptIds();
          seen = new Map();
        }
        if (this.closed) break;
        if (expected.size && !(await this.applyReceipts(seen, expected))) {
          retry = 5000;
          break;
        }
        if (this.closed) break;
        await this.storage.finish(this.uid, this.owner, [...consumed]);
        for (const id of consumed) this.pending.delete(id);
        if (this.affectsUnread(batch)) this.projection = undefined;
        completed = true;
      }
    } catch (error) {
      if (!this.closed) { this.failures.receipt = errCode(error); retry = 5000; }
    } finally {
      try { await this.storage.finish(this.uid, this.owner); }
      catch (error) { this.failures.receipt = errCode(error); retry = 5000; }
      this.draining = false;
      if (completed && retry === undefined) delete this.failures.receipt;
      this.emit();
      if (retry !== undefined) this.scheduleDrain(retry);
      else if (this.drainRequested) this.scheduleDrain(0);
      if (completed && !this.liveCount) {
        this.countNeeded = true;
        this.scheduleRefresh();
      }
    }
  }
  close() {
    this.closed = true;
    this.lifetime.abort(new Error('INVALID_SESSION'));
    this.watchVersion++;
    this.stopped?.();
    clearTimeout(this.watchRetry);
    clearTimeout(this.refreshTimer);
    clearTimeout(this.countFallback);
    clearTimeout(this.expiry);
    clearTimeout(this.drainTimer);
    clearTimeout(this.countRetry);
    clearTimeout(this.observationRetry);
    clearTimeout(this.cacheRetry);
    this.observations.clear();
    globalThis.removeEventListener?.('online', this.reconnect);
    globalThis.removeEventListener?.('offline', this.goOffline);
    this.listeners.clear();
  }
}

export function groupNotices(items: readonly InboxNotice[]): InboxNotice[][] {
  const groups: InboxNotice[][] = [];
  for (const notice of items) {
    const group = groups.at(-1), prior = group?.[0];
    if (group && prior?.key.startsWith('team:') && prior.key === notice.key &&
      prior.generation === notice.generation && prior.kind === 'message' && notice.kind === 'message')
      group.push(notice);
    else groups.push([notice]);
  }
  return groups;
}
