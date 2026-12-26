import {
  freezeRead,
  INBOX_PAGE_SIZE,
  matchesInboxCategory,
  orderItems,
  type InboxCategory,
  type InboxQueryCategory,
  type InboxFilter,
  type InboxItem,
  type InboxMutation,
  type InboxPage,
  type InboxPreferences,
  type InboxRequest,
  type InboxReadBatch,
  type InboxSignalSnapshot,
  type InboxSignalVersions,
} from './contracts.js';
import { inboxSignalChanges, matchesInboxWindow, mergeInboxWindow } from './inbox-sync.js';
import { browserInboxStorage, type InboxStorage, type PreferenceIntent } from './storage.js';
import { onTeamDraft, readTeamDraft, teamDraftKey } from '../teams/drafts.js';

export interface InboxSnapshot {
  items: InboxItem[];
  filter: InboxFilter;
  category?: InboxCategory;
  searchPrefix?: string;
  archived: boolean;
  badge: number;
  messageBadge: number;
  hasMore: boolean;
  busy: boolean;
  offline: boolean;
  error: string;
  pending: number;
  batchBusy?: boolean;
  draftRevision?: number;
}
export type InboxWatch = (dirty: (signals?: InboxSignalSnapshot) => void, badge: (n: number) => void, error: (e: Error) => void,
  messageBadge?: (n: number | undefined) => void, connection?: (online: boolean) => void) => () => void;

interface Options {
  uid: string;
  request: InboxRequest;
  storage?: InboxStorage;
  scope?: 'messages' | 'assistant';
  initialView?: Pick<InboxSnapshot, 'filter' | 'category' | 'archived' | 'searchPrefix'>;
  watch?: InboxWatch;
}
const LEASE_MS = 5 * 60_000;
const message = (error: unknown) => (error instanceof Error ? error.message : 'INBOX_REQUEST_FAILED');
const forbidden = (error: string) =>
  [
    'STALE_MEMBERSHIP',
    'SOURCE_ACCESS_REQUIRED',
    'MEMBERSHIP_REQUIRED',
    'INVALID_SESSION',
    'SIGN_IN_REQUIRED',
    'permission-denied',
    'unauthenticated',
  ].includes(error);
function applyPreferences(row: InboxItem, patch: Partial<InboxPreferences>, expected: number): InboxItem {
  return {
    ...row, ...patch,
    ...(patch.notificationMode === 'none' && row.notificationMode !== 'none'
      ? { notificationModeBeforeMute: row.notificationMode } : {}),
    preferencesRevision: expected + 1,
  };
}

