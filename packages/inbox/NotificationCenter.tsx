import { useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { InboxNotice } from './contracts.js';
import { NotificationsContext } from './notification-context.js';
import { emptyNotifications, groupNotices, type NotificationsController } from './notifications.js';

const noop = () => () => {};
const empty = () => emptyNotifications;
const zero = () => 0;
export function useNotificationCount(controller?: NotificationsController) {
  const current = useContext(NotificationsContext);
  const model = controller ?? current;
  return useSyncExternalStore(model?.subscribe ?? noop, model?.getCount ?? zero, zero);
}

export function useNotificationSnapshot(controller?: NotificationsController) {
  const current = useContext(NotificationsContext);
  const model = controller ?? current;
  return useSyncExternalStore(model?.subscribe ?? noop, model?.getSnapshot ?? empty, empty);
}

type NoticeGroup = { key: number; items: InboxNotice[] };
type GroupState = {
  controller: NotificationsController;
  items: readonly InboxNotice[];
  groups: NoticeGroup[];
  nextKey: number;
};
function reconcileGroups(controller: NotificationsController, items: readonly InboxNotice[], previous?: GroupState): GroupState {
  const oldKeys = new Map<string, number>();
  if (previous?.controller === controller) {
    for (const group of previous.groups)
      for (const notice of group.items) oldKeys.set(notice.id, group.key);
  }
  let nextKey = previous?.nextKey ?? 0;
  const used = new Set<number>();
  const groups = groupNotices(items).map((items) => {
    const overlaps = new Map<number, number>();
    let key: number | undefined;
    let most = 0;
    for (const notice of items) {
      const candidate = oldKeys.get(notice.id);
      if (candidate === undefined || used.has(candidate)) continue;
      const count = (overlaps.get(candidate) ?? 0) + 1;
      overlaps.set(candidate, count);
      if (count > most) {
        key = candidate;
        most = count;
      }
    }
    key ??= nextKey++;
    used.add(key);
    return { key, items };
  });
  return { controller, items, groups, nextKey };
}

function NotificationGroup({ items, chinese, row }: {
  items: InboxNotice[];
  chinese: boolean;
  row: (notice: InboxNotice) => ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const first = items[0]!;
  if (items.length === 1) return row(first);
  return (
    <li>
      <details className="lx-notification-group" open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
        <summary><strong>{first.title}</strong> <span>{chinese ? `${items.length} 条消息` : `${items.length} messages`}</span></summary>
        {expanded ? <ul className="lx-notification-list">{items.map(row)}</ul> : null}
      </details>
    </li>
  );
}

export function NotificationCenter({ controller, locale, onOpen, includeRoute }: {
  controller: NotificationsController;
  locale: string;
  onOpen: (item: InboxNotice) => void | Promise<void>;
  includeRoute?: boolean;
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
    try { await onOpen(await controller.open(id, includeRoute)); }
    catch { setError(true); }
    finally { setOpening(undefined); }
  };
  const date = useMemo(
    () => new Intl.DateTimeFormat(cn ? 'zh-CN' : locale === 'en' ? 'en' : undefined, { dateStyle: 'medium', timeStyle: 'short' }),
    [cn, locale],
  );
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
  const [groupState, setGroups] = useState(() => reconcileGroups(controller, snapshot.items));
  if (groupState.controller !== controller || groupState.items !== snapshot.items) {
    setGroups(reconcileGroups(controller, snapshot.items, groupState));
  }
  const { groups } = groupState;
  return (
    <section className="lx-notification-center" aria-label={cn ? '通知' : 'Notifications'}>
      <h1>{cn ? '通知' : 'Notifications'}</h1>
      {error ? <p role="alert">{cn ? '无法打开这条通知' : 'Could not open this notification'}</p> : null}
      {snapshot.offline ? <p role="status">{cn ? '离线' : 'Offline'}</p> : null}
      {!groups.length && !snapshot.offline && !snapshot.busy ? <p>{cn ? '暂无通知' : 'No notifications'}</p> : null}
      <ul className="lx-notification-list">
        {groups.map(group => <NotificationGroup key={group.key} items={group.items} chinese={cn} row={row} />)}
      </ul>
      {snapshot.hasMore ? <button type="button" disabled={snapshot.busy} onClick={() => { void controller.more(); }}>
        {cn ? '加载更多' : 'Load more'}
      </button> : null}
    </section>
  );
}
