export const INBOX_PAGE_SIZE = 50;
export const INBOX_SCHEMA_VERSION = 1;
export type InboxKind = 'assistant' | 'team' | 'service';
export type InboxCategory = InboxKind | 'friend';
export type InboxQueryCategory = InboxCategory | 'messages';

export function matchesInboxCategory(row: Pick<InboxItem, 'category' | 'ref' | 'conversationKind'>, query?: InboxQueryCategory): boolean {
  if (query === 'messages') return row.category === 'friend' && row.ref.kind === 'team' && row.ref.conversationId === 'friend_chat'
    && (row.conversationKind === undefined || row.conversationKind === 'dm');
  return !query || row.category === query;
}
export type NotificationMode = 'all' | 'mentions' | 'none';
export interface InboxRef {
  kind: InboxKind;
  sourceId: string;
  conversationId: string;
  generation: number;
}
export interface InboxPreferences {
  pinOrder: number | null;
  notificationMode: NotificationMode;
  archived: boolean;
}
export interface InboxItem extends InboxPreferences {
  notificationModeBeforeMute?: Exclude<NotificationMode, 'none'>;
  schemaVersion: 1;
  key: string;
  ref: InboxRef;
  category: InboxCategory;
  peerUid?: string;
  /** A team row's conversation kind; absent on rows folded before it existed. */
  conversationKind?: 'dm' | 'group' | 'channel' | 'bot_dm';
  sourceLabel?: string;
  remoteHostId?: string;
  title: string;
  preview: string;
  /** Present when the latest message was recalled. Older projections can have an empty preview without a reason. */
  previewRecalled?: boolean;
  lastActivityAt: number;
  sourceCursor: number;
  sourceRevision: number;
  readThrough: number;
  unreadCount: number;
  mentionCount: number;
  pendingActionCount: number;
  pendingActionAt?: number;
  pendingActionRevision?: number;
  failureRevision?: number;
  failureAt?: number;
  attentionKind?: string;
  state: string;
  manualUnread: boolean;
  manualUnreadRevision: number;
  stateRevision: number;
  preferencesRevision?: number;
  offline: boolean;
}
export interface InboxCursor {
  titleSort?: string;
  pinOrder?: number | null;
  lastActivityAt: number;
  key: string;
}
export interface InboxNoticeTarget {
  through: number;
  kind?: string;
  noticeId?: string;
  messageId?: string;
  taskId?: string;
  key?: string;
  generation?: number;
}
export type InboxRoute = Pick<InboxItem, 'key' | 'ref' | 'category' | 'remoteHostId' | 'peerUid'>;
export interface InboxNotice extends InboxNoticeTarget {
  id: string;
  key: string;
  generation: number;
  kind: string;
  title: string;
  sourceLabel: string;
  seenAt: number | null;
  offerId?: string;
  result?: 'pending' | 'accepted' | 'approved' | 'declined' | 'processed' | 'unavailable';
  lastActivityAt: number;
  deliverAfter?: number;
  deliverable?: boolean;
  route?: InboxRoute;
}
export interface NotificationItems {
  items: InboxNotice[];
  partialOffline?: boolean;
  localIds?: string[];
}
export interface NotificationPage extends NotificationItems {
  next?: InboxCursor | null;
}
export interface LocalNotificationSession {
  unread: boolean;
  pending: string[];
  latestUnread?: InboxCursor & { generation?: number };
}
export interface CloudNotificationSession {
  summaryUnread?: boolean;
  unseen: InboxCursor[];
  pending: string[];
}
export interface NotificationCount {
  /** The backend only supports per-notice counts and individual receipts. */
  legacyCount?: boolean;
  pagedSessionReceipts?: boolean;
  localSessions?: Record<string, LocalNotificationSession>;
  cloudSessions?: Record<string, CloudNotificationSession>;
  count: number;
  partialOffline?: boolean;
  localCount?: number;
}
export interface NotificationBadgeChange {
  id: string;
  state: 'changed' | 'seen' | 'removed';
  /** Present when this is a pure read receipt with no other field updates. */
  seenAt?: number;
}
export interface NotificationBadgeSnapshot extends NotificationCount {
  shards: Record<string, { revision: number; changes?: NotificationBadgeChange[] }>;
}
export interface NotificationReceiptPageRequest {
  action: 'notificationReceiptPage';
  key: string;
  generation: number;
  through: InboxCursor;
  after?: string;
  legacyAfter?: InboxCursor;
}
export interface NotificationReceiptPage { ids: string[]; next: string | null; legacyNext?: InboxCursor }
export interface NotificationSeenReceipt { id: string; seenAt: number }
export interface NotificationMutationResult { seen: NotificationSeenReceipt[] }
export type NotificationMutation =
  | { action: 'notificationSeen'; ids: string[] }
  | { action: 'notificationObserved'; key: string; generation: number; messageIds: string[] };
