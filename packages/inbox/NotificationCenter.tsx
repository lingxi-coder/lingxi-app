import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { intlTag, tk, useTeamsText, type TeamsText } from '../teams/i18n.js';
import { useIsoLayoutEffect } from '../teams/ui.js';
import type { InboxNotice, LocalNotificationSession } from './contracts.js';
import { NotificationsContext } from './notification-context.js';
import { emptyNotifications, groupNotices, type NotificationsController, type OpenedNotification } from './notifications.js';

const noop = () => () => {};
const empty = () => emptyNotifications;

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

function NotificationGroup({ items, locale, row }: {
  items: InboxNotice[];
  locale: string;
  row: (notice: InboxNotice) => ReactNode;
}) {
  const t = useTeamsText(locale);
  const [expanded, setExpanded] = useState(false);
  const first = items[0]!;
  if (items.length === 1) return row(first);
  return (
    <li>
      <details className="lx-notification-group" open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
        <summary><strong>{first.title}</strong> <span>{t('notifications_messages_fmt', items.length)}</span></summary>
        {expanded ? <ul className="lx-notification-list">{items.map(row)}</ul> : null}
      </details>
    </li>
  );
}

const kinds: Record<string, ReturnType<typeof tk>> = {
  invite: tk('notifications_invite'), mention: tk('notifications_mention'),
  reply: tk('notifications_reply'), dm: tk('teams_label_direct'), message: tk('notifications_message'),
  approval: tk('teams_task_waiting_approval'), input: tk('teams_task_waiting'),
  completion: tk('inbox_preview_task_completed'), failure: tk('inbox_preview_task_failed'),
};
const results: Record<string, ReturnType<typeof tk>> = {
  accepted: tk('notifications_accepted'), approved: tk('teams_approval_reply_approved'),
  declined: tk('teams_approval_reply_declined'), processed: tk('notifications_processed'),
  unavailable: tk('notifications_unavailable'),
};

const readSession: LocalNotificationSession = { unread: false, pending: [] };

function noticeLabel(notice: InboxNotice, t: TeamsText) {
  return [notice.sourceLabel, kinds[notice.kind] ? t(kinds[notice.kind]!) : '',
    notice.result && results[notice.result] ? t(results[notice.result]!) : ''].filter(Boolean).join(' · ');
}

const NotificationRow = memo(function NotificationRow({ notice, session, date, t, opening, open }: {
  notice: InboxNotice;
  session?: LocalNotificationSession;
  date: Intl.DateTimeFormat;
  t: TeamsText;
  opening: boolean;
  open: (id: string) => Promise<void>;
}) {
  const otherUnread = session?.unread && notice.seenAt !== null && notice.seenAt > 0;
  const dotLabel = otherUnread ? t('tw_notification_other_unseen') : t('notifications_unseen');
  return (
    <li>
      <button type="button" className="lx-notification-row" disabled={opening} onClick={() => { void open(notice.id); }}>
        <span className="lx-notification-text">
          <strong>{notice.title}</strong>
          <span>{[noticeLabel(notice, t), ...(session?.pending ?? []).flatMap(kind =>
            kind !== notice.kind && kinds[kind] ? [t(kinds[kind]!)] : [],
          )].filter(Boolean).join(' · ')}</span>
          {otherUnread ? <span aria-hidden="true">{dotLabel}</span> : null}
        </span>
        <time dateTime={new Date(notice.lastActivityAt).toISOString()}>{date.format(notice.lastActivityAt)}</time>
        {(session?.unread ?? notice.seenAt === null) ? <span className="lx-notification-dot" role="img" aria-label={dotLabel} title={dotLabel} /> : null}
      </button>
    </li>
  );
});

