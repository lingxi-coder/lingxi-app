import type { InboxNotice, InboxRequest, NotificationMutation, NotificationPage } from './contracts.js';

type Cache = { page: NotificationPage; verifiedAt: number; count: number };
type Record = { queue: NotificationMutation[]; cache?: Cache };
export interface NotificationStorage {
  update<T>(uid: string, change: (state: Record) => T): Promise<T>;
}
const cacheLease = 5 * 60_000;

let database: Promise<IDBDatabase> | undefined;
const browserStorage: NotificationStorage = {
  async update(uid, change) {
    database ??= new Promise((resolve, reject) => {
      const open = indexedDB.open('lingxi-notifications', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('accounts');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => { database = undefined; reject(open.error); };
    });
    const db = await database;
    return new Promise((resolve, reject) => {
      const transaction = db.transaction('accounts', 'readwrite');
      const store = transaction.objectStore('accounts');
      const read = store.get(uid);
      let value: ReturnType<typeof change>;
      transaction.oncomplete = () => resolve(value);
      transaction.onabort = () => reject(transaction.error ?? new Error('NOTIFICATION_STORAGE_FAILED'));
      read.onsuccess = () => {
        try {
          const state: Record = read.result ?? { queue: [] };
          value = change(state);
          store.put(state, uid);
        } catch (error) {
          transaction.abort();
          reject(error);
        }
      };
    });
  },
};

const errCode = (error: unknown) => error instanceof Error ? error.message : 'NOTIFICATION_REQUEST_FAILED';
const denied = (error: unknown) => [
  'SOURCE_ACCESS_REQUIRED', 'STALE_MEMBERSHIP', 'INVALID_INPUT', 'NOTICE_MISSING',
].includes(errCode(error));
const signedOut = (error: unknown) => [
  'INVALID_SESSION', 'NOT_AUTHENTICATED', 'SIGN_IN_REQUIRED', 'permission-denied', 'unauthenticated',
].includes(errCode(error));
const mutationKey = (cmd: NotificationMutation) => JSON.stringify(cmd);

export interface NotificationSnapshot {
  items: InboxNotice[];
  count: number;
  busy: boolean;
  hasMore: boolean;
  offline: boolean;
  error: string;
}
export const emptyNotifications: NotificationSnapshot = {
  items: [], count: 0, busy: false, hasMore: false, offline: false, error: '',
};

export class NotificationsController {
  private state = emptyNotifications;
  private rows: InboxNotice[] = [];
  private pending: NotificationMutation[] = [];
  private listeners = new Set<() => void>();
  private count = 0;
  private next: NotificationPage['next'];
  private verifiedAt = 0;
  private closed = false;
  private active = false;
  private requestVersion = 0;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private retry?: ReturnType<typeof setTimeout>;
  private expiry?: ReturnType<typeof setTimeout>;
  private sending = false;
  private stopped?: () => void;
  constructor(
    private readonly uid: string,
    private readonly request: InboxRequest,
    private readonly watch?: (change: () => void) => () => void,
    private readonly storage: NotificationStorage = browserStorage,
  ) {}

  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private emit(patch: Partial<NotificationSnapshot> = {}) {
    if (this.closed) return;
    const chosen = new Set(this.pending.flatMap(cmd => cmd.action === 'notificationSeen' ? cmd.ids : []));
    const observed = new Set(this.pending.flatMap(cmd => cmd.action === 'notificationObserved'
      ? cmd.messageIds.map(id => `${cmd.key}/${cmd.generation}/${id}`) : []));
    let locallySeen = 0;
    const items = this.rows.map(row => {
      if (row.seenAt !== null || !(chosen.has(row.id) || observed.has(`${row.key}/${row.generation}/${row.messageId}`)))
        return row;
      locallySeen++;
      return { ...row, seenAt: 0 };
    });
    this.state = { ...this.state, ...patch, items, count: Math.max(0, this.count - locallySeen) };
    this.listeners.forEach(fn => fn());
  }
  async start() {
    try {
      const { cache, queue } = await this.storage.update(this.uid, state => ({ ...state }));
      if (this.closed) return;
      this.pending = queue;
      if (cache && cache.verifiedAt + cacheLease > Date.now()) {
        this.rows = cache.page.items;
        this.next = cache.page.next;
        this.count = cache.count;
        this.keepUntil(cache.verifiedAt);
        this.emit({ hasMore: Boolean(this.next), offline: true });
      }
    } catch (error) {
      this.emit({ error: errCode(error) });
    }
    if (this.closed) return;
    this.stopped = this.watch?.(this.changed);
    globalThis.addEventListener?.('online', this.changed);
    this.changed();
  }
  private keepUntil(at: number) {
    this.verifiedAt = at;
    clearTimeout(this.expiry);
    this.expiry = setTimeout(() => {
      if (!this.state.offline) return;
      this.rows = [];
      this.next = null;
      this.emit({ hasMore: false });
    }, Math.max(0, at + cacheLease - Date.now()));
  }
  setActive(active: boolean) {
    this.active = active;
    if (active) void this.refresh(true);
  }
  changed = () => {
    clearTimeout(this.refreshTimer);
    if (this.closed) return;
    this.refreshTimer = setTimeout(() => {
      void this.refresh(this.active);
      void this.drain();
    }, 125);
  };
  private async refresh(loadRows: boolean) {
    const version = ++this.requestVersion;
    try {
      const [value, page] = await Promise.all([
        this.request<{ count: number }>({ action: 'notificationCount' }),
        loadRows ? this.loadThroughCurrentPage() : undefined,
      ]);
      if (this.closed || this.requestVersion !== version) return;
      this.count = value.count;
      if (page) {
        this.rows = page.items;
        this.next = page.next;
        const verifiedAt = Date.now();
        this.keepUntil(verifiedAt);
        await this.storage.update(this.uid, state => { state.cache = { page, verifiedAt, count: value.count }; });
      }
      this.emit({ busy: false, offline: false, error: '', hasMore: Boolean(this.next) });
    } catch (error) {
      if (this.closed || this.requestVersion !== version) return;
      if (signedOut(error) || Date.now() >= this.verifiedAt + cacheLease) {
        this.rows = [];
        this.next = null;
        if (signedOut(error)) {
          this.count = 0;
          void this.storage.update(this.uid, state => { delete state.cache; }).catch(() => {});
        }
      }
      this.emit({ busy: false, offline: true, error: errCode(error), hasMore: Boolean(this.next) });
    }
  }
  private async loadThroughCurrentPage(): Promise<NotificationPage> {
    const oldSize = this.rows.length;
    const items = new Map<string, InboxNotice>();
    let next: NotificationPage['next'];
    do {
      const page: NotificationPage = await this.request({ action: 'notices', ...(next ? { after: next } : {}) });
      page.items.forEach(row => items.set(row.id, row));
      next = page.next;
    } while (!this.closed && next && items.size < oldSize);
    return { items: [...items.values()], next };
  }
  more = async () => {
    if (this.closed || this.state.busy || !this.next) return;
    const version = ++this.requestVersion, cursor = this.next;
    this.emit({ busy: true });
    try {
      const page: NotificationPage = await this.request({ action: 'notices', after: cursor });
      if (this.closed || this.requestVersion !== version) return;
      const rows = new Map(this.rows.map(row => [row.id, row]));
      page.items.forEach(row => rows.set(row.id, row));
      this.rows = [...rows.values()];
      this.next = page.next;
      const verifiedAt = Date.now();
      this.keepUntil(verifiedAt);
      const merged = { items: this.rows, next: this.next };
      await this.storage.update(this.uid, state => {
        state.cache = { page: merged, verifiedAt, count: this.count };
      });
      if (this.closed || this.requestVersion !== version) return;
      this.emit({ busy: false, hasMore: Boolean(page.next), offline: false, error: '' });
    } catch (error) {
      if (this.requestVersion === version) this.emit({ busy: false, error: errCode(error) });
    }
  };
  async open(id: string): Promise<InboxNotice> {
    let item = Date.now() < this.verifiedAt + cacheLease ? this.rows.find(row => row.id === id) : undefined;
    if (!this.state.offline || !item) {
      try {
        item = (await this.request<{ item: InboxNotice }>({ action: 'notice', id })).item;
      } catch (error) {
        if (!item || denied(error) || signedOut(error)) throw error;
      }
    }
    if (this.closed || !item || item.id !== id) throw new Error('NOTICE_MISSING');
    if (item.seenAt === null) await this.admit({ action: 'notificationSeen', ids: [id] });
    return item;
  }
  observe(key: string, generation: number, messageIds: string[]) {
    const ids = [...new Set(messageIds)];
    for (let i = 0; i < ids.length; i += 50)
      void this.admit({ action: 'notificationObserved', key, generation, messageIds: ids.slice(i, i + 50) })
        .catch(error => this.emit({ error: errCode(error) }));
  }
  private async admit(command: NotificationMutation) {
    if (this.closed) throw new Error('INVALID_SESSION');
    this.pending = await this.storage.update(this.uid, state => {
      if (!state.queue.some(cmd => mutationKey(cmd) === mutationKey(command))) state.queue.push(command);
      return state.queue;
    });
    this.emit();
    void this.drain();
  }
  private async drain() {
    if (this.closed || this.sending) return;
    this.sending = true;
    clearTimeout(this.retry);
    try {
      while (!this.closed) {
        const head = await this.storage.update(this.uid, state => state.queue[0]);
        if (!head || this.closed) return;
        try { await this.request(head); }
        catch (error) {
          if (!denied(error)) {
            if (!signedOut(error)) this.retry = setTimeout(() => void this.drain(), 5_000);
            return;
          }
        }
        if (this.closed) return;
        this.pending = await this.storage.update(this.uid, state => {
          state.queue = state.queue.filter(cmd => mutationKey(cmd) !== mutationKey(head));
          return state.queue;
        });
        await this.refresh(this.active);
      }
    } catch (error) {
      this.emit({ error: errCode(error) });
      if (!this.closed) this.retry = setTimeout(() => void this.drain(), 5_000);
    } finally {
      this.sending = false;
    }
  }
  close() {
    this.closed = true;
    this.stopped?.();
    clearTimeout(this.refreshTimer);
    clearTimeout(this.retry);
    clearTimeout(this.expiry);
    globalThis.removeEventListener?.('online', this.changed);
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
