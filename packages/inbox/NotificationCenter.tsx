import { createContext, useContext, useEffect, useState, useSyncExternalStore } from 'react';
import type { InboxNotice } from './contracts.js';
import { emptyNotifications, groupNotices, type NotificationsController } from './notifications.js';

export const NotificationsContext = createContext<NotificationsController | undefined>(undefined);
const noop = () => () => {};
const empty = () => emptyNotifications;
export function useNotificationSnapshot(controller?: NotificationsController) {
  const current = useContext(NotificationsContext);
  const model = controller ?? current;
  return useSyncExternalStore(model?.subscribe ?? noop, model?.getSnapshot ?? empty, empty);
}

export function NotificationCenter({ controller, locale, onOpen }: {
  controller: NotificationsController;
  locale: string;
  onOpen: (item: InboxNotice) => void | Promise<void>;
}) {
  const snapshot = useNotificationSnapshot(controller);
  const [error, setError] = useState(false);
  const [opening, setOpening] = useState<string>();
  const cn = locale.startsWith('zh');
  useEffect(() => {
    controller.setActive(true);
    return () => controller.setActive(false);
  }, [controller]);
  const kinds: Record<string, string> = cn
    ? { invite: '团队邀请', mention: '@你', reply: '回复了你', dm: '私聊', message: '频道消息', approval: '待审批', input: '待回复', completion: '任务完成', failure: '任务失败' }
    : { invite: 'Team invitation', mention: 'Mentioned you', reply: 'Replied to you', dm: 'Direct message', message: 'Channel message', approval: 'Approval needed', input: 'Input needed', completion: 'Task completed', failure: 'Task failed' };
  const results: Record<string, string> = cn
    ? { accepted: '已接受', approved: '已批准', declined: '已拒绝', processed: '已处理', unavailable: '已失效' }
    : { accepted: 'Accepted', approved: 'Approved', declined: 'Declined', processed: 'Resolved', unavailable: 'Unavailable' };
  const open = async (id: string) => {
    setError(false);
    setOpening(id);
    try { await onOpen(await controller.open(id)); }
    catch { setError(true); }
    finally { setOpening(undefined); }
  };
  const date = new Intl.DateTimeFormat(cn ? 'zh-CN' : locale === 'en' ? 'en' : undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const row = (notice: InboxNotice) => (
    <li key={notice.id}>
      <button type="button" className="lx-notification-row" disabled={opening === notice.id} onClick={() => { void open(notice.id); }}>
        <span className="lx-notification-text">
          <strong>{notice.title}</strong>
          <span>{[notice.sourceLabel, kinds[notice.kind], results[notice.result ?? '']].filter(Boolean).join(' · ')}</span>
        </span>
        <time dateTime={new Date(notice.lastActivityAt).toISOString()}>{date.format(notice.lastActivityAt)}</time>
        {notice.seenAt === null ? <span className="lx-notification-dot" role="img" aria-label={cn ? '未看' : 'Unseen'} /> : null}
      </button>
    </li>
  );
  const groups = groupNotices(snapshot.items);
  return (
    <section className="lx-notification-center" aria-label={cn ? '通知' : 'Notifications'}>
      <h1>{cn ? '通知' : 'Notifications'}</h1>
      {error ? <p role="alert">{cn ? '无法打开这条通知' : 'Could not open this notification'}</p> : null}
      {snapshot.offline ? <p role="status">{cn ? '离线' : 'Offline'}</p> : null}
      {!groups.length && !snapshot.offline && !snapshot.busy ? <p>{cn ? '暂无通知' : 'No notifications'}</p> : null}
      <ul className="lx-notification-list">
        {groups.map(group => group.length === 1 ? row(group[0]!) : (
          <li key={group[0]!.id}>
            <details className="lx-notification-group">
              <summary><strong>{group[0]!.title}</strong> <span>{cn ? `${group.length} 条消息` : `${group.length} messages`}</span></summary>
              <ul className="lx-notification-list">{group.map(row)}</ul>
            </details>
          </li>
        ))}
      </ul>
      {snapshot.hasMore ? <button type="button" disabled={snapshot.busy} onClick={() => { void controller.more(); }}>
        {cn ? '加载更多' : 'Load more'}
      </button> : null}
    </section>
  );
}
