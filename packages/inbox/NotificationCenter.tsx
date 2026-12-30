import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { intlTag, tk, useTeamsText, type TeamsText } from '../teams/i18n.js';
import { formatListTime } from '../teams/stream.js';
import { Icon, useIsoLayoutEffect, type IconName } from '../teams/ui.js';
import type { InboxNotice, LocalNotificationSession } from './contracts.js';
import { NotificationsContext } from './notification-context.js';
import { emptyNotifications, groupNotices, type NotificationsController, type OpenedNotification } from './notifications.js';
import './notifications.css';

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

// Keep memoized rows in sync across midnight, with a single timer for the whole list.
function useNoticeDates(locale: string) {
  const [today, setToday] = useState(() => new Date().setHours(0, 0, 0, 0));
  useEffect(() => {
    const tomorrow = new Date(today).setHours(24, 0, 0, 0);
    const timer = setTimeout(() => setToday(new Date().setHours(0, 0, 0, 0)), tomorrow - Date.now());
    return () => clearTimeout(timer);
  }, [today]);
  return useMemo(() => {
    const tag = intlTag(locale);
    const full = new Intl.DateTimeFormat(tag, { dateStyle: 'medium', timeStyle: 'short' });
    return { tag, full, today };
  }, [locale, today]);
}