export type InboxSignalVersions = Record<string, number>;
export interface InboxRowChange { key: string; revision: number }
export type InboxSignalSnapshot = Record<string, {
  revision: number;
  historyFloor?: number;
  changes?: InboxRowChange[];
  assistantRevision?: number;
}>;
export interface InboxPage {
  /** Revisions read from the same server snapshot as this page. */
  signals?: InboxSignalVersions;
  versions?: Record<string, string>;
  unchanged?: string[];
  partialOffline?: boolean;
  items: InboxItem[];
  next?: InboxCursor | null;
}
export interface FrozenRead {
  preserveManualUnread?: true;
  observedPendingActionRevision?: number;
  observedFailureRevision?: number;
  operationId?: string;
  key: string;
  generation: number;
  through: number;
  manualUnreadRevision: number;
}
export interface InboxReadBatch {
  jobId: string;
  state: 'queued' | 'running' | 'complete' | 'expired';
  processed?: number;
  changed?: number;
}
export type InboxMutation =
  | ({ action: 'markRead' } & FrozenRead)
  | {
      action: 'markUnread';
      key: string;
      generation: number;
      operationId: string;
      expectedManualUnreadRevision?: number;
    }
  | {
      action: 'preferences';
      key: string;
      generation: number;
      operationId?: string;
      expectedPreferencesRevision?: number;
      patch: Partial<InboxPreferences>;
    }
  | { action: 'markAllRead'; entries: FrozenRead[] };
export type InboxFilter = 'all' | 'unread' | 'attention';
export type InboxCommand =
  | InboxMutation
  | NotificationMutation
  | { action: 'inboxItems'; keys: string[]; known?: Record<string, string> }
  | { action: 'notificationCount' }
  | NotificationReceiptPageRequest
  | { action: 'notificationItems'; ids: string[] }
  | { action: 'notificationCandidates'; after?: InboxCursor; deviceId: string }
  | {
      action: 'markAllReadSnapshot';
      operationId: string;
      requestedAt: number;
      category?: InboxQueryCategory;
      filter?: InboxFilter;
      archived?: boolean;
      searchPrefix?: string;
    }
  | { action: 'readBatchStatus'; jobId: string }
  | {
      action: 'list';
      includeSignals?: boolean;
      includeVersions?: boolean;
      searchPrefix?: string;
      after?: InboxCursor;
      filter?: InboxFilter;
      category?: InboxQueryCategory;
      archived?: boolean;
    }
  | {
      action: 'assistantRemove';
      conversationConsentRevision?: number;
      sourceId: string;
      sourceSecret: string;
      conversationId: string;
      generation: number;
      sourceRevision: number;
    }
  | {
      action: 'assistantSource';
      sourceId: string;
      sourceSecret: string;
      enabled: boolean;
      consentRevision?: number;
    }
  | {
      action: 'assistantPublish';
      conversationConsentRevision?: number;
      failureAt?: number;
      failureRevision?: number;
      sourceId: string;
      sourceSecret: string;
      conversationId: string;
      generation: number;
      baseline: number;
      sourceRevision: number;
      sourceCursor: number;
      lastActivityAt: number;
      state:
        | 'idle'
        | 'running'
        | 'completed'
        | 'failed'
        | 'waiting_for_input'
        | 'waiting_for_approval'
        | 'offline';
      pendingActionCount: number;
      pendingActionAt?: number;
      pendingActionRevision?: number;
      title?: string;
      sourceLabel?: string;
      remoteHostId?: string;
      previewKind: 'reply' | 'taskResult' | 'failure' | null;
    }
  | { action: 'accountPreferences'; dmReceipts?: boolean; expectedDMReceiptsRevision?: number; operationId?: string }
  | { action: 'peerReceipt'; key: string; generation: number }
  | { action: 'presence'; deviceId: string; key: string | null; generation?: number; foreground: boolean }
  | { action: 'get'; key: string; generation?: number }
  | { action: 'notice'; id: string; includeRoute?: true; deviceId?: string }
  | { action: 'notices'; after?: InboxCursor; deviceId?: string };
export interface InboxAccountPreferences { dmReceipts: boolean; dmReceiptsRevision: number }
export type InboxRequest = <T>(command: InboxCommand, options?: { signal?: AbortSignal }) => Promise<T>;
export function inboxKey(ref: Pick<InboxRef, 'kind' | 'sourceId' | 'conversationId'>): string {
  if (
    !['team', 'assistant', 'service'].includes(ref.kind) ||
    ![ref.sourceId, ref.conversationId].every((id) => /^[A-Za-z0-9_-]{1,128}$/u.test(id))
  )
    throw new Error('INVALID_INBOX_REF');
  return [ref.kind, ref.sourceId, ref.conversationId].join(':');
}
export function freezeRead(item: InboxItem, through = item.sourceCursor): FrozenRead {
  return {
    operationId: crypto.randomUUID(),
    key: item.key,
    generation: item.ref.generation,
    through,
    ...(item.failureRevision === undefined ? {} : { observedFailureRevision: item.failureRevision }),
    ...(item.pendingActionRevision === undefined
      ? {}
      : { observedPendingActionRevision: item.pendingActionRevision }),
    manualUnreadRevision: item.manualUnreadRevision,
  };
}
export const isUnread = (item: InboxItem) => item.manualUnread || item.unreadCount > 0;
export const needsAttention = (item: InboxItem) =>
  item.pendingActionCount > 0 || item.mentionCount > 0 || !!item.attentionKind;
export function orderItems(a: InboxItem, b: InboxItem) {
  return (
    (a.pinOrder ?? Infinity) - (b.pinOrder ?? Infinity) ||
    b.lastActivityAt - a.lastActivityAt ||
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  );
}
