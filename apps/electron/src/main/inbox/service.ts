import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { watchInbox, watchNotifications } from '../../../../../packages/inbox/firestore.js';
import {
  INBOX_PAGE_SIZE,
  isUnread,
  matchesInboxCategory,
  needsAttention,
  type InboxCommand,
  type InboxCursor,
  type InboxItem,
  type InboxNotice,
  type NotificationCount,
  type InboxPage,
  type NotificationMutationResult,
  type NotificationPage,
  type NotificationBadgeSnapshot,
} from '../../../../../packages/inbox/contracts.js';
import type { Account, TeamsService } from '../teams/service.js';
import type { NotificationKind } from '../../shared/notificationPreferences.js';
import type { SessionRef } from '../../shared/settings.js';
import type { AccountSessionStore } from '../account.js';
import type {
  AssistantActivityPreview,
  AssistantActivityPage,
  InboxNotification,
  InboxSignal,
} from '../../shared/inbox.js';
import {
  LocalInboxStore,
  localEntry,
  ordinal,
  readPendingAssistantActions,
  safeId,
  validateTarget,
  type DesktopInboxSession,
  type LocalEntry,
} from './local.js';
import { SummaryPublisher } from './publisher.js';
import { NoticeDelivery } from './notificationDelivery.js';
import { NotificationPresentations, type ForegroundPresentation } from './notificationPresentations.js';
import { NotificationDeliveryLedger } from './deliveryLedger.js';
import { LocalNotifications, localNotificationID } from './localNotifications.js';
export type { DesktopInboxSession } from './local.js';

export interface InboxOptions {
  account: Account;
  teams: Pick<TeamsService, 'firestore'>;
  userData: string;
  configHome?: string;
  localSessions: () => Promise<DesktopInboxSession[]>;
  sourceCredentials: AccountSessionStore;
  activityPreview?: (ref: SessionRef, through: number) => Promise<AssistantActivityPreview>;
  activityPage?: (ref: SessionRef, after: number) => Promise<AssistantActivityPage>;
  isFocused?: () => boolean;
  notify?: (notice: InboxNotification & { key: string; generation: number }) => boolean | void;
  notificationsEnabled?: (kind?: string) => boolean;
  endpoint?: string;
  fetcher?: typeof fetch;
  watch?: typeof watchInbox;
  watchNotifications?: typeof watchNotifications;
}
function transient(error: unknown) {
  return (
    error instanceof TypeError ||
    (error instanceof Error &&
      ['INBOX_OFFLINE', 'TimeoutError', 'AbortError'].includes(
        error.message.startsWith('INBOX_') ? error.message : error.name,
      ))
  );
}
type LocalProjection = { entries: Map<string, LocalEntry>; local: Map<string, InboxItem>; mirrored: Map<string, number>; badge: number };
type BadgeChange = NonNullable<NotificationBadgeSnapshot['shards'][string]['changes']>[number];
const badgeContribution = (row: InboxItem) => Number(!row.archived && (isUnread(row) || needsAttention(row)));
const allowed = new Set([
  'list',
  'inboxItems',
  'get',
  'notices',
  'notice',
  'notificationCount',
  'notificationReceiptPage',
  'notificationItems',
  'notificationSeen',
  'notificationObserved',
  'markAllRead',
  'markAllReadSnapshot',
  'readBatchStatus',
  'markRead',
  'markUnread',
  'preferences',
  'accountPreferences',
  'peerReceipt',
  'presence',
]);
type Position = { key: string; lastActivityAt: number; pinOrder?: number | null; titleSort?: string; title?: string };
const normalizeTitle = (s: string) => s.normalize('NFKC').trim().toLowerCase();
const titleOf = (p: Position) => p.titleSort ?? normalizeTitle(p.title ?? '');
const byTitle = (a: Position, b: Position) =>
  Buffer.compare(Buffer.from(titleOf(a)), Buffer.from(titleOf(b))) || (a.key < b.key ? -1 : Number(a.key > b.key));
const byPosition = (a: Position, b: Position) =>
  (a.pinOrder ?? Number.MAX_SAFE_INTEGER) - (b.pinOrder ?? Number.MAX_SAFE_INTEGER) ||
  b.lastActivityAt - a.lastActivityAt ||
  (a.key < b.key ? -1 : Number(a.key > b.key));
const noticePosition = (row: InboxNotice) => ({ key: row.id, lastActivityAt: row.lastActivityAt });
const validNoticeId = (id: string) => typeof id === 'string' && /^[a-f0-9]{64}$/u.test(id);
function matchesArchiveView(archived: boolean, view: { archived?: boolean; filter?: string }) {
  if (view.archived === true) return archived;
  return !archived || view.filter === 'unread' || view.filter === 'attention';
}
function strictInboxSchemaError(error: unknown) {
  return error instanceof Error && 'status' in error && error.status === 400 && error.message === 'INVALID_INPUT';
}