function NotificationGroup({ items, t, date, row }: {
  items: InboxNotice[];
  t: TeamsText;
  date: ReturnType<typeof useNoticeDates>;
  row: (notice: InboxNotice) => ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const first = items[0]!;
  if (items.length === 1) return row(first);
  return (
    <li>
      <details className="lx-notification-group" open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
        <summary>
          <NotificationContent notice={first} t={t} date={date} grouped
            unread={items.some(item => item.seenAt === null)}
            label={[first.sourceLabel, t('notifications_messages_fmt', items.length)].filter(Boolean).join(' · ')} />
          <Icon name="chevronRight" className="lx-notification-chevron" />
        </summary>
        {expanded ? <ul className="lx-notification-list">{items.map(row)}</ul> : null}
      </details>
    </li>
  );
}

const kinds: Record<string, { label: ReturnType<typeof tk>; icon: IconName }> = {
  invite: { label: tk('notifications_invite'), icon: 'users' },
  mention: { label: tk('notifications_mention'), icon: 'at' },
  reply: { label: tk('notifications_reply'), icon: 'reply' },
  dm: { label: tk('teams_label_direct'), icon: 'envelope' },
  message: { label: tk('notifications_message'), icon: 'comment' },
  approval: { label: tk('teams_task_waiting_approval'), icon: 'shieldCheck' },
  input: { label: tk('teams_task_waiting'), icon: 'help' },
  completion: { label: tk('inbox_preview_task_completed'), icon: 'check' },
  failure: { label: tk('inbox_preview_task_failed'), icon: 'alert' },
};
const results: Record<string, ReturnType<typeof tk>> = {
  accepted: tk('notifications_accepted'), approved: tk('teams_approval_reply_approved'),
  declined: tk('teams_approval_reply_declined'), processed: tk('notifications_processed'),
  unavailable: tk('notifications_unavailable'),
};

const readSession: LocalNotificationSession = { unread: false, pending: [] };

function noticeLabel(notice: InboxNotice, t: TeamsText, pending: string[] = []) {
  const result = notice.result && results[notice.result];
  const kind = result && notice.kind === 'approval' ? tk('teams_approval_tag')
    : result && notice.kind === 'input' ? tk('services_question') : kinds[notice.kind]?.label;
  // Another request in the same session can still be pending after this one was resolved.
  const outstanding = pending.flatMap(key => {
    const label = kinds[key]?.label;
    return label && label !== kind ? [t(label)] : [];
  });
  return [notice.sourceLabel, kind && t(kind), result && t(result), ...outstanding].filter(Boolean).join(' · ');
}

function notificationTone({ kind, result }: InboxNotice) {
  if (result === 'approved' || result === 'accepted') return 'success';
  if (result && result !== 'pending') return 'neutral';
  if (kind === 'approval' || kind === 'input') return 'waiting';
  if (kind === 'completion') return 'success';
  if (kind === 'failure') return 'danger';
}

function NotificationContent({ notice, t, date, label, unread, otherUnread, grouped }: {
  notice: InboxNotice;
  t: TeamsText;
  date: ReturnType<typeof useNoticeDates>;
  label: string;
  unread: boolean;
  otherUnread?: boolean;
  grouped?: boolean;
}) {
  const dotLabel = otherUnread ? t('tw_notification_other_unseen') : t('notifications_unseen');
  const iso = notice.lastActivityAt > 0 ? new Date(notice.lastActivityAt).toISOString() : undefined;
  const fullTime = iso && date.full.format(notice.lastActivityAt);
  return <>
    <span className="lx-notification-icon" data-tone={notificationTone(notice)}>
      <Icon name={grouped ? 'messages' : kinds[notice.kind]?.icon ?? 'bell'} size={19} />
      {unread ? <span className="lx-notification-dot" role="img" aria-label={dotLabel} title={dotLabel} /> : null}
    </span>
    <span className="lx-notification-text">
      <strong data-unread={unread || undefined}>{notice.title.trim() || t('inbox_notice')}</strong>
      {iso ? <time dateTime={iso} title={fullTime} aria-label={fullTime}>
        {formatListTime(iso, date.today, date.tag)}
      </time> : null}
      <span>{label}</span>
      {otherUnread ? <span aria-hidden="true">{dotLabel}</span> : null}
    </span>
  </>;
}

const NotificationRow = memo(function NotificationRow({ notice, session, date, t, opening, open }: {
  notice: InboxNotice;
  session?: LocalNotificationSession;
  date: ReturnType<typeof useNoticeDates>;
  t: TeamsText;
  opening: boolean;
  open: (id: string) => Promise<void>;
}) {
  const otherUnread = session?.unread && notice.seenAt !== null && notice.seenAt > 0;
  return (
    <li>
      <button type="button" className="lx-notification-row" disabled={opening} aria-busy={opening}
        onClick={() => { void open(notice.id); }}>
        <NotificationContent notice={notice} t={t} date={date} unread={session?.unread ?? notice.seenAt === null}
          otherUnread={otherUnread} label={noticeLabel(notice, t, session?.pending)} />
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
  const date = useNoticeDates(locale);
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
        <h2>{cachedItem.title.trim() || t('inbox_notice')}</h2><p>{noticeLabel(cachedItem, t)}</p>
        <p role="status">{t('tw_notification_cached')}</p>
        <button type="button" disabled={!!opening} onClick={() => void open(cachedItem.id, cached.replace)}>{t('common_retry')}</button>
        <button type="button" onClick={() => { intent.current++; setCached(undefined); setOpening(undefined); }}>{t('common_close')}</button>
      </article> : <>
        {snapshot.loadError ? <p className="lx-notification-feedback" role="alert">{t('tw_notifications_load_failed')}</p> : null}
        {snapshot.offline ? <p className="lx-notification-feedback" role="status">{t('remote_offline')}</p> : null}
        {!snapshot.loaded && !snapshot.loadError && !snapshot.offline ? <p className="lx-notification-feedback" role="status">{t('teams_loading')}</p> : null}
        {!groups.length && snapshot.loaded && !snapshot.busy && !snapshot.hasMore && !snapshot.loadError && !snapshot.offline ? (
          <p className="lx-notification-empty" role="status">
            <span className="lx-notification-empty-icon" aria-hidden="true">{emptyIcon ?? <Icon name="bell" size={26} />}</span>
            {t('notifications_empty')}
          </p>
        ) : null}
        {groups.length ? <ul className="lx-notification-list">
          {groups.map(group => {
            const notice = group.items[0]!;
            if (!sessions || notice.offerId) return <NotificationGroup key={group.key} items={group.items} t={t} date={date} row={notice => row(notice)} />;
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