export class InboxController {
  private state: InboxSnapshot = {
    items: [],
    filter: 'all',
    archived: false,
    badge: 0,
    messageBadge: 0,
    hasMore: false,
    busy: true,
    offline: false,
    error: '',
    pending: 0,
  };
  private listeners = new Set<() => void>();
  private storage: InboxStorage;
  private next?: InboxPage['next'];
  private revision = 0;
  private closed = false;
  private started = false;
  private outboxOnly = false;
  private running?: Promise<void>;
  private batchTimer?: ReturnType<typeof setTimeout>;
  private retry?: ReturnType<typeof setTimeout>;
  private storageDelay = 1000;
  private storageFailure?: string;
  private expiry?: ReturnType<typeof setTimeout>;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private stop?: () => void;
  private stopDrafts?: () => void;
  private readonly draftKeys = new WeakMap<InboxItem, string>();
  // Only loaded, account- and generation-scoped keys live here. An empty string is a cached miss.
  private draftPreviews = new Map<string, string | undefined>();
  private verifiedUntil = 0;
  private browserOffline = false;
  private watchOffline = false;
  private partialLocal = new Set<string>();
  private rerun = false;
  private pages = 1;
  private signalVersions?: InboxSignalVersions;
  private latestSignals?: InboxSignalSnapshot;
  private changedKeys = new Set<string>();
  private readonly optimisticPreferenceBases = new WeakMap<InboxItem, number>();
  private headDirty = false;
  private syncing = false;
  private syncRetryAt = 0;
  private owner = crypto.randomUUID();
  constructor(private options: Options) {
    this.storage = options.storage ?? browserInboxStorage;
    if (options.initialView) this.state = { ...this.state, ...options.initialView };
  }
  getSnapshot = () => this.state;
  get scope() {
    return this.options.scope;
  }
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  private set(patch: Partial<InboxSnapshot>) {
    if (this.closed) return;
    if (patch.items && patch.items !== this.state.items) {
      const previews = new Map<string, string | undefined>();
      for (const row of patch.items) {
        if (row.ref.kind !== 'team') continue;
        const key = this.draftKey(row);
        previews.set(key, this.draftPreviews.get(key));
      }
      this.draftPreviews = previews;
    }
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }
  private expire(verifiedAt: number) {
    this.verifiedUntil = verifiedAt + LEASE_MS;
    clearTimeout(this.expiry);
    this.expiry = setTimeout(
      () => {
        if (this.state.offline) this.enterOffline();
      },
      Math.max(0, verifiedAt + LEASE_MS - Date.now()),
    );
  }
  private enterOffline(error?: string) {
    const expired = this.verifiedUntil <= Date.now();
    if (expired) this.next = undefined;
    this.set({
      offline: true,
      ...(error === undefined ? {} : { error }),
      ...(expired ? { items: this.state.items.filter(item => this.partialLocal.has(item.key)), hasMore: false } : {}),
    });
  }
  private onOffline = () => {
    this.browserOffline = true;
    this.enterOffline();
  };
  private onOnline = () => {
    this.browserOffline = false;
    this.syncRetryAt = 0;
    void this.drain();
    if (!this.signalVersions || this.verifiedUntil <= Date.now() || this.state.error) this.dirty();
    else if (this.headDirty || this.changedKeys.size) this.scheduleSync();
    else if (!this.watchOffline && this.state.offline) this.set({ offline: false });
  };
  private onWatchConnection = (online: boolean) => {
    const resumed = online && this.watchOffline;
    this.watchOffline = !online;
    if (!online) this.enterOffline();
    if (resumed) {
      this.syncRetryAt = 0;
      void this.drain();
      if (this.verifiedUntil <= Date.now() || this.state.error) this.dirty();
    }
  };
  private dirty = (snapshot?: InboxSignalSnapshot) => {
    if (snapshot) {
      this.latestSignals = snapshot;
      this.receiveSignals(snapshot);
      if (!this.headDirty && !this.changedKeys.size && !this.watchOffline && !this.browserOffline &&
          this.state.offline && !this.state.error && this.verifiedUntil > Date.now()) this.set({ offline: false });
    } else {
      this.headDirty = true;
    }
    this.scheduleSync();
  };

  private receiveSignals(snapshot: InboxSignalSnapshot) {
    if (!this.signalVersions) {
      if (!this.state.busy) this.headDirty = true;
      return;
    }
    const update = inboxSignalChanges(this.signalVersions, snapshot);
    if (!update) {
      this.headDirty = true;
      return;
    }
    this.signalVersions = update.versions;
    for (const key of update.keys) {
      if (this.scope && (this.scope === 'assistant') !== key.startsWith('assistant:')) continue;
      this.changedKeys.add(key);
    }
    if (this.changedKeys.size > 200) {
      this.changedKeys.clear();
      this.headDirty = true;
    }
  }

