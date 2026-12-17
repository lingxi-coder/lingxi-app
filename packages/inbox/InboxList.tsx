import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { ConversationRowContent } from '../teams/ConversationRowContent';
import { avatarColor, Icon, initials } from '../teams/ui.js';
import { formatListTime } from '../teams/stream.js';
import { teamsText } from '../teams/i18n.js';
import {
  isUnread,
  type InboxFilter,
  type InboxItem,
} from './contracts.js';
import type { InboxController } from './controller.js';
import { inboxErrorText } from './errors.js';
import './inbox.css';

export interface InboxListProps {
  controller: InboxController;
  onOpen: (item: InboxItem) => void | Promise<void>;
  locale?: string;
  activeKey?: string;
  heading: ReactNode;
  settings?: ReactNode;
  onFilter?: InboxController['setFilter'];
}
const filters: InboxFilter[] = ['all', 'unread', 'attention'];
const en = {
  all: 'All',
  unread: 'Unread',
  attention: 'Needs attention',
  assistant: 'Assistant',
  friend: 'Friends',
  team: 'Teams',
  service: 'Services',
};
const zh = {
  all: '全部',
  unread: '未读',
  attention: '需要处理',
  assistant: '助手',
  friend: '好友',
  team: '团队',
  service: '服务',
};
export { inboxErrorText } from './errors.js';
const cappedCount = (n: number) => (n >= 100 ? '99+' : String(n));
function statusText(row: InboxItem, cn: boolean) {
  if (row.state === 'waiting_for_approval' || row.attentionKind === 'approval')
    return cn ? '待批准' : 'Approval needed';
  if (row.state === 'waiting_for_input' || row.attentionKind === 'input')
    return cn ? '待输入' : 'Input needed';
  if (row.state === 'failed' || row.attentionKind === 'failure') return cn ? '失败' : 'Failed';
  if (row.offline) return cn ? '离线' : 'Offline';
  if (row.state === 'running') return cn ? '进行中' : 'Running';
  return '';
}

