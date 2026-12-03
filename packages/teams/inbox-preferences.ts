import { inboxKey, type InboxItem, type InboxRequest, type NotificationMode } from '../inbox/contracts.js';
import type { MessageScope } from './messages.js';

export async function channelNotification(request: InboxRequest, scope: MessageScope, conversationId: string, mode?: NotificationMode): Promise<NotificationMode> {
  const key = inboxKey({ kind: 'team', sourceId: scope.teamId, conversationId }), { generation } = scope;
  let item: InboxItem | undefined;
  try { ({ item } = await request<{ item: InboxItem }>({ action: 'get', key, generation })); }
  catch (e) { if (!(e instanceof Error) || e.message !== 'INBOX_ITEM_MISSING') throw e; }
  if (mode === undefined) return item?.notificationMode ?? 'mentions';
  const result = await request<{ item: InboxItem }>({ action: 'preferences', key, generation,
    operationId: crypto.randomUUID(), expectedPreferencesRevision: item?.preferencesRevision ?? 0, patch: { notificationMode: mode } });
  return result.item.notificationMode;
}