  private scheduleSync() {
    if (this.closed || this.refreshTimer || this.state.busy || this.syncing || this.browserOffline ||
        (!this.headDirty && !this.changedKeys.size)) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      if (this.state.busy || this.syncing || this.browserOffline ||
          (!this.headDirty && !this.changedKeys.size)) return;
      void this.sync();
    }, Math.max(25, this.syncRetryAt - Date.now()));
  }

  private async sync() {
    const version = this.revision;
    let keys: string[] = [];
    this.syncing = true;
    try {
      if (this.headDirty || this.state.searchPrefix) {
        this.headDirty = false;
        this.changedKeys.clear();
        await this.load(false);
        if (this.state.offline && this.state.error && !forbidden(this.state.error)) {
          this.headDirty = true;
          this.syncRetryAt = Date.now() + 5000;
        }
        return;
      }
      keys = [...this.changedKeys].slice(0, INBOX_PAGE_SIZE);
      for (const key of keys) this.changedKeys.delete(key);
      const page = await this.options.request<InboxPage>({ action: 'inboxItems', keys });
      if (this.closed || version !== this.revision || this.headDirty || this.state.searchPrefix) {
        if (!this.closed && !this.headDirty) for (const key of keys) this.changedKeys.add(key);
        return;
      }
      if (page.partialOffline) throw new Error('INBOX_OFFLINE');
      const queue = this.state.pending ? await this.storage.outbox.preferenceIntents(this.options.uid)
        .catch(() => []) : [];
      if (this.closed || version !== this.revision || this.headDirty) {
        if (!this.closed && !this.headDirty) for (const key of keys) this.changedKeys.add(key);
        return;
      }
      const accepted = new Set(keys.filter(key => !this.changedKeys.has(key)));
      if (!accepted.size) return;
      const candidates = new Map(page.items.map(row => [row.key, row]));
      this.applyQueuedPreferences(candidates, queue);
      const { filter, category, archived } = this.state;
      const queryCategory = this.queryCategory(category).category;
      const view = { filter, category: queryCategory, archived };
      const { items, next } = mergeInboxWindow(this.state.items, [...candidates.values()], accepted,
        this.next, this.pages * INBOX_PAGE_SIZE, view);
      this.next = next;
      this.syncRetryAt = 0;
      const offline = this.watchOffline || this.browserOffline;
      if (items !== this.state.items || this.state.hasMore !== !!next || this.state.offline !== offline || this.state.error)
        this.set({ items, hasMore: !!next, offline, error: '' });
      // A delta can remove a revoked row, but only a full page can renew its cache lease.
      await this.storage.update(this.options.uid, record => {
        const cached = this.scope ? record.scopedCache?.[this.scope] : record.cache;
        if (!cached) return false;
        const window = mergeInboxWindow(cached.page.items, page.items, accepted, cached.page.next, INBOX_PAGE_SIZE,
          { filter: 'all', archived: false, category: this.scope });
        if (window.items === cached.page.items && window.next === cached.page.next) return false;
        cached.page = { ...cached.page, ...window };
        return true;
      }, changed => changed).catch(() => {});
    } catch (error) {
      if (this.closed || version !== this.revision) return;
      const reason = message(error);
      if (forbidden(reason)) {
        this.revision++;
        this.purge();
        this.set({ items: [], hasMore: false, offline: true, error: reason, badge: 0, messageBadge: 0 });
      } else {
        if (!this.headDirty) for (const key of keys) this.changedKeys.add(key);
        this.syncRetryAt = Date.now() + 5000;
        this.enterOffline(reason);
      }
    } finally {
      this.syncing = false;
      this.scheduleSync();
    }
  }

  private purge() {
    this.signalVersions = undefined;
    this.latestSignals = undefined;
    this.changedKeys.clear();
    this.headDirty = false;
    this.verifiedUntil = 0;
    this.next = undefined;
    this.partialLocal.clear();
    void this.storage.update(this.options.uid, record => {
      delete record.cache;
      delete record.scopedCache;
    }).catch(() => {});
  }

  private applyQueuedPreferences(rows: Map<string, InboxItem>, queue: readonly PreferenceIntent[]) {
    const unapplied = new Set(queue.map(intent => intent.id));
    for (const { id, command, preferenceDependsOn } of queue) {
      if (preferenceDependsOn && unapplied.has(preferenceDependsOn)) continue;
      const row = rows.get(command.key), expected = command.expectedPreferencesRevision;
      if (row && row.ref.generation === command.generation && (row.preferencesRevision ?? 0) === expected) {
        rows.set(row.key, this.projectPreferences(row, command.patch, expected));
        unapplied.delete(id);
      }
    }
  }
  private projectPreferences(row: InboxItem, patch: Partial<InboxPreferences>, expected: number) {
    const adjusted = applyPreferences(row, patch, expected);
    this.optimisticPreferenceBases.set(adjusted, this.optimisticPreferenceBases.get(row) ?? row.preferencesRevision ?? 0);
    return adjusted;
  }
  private replayOutbox = () => { void this.drain(); };
  startOutbox() {
    if (this.closed || this.started || this.outboxOnly) return;
    this.outboxOnly = true;
    globalThis.addEventListener?.('online', this.replayOutbox);
    this.replayOutbox();
  }
  async start() {
    if (this.started || this.closed) return;
    globalThis.removeEventListener?.('online', this.replayOutbox);
    this.outboxOnly = false;
    this.started = true;
    this.stopDrafts = onTeamDraft(key => {
      if (key) {
        if (!this.draftPreviews.has(key)) return;
        this.draftPreviews.set(key, undefined);
      } else {
        // A storage.clear() event carries no key.
        for (const loaded of this.draftPreviews.keys()) this.draftPreviews.set(loaded, undefined);
      }
      this.set({ draftRevision: (this.state.draftRevision ?? 0) + 1 });
    });
    this.browserOffline = globalThis.navigator?.onLine === false;
    globalThis.addEventListener?.('online', this.onOnline);
    globalThis.addEventListener?.('offline', this.onOffline);
    // Render the last authorized first page before the network request. Source access expires when offline.
    try {
      const { filter, category, archived, searchPrefix } = this.state;
      const initialRevision = this.revision;
      const defaultView = filter === 'all' && !category && !archived && !searchPrefix;
      const [saved, pending] = await Promise.all([
        this.storage.read(this.options.uid, record => ({
          cache: defaultView ? (this.scope ? record.scopedCache?.[this.scope] : record.cache) : undefined,
          batch: record.batch,
        })),
        this.storage.outbox.count(this.options.uid),
      ]);
      if (this.closed) return;
      if (saved.batch) {
        this.set({ batchBusy: true });
        void this.followBatch(saved.batch);
      }
      if (saved.cache && initialRevision === this.revision && saved.cache.verifiedAt + LEASE_MS > Date.now()) {
        const preferences = pending ? await this.storage.outbox.preferenceIntents(this.options.uid).catch(() => []) : [];
        if (this.closed) return;
        if (initialRevision === this.revision && saved.cache.verifiedAt + LEASE_MS > Date.now()) {
          const items = new Map(saved.cache.page.items.map(item => [item.key, item]));
          this.applyQueuedPreferences(items, preferences);
          this.next = saved.cache.page.next;
          this.set({
            items: [...items.values()].filter(item => matchesInboxWindow(item, { filter, archived, category: this.scope })).sort(orderItems),
            hasMore: !!this.next,
            offline: true,
            pending,
            busy: false,
          });
          this.expire(saved.cache.verifiedAt);
        }
      } else if (pending) this.set({ pending });
    } catch (error) {
      this.set({ error: message(error) });
    }
    if (this.closed) return;
    this.stop = this.options.watch?.(
      this.dirty,
      (badge) => this.set({ badge }),
      (error) => {
        if (forbidden(error.message)) {
          this.revision++;
          this.purge();
        }
        if (forbidden(error.message))
          this.set({ offline: true, error: message(error), items: [], badge: 0, messageBadge: 0, hasMore: false });
        else this.enterOffline(message(error));
      },
      (count) => {
        const messageBadge = count ?? 0;
        if (this.state.messageBadge !== messageBadge) this.set({ messageBadge });
      },
      this.onWatchConnection,
    );
    await Promise.all([this.refresh(), this.drain()]);
  }
  async setFilter(
    filter: InboxFilter,
    category?: InboxCategory,
    archived = false,
    searchPrefix = this.state.searchPrefix,
  ) {
    if (this.scope) category = undefined;
    searchPrefix = searchPrefix?.trim().normalize('NFKC').toLowerCase() || undefined;
    if (
      filter === this.state.filter &&
      category === this.state.category &&
      archived === this.state.archived &&
      searchPrefix === this.state.searchPrefix
    )
      return;
    this.next = undefined;
    this.pages = 1;
    this.set({ filter, category, archived, searchPrefix, items: [], hasMore: false });
    await this.refresh();
  }
  private queryCategory(category?: InboxCategory): { category?: InboxQueryCategory } {
    const selected = category ?? this.scope;
    return selected ? { category: selected } : {};
  }
  private draftKey(item: InboxItem): string {
    let key = this.draftKeys.get(item);
    if (!key) {
      const { sourceId, generation, conversationId } = item.ref;
      key = teamDraftKey(this.options.uid, sourceId, generation, conversationId);
      this.draftKeys.set(item, key);
    }
    return key;
  }
  draftPreview(item: InboxItem): string {
    if (item.ref.kind !== 'team') return '';
    const key = this.draftKey(item);
    const cached = this.draftPreviews.get(key);
    if (cached !== undefined) return cached;
    if (!this.draftPreviews.has(key)) return '';
    try {
      const preview = readTeamDraft(key).text.slice(0, 160);
      this.draftPreviews.set(key, preview);
      return preview;
    } catch {
      return '';
    }
  }
  get = async (key: string, generation?: number) => {
    const { item } = await this.options.request<{ item: InboxItem }>({
      action: 'get',
      key,
      ...(generation === undefined ? {} : { generation }),
    });
    if (this.closed || item.key !== key) throw new Error('INVALID_SESSION');
    return item;
  };
  refresh = () => this.load(false);
  more = () => (this.state.busy || !this.next ? Promise.resolve() : this.load(true));
  private async load(append: boolean) {
    if (this.closed) return;
    const version = ++this.revision,
      { filter, category, archived, searchPrefix } = this.state,
      after = append ? this.next : null;
    this.set({ busy: true });
    try {
      const rows = new Map((append ? this.state.items : []).map((item) => [item.key, item]));
      let cursor = after,
        page: InboxPage,
        first: InboxPage | undefined;
      const requested = append ? 1 : this.pages;
      for (let i = 0; i < requested; i++) {
        page = await this.options.request<InboxPage>({
          action: 'list',
          ...(!append && i === 0 && this.options.watch ? { includeSignals: true } : {}),
          ...(searchPrefix ? { searchPrefix } : {}),
          filter,
          ...(archived ? { archived } : {}),
          ...this.queryCategory(category),
          ...(cursor ? { after: cursor } : {}),
        });
        if (version !== this.revision || this.closed) return;
        first ??= page;
        if (page.partialOffline) {
          if (!append && i === 0) {
            this.partialLocal.clear();
            if (this.verifiedUntil > Date.now())
              for (const cached of this.state.items) rows.set(cached.key, cached);
          }
          for (const item of page.items) this.partialLocal.add(item.key);
        }
        for (const item of page.items) {
          if (matchesInboxCategory(item, this.scope)) rows.set(item.key, item);
        }
        cursor = page.next ?? null;
        if (!cursor) break;
      }
      const queue = await this.storage.outbox.preferenceIntents(this.options.uid).catch(() => []);
      if (this.closed || version !== this.revision) return;
      this.applyQueuedPreferences(rows, queue);
      const items = [...rows.values()].filter(item => matchesInboxWindow(item, { filter, archived, ...this.queryCategory(category) }));
      if (!searchPrefix) items.sort(orderItems);
      this.next = cursor;
      if (append) this.pages++;
      this.set({
        items,
        hasMore: !!cursor,
        busy: false,
        offline: !!first?.partialOffline || this.browserOffline || this.watchOffline,
        error: '',
      });
      if (first?.partialOffline) return;
      this.partialLocal.clear();
      if (!append && first?.signals) {
        this.signalVersions = first.signals;
        this.syncRetryAt = 0;
        if (this.latestSignals) this.receiveSignals(this.latestSignals);
      }
      this.expire(Date.now());
      if (first && !append && filter === 'all' && !category && !archived && !searchPrefix) {
        const page = first;
        await this.storage.update(this.options.uid, (record) => {
          const entry = { page, verifiedAt: Date.now() };
          if (this.scope) (record.scopedCache ??= {})[this.scope] = entry;
          else record.cache = entry;
        });
      }
    } catch (error) {
      if (version !== this.revision || this.closed) return;
      const reason = message(error);
      this.set({
        busy: false,
        offline: true,
        error: reason,
        ...(forbidden(reason) ? { messageBadge: 0 } : {}),
        ...(forbidden(reason) || this.verifiedUntil <= Date.now()
          ? { items: forbidden(reason) ? [] : this.state.items.filter(item => this.partialLocal.has(item.key)),
              hasMore: false, badge: 0 }
          : {}),
      });
      if (forbidden(reason)) this.purge();
    } finally {
      this.scheduleSync();
    }
  }
  markRead = (row: InboxItem) => this.mutate({ action: 'markRead', ...freezeRead(row) });
  markUnread = (row: InboxItem) =>
    this.mutate({
      action: 'markUnread',
      expectedManualUnreadRevision: row.manualUnreadRevision,
      key: row.key,
      generation: row.ref.generation,
      operationId: crypto.randomUUID(),
    });
  preferences = async (row: InboxItem, patch: Partial<InboxPreferences>) => {
    if (this.closed) throw new Error('INVALID_SESSION');
    const { pending, expected } = await this.storage.outbox.admitPreference(this.options.uid, {
      id: crypto.randomUUID(),
      command: { action: 'preferences', key: row.key, generation: row.ref.generation,
        expectedPreferencesRevision: row.preferencesRevision ?? 0, patch },
    }, this.optimisticPreferenceBases.get(row));
    this.set({
      pending,
      items: this.state.items
        .map((item) =>
          item.key === row.key && item.ref.generation === row.ref.generation
            ? this.projectPreferences(item, patch, expected)
            : item,
        )
        .filter(item => matchesInboxWindow(item, { ...this.state, ...this.queryCategory(this.state.category) }))
        .sort(orderItems),
    });
    await this.drain();
  };
  async movePinned(row: InboxItem, direction: -1 | 1) {
    const pinned = this.state.items.filter((i) => i.pinOrder !== null).sort(orderItems);
    const index = pinned.findIndex((i) => i.key === row.key);
    const other = pinned[index + direction];
    if (index < 0 || !other || other.pinOrder === null || row.pinOrder === null) return;
    const adjacent = pinned[index + direction * 2];
    const lower = direction < 0 ? (adjacent?.pinOrder ?? -1) : other.pinOrder;
    const upper =
      direction < 0
        ? other.pinOrder
        : (adjacent?.pinOrder ?? Math.min(Number.MAX_SAFE_INTEGER, other.pinOrder + 4096));
    if (upper - lower > 1) {
      await this.preferences(row, { pinOrder: lower + Math.floor((upper - lower) / 2) });
      return;
    }
    if (other.pinOrder !== row.pinOrder) {
      // A full integer interval has no midpoint. Swap the two frozen ranks using each row's personal revision.
      await this.preferences(other, { pinOrder: row.pinOrder });
      if (this.state.error === 'PREFERENCE_REVISION_CONFLICT') return;
      await this.preferences(row, { pinOrder: other.pinOrder });
      return;
    }
    // Very old equal ranks need a little space. Assign the affected tied run distinct ranks before moving one row.
    const reordered = [...pinned];
    reordered.splice(index, 1);
    reordered.splice(index + direction, 0, row);
    let rank = 1024;
    for (const item of reordered) {
      if (item.pinOrder !== rank) await this.preferences(item, { pinOrder: rank });
      if (this.state.error === 'PREFERENCE_REVISION_CONFLICT') return;
      rank += 1024;
    }
  }
  /** An offline replay may resume an admitted job, but must never create a new snapshot over later arrivals. */
  async markAllReadSnapshot() {
    if (this.closed || this.state.offline || this.state.busy) throw new Error('INBOX_SNAPSHOT_OFFLINE');
    if (this.state.batchBusy) return;
    const { filter, category, archived, searchPrefix } = this.state;
    this.set({ batchBusy: true });
    const id = crypto.randomUUID();
    const pending = await this.storage
      .update(this.options.uid, (record) => (record.batch ??= { jobId: id, startedAt: Date.now() }))
      .catch((error) => {
        this.set({ batchBusy: false });
        throw error;
      });
    if (this.closed) return;
    if (pending.jobId !== id) {
      await this.followBatch(pending);
      return;
    }
    try {
      const job = await this.options.request<InboxReadBatch>({
        action: 'markAllReadSnapshot',
        operationId: id,
        requestedAt: pending.startedAt,
        filter,
        ...(archived ? { archived } : {}),
        ...this.queryCategory(category),
        ...(searchPrefix ? { searchPrefix } : {}),
      });
      await this.followBatch(pending, job);
    } catch (error) {
      this.set({ error: message(error) });
      await this.followBatch(pending);
    }
  }
  private async followBatch(pending: { jobId: string; startedAt: number }, result?: InboxReadBatch) {
    if (this.closed) return;
    const poll = (delay: number) => {
      clearTimeout(this.batchTimer);
      if (!this.closed) this.batchTimer = setTimeout(() => void this.followBatch(pending), delay);
    };
    let failure = '';
    try {
      const job =
        result ??
        (await this.options.request<InboxReadBatch>({ action: 'readBatchStatus', jobId: pending.jobId }));
      if (job?.jobId !== pending.jobId) throw new Error('INVALID_BATCH_STATUS');
      if (job.state === 'running' || job.state === 'queued') {
        poll(1500);
        return;
      }
      if (job.state !== 'complete') failure = 'INBOX_BATCH_EXPIRED';
    } catch (error) {
      const code = message(error);
      // A parallel tab can observe the local admission before the server transaction commits.
      if (code === 'INBOX_JOB_MISSING' && Date.now() - pending.startedAt < 30000) {
        poll(2000);
        return;
      }
      if (code !== 'INBOX_JOB_MISSING' && !forbidden(code)) {
        poll(5000);
        return;
      }
      failure = code;
    }
    try {
      await this.storage.update(this.options.uid, (record) => {
        if (record.batch?.jobId === pending.jobId) delete record.batch;
      });
      this.set({ batchBusy: false });
      await this.refresh();
      if (failure) this.set({ error: failure });
    } catch {
      poll(5000);
    }
  }
  async markAllRead(rows: readonly InboxItem[]) {
    const entries = [...new Map(rows.map((row) => [row.key, freezeRead(row)])).values()];
    const commands: InboxMutation[] = [];
    for (let i = 0; i < entries.length; i += 50)
      commands.push({ action: 'markAllRead', entries: entries.slice(i, i + 50) });
    await this.admit(commands);
  }
  mutate = (command: InboxMutation) =>
    this.admit([
      command.action === 'markRead' && !command.operationId
        ? { ...command, operationId: crypto.randomUUID() }
        : command,
    ]);
  private async admit(commands: InboxMutation[]) {
    if (this.closed) throw new Error('INVALID_SESSION');
    const pending = await this.storage.outbox.admit(this.options.uid, commands.map(command => ({ id: crypto.randomUUID(), command })));
    this.set({ pending });
    await this.drain();
  }
  private retryDrain(delay: number) {
    clearTimeout(this.retry);
    if (!this.closed) this.retry = setTimeout(() => void this.drain(), delay);
  }
  private drain(): Promise<void> {
    if (this.running) {
      this.rerun = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.rerun = false;
          try {
            await this.deliver();
            this.storageDelay = 1000;
            if (this.storageFailure && this.state.error === this.storageFailure) this.set({ error: '' });
            this.storageFailure = undefined;
          } catch (error) {
            const reason = message(error);
            this.set({ error: reason });
            const transient = reason === 'INBOX_STORAGE_FAILED' ||
              (error instanceof Error && ['AbortError', 'UnknownError', 'InvalidStateError', 'TimeoutError'].includes(error.name));
            if (transient && !this.closed) {
              this.storageFailure = reason;
              this.retryDrain(this.storageDelay);
              this.storageDelay = Math.min(60_000, this.storageDelay * 2);
            }
          }
        } while (this.rerun && !this.closed);
      } finally {
        this.running = undefined;
      }
    })();
    return this.running;
  }
  private async deliver() {
    clearTimeout(this.retry);
    const { uid } = this.options;
    const { outbox } = this.storage;
    let changed = false,
      rejected = '';
    const touched = new Set<string>();
    while (!this.closed) {
      const { intent: head, pending, busyUntil } = await outbox.claim(uid, this.owner);
      if (this.closed) {
        if (head) await outbox.finish(uid, head, { action: 'release' });
        break;
      }
      if (pending !== this.state.pending) this.set({ pending });
      if (!head) {
        if (busyUntil !== undefined) this.retryDrain(Math.max(1, busyUntil - Date.now()));
        break;
      }
      if ('key' in head.command) touched.add(head.command.key);
      else for (const entry of head.command.entries) touched.add(entry.key);
      try {
        const result = await this.options.request<{
          item?: InboxItem;
          results?: Array<{ ok: boolean; code?: string }>;
        }>(head.command.action === 'preferences' && !head.command.operationId
          ? { ...head.command, operationId: head.id }
          : head.command);
        if (head.command.action === 'preferences' && result?.item) {
          const item = result.item;
          this.set({
            items: this.state.items.map((v) =>
              v.key === item.key &&
              v.ref.generation === item.ref.generation &&
              (v.preferencesRevision ?? 0) <= (item.preferencesRevision ?? 0)
                ? item
                : v,
            ),
          });
        }
        const refusal = result?.results?.find((entry) => !entry.ok);
        if (refusal) rejected = refusal.code ?? 'SOURCE_ACCESS_REQUIRED';
        changed = true;
      } catch (error) {
        const reason = message(error);
        if (this.closed || ['INVALID_SESSION', 'SIGN_IN_REQUIRED', 'unauthenticated'].includes(reason)) {
          // The lease expires even if storage is unavailable. Never replay an invalid session.
          this.rerun = false;
          await outbox.finish(uid, head, { action: 'release' }).catch(() => undefined);
          this.set({ items: [], hasMore: false, badge: 0, messageBadge: 0, error: reason });
          break;
        }
        if ((reason === 'PREFERENCE_REVISION_CONFLICT' || reason === 'OPERATION_CONFLICT') && head.command.action === 'preferences') {
          const pending = await outbox.finish(uid, head, { action: 'discardPreferences' });
          this.set({ pending });
          changed = true;
          rejected = reason;
          continue;
        }
        this.set({ error: reason, offline: !forbidden(reason) });
        if (
          !forbidden(reason) &&
          !['INBOX_ITEM_MISSING', 'INVALID_INPUT', 'INVALID_READ_CURSOR',
            'MANUAL_REVISION_REQUIRED', 'MANUAL_REVISION_CONFLICT'].includes(reason)
        ) {
          this.retryDrain(5000);
          break;
        }
        // A revoked membership terminates only its rejected intent. Other frozen batch entries are idempotently retried separately.
        if (head.command.action === 'markAllRead' && head.command.entries.length > 1) {
          const pending = await outbox.finish(uid, head, {
            action: 'replace',
            intents: head.command.entries.map(entry => ({
              id: crypto.randomUUID(),
              command: { action: 'markRead', ...entry },
            })),
          });
          this.set({ pending });
          continue;
        }
        changed = true;
        rejected = reason;
      }
      this.set({ pending: await outbox.finish(uid, head, { action: 'acknowledge' }) });
    }
    if (changed && !this.closed && !this.outboxOnly) {
      if (this.signalVersions && touched.size <= 200) {
        for (const key of touched) this.changedKeys.add(key);
        this.scheduleSync();
      } else await this.refresh();
    }
    if (rejected) this.set({ error: rejected });
  }
  close() {
    this.closed = true;
    this.revision++;
    clearTimeout(this.retry);
    clearTimeout(this.expiry);
    clearTimeout(this.batchTimer);
    clearTimeout(this.refreshTimer);
    this.stop?.();
    this.stopDrafts?.();
    this.draftPreviews.clear();
    globalThis.removeEventListener?.('online', this.onOnline);
    globalThis.removeEventListener?.('offline', this.onOffline);
    globalThis.removeEventListener?.('online', this.replayOutbox);
    this.listeners.clear();
  }
}