export function NotificationCenter({ controller, locale, onOpen, includeRoute, focusId, showCachedPreview, emptyIcon }: {
  controller: NotificationsController;
  locale: string;
  onOpen: (item: InboxNotice, replace?: boolean) => void | Promise<void>;
  includeRoute?: boolean;
  focusId?: string;
  showCachedPreview?: boolean;
  emptyIcon?: ReactNode;
}) {
  const t = useTeamsText(locale);
  const snapshot = useNotificationSnapshot(controller);
  const [error, setError] = useState(false);
  const [opening, setOpening] = useState<string>();
  const [cached, setCached] = useState<{ item: OpenedNotification; replace: boolean }>();
  const intent = useRef(0);
  useEffect(() => {
    controller.setActive(true);
    return () => controller.setActive(false);
  }, [controller]);
  useIsoLayoutEffect(() => {
    setError(false);
    setOpening(undefined);
    setCached(undefined);
    return () => { intent.current++; };
  }, [controller, focusId]);
  const open = useCallback(async (id: string, replace = false) => {
    const current = ++intent.current;
    const href = showCachedPreview ? globalThis.location?.href : undefined;
    const stillCurrent = () => current === intent.current &&
      (href === undefined || globalThis.location?.href === href);
    setError(false);
    setOpening(id);
    setCached(previous => previous?.item.id === id ? previous : undefined);
    try {
      const item = await controller.open(id, includeRoute, stillCurrent);
      if (!stillCurrent()) return;
      if (showCachedPreview && item.cached) setCached({ item, replace });
      else {
        setCached(undefined);
        await onOpen(item, replace);
      }
    } catch {
      if (stillCurrent()) setError(true);
    } finally {
      if (stillCurrent()) setOpening(undefined);
    }
  }, [controller, includeRoute, onOpen, showCachedPreview]);
  useEffect(() => {
    if (focusId) void open(focusId, true);
  }, [focusId, open]);
  const date = useMemo(
    () => new Intl.DateTimeFormat(intlTag(locale), { dateStyle: 'medium', timeStyle: 'short' }),
    [locale],
  );
  const row = (notice: InboxNotice, session?: LocalNotificationSession) => (
    <NotificationRow key={session ? notice.key : notice.id} notice={notice} session={session}
      date={date} t={t} opening={opening === notice.id} open={open} />
  );
  const [groupState, setGroups] = useState(() => reconcileGroups(controller, snapshot.items));
  if (groupState.controller !== controller || groupState.items !== snapshot.items) {
    setGroups(reconcileGroups(controller, snapshot.items, groupState));
  }
  const sessions = snapshot.sessions;
  const { groups } = groupState;
  const seenSessions = new Set<string>();
  const cachedItem = cached && snapshot.items.find(notice => notice.id === cached.item.id &&
    notice.key === cached.item.key && notice.generation === cached.item.generation);
  return (
    <section className="lx-notification-center" aria-label={t('settings_notifications')}>
      <h1>{t('settings_notifications')}</h1>
      {error ? <p className="lx-notification-feedback" role="alert">{t('tw_notification_open_failed')}</p> : null}
      {cachedItem ? <article aria-label={t('inbox_notice')}>
        <h2>{cachedItem.title}</h2><p>{noticeLabel(cachedItem, t)}</p>
        <p role="status">{t('tw_notification_cached')}</p>
        <button type="button" disabled={!!opening} onClick={() => void open(cachedItem.id, cached.replace)}>{t('common_retry')}</button>
        <button type="button" onClick={() => { intent.current++; setCached(undefined); setOpening(undefined); }}>{t('common_close')}</button>
      </article> : <>
        {snapshot.loadError ? <p className="lx-notification-feedback" role="alert">{t('tw_notifications_load_failed')}</p> : null}
        {snapshot.offline ? <p className="lx-notification-feedback" role="status">{t('remote_offline')}</p> : null}
        {!snapshot.loaded && !snapshot.loadError && !snapshot.offline ? <p className="lx-notification-feedback" role="status">{t('teams_loading')}</p> : null}
        {!groups.length && snapshot.loaded && !snapshot.busy && !snapshot.loadError && !snapshot.offline ? (
          <p className="lx-notification-empty">
            {emptyIcon ? <span className="lx-notification-empty-icon" aria-hidden="true">{emptyIcon}</span> : null}
            {t('notifications_empty')}
          </p>
        ) : null}
        {groups.length ? <ul className="lx-notification-list">
          {groups.map(group => {
            const notice = group.items[0]!;
            if (!sessions || notice.offerId) return <NotificationGroup key={group.key} items={group.items} locale={locale} row={notice => row(notice)} />;
            if (seenSessions.has(notice.key)) return null;
            seenSessions.add(notice.key);
            return row(notice, sessions[notice.key] ?? (snapshot.sessionSummaryPending ? undefined : readSession));
          })}
        </ul> : null}
        {snapshot.hasMore ? <button className="lx-notification-more" type="button" disabled={snapshot.busy} onClick={() => { void controller.more(); }}>
          {t('tw_dsw_activity_more')}
        </button> : null}
      </>}
    </section>
  );
}