export class InboxService {
  private readonly events = new EventEmitter();
  private readonly store: LocalInboxStore;
  private readonly publisher: SummaryPublisher;
  private readonly notices: NoticeDelivery;
  private readonly stopAccount: () => void;
  private readonly ledger: NotificationDeliveryLedger;
  private readonly localNotices: LocalNotifications;
  private readonly activations = new Map<string, { notice: InboxNotification; expiresAt: number }>();
  private readonly presentations = new NotificationPresentations();
  private uid: string | null;
  private epoch = 0;
  private authenticationEpoch: number;
  private started = false;
  private known = new Map<string, string>();
  private localAlertTimer?: ReturnType<typeof setTimeout>;
  private alertVersion = 0;
  private localWakeAt = Infinity;
  private closed = false;
  private cloudBadge = 0;
  private notificationBadge?: NotificationBadgeSnapshot;
  // A restarted host has a new local change stream. Cached clients must revalidate its rows.
  private localShard: NotificationBadgeSnapshot['shards'][string] = { revision: Date.now() };
  private localSources?: ReadonlyMap<string, LocalEntry>;
  private alertSources?: ReadonlyMap<string, InboxItem>;
  private alertSignatures = new Map<string, string>();
  private alertCandidates = new Set<string>();
  private nextExpiry = 0;
  private cloudMessageBadge?: number;
  private watchRevision = 0;
  private readonly deviceId: string;
  private presenceActive = false;
  private presenceRevision = 0;
  private presenceChain: Promise<void> = Promise.resolve();
  private presenceTimer?: ReturnType<typeof setTimeout>;
  private stopWatch?: () => void;
  private reconnect?: ReturnType<typeof setTimeout>;
  private invalidation?: ReturnType<typeof setTimeout>;
  private publishUpdate?: ReturnType<typeof setTimeout>;
  private projection?: Promise<LocalProjection>;
  private catalogValue?: Promise<Map<string, LocalEntry>>;
  private focusedKeys = new Map<
    number,
    { sessionId: string | null; key: string | null; generation?: number; focused: () => boolean }
  >();
  constructor(private readonly opts: InboxOptions) {
    this.uid = opts.account.snapshot().user?.uid ?? null;
    this.authenticationEpoch = opts.account.sessionEpoch?.() ?? 0;
    this.store = new LocalInboxStore(opts.userData);
    this.deviceId = this.store.deviceId();
    this.ledger = new NotificationDeliveryLedger(opts.userData, () => this.uid);
    this.localNotices = new LocalNotifications(opts.userData);
    this.publisher = new SummaryPublisher(
      this.store,
      opts.sourceCredentials,
      () => ({ uid: this.uid, epoch: this.epoch }),
      () => this.catalog(),
      (uid, epoch, c) => this.post(uid, epoch, c),
      () => this.publicationChanged(),
      (e) => this.signal('error', e.message),
      (uid, entry) => this.privateNoticeVersions(uid, entry),
    );
    this.notices = new NoticeDelivery(
      (uid, epoch, c) => this.post(uid, epoch, c),
      this.ledger,
      (uid, epoch) => !this.closed && this.uid === uid && this.epoch === epoch,
      (key) => this.isKeyVisible(key),
      (kind) => opts.notificationsEnabled?.(kind) !== false,
      (notice, expiresAt) => this.deliverInboxAlert(notice, 'notification:' + notice.id, expiresAt, 'cloud'),
      this.deviceId,
    );
    this.stopAccount = opts.account.onChanged(() => this.syncAccount());
  }
  start() {
    if (this.started || this.closed) return;
    this.started = true;
    // Restore may finish before AccountService has a listener to notify.
    if (!this.uid)
      void this.opts.account
        .getIdToken()
        .catch(() => {})
        .then(() => {
          if (!this.closed) this.syncAccount();
        });
    this.connect();
    this.queueLocalAlerts();
    void this.publisher.request().catch(() => {});
  }
  private catalog(): Promise<Map<string, LocalEntry>> {
    if (!this.catalogValue) {
      const pending = this.opts.localSessions().then(async (rows) => {
        const result = new Map<string, LocalEntry>();
        for (const input of rows) {
          const entry = localEntry(input);
          if (!entry) continue;
          const { pendingActionRevision, pendingActionCount } = entry.summary;
          if (this.opts.configHome && pendingActionCount > 0 && pendingActionRevision !== undefined)
            entry.summary.pendingActions = await readPendingAssistantActions(
              this.opts.configHome, entry.item.ref, pendingActionRevision, pendingActionCount);
          result.set(entry.item.key, entry);
        }
        if (this.catalogValue === pending)
          this.known = new Map([...result.values()].map((e) => [e.ref.sessionId, e.item.key]));
        return result;
      });
      this.catalogValue = pending;
      void pending.catch(() => {
        if (this.catalogValue === pending) this.catalogValue = undefined;
      });
    }
    return this.catalogValue;
  }
  invalidateLocal() {
    if (this.closed) return;
    this.catalogValue = undefined;
    this.projection = undefined;
    if (this.invalidation) return;
    this.invalidation = setTimeout(() => {
      this.invalidation = undefined;
      this.changed();
      void this.publisher.request().catch(() => {});
    }, 200);
    this.invalidation.unref?.();
  }
  private syncAccount() {
    const uid = this.opts.account.snapshot().user?.uid ?? null,
      auth = this.opts.account.sessionEpoch?.() ?? 0;
    if (uid === this.uid && auth === this.authenticationEpoch) return;
    this.signal('error', 'INVALID_SESSION');
    this.signal('presentationReset');
    this.uid = uid;
    this.authenticationEpoch = auth;
    this.epoch++;
    this.stopWatch?.();
    this.stopWatch = undefined;
    clearTimeout(this.reconnect);
    this.focusedKeys.clear();
    this.presenceRevision++;
    clearTimeout(this.presenceTimer);
    this.presenceActive = false;
    this.projection = undefined;
    this.cloudBadge = 0;
    this.notificationBadge = undefined;
    this.activations.clear();
    this.presentations.reset();
    this.localShard = { revision: Math.max(Date.now(), this.localShard.revision + 2) };
    this.localSources = this.alertSources = undefined;
    this.alertSignatures.clear();
    this.alertCandidates.clear();
    this.nextExpiry = 0;
    this.cloudMessageBadge = undefined;
    this.notices.reset();
    if (this.started && !this.closed) {
      this.connect();
      this.changed();
      void this.publisher.request().catch(() => {});
    }
  }
  private check(uid: string | null, epoch = this.epoch) {
    this.syncAccount();
    if (this.closed || uid !== this.uid || epoch !== this.epoch) throw new Error('INVALID_SESSION');
  }
  private connect() {
    const uid = this.uid,
      epoch = this.epoch;
    if (!uid) return;
    const revision = ++this.watchRevision;
    let bootstrappingMessageBadge = false;
    const error = (err: Error) => {
      if (this.closed || uid !== this.uid || epoch !== this.epoch || revision !== this.watchRevision) return;
      this.watchRevision++;
      this.notificationBadge = undefined;
      this.stopWatch?.();
      this.stopWatch = undefined;
      const code = (err as Error & { code?: string }).code;
      if (['permission-denied', 'unauthenticated', 'INVALID_SESSION', 'SOURCE_ACCESS_REQUIRED'].includes(code ?? err.message))
        this.cloudMessageBadge = undefined;
      this.signal(
        'error',
        code === 'permission-denied'
          ? 'SOURCE_ACCESS_REQUIRED'
          : code === 'unauthenticated'
            ? 'INVALID_SESSION'
            : err.message,
      );
      clearTimeout(this.reconnect);
      this.reconnect = setTimeout(() => this.connect(), 5000);
      this.reconnect.unref?.();
    };
    void Promise.all([this.opts.teams.firestore(uid), import('firebase/firestore')])
      .then(([{ db }, sdk]) => {
        this.check(uid, epoch);
        if (revision !== this.watchRevision) return;
        const stopInbox = (this.opts.watch ?? watchInbox)(
          sdk,
          db,
          uid,
          inboxSignals => {
            if (this.closed || epoch !== this.epoch || revision !== this.watchRevision) return;
            this.events.emit('signal', { uid, type: 'dirty', inboxSignals } satisfies InboxSignal);
          },
          (count) => {
            if (this.closed || epoch !== this.epoch || revision !== this.watchRevision) return;
            this.cloudBadge = count;
            this.emitBadge();
          },
          error,
          count => {
            if (this.closed || epoch !== this.epoch || revision !== this.watchRevision) return;
            if (count !== this.cloudMessageBadge) {
              this.cloudMessageBadge = count;
              this.signal('messageBadge', undefined, count);
            }
            if (count === undefined && !bootstrappingMessageBadge) {
              bootstrappingMessageBadge = true;
              void this.post(uid, epoch, { action: 'bootstrapMessageUnread' }).catch(err => {
                if (transient(err)) error(err);
              });
            }
          },
          online => {
            if (this.closed || epoch !== this.epoch || revision !== this.watchRevision) return;
            this.events.emit('signal', { uid, type: 'connection', online } satisfies InboxSignal);
          },
        );
        const watchNotices = this.opts.watchNotifications ?? (this.opts.watch ? undefined : watchNotifications);
        const stopNotices = watchNotices?.(sdk, db, uid, snapshot => {
          if (this.closed || epoch !== this.epoch || revision !== this.watchRevision) return;
          this.notificationBadge = snapshot;
          void this.notificationSnapshot(uid).then(value => {
            if (!this.closed && epoch === this.epoch && revision === this.watchRevision &&
                this.notificationBadge === snapshot) this.emitNotificationSnapshot(value);
          }).catch(() => {});
          if (this.opts.notify) this.notices.changed(uid, epoch, snapshot);
        }, error);
        const stop = () => { stopInbox(); stopNotices?.(); };
        if (revision === this.watchRevision) this.stopWatch = stop;
        else stop();
      })
      .catch(error);
  }
  private signal(type: InboxSignal['type'], error?: string, count?: number) {
    if (!this.closed) this.events.emit('signal', { uid: this.uid, type, error, count } satisfies InboxSignal);
  }
  private emitNotificationSnapshot(snapshot: NotificationBadgeSnapshot) {
    if (!this.closed) this.events.emit('signal', { uid: this.uid, type: 'notifications', snapshot } satisfies InboxSignal);
  }
  private localSnapshot() {
    const sessions = this.localNotices.sessions(JSON.stringify(this.uid), Date.now());
    const localCount = [...sessions.values()].filter(Boolean).length;
    const localSessions = Object.fromEntries([...sessions].map(([key, latestUnread]) => {
      const entry = this.localSources?.get(key);
      const pending = new Set(entry?.summary.pendingActions?.map(action => action.kind) ?? []);
      if (entry?.item.state === 'waiting_for_approval') pending.add('approval');
      if (entry?.item.state === 'waiting_for_input') pending.add('input');
      return [key, { unread: Boolean(latestUnread), ...(latestUnread ? { latestUnread } : {}), pending: [
        ...pending, ...(entry?.item.attentionKind === 'failure' ? ['failure'] : []),
      ] }];
    }));
    const cloud = this.notificationBadge;
    return { count: (cloud?.count ?? 0) + localCount, localCount, localSessions,
      ...(this.uid && !cloud ? { partialOffline: true } : {}),
      shards: { ...cloud?.shards, local: this.localShard } };
  }
  async notificationSnapshot(uid: string | null) {
    this.check(uid);
    const epoch = this.epoch;
    const projection = await this.localProjection();
    this.check(uid, epoch);
    this.ensureNoticeSources(JSON.stringify(uid), projection.entries);
    return this.localSnapshot();
  }
  private localNoticesChanged(changes: BadgeChange[]) {
    if (!changes.length) return;
    this.localShard = { revision: this.localShard.revision + 1, ...(changes.length <= 50 ? { changes } : {}) };
    this.emitNotificationSnapshot(this.localSnapshot());
  }
  private ensureNoticeSources(scope: string, local: ReadonlyMap<string, LocalEntry>) {
    if (this.localSources === local) return;
    const previous = this.localSources?.keys() ?? this.localNotices.sources(scope);
    const changes: BadgeChange[] = [];
    for (const key of previous) {
      if (local.has(key)) continue;
      this.alertSignatures.delete(key);
      this.alertCandidates.delete(key);
      for (const id of this.localNotices.removeSource(scope, key)) changes.push({ id, state: 'removed' });
    }
    this.localSources = local;
    this.localNoticesChanged(changes);
  }
  private privateNoticeVersions(uid: string, entry: LocalEntry) {
    const scope = JSON.stringify(uid);
    const { key, sourceCursor } = entry.item;
    const { failureRevision, pendingActions } = entry.summary;
    const has = (event: string) => !!this.localNotices.item(scope, localNotificationID(scope, key, event));
    const pendingActionIds = pendingActions?.filter(action =>
      this.localNotices.item(scope, localNotificationID(scope, key, 'action:' + action.id))?.result === 'pending')
      .map(action => action.id);
    return {
      ...(sourceCursor > 0 && has('result:' + sourceCursor) ? { through: sourceCursor } : {}),
      ...(failureRevision && has('failure:' + failureRevision) ? { failureRevision } : {}),
      ...(pendingActionIds?.length ? { pendingActionIds } : {}),
    };
  }
  private publicationChanged() {
    this.projection = undefined;
    if (this.closed || this.publishUpdate) return;
    this.publishUpdate = setTimeout(() => {
      this.publishUpdate = undefined;
      if (!this.closed) this.changed();
    }, 500);
    this.publishUpdate.unref?.();
  }
  private updateLocalRow(projection: LocalProjection, row: InboxItem) {
    const previous = projection.local.get(row.key);
    if (previous) projection.badge += badgeContribution(row) - badgeContribution(previous);
    projection.local.set(row.key, row);
    this.alertCandidates.add(row.key);
  }
  private changed(resetProjection = true) {
    if (resetProjection) this.projection = undefined;
    if (!this.closed) this.events.emit('signal', { uid: this.uid, type: 'dirty', local: true } satisfies InboxSignal);
    this.emitBadge();
    this.queueLocalAlerts();
  }
  hasLocalSource(sessionId: string) {
    return this.known.has(sessionId);
  }
  allowsNotifications(sessionId: string, kind?: NotificationKind) {
    if (this.closed || !this.store.allowsNotifications(JSON.stringify(this.uid), sessionId)) return false;
    const key = this.known.get(sessionId);
    return !key || (kind !== 'agent_needs_input' && kind !== 'permission_prompt');
  }
  private queueLocalAlerts(delay = 150) {
    if (this.closed || !this.started) return;
    const next = Date.now() + delay;
    if (this.localAlertTimer && this.localWakeAt <= next) return;
    clearTimeout(this.localAlertTimer);
    this.localWakeAt = next;
    const version = ++this.alertVersion;
    this.localAlertTimer = setTimeout(() => {
      this.localAlertTimer = undefined;
      this.localWakeAt = Infinity;
      void this.checkLocalAlerts(version).catch(() => {});
    }, delay);
    this.localAlertTimer.unref?.();
  }
  private async checkLocalAlerts(version: number) {
    const uid = this.uid,
      epoch = this.epoch;
    const projection = await this.localProjection();
    const { entries } = projection;
    if (
      this.closed ||
      version !== this.alertVersion ||
      this.epoch !== epoch ||
      this.uid !== uid
    )
      return;
    const now = Date.now();
    const scope = JSON.stringify(uid);
    const sourcesChanged = this.localSources !== entries;
    this.ensureNoticeSources(scope, entries);
    const changes: BadgeChange[] = [];
    let due = Infinity, inserted = false;
    const candidates = new Set(this.alertCandidates);
    const updated = new Set<string>();
    if (this.alertSources !== projection.local) {
      for (const key of this.localNotices.pendingSources(scope)) {
        if (!projection.mirrored.has(key)) continue;
        const actions = entries.get(key)?.summary.pendingActions;
        if (!actions) continue;
        const current = actions.map(action => localNotificationID(scope, key, 'action:' + action.id));
        for (const id of this.localNotices.resolvePending(scope, key, current, now))
          changes.push({ id, state: 'changed' });
      }
      for (const [key, row] of projection.local) {
        const signature = JSON.stringify([row.sourceRevision, row.sourceCursor, row.state, row.readThrough,
          row.archived, row.notificationMode, entries.get(key)?.summary.pendingActions, row.failureRevision, row.lastActivityAt]);
        if (signature !== this.alertSignatures.get(key)) {
          candidates.add(key);
          updated.add(key);
          this.alertSignatures.set(key, signature);
        }
      }
      this.alertSources = projection.local;
    }
    this.alertCandidates.clear();
    for (const key of candidates) {
      const row = projection.local.get(key), entry = entries.get(key);
      if (!row || !entry) continue;
      const actions = entry.summary.pendingActions?.map(action => ({
        id: localNotificationID(scope, key, 'action:' + action.id), kind: action.kind,
      }));
      if (actions && updated.has(key)) {
        for (const id of this.localNotices.resolvePending(scope, key, actions.map(action => action.id), now))
          changes.push({ id, state: 'changed' });
      }
      const failure =
        entry.item.attentionKind === 'failure' &&
        ordinal(entry.summary.failureAt) &&
        entry.summary.failureAt > 0 &&
        ordinal(entry.summary.failureRevision) &&
        entry.summary.failureRevision > 0;
      const events: Array<Pick<InboxNotice, 'id' | 'kind' | 'lastActivityAt' | 'result'>> = [];
      if (entry.summary.pendingActionAt) {
        for (const action of actions ?? []) events.push({
          ...action, result: 'pending', lastActivityAt: entry.summary.pendingActionAt,
        });
      }
      if (failure) events.push({
        id: localNotificationID(scope, key, 'failure:' + entry.summary.failureRevision),
        kind: 'failure', lastActivityAt: entry.summary.failureAt,
      });
      else if (entry.summary.previewKind && row.sourceCursor) events.push({
        id: localNotificationID(scope, key, 'result:' + row.sourceCursor),
        kind: entry.summary.previewKind === 'taskResult' ? 'completion' : 'reply',
        lastActivityAt: entry.summary.lastActivityAt,
      });
      for (const event of events) {
        const deliverAfter = event.lastActivityAt + (event.result === 'pending' ? 6000 : event.kind === 'failure' ? 0 : 5000);
        const item: InboxNotice = {
          ...event, key, title: row.title, sourceLabel: row.sourceLabel ?? '', generation: row.ref.generation,
          through: row.sourceCursor, seenAt: null, deliverAfter, deliverable: false,
        };
        if (updated.has(key) && this.localNotices.record(scope, item, now)) {
          inserted = true;
          changes.push({ id: item.id, state: 'changed' });
        }
        if (row.archived || row.notificationMode === 'none' || !this.opts.notify ||
            this.opts.notificationsEnabled?.(event.kind) === false || event.lastActivityAt < now - 3600000 ||
            (event.result !== 'pending' && event.kind !== 'failure' && row.readThrough >= item.through) ||
            (event.kind === 'failure' && this.store.failureObserved(scope, key, entry.summary.failureRevision ?? 0)) ||
            this.localNotices.item(scope, event.id)?.seenAt !== null || this.ledger.has(event.id, now)) continue;
        if (deliverAfter > now) {
          this.alertCandidates.add(key);
          due = Math.min(due, deliverAfter);
          continue;
        }
        if (this.isKeyVisible(key) || this.isVisible(entry.ref.sessionId)) {
          this.alertCandidates.add(key);
          continue;
        }
        const notice = { id: event.id, key, generation: row.ref.generation, ref: entry.ref, kind: event.kind,
          through: row.sourceCursor || undefined, title: 'LingXi', body: 'Task update' };
        if (this.deliverInboxAlert(notice, event.id, event.lastActivityAt + 3600000, 'local'))
          this.ledger.remember([event.id], now);
      }
    }
    if (inserted || this.nextExpiry === 0) {
      for (const id of this.localNotices.trim(scope)) changes.push({ id, state: 'removed' });
    }
    if (this.nextExpiry <= now) {
      for (const id of this.localNotices.expire(scope, now)) changes.push({ id, state: 'removed' });
    }
    if (inserted || this.nextExpiry <= now) this.nextExpiry = this.localNotices.nextExpiry();
    this.localNoticesChanged(changes);
    if (!changes.length && (sourcesChanged || updated.size))
      this.emitNotificationSnapshot(this.localSnapshot());
    due = Math.min(due, this.nextExpiry);
    if (Number.isFinite(due)) this.queueLocalAlerts(Math.min(2_147_483_647, Math.max(1, due - Date.now())));
  }
  private emitBadge() {
    const uid = this.uid,
      epoch = this.epoch;
    void this.badge(uid)
      .then((n) => {
        if (!this.closed && epoch === this.epoch) this.signal('badge', undefined, n);
      })
      .catch(() => {});
  }
  onSignal(fn: (signal: InboxSignal) => void) {
    this.events.on('signal', fn);
    return () => {
      this.events.off('signal', fn);
    };
  }
  onNotification(fn: (notice: InboxNotification) => void) {
    this.events.on('notice', fn);
    return () => {
      this.events.off('notice', fn);
    };
  }
  private deliverInboxAlert(
    notice: InboxNotification & { key: string; generation: number },
    ledgerKey: string,
    expiresAt: number,
    source: 'cloud' | 'local',
  ): boolean {
    if (this.presentations.has(ledgerKey)) return false;
    if (!this.opts.isFocused?.()) return !!this.opts.notify && this.opts.notify(notice) !== false;
    const uid = this.uid, epoch = this.epoch, id = notice.id;
    if (!id) return false;
    this.notifyInApp(notice, {
      key: ledgerKey, expiresAt,
      acknowledge: () => this.ledger.remember([ledgerKey], Date.now()),
      eligible: async () => {
        if (this.opts.notificationsEnabled?.(notice.kind) === false || this.ledger.has(ledgerKey, Date.now())) return false;
        if (source === 'cloud') {
          if (!uid) return false;
          try {
            const { item } = await this.post<{ item: InboxNotice }>(uid, epoch, { action: 'notice', id, deviceId: this.deviceId });
            return item.id === id && item.key === notice.key && item.generation === notice.generation &&
              item.seenAt === null && item.deliverable === true;
          } catch (error) {
            if (error instanceof Error && ['NOTICE_MISSING', 'SOURCE_ACCESS_REQUIRED', 'STALE_MEMBERSHIP'].includes(error.message))
              return false;
            throw error;
          }
        }
        const projection = await this.localProjection();
        this.check(uid, epoch);
        const scope = JSON.stringify(uid), row = projection.local.get(notice.key);
        this.ensureNoticeSources(scope, projection.entries);
        const current = this.localNotices.item(scope, id);
        return !!row && row.ref.generation === notice.generation && !row.archived &&
          row.notificationMode !== 'none' && current?.seenAt === null &&
          this.opts.notificationsEnabled?.(notice.kind) !== false;
      },
    });
    return false;
  }
  notifyInApp(notice: InboxNotification, presentation?: ForegroundPresentation) {
    if (this.closed) return;
    const scoped = { ...notice, recipient: this.uid };
    if (notice.activate) this.events.emit('notice', scoped satisfies InboxNotification);
    else if (presentation && this.presentations.enqueue(scoped, presentation)) this.signal('presentation');
  }
  async pendingNotificationPresentation(uid: string | null, sender: number, foreground: () => boolean) {
    this.check(uid);
    const epoch = this.epoch;
    return this.presentations.next(sender, () => !this.closed && this.uid === uid && this.epoch === epoch && foreground());
  }
  acknowledgeNotificationPresentation(uid: string | null, sender: number, id: string) {
    this.check(uid);
    return this.presentations.acknowledge(sender, id);
  }
  notificationActivation(notice: InboxNotification): () => void {
    const uid = this.uid, epoch = this.epoch;
    return () => {
      if (!notice.id || !validNoticeId(notice.id)) return;
      try { this.check(uid, epoch); } catch { return; }
      const previous = this.pendingNotificationActivations(uid).find(pending => pending.id === notice.id);
      if (previous) {
        this.notifyInApp(previous);
        return;
      }
      const id = randomUUID();
      const activation = { ...notice, activate: true, activationId: id, recipient: uid };
      this.activations.set(id, { notice: activation, expiresAt: Date.now() + 60 * 60_000 });
      this.notifyInApp(activation);
    };
  }
  pendingNotificationActivations(uid: string | null): InboxNotification[] {
    this.check(uid);
    const now = Date.now();
    for (const [id, value] of this.activations) if (value.expiresAt <= now) this.activations.delete(id);
    return [...this.activations.values()].map(value => value.notice);
  }
  acknowledgeNotificationActivation(uid: string | null, id: string) {
    this.check(uid);
    this.activations.delete(id);
  }
  setVisible(
    sender: number,
    sessionId: string | null,
    key: string | null,
    focused: () => boolean,
    generation?: number,
  ) {
    if (
      (sessionId !== null && !safeId(sessionId)) ||
      (key !== null &&
        (typeof key !== 'string' || !/^(team|assistant|service):[A-Za-z0-9_-]{1,128}:[A-Za-z0-9_-]{1,128}$/u.test(key)))
    )
      throw new Error('INVALID_INPUT');
    if (generation !== undefined && (!ordinal(generation) || !generation)) throw new Error('INVALID_INPUT');
    if (!sessionId && !key) this.focusedKeys.delete(sender);
    else this.focusedKeys.set(sender, { sessionId, key, generation, focused });
    this.focusChanged();
  }
  isVisible(sessionId: string) {
    return [...this.focusedKeys.values()].some((v) => v.sessionId === sessionId && v.focused());
  }
  private isKeyVisible(key: string) {
    return [...this.focusedKeys.values()].some((v) => v.key === key && v.focused());
  }
  release(sender: number) {
    this.presentations.release(sender);
    if (this.focusedKeys.delete(sender)) this.focusChanged();
  }
  focusChanged() {
    this.queueLocalAlerts();
    clearTimeout(this.presenceTimer);
    const revision = ++this.presenceRevision;
    this.presenceChain = this.presenceChain
      .catch(() => {})
      .then(async () => {
        const uid = this.uid,
          epoch = this.epoch;
        if (this.closed || !uid || revision !== this.presenceRevision) return;
        const visible = [...this.focusedKeys.values()].find((v) => v.key && v.focused());
        let key = visible?.key ?? null,
          generation = visible?.generation;
        try {
          if (key?.startsWith('assistant:')) {
            const projection = await this.localProjection();
            if (projection.local.has(key)) key = null;
            else generation ??= projection.mirrored.get(key);
          }
          if (key && !generation) {
            const response = await this.post<{ item: InboxItem }>(uid, epoch, { action: 'get', key });
            generation = response.item.ref.generation;
          }
          if ((!key && !this.presenceActive) || revision !== this.presenceRevision) return;
          this.presenceActive = !!key;
          await this.post(uid, epoch, {
            action: 'presence',
            deviceId: this.deviceId,
            key,
            ...(key ? { generation } : {}),
            foreground: !!key,
          });
        } finally {
          if (!this.closed && uid === this.uid && revision === this.presenceRevision && key) {
            this.presenceTimer = setTimeout(() => this.focusChanged(), 30000);
            this.presenceTimer.unref?.();
          }
        }
      })
      .catch(() => {});
  }
  async localRef(key: string) {
    if (typeof key !== 'string' || key.length > 300) throw new Error('INVALID_INPUT');
    return (await this.catalog()).get(key)?.ref ?? null;
  }
  async activityPage(key: string, after: number) {
    if (!ordinal(after)) throw new Error('INVALID_INPUT');
    const epoch = this.epoch,
      uid = this.uid,
      ref = await this.localRef(key);
    this.check(uid, epoch);
    if (!ref || !this.opts.activityPage) throw new Error('SOURCE_ACCESS_REQUIRED');
    const result = await this.opts.activityPage(ref, after);
    this.check(uid, epoch);
    return result;
  }
  async activityPreview(key: string, through: number): Promise<AssistantActivityPreview> {
    const unavailable: AssistantActivityPreview = { available: false, messages: [] };
    if (!ordinal(through) || typeof key !== 'string' || key.length > 300) throw new Error('INVALID_INPUT');
    const uid = this.uid,
      epoch = this.epoch;
    const entry = (await this.catalog()).get(key);
    this.check(uid, epoch);
    if (!entry) throw new Error('SOURCE_ACCESS_REQUIRED');
    if (!this.opts.activityPreview || through <= entry.item.readThrough || through > entry.item.sourceCursor)
      return unavailable;
    const result = await this.opts.activityPreview(entry.ref, through);
    this.check(uid, epoch);
    if (!result.available || !Array.isArray(result.messages) || !result.messages.length || result.messages.length > 16)
      return unavailable;
    let blocks = 0,
      characters = 0;
    for (const message of result.messages) {
      if (
        message.role !== 'assistant' ||
        !Array.isArray(message.blocks) ||
        !message.blocks.length ||
        (blocks += message.blocks.length) > 16
      )
        return unavailable;
      for (const block of message.blocks)
        if (block.type !== 'text' || typeof block.text !== 'string' || (characters += block.text.length) > 32768)
          return unavailable;
    }
    return Buffer.byteLength(JSON.stringify(result.messages)) <= 256 * 1024 ? result : unavailable;
  }
  async conversationSummarySync(uid: string, key: string) {
    this.check(uid);
    const epoch = this.epoch;
    if (!uid || typeof key !== 'string' || !key.startsWith('assistant:') || !(await this.localRef(key)))
      throw new Error('SOURCE_ACCESS_REQUIRED');
    this.check(uid, epoch);
    return this.store.chatConsent(uid, key).enabled;
  }
  async setConversationSummarySync(uid: string, key: string, enabled: boolean) {
    const epoch = this.epoch;
    if (typeof enabled !== 'boolean') throw new Error('INVALID_INPUT');
    await this.conversationSummarySync(uid, key);
    this.check(uid, epoch);
    this.store.setChatConsent(uid, key, enabled);
    this.changed();
    await this.publisher.consentChanged();
  }
  summarySync(uid: string) {
    this.check(uid);
    return this.store.enabled(uid);
  }
  async setSummarySync(uid: string, enabled: boolean) {
    this.check(uid);
    if (typeof uid !== 'string' || !uid || typeof enabled !== 'boolean') throw new Error('INVALID_INPUT');
    if (enabled && !this.opts.sourceCredentials.persistent) throw new Error('SECURE_STORAGE_REQUIRED');
    this.store.setEnabled(uid, enabled);
    this.changed();
    await this.publisher.consentChanged();
  }
  private async post<T>(uid: string, epoch: number, command: object, refreshed = false): Promise<T> {
    this.check(uid, epoch);
    const token = await this.opts.account.getIdToken(refreshed).catch((error: unknown) => {
      if (transient(error) || (error as { code?: string } | null)?.code === 'auth/network-request-failed')
        throw new Error('INBOX_OFFLINE');
      throw error;
    });
    this.check(uid, epoch);
    if ('action' in command && command.action === 'assistantSource') {
      const bind = command as { action: 'assistantSource'; enabled: boolean; consentRevision: number };
      if (this.store.enabled(uid) !== bind.enabled || this.store.consentRevision(uid) !== bind.consentRevision)
        throw new Error('STALE_CONSENT');
    }
    // Credentials can refresh asynchronously while the owner revokes a pending publication.
    if ('action' in command && ['assistantPublish', 'assistantRemove'].includes(String(command.action))) {
      const request = command as {
        action: string;
        sourceId: string;
        conversationId: string;
        conversationConsentRevision: number;
      };
      const chat = this.store.chatConsent(uid, 'assistant:' + request.sourceId + ':' + request.conversationId);
      if (
        !this.store.enabled(uid) ||
        chat.revision !== request.conversationConsentRevision ||
        chat.enabled !== (request.action === 'assistantPublish')
      )
        throw new Error('STALE_CONSENT');
    }
    const response = await (this.opts.fetcher ?? fetch)(this.opts.endpoint ?? 'https://lingxios.net/v1/inbox', {
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(30_000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(command),
    }).catch((error: unknown) => {
      if (transient(error)) throw new Error('INBOX_OFFLINE');
      throw error;
    });
    this.check(uid, epoch);
    if (response.status === 429 || response.status >= 500) throw new Error('INBOX_OFFLINE');
    if (response.status === 401 && !refreshed) return this.post<T>(uid, epoch, command, true);
    const value = await response.json().catch(() => ({}));
    this.check(uid, epoch);
    if (!response.ok)
      throw Object.assign(new Error(
        typeof value.error === 'string'
          ? value.error
          : (value.error?.code ?? (response.status === 401 ? 'INVALID_SESSION' : 'INBOX_REQUEST_FAILED')),
      ), { status: response.status });
    return value;
  }
  private localProjection(): Promise<LocalProjection> {
    if (this.projection) return this.projection;
    const uid = this.uid,
      scope = JSON.stringify(uid),
      epoch = this.epoch;
    const pending: Promise<LocalProjection> = this.catalog()
      .then((entries) => {
        this.check(uid, epoch);
        if (this.projection !== pending) return this.localProjection();
        const bindings = new Map(
          (uid && this.store.enabled(uid) ? this.store.sources(uid) : [])
            .filter((b) => b.enabled)
            .map((b) => [b.source, b.generation]),
        );
        this.store.observeArchives(scope, entries.values());
        const personal = this.store.personalRows(scope);
        const publication = uid && bindings.size ? this.store.publications(uid) : new Map<string, number>();
        const disabled = uid ? this.store.privateChatKeys(uid) : new Set<string>();
        const local = new Map<string, InboxItem>(),
          mirrored = new Map<string, number>();
        let badge = 0;
        for (const [key, entry] of entries) {
          const generation = bindings.get(entry.item.ref.sourceId);
          if (uid && generation && !disabled.has(key) && publication.get(key) === generation) {
            mirrored.set(key, generation);
            continue;
          }
          const row = this.store.row(scope, entry, personal);
          local.set(key, row);
          badge += badgeContribution(row);
        }
        return { entries, local, mirrored, badge };
      })
      .catch((error) => {
        if (this.projection === pending) this.projection = undefined;
        throw error;
      });
    this.projection = pending;
    return pending;
  }
  async badge(uid: string | null) {
    this.check(uid);
    const epoch = this.epoch;
    const local = await this.localProjection();
    this.check(uid, epoch);
    return this.cloudBadge + local.badge;
  }
  messageBadge(uid: string | null) {
    this.check(uid);
    return this.cloudMessageBadge;
  }
  private async snapshotBatch(
    uid: string | null,
    epoch: number,
    c: Extract<InboxCommand, { action: 'markAllReadSnapshot' | 'readBatchStatus' }>,
  ) {
    const scope = JSON.stringify(uid),
      starting = c.action === 'markAllReadSnapshot',
      id = starting ? c.operationId : c.jobId;
    if (!safeId(id)) throw new Error('INVALID_INPUT');
    if (starting) {
      const now = Date.now();
      if (
        !this.store.batch(scope, id) &&
        (!ordinal(c.requestedAt) || c.requestedAt < now - 300000 || c.requestedAt > now + 60000)
      )
        throw new Error('BATCH_REQUEST_EXPIRED');
      if (
        (c.searchPrefix !== undefined && (typeof c.searchPrefix !== 'string' || c.searchPrefix.length > 120)) ||
        (c.filter !== undefined && !['all', 'unread', 'attention'].includes(c.filter)) ||
        (c.category !== undefined && !['assistant', 'team', 'friend', 'service', 'messages'].includes(c.category)) ||
        (c.archived !== undefined && typeof c.archived !== 'boolean')
      )
        throw new Error('INVALID_INPUT');
      const prefix = normalizeTitle(c.searchPrefix ?? '');
      const signature = JSON.stringify([c.category ?? null, c.filter ?? 'all', c.archived ?? null, prefix]);
      const projection = await this.localProjection();
      this.check(uid, epoch);
      // Capture only this host's private rows. The server freezes all published rows, including local aliases.
      this.store.freezeBatch(
        scope,
        id,
        signature,
        [...projection.local.values()].filter(
          (row) =>
            isUnread(row) &&
            (c.archived === undefined || matchesArchiveView(row.archived, c)) &&
            matchesInboxCategory(row, c.category) &&
            (!prefix || titleOf(row).startsWith(prefix)) &&
            (c.filter !== 'attention' || needsAttention(row)),
        ),
      );
    }
    const cloud = uid
      ? await this.post<{ jobId: string; state: string; processed: number; changed?: number }>(uid, epoch, c)
      : { jobId: id, state: 'complete', processed: 0, changed: 0 };
    this.check(uid, epoch);
    let batch = this.store.batch(scope, id);
    if (!batch) {
      if (!uid) throw new Error('INBOX_JOB_MISSING');
      return cloud;
    }
    if (cloud.state === 'expired') return cloud;
    const entries = await this.catalog();
    this.check(uid, epoch);
    const previous = batch.processed;
    while (batch.processed < batch.total) {
      batch = this.store.applyBatchPage(scope, id, entries, uid);
      if (batch.processed < batch.total) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        this.check(uid, epoch);
      }
    }
    if (batch.processed !== previous) {
      this.changed();
      if (uid && this.store.enabled(uid)) void this.publisher.request().catch(() => {});
    }
    return {
      ...cloud,
      processed: (cloud.processed ?? 0) + batch.processed,
      changed: (cloud.changed ?? 0) + batch.changed,
    };
  }
  async localNotificationPage(uid: string | null, after?: InboxCursor): Promise<NotificationPage> {
    this.check(uid);
    if (after && (!validNoticeId(after.key) || !ordinal(after.lastActivityAt))) throw new Error('INVALID_INPUT');
    const epoch = this.epoch, scope = JSON.stringify(uid);
    const projection = await this.localProjection();
    this.check(uid, epoch);
    this.ensureNoticeSources(scope, projection.entries);
    const page = this.localNotices.page(scope, after, INBOX_PAGE_SIZE + 1, Date.now());
    const items = page.slice(0, INBOX_PAGE_SIZE);
    return { items, next: page.length > INBOX_PAGE_SIZE ? noticePosition(items.at(-1)!) : null,
      localIds: items.map(item => item.id), partialOffline: Boolean(uid) };
  }
  private async cloudResult<T>(uid: string | null, epoch: number, command: object, empty: T) {
    if (!uid) return { value: empty, offline: false };
    try { return { value: await this.post<T>(uid, epoch, command), offline: false }; }
    catch (error) {
      this.check(uid, epoch);
      if (!(error instanceof Error && error.message === 'INBOX_OFFLINE')) throw error;
      return { value: empty, offline: true };
    }
  }
  async request<T>(uid: string | null, c: InboxCommand): Promise<T> {
    this.check(uid);
    if (!c || !allowed.has(c.action) || JSON.stringify(c).length > 64000) throw new Error('INVALID_INPUT');
    const epoch = this.epoch;
    const scope = JSON.stringify(uid), now = Date.now();
    if (c.action === 'notice' || c.action === 'notificationItems' || c.action === 'notificationSeen' ||
        c.action === 'notificationCount' || c.action === 'notices') {
      const projection = await this.localProjection();
      this.check(uid, epoch);
      this.ensureNoticeSources(scope, projection.entries);
      if (c.action === 'notice') {
        if (!validNoticeId(c.id)) throw new Error('INVALID_INPUT');
        const item = this.localNotices.item(scope, c.id);
        const entry = item && projection.entries.get(item.key);
        if (item && entry) {
          const ref = { ...entry.item.ref, generation: item.generation };
          return { item: { ...item, route: { key: item.key, ref, category: entry.item.category } }, local: true } as T;
        }
      } else if (c.action === 'notificationSeen' || c.action === 'notificationItems') {
        if (!Array.isArray(c.ids) || !c.ids.length || c.ids.length > INBOX_PAGE_SIZE || !c.ids.every(validNoticeId))
          throw new Error('INVALID_INPUT');
        const local: InboxNotice[] = [], remote: string[] = [];
        for (const id of new Set(c.ids)) {
          const item = this.localNotices.item(scope, id);
          if (item) local.push(item);
          else remote.push(id);
        }
        const localIds = local.map(item => item.id);
        if (c.action === 'notificationSeen') {
          const changed = this.localNotices.seen(scope, local, now);
          this.localNoticesChanged(changed.map(id => ({ id, state: 'seen', seenAt: now })));
          const seen = local.map(item => ({ id: item.id, seenAt: item.seenAt ?? now }));
          if (uid && remote.length) {
            const cloud = await this.post<NotificationMutationResult>(uid, epoch, { ...c, ids: remote });
            if (!Array.isArray(cloud.seen)) throw new Error('INBOX_REQUEST_FAILED');
            seen.push(...cloud.seen);
          }
          return { ok: true, seen } as T;
        }
        const cloud = remote.length ? await this.cloudResult<{ items: InboxNotice[] }>(
          uid, epoch, { action: 'notificationItems', ids: remote }, { items: [] },
        ) : { value: { items: [] }, offline: false };
        this.check(uid, epoch);
        const current = (await this.localProjection()).entries;
        this.check(uid, epoch);
        const items = local.filter(row => current.has(row.key));
        return { items: [...items, ...cloud.value.items], localIds: items.map(row => row.id),
          ...(cloud.offline ? { partialOffline: true } : {}) } as T;
      } else if (c.action === 'notificationCount') {
        type Tally = NotificationCount & { sessionSummaries?: Record<string, { unread: boolean; pending: string[] }> };
        const read = (includeSessions?: true | 'summaryWithReceipts') => this.cloudResult<Tally>(uid, epoch,
          { action: 'notificationCount', ...(includeSessions ? { includeSessions } : {}) }, { count: 0 });
        const cloud = await read('summaryWithReceipts').catch(async error => {
          if (!strictInboxSchemaError(error)) throw error;
          return read(true).catch(async previousError => {
            if (!strictInboxSchemaError(previousError)) throw previousError;
            const legacy = await read();
            return { ...legacy, value: { ...legacy.value, legacyCount: !legacy.offline } };
          });
        });
        this.check(uid, epoch);
        const snapshot = await this.notificationSnapshot(uid);
        const summaries = cloud.value.sessionSummaries;
        const cloudSessions: NotificationCount['cloudSessions'] = summaries
          ? Object.fromEntries(Object.entries(summaries).map(([key, session]) =>
            [key, { unseen: [], summaryUnread: session.unread, pending: session.pending }]))
          : uid ? cloud.value.cloudSessions : {};
        const overlap = cloudSessions ? Object.entries(snapshot.localSessions)
          .filter(([key, session]) => session.unread && (cloudSessions[key]?.summaryUnread ?? cloudSessions[key]?.unseen.length)).length : 0;
        return { count: cloud.value.count + snapshot.localCount - overlap, localCount: snapshot.localCount,
          localSessions: snapshot.localSessions, cloudSessions, ...(summaries ? { pagedSessionReceipts: true } : {}), ...(cloud.value.legacyCount ? { legacyCount: true } : {}), ...(cloud.offline ? { partialOffline: true } : {}) } as T;
      } else {
        if (c.after && (!validNoticeId(c.after.key) || !ordinal(c.after.lastActivityAt))) throw new Error('INVALID_INPUT');
        const cloud = await this.cloudResult<NotificationPage>(uid, epoch, c, { items: [], next: null });
        this.check(uid, epoch);
        const current = (await this.localProjection()).entries;
        this.check(uid, epoch);
        this.ensureNoticeSources(scope, current);
        const local = this.localNotices.page(scope, c.after, INBOX_PAGE_SIZE + 1, Date.now())
          .filter(row => !cloud.value.next || byPosition(noticePosition(row), cloud.value.next) <= 0);
        const merged = [...local, ...cloud.value.items].sort((a, b) => byPosition(noticePosition(a), noticePosition(b)));
        const items = merged.slice(0, INBOX_PAGE_SIZE);
        const localIds = new Set(local.map(row => row.id));
        return { items, next: merged.length > INBOX_PAGE_SIZE ? noticePosition(items.at(-1)!) : cloud.value.next,
          localIds: items.filter(row => localIds.has(row.id)).map(row => row.id),
          ...(cloud.offline ? { partialOffline: true } : {}) } as T;
      }
    }
    if (c.action === 'markAllReadSnapshot' || c.action === 'readBatchStatus')
      return (await this.snapshotBatch(uid, epoch, c)) as T;
    if (c.action === 'list') return (await this.list(uid, epoch, c)) as T;
    if (c.action === 'notificationReceiptPage') {
      if (!uid) throw new Error('SIGN_IN_REQUIRED');
      if (!c.legacyAfter) {
        try { return await this.post<T>(uid, epoch, c); }
        catch (error) { if (!strictInboxSchemaError(error)) throw error; }
      }
      // A queued open can outlive a server rollback. Resume the older timeline
      // one authorized page at a time. Only this session's IDs leave the host.
      const page = await this.post<NotificationPage>(uid, epoch,
        { action: 'notices', after: c.legacyAfter ?? c.through });
      return { ids: page.items.filter(item => item.key === c.key && item.generation === c.generation &&
        item.seenAt === null && (item.lastActivityAt < c.through.lastActivityAt ||
          (item.lastActivityAt === c.through.lastActivityAt && item.id >= c.through.key))).map(item => item.id),
        next: null, ...(page.next ? { legacyNext: page.next } : {}) } as T;
    }
    if (c.action === 'inboxItems') {
      if (!Array.isArray(c.keys) || c.keys.length < 1 || c.keys.length > INBOX_PAGE_SIZE ||
          c.keys.some(key => typeof key !== 'string' || !/^(assistant|service|team):[A-Za-z0-9_-]{1,128}:[A-Za-z0-9_-]{1,128}$/u.test(key)))
        throw new Error('INVALID_INPUT');
      const cloud = await this.cloudResult(uid, epoch, c, { items: [] as InboxItem[] });
      const projection = c.keys.some(key => key.startsWith('assistant:')) ? await this.localProjection() : undefined;
      this.check(uid, epoch);
      const items = new Map<string, InboxItem>();
      for (const item of cloud.value.items) {
        const entry = projection?.entries.get(item.key);
        if (!entry) items.set(item.key, item);
        else if (projection?.mirrored.get(item.key) === item.ref.generation) {
          const merged = this.store.rememberMirror(scope, item);
          if (merged) items.set(item.key, { ...merged, title: entry.item.title });
        }
      }
      for (const key of c.keys) {
        const local = projection?.local.get(key);
        if (local) items.set(key, local);
      }
      return { items: [...items.values()], partialOffline: cloud.offline } as T;
    }
    if (c.action === 'markAllRead') {
      if (!Array.isArray(c.entries) || !c.entries.length || c.entries.length > 50) throw new Error('INVALID_INPUT');
      const commands = c.entries.map((e) => ({ ...e, action: 'markRead' as const }));
      commands.forEach(validateTarget);
      const projection = await this.localProjection();
      this.check(uid, epoch);
      const local = commands.filter((cmd) => projection.local.has(cmd.key)),
        remote = c.entries.filter((e) => !projection.local.has(e.key));
      const results: { key: string; ok: boolean; code?: string }[] = [];
      if (remote.length && uid)
        results.push(
          ...(await this.post<{ results: typeof results }>(uid, epoch, { action: 'markAllRead', entries: remote }))
            .results,
        );
      const entries = await this.catalog();
      this.check(uid, epoch);
      for (const cmd of local) {
        try {
          const entry = entries.get(cmd.key);
          if (!entry) throw new Error('SOURCE_ACCESS_REQUIRED');
          this.updateLocalRow(projection, this.store.mutate(JSON.stringify(uid), entry, cmd));
          results.push({ key: cmd.key, ok: true });
        } catch (e) {
          if (
            !(e instanceof Error) ||
            !['SOURCE_ACCESS_REQUIRED', 'STALE_MEMBERSHIP', 'INVALID_READ_CURSOR'].includes(e.message)
          )
            throw e;
          results.push({ key: cmd.key, ok: false, code: e.message });
        }
      }
      if (local.length) this.changed(false);
      if (!uid) for (const e of remote) results.push({ key: e.key, ok: false, code: 'SOURCE_ACCESS_REQUIRED' });
      return { results } as T;
    }
    if (c.action === 'markRead' || c.action === 'markUnread' || c.action === 'preferences') validateTarget(c);
    if ('key' in c && c.key?.startsWith('assistant:')) {
      const key = c.key;
      const projection = await this.localProjection();
      this.check(uid, epoch);
      const item = projection.local.get(key);
      if (item) {
        if ('generation' in c && c.generation !== undefined && c.generation !== item.ref.generation)
          throw new Error('STALE_MEMBERSHIP');
        if (c.action === 'get') return { item } as T;
        if (c.action === 'presence') return { ok: true } as T;
        if (c.action === 'peerReceipt') return { readThrough: null } as T;
        if (c.action === 'markRead' || c.action === 'markUnread' || c.action === 'preferences') {
          const entry = (await this.catalog()).get(key);
          this.check(uid, epoch);
          if (!entry) throw new Error('INBOX_ITEM_MISSING');
          const changed = this.store.mutate(JSON.stringify(uid), entry, c);
          this.updateLocalRow(projection, changed);
          this.changed(false);
          return { item: changed } as T;
        }
      }
    }
    if (!uid) {
      if (c.action === 'accountPreferences' && c.dmReceipts === undefined) return { dmReceipts: false, dmReceiptsRevision: 0 } as T;
      throw new Error('SIGN_IN_REQUIRED');
    }
    let result: T;
    try {
      result = await this.post<T>(uid, epoch, c);
    } catch (error) {
      if (c.action !== 'get' || !transient(error)) throw error;
      const entry = (await this.catalog()).get(c.key);
      this.check(uid, epoch);
      const generation = entry && (await this.localProjection()).mirrored.get(c.key);
      this.check(uid, epoch);
      if (!entry || !generation) throw error;
      if (c.generation !== undefined && c.generation !== generation) throw new Error('STALE_MEMBERSHIP');
      return { item: this.store.row(JSON.stringify(uid), entry, undefined, generation) } as T;
    }
    if (
      'key' in c &&
      typeof c.key === 'string' &&
      c.key.startsWith('assistant:') &&
      result &&
      typeof result === 'object' &&
      'item' in result
    ) {
      const projection = await this.localProjection();
      this.check(uid, epoch);
      const generation = projection.mirrored.get(c.key);
      if (generation !== undefined) {
        const item = result.item as InboxItem;
        if (item.key !== c.key || item.ref.generation !== generation) throw new Error('STALE_MEMBERSHIP');
        const merged = this.store.rememberMirror(JSON.stringify(uid), item);
        if (!merged) throw new Error('STALE_MEMBERSHIP');
        if (c.action === 'markRead' && c.observedFailureRevision === item.failureRevision &&
            c.observedFailureRevision && c.through >= Math.max(item.sourceCursor, item.readThrough)) {
          const entry = (await this.catalog()).get(c.key);
          this.check(uid, epoch);
          if (entry && c.through >= entry.item.sourceCursor)
            this.store.observeFailure(JSON.stringify(uid), entry, c.observedFailureRevision);
        }
        return { ...result, item: merged };
      }
      const local = projection.local.get(c.key);
      if (local) {
        if (c.action === 'get' && (c.generation === undefined || c.generation === local.ref.generation))
          return { item: local } as T;
        throw new Error('STALE_MEMBERSHIP');
      }
    }
    return result;
  }
  private async list(uid: string | null, epoch: number, c: Extract<InboxCommand, { action: 'list' }>) {
    if (c.after && (!ordinal(c.after.lastActivityAt) || typeof c.after.key !== 'string' || c.after.key.length > 300))
      throw new Error('INVALID_INPUT');
    if (c.searchPrefix !== undefined && (typeof c.searchPrefix !== 'string' || c.searchPrefix.length > 120))
      throw new Error('INVALID_INPUT');
    const prefix = normalizeTitle(c.searchPrefix ?? ''),
      compare = prefix ? byTitle : byPosition;
    let partialOffline = false;
    const cloudPage: InboxPage | Promise<InboxPage> = uid
      ? this.post<InboxPage>(uid, epoch, c).catch((error) => {
          if (!transient(error)) throw error;
          partialOffline = true;
          return { items: [], next: null };
        })
      : { items: [], next: null };
    const [, cloud] = await Promise.all([this.localProjection(), cloudPage]);
    const projection = await this.localProjection();
    const { entries } = projection;
    this.check(uid, epoch);
    const rows = new Map<string, InboxItem>();
    const matches = (row: InboxItem) => matchesArchiveView(row.archived, c) &&
      (!prefix || titleOf(row).startsWith(prefix)) &&
      matchesInboxCategory(row, c.category) &&
      (c.filter !== 'unread' || isUnread(row)) &&
      (c.filter !== 'attention' || needsAttention(row));
    for (const item of cloud.items) {
      const entry = entries.get(item.key);
      if (entry) {
        if (projection.mirrored.get(item.key) !== item.ref.generation) continue;
        const merged = this.store.rememberMirror(JSON.stringify(uid), item);
        if (merged && matches(merged)) rows.set(item.key, prefix ? merged : { ...merged, title: entry.item.title });
      } else rows.set(item.key, item);
    }
    const localRows = partialOffline ? new Map(projection.local) : projection.local;
    if (partialOffline) {
      const scope = JSON.stringify(uid),
        personal = this.store.personalRows(scope);
      for (const [key, generation] of projection.mirrored) {
        const entry = entries.get(key);
        if (!entry) continue;
        localRows.set(key, this.store.row(scope, entry, personal, generation));
      }
    }
    for (const row of localRows.values()) {
      if (!matches(row)) continue;
      if (c.after && compare(row, c.after) <= 0) continue;
      // A cloud page can be sparse after membership validation. Never jump over its scanned boundary.
      if (cloud.next && compare(row, cloud.next) > 0) continue;
      rows.set(row.key, row);
    }
    const sorted = [...rows.values()].sort(compare),
      items = sorted.slice(0, INBOX_PAGE_SIZE),
      last = items.at(-1);
    const next =
      sorted.length > INBOX_PAGE_SIZE && last
        ? {
            lastActivityAt: last.lastActivityAt,
            key: last.key,
            ...(prefix ? { titleSort: titleOf(last) } : { pinOrder: last.pinOrder }),
          }
        : (cloud.next ?? null);
    return { items, next, signals: cloud.signals, ...(partialOffline ? { partialOffline: true } : {}) };
  }
  close() {
    this.closed = true;
    this.epoch++;
    this.alertVersion++;
    clearTimeout(this.localAlertTimer);
    this.presenceRevision++;
    clearTimeout(this.presenceTimer);
    clearTimeout(this.reconnect);
    clearTimeout(this.invalidation);
    clearTimeout(this.publishUpdate);
    this.stopAccount();
    this.stopWatch?.();
    this.publisher.close();
    this.notices.reset();
    this.ledger.close();
    this.localNotices.close();
    this.activations.clear();
    this.presentations.reset();
    this.store.close();
    this.events.removeAllListeners();
    this.focusedKeys.clear();
  }
}