export function InboxList({ controller, onOpen, activeKey, locale = 'en', heading: title, settings, onFilter }: InboxListProps) {
  const t = teamsText(locale);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const setFilter = useCallback<InboxController['setFilter']>((...args) =>
    onFilter ? onFilter(...args) : controller.setFilter(...args), [controller, onFilter]);
  const cn = locale.startsWith('zh'),
    labels = cn ? zh : en;
  const now = Date.now();
  const [search, setSearch] = useState(''),
    [scroll, setScroll] = useState(0),
    [viewport, setViewport] = useState(560);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchToggle = useRef<HTMLButtonElement>(null);
  const actions = useRef<HTMLDivElement>(null);
  const [actionKey, setActionKey] = useState(''),
    [error, setError] = useState('');
  const [height, setHeight] = useState(74),
    [heading, setHeading] = useState(23);
  const probe = useRef<HTMLDivElement>(null),
    groupProbe = useRef<HTMLDivElement>(null),
    menu = useRef<HTMLDetailsElement>(null);
  const box = useRef<HTMLDivElement>(null),
    searchId = useId();
  const searchLabel = cn ? '搜索会话' : 'Search conversations';
  const toggleSearch = () => {
    if (searchOpen) {
      setSearch('');
      searchToggle.current?.focus();
    }
    setSearchOpen(!searchOpen);
  };
  const prefix = search.trim().normalize('NFKC').toLowerCase();
  const rows = useMemo(
    () =>
      prefix
        ? state.items.filter((row) => row.title.normalize('NFKC').toLowerCase().startsWith(prefix))
        : state.items,
    [state.items, prefix],
  );
  useEffect(() => {
    const timer = setTimeout(
      () => void setFilter(state.filter, undefined, state.archived, prefix),
      250,
    );
    return () => clearTimeout(timer);
  }, [setFilter, state.filter, state.archived, prefix]);
  const firstRecent = useMemo(() => rows.findIndex((row) => row.pinOrder === null), [rows]);
  const grouped = !prefix && !!rows.length && firstRecent !== 0;
  const sections = grouped ? (firstRecent > 0 ? 2 : 1) : 0;
  function topOf(index: number) {
    return index * height + (grouped ? heading * (firstRecent > 0 && index >= firstRecent ? 2 : 1) : 0);
  }
  function indexAt(offset: number) {
    const headers = grouped ? 1 + (firstRecent > 0 && offset >= firstRecent * height + heading ? 1 : 0) : 0;
    return Math.max(0, Math.min(rows.length - 1, Math.floor((offset - headers * heading) / height)));
  }
  const start = Math.max(0, indexAt(scroll) - 3);
  const end = Math.min(rows.length, indexAt(scroll + viewport) + 5);
  useLayoutEffect(() => { if (actionKey) actions.current?.focus(); }, [actionKey]);
  const current = useMemo(() => actionKey ? rows.find(row => row.key === actionKey) : undefined, [rows, actionKey]);
  useLayoutEffect(() => {
    const node = box.current;
    if (!node) return;
    const measure = () => {
      setViewport(node.clientHeight);
      if (probe.current) setHeight(probe.current.offsetHeight || 74);
      if (groupProbe.current) setHeading(groupProbe.current.offsetHeight || 23);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    if (probe.current) observer.observe(probe.current);
    if (groupProbe.current) observer.observe(groupProbe.current);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (box.current) box.current.scrollTop = 0;
    setScroll(0);
    setActionKey('');
  }, [state.filter, state.archived, search]);
  useEffect(() => {
    const outside = (event: PointerEvent) => {
      if (menu.current?.open && event.target instanceof Node && !menu.current.contains(event.target))
        menu.current.open = false;
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, []);
  const previous = useRef<{ top: string; offset: number; rows: InboxItem[] }>();
  useLayoutEffect(() => {
    const last = previous.current,
      node = box.current;
    if (!node) return;
    if (last && last.rows !== rows && node.scrollTop > 0) {
      const pos = rows.findIndex((row) => row.key === last.top);
      if (pos >= 0) node.scrollTop = topOf(pos) + last.offset;
    }
    const position = indexAt(node.scrollTop),
      top = rows[position];
    previous.current = top ? { top: top.key, offset: node.scrollTop - topOf(position), rows } : undefined;
  }, [rows, scroll, height, heading]);
  function run(action: () => void | Promise<unknown>) {
    setError('');
    void Promise.resolve()
      .then(action)
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }
  function move(index: number) {
    const node = box.current;
    const row = rows[index];
    if (!node || !row) return;
    if (topOf(index) < node.scrollTop) node.scrollTop = topOf(index);
    if (topOf(index) + height > node.scrollTop + node.clientHeight)
      node.scrollTop = topOf(index) + height - node.clientHeight;
    setScroll(node.scrollTop);

    requestAnimationFrame(() =>
      node
        .querySelector<HTMLButtonElement>('[data-row-key="' + CSS.escape(row.key) + '"]')
        ?.focus({ preventScroll: true }),
    );
  }
  return (
    <section className="lx-inbox">
      <div className="lx-inbox-tools">
        <header className="lx-inbox-heading">
          {title}
          <details
            ref={menu}
            className="lx-inbox-more"
            onKeyDown={(e) => {
              if (e.key === 'Escape' && menu.current) {
                menu.current.open = false;
                menu.current.querySelector('summary')?.focus();
              }
            }}
          >
            <summary aria-label={cn ? '筛选和会话操作' : 'Filters and conversation actions'} data-filtered={state.filter !== 'all' || state.archived || undefined}>
              <Icon name="more" size={20} />
            </summary>
            <div
              className="lx-inbox-menu"
              onClick={(e) => {
                if ((e.target as Element).closest('button') && menu.current) {
                  menu.current.open = false;
                  menu.current.querySelector('summary')?.focus();
                }
              }}
            >
              <div className="lx-inbox-views" role="group" aria-label={cn ? '收件箱视图' : 'Inbox views'}>
                {filters.map((filter) => (
                  <button
                    key={filter}
                    type="button"
                    aria-pressed={filter === state.filter}
                    onClick={() => run(() => setFilter(filter, undefined, state.archived))}
                  >
                    {filter === 'attention' ? (cn ? '待处理' : 'Attention') : labels[filter]}
                  </button>
                ))}
              </div>
              <button
                type="button"
                aria-pressed={state.archived}
                onClick={() => run(() => setFilter(state.filter, undefined, !state.archived))}
              >
                {cn ? '已归档' : 'Archived'}
              </button>
              <button
                type="button"
                disabled={!rows.some(isUnread)}
                onClick={() => run(() => controller.markAllRead(rows.filter(isUnread)))}
              >
                {cn ? '将已列出的会话标为已读' : 'Mark listed conversations read'}
              </button>
              <button
                type="button"
                disabled={state.offline || state.busy || state.batchBusy}
                onClick={() => run(() => controller.markAllReadSnapshot())}
              >
                {cn ? '全部标为已读' : 'Mark all read'}
              </button>
              {settings}
            </div>
          </details>
          <button
            ref={searchToggle}
            className="lx-inbox-search-toggle"
            type="button"
            aria-label={searchOpen ? (cn ? '关闭搜索' : 'Close search') : searchLabel}
            aria-expanded={searchOpen}
            aria-controls={searchId}
            onClick={toggleSearch}
          >
            <Icon name={searchOpen ? 'x' : 'search'} size={20} />
          </button>
        </header>
        <div className="lx-inbox-search" id={searchId} hidden={!searchOpen}>
          {searchOpen && <>
            <label className="lx-inbox-sr" htmlFor={searchId + '-input'}>{searchLabel}</label>
            <input
              autoFocus
              id={searchId + '-input'}
              type="search"
              maxLength={120}
              value={search}
              placeholder={searchLabel}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  e.stopPropagation();
                  toggleSearch();
                }
              }}
            />
          </>}
        </div>
      </div>
      {state.batchBusy ? <p role="status">{cn ? '正在标为已读…' : 'Marking conversations read…'}</p> : null}
      {state.offline ? <p role="status">{cn ? '离线' : 'Offline'}</p> : null}
      {state.error || error ? (
        <p role="alert">
          {inboxErrorText(error || state.error, cn)}{' '}
          <button type="button" onClick={() => run(() => controller.refresh())}>
            {cn ? '重试' : 'Retry'}
          </button>
        </p>
      ) : null}
      <div
        className="lx-inbox-scroll"
        ref={box}
        onScroll={(event) => setScroll(event.currentTarget.scrollTop)}
      >
        <div className="lx-inbox-probe" ref={probe} aria-hidden="true" />
        <div className="lx-inbox-group-probe" ref={groupProbe} aria-hidden="true" />
        <ol
          role="list"
          aria-label={cn ? '会话' : 'Conversations'}
          style={{ height: rows.length * height + sections * heading }}
        >
          {grouped ? (
            <li className="lx-inbox-section" role="presentation" style={{ height: heading, top: 0 }}>
              <span role="heading" aria-level={3}>
                {cn ? '置顶' : 'Pinned'}
              </span>
            </li>
          ) : null}
          {grouped && firstRecent > 0 ? (
            <li
              className="lx-inbox-section"
              role="presentation"
              style={{ height: heading, top: topOf(firstRecent) - heading }}
            >
              <span role="heading" aria-level={3}>
                {cn ? '最近' : 'Recent'}
              </span>
            </li>
          ) : null}
          {rows.slice(start, end).map((row, i) => {
            const status = statusText(row, cn),
              draft = controller.draftPreview(row);
            const message = row.previewRecalled ? t('teams_message_recalled') : row.preview;
            const title = row.title || labels[row.category];
            const source = row.sourceLabel?.trim();
            const preview = [status, draft ? (cn ? '草稿 ' : 'Draft: ') + draft : message].filter(Boolean).join(' · ');
            const byline = source && source !== title.trim() && preview ? source : undefined;
            const displayedPreview = preview || source || labels[row.category];
            const at = row.lastActivityAt > 0 ? new Date(row.lastActivityAt).toISOString() : undefined;
            const unread = isUnread(row);
            const context = [
              source || labels[row.category],
              row.notificationMode === 'none' ? (cn ? '已静音' : 'Muted') : '',
            ].filter(part => part && part !== byline && part !== title && part !== displayedPreview).join(' · ');
            return (
              <li
                key={row.key}
                aria-posinset={start + i + 1}
                aria-setsize={rows.length}
                className="lx-inbox-entry"
                data-divider={start + i > 0 && !(grouped && start + i === firstRecent) || undefined}
                data-current={row.key === activeKey || undefined}
                style={{ height, top: topOf(start + i) }}
              >
                <button
                  type="button"
                  className="lx-inbox-row"
                  data-row-key={row.key}
                  aria-expanded={actionKey === row.key}
                  aria-keyshortcuts="Shift+F10 ContextMenu"
                  onContextMenu={event => {
                    event.preventDefault();
                    setActionKey(old => old === row.key ? '' : row.key);
                  }}
                  data-unread={unread || undefined}
                  aria-current={row.key === activeKey ? 'page' : undefined}
                  title={[title, byline, displayedPreview, context].filter(Boolean).join(' · ')}
                  onKeyDown={(event) => {
                    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                      event.preventDefault();
                      setActionKey(row.key);
                      if (actionKey === row.key) actions.current?.focus();
                      return;
                    }
                    const idx = start + i;
                    const next = { ArrowDown: idx + 1, ArrowUp: idx - 1, Home: 0, End: rows.length - 1 }[
                      event.key
                    ];
                    if (next !== undefined) {
                      event.preventDefault();
                      move(next);
                    }
                  }}
                  onClick={() => run(() => onOpen(row))}
                >
                  <ConversationRowContent
                    avatar={<span className="lx-inbox-avatar" style={{ backgroundColor: avatarColor(row.peerUid || row.ref.conversationId) }}>{initials(title)}</span>}
                    title={title}
                    time={formatListTime(at, now, locale)}
                    dateTime={at}
                    byline={byline}
                    preview={displayedPreview}
                    attention={Boolean(status && status !== 'Running' && status !== '进行中')}
                    badges={<>
                      {row.mentionCount > 0 ? (
                        <span
                          className="lx-inbox-chip"
                          role="img"
                          aria-label={(cn ? '提及 ' : 'Mentions ') + row.mentionCount}
                        >
                          @{cappedCount(row.mentionCount)}
                        </span>
                      ) : null}
                      {row.pendingActionCount > 0 ? (
                        <span
                          className="lx-inbox-chip"
                          role="img"
                          data-action=""
                          aria-label={
                            (cn ? '待处理 ' : 'Pending actions ') + row.pendingActionCount
                          }
                        >
                          !{cappedCount(row.pendingActionCount)}
                        </span>
                      ) : null}
                      {unread ? (
                        <b
                          className="lx-inbox-chip"
                          role="img"
                          data-unread=""
                          data-dot={!row.unreadCount || undefined}
                          aria-label={
                            row.unreadCount
                              ? (cn ? '未读 ' : 'Unread ') + row.unreadCount
                              : labels.unread
                          }
                        >
                          {row.unreadCount ? cappedCount(row.unreadCount) : null}
                        </b>
                      ) : null}
                    </>}
                  />
                  <span className="lx-inbox-sr">{context}</span>
                </button>
                <button
                  className="lx-inbox-actions"
                  type="button"
                  aria-label={(cn ? '操作 ' : 'Actions for ') + row.title}
                  aria-expanded={actionKey === row.key}
                  onClick={() => setActionKey((old) => (old === row.key ? '' : row.key))}
                >
                  <Icon name="more" />
                </button>
              </li>
            );
          })}
        </ol>
        {!rows.length && !state.offline && !state.error && !error && !state.batchBusy ? (
          <p role="status" className="lx-inbox-empty">
            {state.busy ? (cn ? '正在加载会话…' : 'Loading conversations…')
              : prefix || state.filter !== 'all' ? (cn ? '没有匹配的会话' : 'No matching conversations')
              : state.archived ? (cn ? '没有已归档的会话' : 'No archived conversations')
              : (cn ? '没有会话' : 'No conversations')}
          </p>
        ) : null}
      </div>
      {state.hasMore ? (
        <button type="button" disabled={state.busy} onClick={() => run(() => controller.more())}>
          {search ? (cn ? '在更多会话中搜索' : 'Search more conversations') : cn ? '加载更多' : 'Load more'}
        </button>
      ) : null}
      {current ? (
        <div ref={actions} tabIndex={-1} className="lx-inbox-actions-bar" onKeyDown={event => {
          if (event.key === 'Escape') {
            event.preventDefault();
            setActionKey('');
            box.current?.querySelector<HTMLButtonElement>('.lx-inbox-row[aria-expanded="true"]')?.focus();
          }
        }} role="group" aria-label={current.title}>
          <strong>{current.title}</strong>
          <button
            type="button"
            onClick={() =>
              run(() => (isUnread(current) ? controller.markRead(current) : controller.markUnread(current)))
            }
          >
            {isUnread(current) ? (cn ? '标为已读' : 'Mark read') : cn ? '标为未读' : 'Mark unread'}
          </button>
          <button
            type="button"
            aria-pressed={current.pinOrder !== null}
            onClick={() =>
              run(() =>
                controller.preferences(current, { pinOrder: current.pinOrder === null ? Date.now() : null }),
              )
            }
          >
            {cn ? '置顶' : 'Pin'}
          </button>
          <button
            type="button"
            aria-pressed={current.archived}
            onClick={() => run(() => controller.preferences(current, { archived: !current.archived }))}
          >
            {cn ? '归档' : 'Archive'}
          </button>
          {current.pinOrder !== null && !prefix ? (
            <>
              <button
                type="button"
                disabled={rows.findIndex((i) => i.key === current.key) <= 0}
                onClick={() => run(() => controller.movePinned(current, -1))}
              >
                {cn ? '上移' : 'Move up'}
              </button>
              <button
                type="button"
                disabled={rows[rows.findIndex((i) => i.key === current.key) + 1]?.pinOrder == null}
                onClick={() => run(() => controller.movePinned(current, 1))}
              >
                {cn ? '下移' : 'Move down'}
              </button>
            </>
          ) : null}
          <label>
            {t('settings_notifications')}{' '}
            <select
              value={current.notificationMode === 'none' ? current.notificationModeBeforeMute ?? 'mentions' : current.notificationMode}
              disabled={current.notificationMode === 'none'}
              onChange={(e) => {
                const notificationMode = e.target.value as InboxItem['notificationMode'];
                run(() => controller.preferences(current, { notificationMode }));
              }}
            >
              <option value="all">{t('inbox_all')}</option>
              <option value="mentions">{t('inbox_notification_mentions')}</option>
            </select>
          </label>
          <button type="button" onClick={() => run(() => controller.preferences(current, {
            notificationMode: current.notificationMode === 'none' ? current.notificationModeBeforeMute ?? 'mentions' : 'none',
          }))}>{current.notificationMode === 'none' ? t('inbox_unmute') : t('inbox_mute')}</button>
        </div>
      ) : null}
    </section>
  );
}
