import type { InboxCommand, InboxCursor, InboxSignalSnapshot, NotificationBadgeSnapshot, NotificationPage } from '../../../../packages/inbox/contracts.js';
import type { SessionRef } from './settings.js';

export const CH_INBOX = 'lingxi:inbox';
export const CH_INBOX_CHANGED = 'lingxi:inbox:changed';
export const CH_INBOX_NOTIFICATION = 'lingxi:inbox:notification';
export type InboxSignal = { uid: string | null; type: 'dirty' | 'badge' | 'messageBadge' | 'error' | 'notifications' | 'connection'; count?: number; snapshot?: NotificationBadgeSnapshot; inboxSignals?: InboxSignalSnapshot; local?: boolean; online?: boolean; error?: string };
export interface InboxNotification {
  title: string;
  body: string;
  kind?: string;
  id?: string;
  ref?: SessionRef;
  key?: string;
  generation?: number;
  activate?: boolean;
  through?: number;
  messageId?: string;
  taskId?: string;
}
export interface AssistantActivityPage {
  items: { cursor: number; resultUuids: string[]; kind: string; at: number }[];
  cursor: number;
  baselineCursor: number;
  hasMore: boolean;
}
export interface AssistantActivityPreview {
  available: boolean;
  messages: import('@lingxi/bridge-client').MessageDto[];
}
export interface DesktopInboxApi {
  activityPreview(key: string, through: number): Promise<AssistantActivityPreview>;
  activityPage(key: string, after: number): Promise<AssistantActivityPage>;
  request<T>(uid: string | null, command: InboxCommand): Promise<T>;
  watch(
    uid: string | null,
    dirty: (signals?: InboxSignalSnapshot) => void,
    badge: (count: number) => void,
    error: (error: Error) => void,
    messageBadge?: (count: number | undefined) => void,
    localDirty?: () => void,
    connection?: (online: boolean) => void,
  ): () => void;
  setVisible(sessionId: string | null, key?: string | null, generation?: number): Promise<void>;
  onNotification(fn: (notice: InboxNotification) => void): () => void;
  localNotificationPage(uid: string | null, after?: InboxCursor): Promise<NotificationPage>;
  watchNotifications(uid: string | null, change: (snapshot?: NotificationBadgeSnapshot) => void, error?: (error: Error) => void): () => void;
  localRef(key: string): Promise<SessionRef | null>;
  conversationSummarySync(uid: string, key: string): Promise<boolean>;
  setConversationSummarySync(uid: string, key: string, enabled: boolean): Promise<void>;
  summarySync(uid: string): Promise<boolean>;
  setSummarySync(uid: string, enabled: boolean): Promise<void>;
}
