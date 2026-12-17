import { conversationShareLink } from './share.js';
import { useEffect, useMemo, useRef, useState, type ReactElement, type Ref } from 'react';
import { ConversationRowContent, conversationAvatarSize } from './ConversationRowContent';
import { createsMessage, pendingPayload, type TeamConversation, type VisiblePendingMessage } from './messages.js';
import { snippet } from './compose.js';
import { NewBotDmDialog, NewConversationDialog } from './NewConversationDialog';
import { formatListTime } from './stream.js';
import { teamHeading, teamLoadingState } from './TeamLoading';
import { CreateTeamDialog, JoinTeamDialog } from './team-dialogs';
import { Avatar, ConversationLead, Icon, platformNotice, PopupMenu, rovingKeys, TeamMark, UnreadBadge, type MenuItem, type RenderAvatar } from './ui';
import { conversationLabel, conversationPreviewParts, formatPreview, groupConversations, unreadCount, type TeamsSnapshot, type TeamsWorkspace } from './workspace.js';
import { intlTag, teamsLocale, useTeamsText } from './i18n.js';

export { connectionStatus, type ConnectionStatus } from './ChatTopbar';

/** Rows shown per section before "Show more". The open conversation is always shown. */
export const ROW_LIMIT = 50;

export interface TeamSidebarProps {
  workspace: TeamsWorkspace;
  snapshot: TeamsSnapshot;
  /** Draw your own avatar for a person or Bot; return nothing for the initials avatar. */
  renderAvatar?: RenderAvatar;
  /** Open team settings from the existing menu and return focus to the switcher on Back. */
  onOpenSettings?(opener?: HTMLButtonElement): void;
  /** A conversation was chosen, including the one already open. */
  onConversationSelected?(id: string): void;
  onTeamSelected?(id: string): void;
  /** Show a conversation's details. Without it the row menu has no such entry. */
  onOpenDetails?(id: string, opener?: HTMLElement): void;
  settingsInDialog?: boolean;
  showTeamHomeShortcut?: boolean;
  /** An invitation opened from a link. The join dialog opens with it filled in, but never joins by itself. */
  initialInvite?: string;
  isCurrentInvite?(code: string): boolean;
  onInviteHandled?(code: string): void;
  onInviteResolved?(): void;
  /** The app's language, as a code or a BCP 47 tag (`en`, `zh-Hans`, `zh-TW`, `ja`, `ko`): it picks the language of the text and the locale of times. */
  locale: string;
  /** The current time, for the "Yesterday" and weekday labels. Defaults to now. */
  now?: number | Date;
  /**
   * Narrow the lists to the conversations whose name or newest-message preview contains this text (any case, surrounding
   * space ignored). While it is set every match is listed, with no "Show more".
   */
  query?: string;
}

type DialogState = { kind: 'createTeam' } | { kind: 'joinTeam'; code: string } | { kind: 'channel' } | { kind: 'direct' } | { kind: 'botDm' } | null;

/** Keep the same switcher slot before the account workspace, cached list and team photo arrive. */
export function TeamSidebarHeader({ snapshot, locale, switcherRef, open = false, onToggle, menu }: {
  snapshot?: TeamsSnapshot; locale: string; switcherRef?: Ref<HTMLButtonElement>; open?: boolean;
  onToggle?(): void; menu?: ReactElement;
}) {
  const t = useTeamsText(locale);
  const heading = snapshot && teamHeading(snapshot);
  const loading = !snapshot || teamLoadingState(snapshot);
  const otherUnread = snapshot ? snapshot.totalUnread - (snapshot.unreadByTeam[snapshot.selectedTeamId] ?? 0) : 0;
  return <header className="tw-sidebar-head">
    <div className="tw-switcher-wrap">
      <button ref={switcherRef} type="button" className="tw-switcher" aria-haspopup="menu" aria-expanded={open}
        disabled={!snapshot} onClick={onToggle}>
        {heading ? <TeamMark id={heading.id} name={heading.name} avatar={snapshot?.detail?.team.id === heading.id ? snapshot.detail.profile?.avatar : undefined} />
          : <span className="tw-team-mark tw-team-placeholder" aria-hidden="true"><Icon name="users" size={24} /></span>}
        <span className="tw-switcher-name" title={heading?.name}>{heading?.name ?? t(loading ? 'teams_title' : 'tw_sidebar_no_team')}</span>
        {otherUnread > 0 ? <UnreadBadge count={otherUnread} locale={locale} /> : null}
        <Icon name="chevronDown" size={14} />
      </button>
      {menu}
    </div>
  </header>;
}

/**
 * The left column of the Teams workspace: team switcher, and the open team's
 * Channels, Direct messages and Bot chats. It owns only transient UI state (menus, dialogs, the
 * focused row); everything else comes from the workspace.
 */
export function TeamSidebar({ workspace, snapshot, renderAvatar, onOpenSettings, onConversationSelected, onTeamSelected, onOpenDetails, settingsInDialog, showTeamHomeShortcut = true, initialInvite, isCurrentInvite, onInviteHandled, onInviteResolved, locale, now, query }: TeamSidebarProps): ReactElement {
  const t = useTeamsText(locale);
  const tag = intlTag(locale);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [menuFor, setMenuFor] = useState('');
  const [focusId, setFocusId] = useState('');
  const [limits, setLimits] = useState({ channels: ROW_LIMIT, direct: ROW_LIMIT, botDirect: ROW_LIMIT });
  const switcherRef = useRef<HTMLButtonElement>(null);
  const currentDialog = useRef(dialog);
  currentDialog.current = dialog;
  const handled = useRef(onInviteHandled);
  handled.current = onInviteHandled;
  useEffect(() => {
    if (!initialInvite) return;
    setDialog(current => current?.kind === 'joinTeam' && current.code === initialInvite ? current : { kind: 'joinTeam', code: initialInvite });
    handled.current?.(initialInvite);
  }, [initialInvite]);
  // A change of account or membership drops transient UI that belonged to the old view.
  const switcherId = snapshot.teamPreview?.selectedTeamId ?? snapshot.selectedTeamId;
  useEffect(() => { setMenuFor(''); setSwitcherOpen(false); }, [snapshot.authority, switcherId]);

  const groups = useMemo(() => groupConversations(snapshot.conversations, snapshot.uid), [snapshot.conversations, snapshot.uid]);
  const selectedId = snapshot.selectedConversationId, uid = snapshot.uid;
  const nowMs = now === undefined ? Date.now() : typeof now === 'number' ? now : now.getTime();
  const outbox = snapshot.messaging?.state.outbox;
  const latestLocal = useMemo(() => {
    const conversations = new Map<string, { latest: VisiblePendingMessage; ids: Set<string> }>();
    const add = (intent: VisiblePendingMessage) => {
      if (!createsMessage(intent)) return;
      const { conversationId, messageId } = pendingPayload(intent);
      const current = conversations.get(conversationId);
      if (!current) { conversations.set(conversationId, { latest: intent, ids: new Set([messageId]) }); return; }
      current.ids.add(messageId);
      if (!intent.enqueuedAt || !current.latest.enqueuedAt || intent.enqueuedAt >= current.latest.enqueuedAt) current.latest = intent;
    };
    for (const intent of snapshot.pending) if (intent.acknowledged) add(intent);
    for (const intent of outbox ?? []) add(intent);
    return conversations;
  }, [outbox, snapshot.pending]);
  const members = useMemo(() => new Map(snapshot.directory.map(member => [member.uid, member.displayName])), [snapshot.directory]);
  const bots = useMemo(() => new Map(snapshot.bots.map(bot => [bot.sharedBotId, bot.name])), [snapshot.bots]);
  const labels = useMemo(() => {
    const options = { memberNames: members, botNames: bots, locale: tag };
    return new Map(snapshot.conversations.map(row => [row.id, conversationLabel(row, snapshot.directory, uid, options)]));
  }, [snapshot.conversations, snapshot.directory, uid, members, bots, tag]);
  function authorName(author: import('./messages').MessageAuthor): string {
    if (author.kind === 'task') return author.displayName;
    if (author.kind === 'shared_bot') return bots.get(author.sharedBotId) || author.displayName || t('teams_bot_tag');
    return members.get(author.uid) || author.displayName || (author.uid === uid ? t('teams_you') : t('teams_member'));
  }
  function summary(conversation: TeamConversation) {
    const last = conversation.lastMessage;
    const queued = latestLocal.get(conversation.id);
    if (queued) {
      const local = queued.latest;
      const payload = pendingPayload(local);
      const preceding = local.previousLocalSend;
      const previousOwnEcho = last?.author.kind === 'user' && last.author.uid === uid && (queued.ids.has(last.id)
        || (preceding && (last.id === preceding.messageId || conversation.lastChangeSeq <= preceding.changeSeq)));
      const newerCommit = local.enqueuedAfterSeq === undefined
        ? last?.at && local.enqueuedAt && Date.parse(last.at) >= Date.parse(local.enqueuedAt)
        : last && last.seq > local.enqueuedAfterSeq && !previousOwnEcho;
      if (last?.id !== payload.messageId && !newerCommit) {
        const files = 'attachments' in payload ? payload.attachments?.length ?? 0 : 0;
        const text = snippet(payload.text) || (files ? t(files === 1 ? 'tw_files_one' : 'tw_files_other_fmt', files) : t('teams_preview_non_text'));
        const status = local.acknowledged ? t('teams_you') : t(local.error ? 'tw_sidebar_not_sent' : 'tw_sidebar_pending');
        return { byline: status, preview: text, at: local.enqueuedAt };
      }
    }
    return { ...conversationPreviewParts(conversation, uid, locale, message => authorName(message.author)), at: last?.at };
  }
  const needle = (query ?? '').trim().toLocaleLowerCase(), searching = needle !== '';
  const sameLabelLocale = teamsLocale(locale) === teamsLocale(tag);
  const matches = (conversation: TeamConversation): boolean => {
    const label = sameLabelLocale ? labels.get(conversation.id) ?? ''
      : conversationLabel(conversation, snapshot.directory, uid, { memberNames: members, botNames: bots, locale });
    return label.toLocaleLowerCase().includes(needle) || formatPreview(summary(conversation), locale).toLocaleLowerCase().includes(needle);
  };
  const narrowed = (rows: TeamConversation[]) => searching ? rows.filter(matches) : rows;
  const sections = [
    { id: 'channels' as const, title: t('teams_group_channels'), add: t('teams_new_channel_title'), empty: t('tw_sidebar_no_channels'), rows: narrowed(groups.channels), dialog: { kind: 'channel' } as const },
    { id: 'direct' as const, title: t('teams_group_direct'), add: t('teams_new_message_title'), empty: t('tw_sidebar_no_dms'), rows: narrowed(groups.direct), dialog: { kind: 'direct' } as const },
    { id: 'botDirect' as const, title: t('teams_group_bot_chats'), add: t('teams_new_bot_title'), empty: t('tw_sidebar_no_bot_chats'), rows: narrowed(groups.botDirect), dialog: { kind: 'botDm' } as const },
  ];
  const shown = sections.map(section => {
    const index = section.rows.findIndex(row => row.id === selectedId);
    const limit = searching ? section.rows.length : Math.max(limits[section.id], index + 1);
    return { ...section, visible: section.rows.slice(0, limit), hidden: Math.max(0, section.rows.length - limit) };
  });
  const flat = shown.flatMap(section => section.visible);
  const tabStop = flat.some(row => row.id === focusId) ? focusId : flat.some(row => row.id === selectedId) ? selectedId : flat[0]?.id ?? '';

  const select = (id: string) => { workspace.selectConversation(id); onConversationSelected?.(id); };

  const team = snapshot.team;
  const teamItems: MenuItem[] | undefined = switcherOpen ? [
    ...(snapshot.teamPreview?.teams ?? snapshot.teams).map(value => ({
      id: `team:${value.id}`, label: value.name, radio: true, checked: value.id === switcherId,
      detail: (snapshot.unreadByTeam[value.id] ?? 0) > 0 && value.id !== snapshot.selectedTeamId ? <UnreadBadge count={snapshot.unreadByTeam[value.id]!} locale={locale} /> : undefined,
      onSelect: () => { workspace.selectTeam(value.id); onTeamSelected?.(value.id); },
    })),
    ...(team && onOpenSettings ? [{ id: 'settings', label: t('tw_sidebar_team_settings'), icon: 'panel' as const, separated: true, onSelect: () => onOpenSettings(switcherRef.current ?? undefined) }] : []),
    { id: 'create', label: t('tw_sidebar_create_team'), icon: 'plus', separated: !(team && onOpenSettings), onSelect: () => setDialog({ kind: 'createTeam' }) },
    { id: 'join', label: t('teams_join'), icon: 'plus', onSelect: () => setDialog({ kind: 'joinTeam', code: '' }) },
  ] : undefined;
  const loading = teamLoadingState(snapshot);

  return <nav className="tw-scope tw-sidebar" aria-label={t('teams_title')}>
    <TeamSidebarHeader snapshot={snapshot} locale={locale} switcherRef={switcherRef} open={switcherOpen}
      onToggle={() => setSwitcherOpen(open => !open)}
      menu={teamItems && <PopupMenu label={t('teams_title')} items={teamItems} anchor={switcherRef}
        onClose={restore => { setSwitcherOpen(false); if (restore) switcherRef.current?.focus(); }} />} />
    {team && showTeamHomeShortcut ? <button type="button" className="tw-home" aria-current={!selectedId ? 'page' : undefined} onClick={() => select('')}>{t('tw_sidebar_home')}</button> : null}
    {!snapshot.loadError && !loading && !snapshot.teams.length && !snapshot.conversations.length ? <div className="tw-empty">
        <h2>{t('tw_sidebar_welcome')}</h2>
        <p>{t('tw_sidebar_empty_hint')}</p>
        <div className="tw-empty-actions">
          <button type="button" className="tw-primary" onClick={() => setDialog({ kind: 'createTeam' })}>{t('tw_sidebar_create_team')}</button>
          <button type="button" onClick={() => setDialog({ kind: 'joinTeam', code: '' })}>{t('tw_sidebar_join')}</button>
        </div>
        <p className="tw-hint">{platformNotice(locale)}</p>
      </div>
      : <div className="tw-sections" onKeyDown={rovingKeys} aria-busy={loading ? true : undefined}
          role={loading ? 'group' : undefined} aria-label={loading ? t(loading) : undefined}>
        {searching && !loading && !flat.length ? <p className="tw-empty-line" role="status">{t('teams_no_matches')}</p> : null}
        {shown.map(section => {
          const headId = `tw-section-${section.id}`;
          return <section key={section.id} className="tw-section" aria-labelledby={headId}>
            <div className="tw-section-head">
              <h3 id={headId}>{section.title}</h3>
              {team && !snapshot.loading ? <button type="button" className="tw-icon-btn" aria-label={section.add} title={section.add} onClick={() => setDialog(section.dialog)}><Icon name="plus" /></button> : null}
            </div>
            {loading ? <ConversationPlaceholders count={section.id === 'botDirect' ? 1 : 2} /> : section.visible.length ? <ul className="tw-rows">
              {section.visible.map(conversation => <ConversationRow key={conversation.id} conversation={conversation} label={labels.get(conversation.id) ?? ''} snapshot={snapshot} renderAvatar={renderAvatar} {...summary(conversation)}
                selected={conversation.id === selectedId} tabStop={conversation.id === tabStop} locale={tag} now={nowMs}
                menuOpen={menuFor === conversation.id} onMenu={setMenuFor} onFocusRow={setFocusId}
                onSelect={select} onMarkRead={id => void workspace.markRead(id)} onOpenDetails={onOpenDetails} settingsInDialog={settingsInDialog}
                onPrefetch={workspace.prefetchConversation} onCancelPrefetch={workspace.cancelConversationPrefetch} />)}
            </ul> : searching ? null : <p className="tw-empty-line">{section.empty}</p>}
            {!loading && section.hidden > 0 ? <button type="button" className="tw-link tw-more" onClick={() => setLimits(old => ({ ...old, [section.id]: old[section.id] + ROW_LIMIT }))}>{t('mobile_bots_show_more_fmt', section.hidden)}</button> : null}
          </section>;
        })}
      </div>}

    {dialog?.kind === 'createTeam' ? <CreateTeamDialog workspace={workspace} snapshot={snapshot} locale={locale} onClose={() => setDialog(null)} /> : null}
    {dialog?.kind === 'joinTeam' ? <JoinTeamDialog key={dialog.code} workspace={workspace} snapshot={snapshot} locale={locale} initialCode={dialog.code}
      isCurrent={() => currentDialog.current === dialog && (!dialog.code || isCurrentInvite?.(dialog.code) !== false)} onClose={() => {
      if (currentDialog.current !== dialog || dialog.code && isCurrentInvite?.(dialog.code) === false) return;
      currentDialog.current = null;
      setDialog(null); onInviteResolved?.();
    }} /> : null}
    {dialog?.kind === 'channel' ? <NewConversationDialog workspace={workspace} snapshot={snapshot} locale={locale} mode="channel" renderAvatar={renderAvatar} onClose={() => setDialog(null)} /> : null}
    {dialog?.kind === 'direct' ? <NewConversationDialog workspace={workspace} snapshot={snapshot} locale={locale} mode="direct" renderAvatar={renderAvatar} onClose={() => setDialog(null)} /> : null}
    {dialog?.kind === 'botDm' ? <NewBotDmDialog workspace={workspace} snapshot={snapshot} locale={locale} renderAvatar={renderAvatar} onClose={() => setDialog(null)} /> : null}
  </nav>;
}

function ConversationPlaceholders({ count }: { count: number }) {
  return <div className="tw-rows" aria-hidden="true">
    {Array.from({ length: count }, (_, i) => <div key={i} className="tw-row tw-placeholder">
      <span className="tw-row-lead" />
      <span className="tw-placeholder-lines" />
    </div>)}
  </div>;
}

function ConversationRow({ conversation, label, snapshot, renderAvatar, selected, tabStop, locale, now, byline, preview, at, menuOpen, onMenu, onFocusRow, onSelect, onMarkRead, onOpenDetails, settingsInDialog, onPrefetch, onCancelPrefetch }: {
  conversation: TeamConversation; label: string; snapshot: TeamsSnapshot; renderAvatar?: RenderAvatar; selected: boolean; tabStop: boolean; locale: string; now: number;
  byline?: string; preview: string; at?: string | null; menuOpen: boolean;
  onMenu(id: string): void; onFocusRow(id: string): void; onSelect(id: string): void; onMarkRead(id: string): void; onOpenDetails?(id: string, opener?: HTMLElement): void;
  settingsInDialog?: boolean;
  onPrefetch(id: string): void; onCancelPrefetch(id: string): void;
}): ReactElement {
  const t = useTeamsText(locale);
  const mainRef = useRef<HTMLButtonElement>(null);
  const [notice, setNotice] = useState('');
  const hold = useRef<{ timer: ReturnType<typeof setTimeout>; x: number; y: number; pointer: number }>();
  const suppressClick = useRef(false);
  const cancelHold = () => {
    clearTimeout(hold.current?.timer);
    hold.current = undefined;
  };
  useEffect(() => cancelHold, [conversation.id, snapshot.authority]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 2400);
    return () => clearTimeout(timer);
  }, [notice]);
  const link = menuOpen && snapshot.team && conversationShareLink(snapshot.team.id, conversation);
  const copyLink = async () => {
    if (!link) return;
    try { await navigator.clipboard.writeText(link); setNotice(t('teams_share_link_copied')); }
    catch { setNotice(t('teams_share_link_failed')); }
  };
  const unread = unreadCount(conversation);
  const markedUnread = unread > 0 || conversation.manualUnread === true;
  const time = formatListTime(at, now, locale);
  const items: MenuItem[] | undefined = menuOpen ? [
    ...(markedUnread ? [{ id: 'read', label: t('tw_mark_as_read'), icon: 'check' as const, disabled: snapshot.offline, onSelect: () => onMarkRead(conversation.id) }] : []),
    ...(onOpenDetails ? [{ id: 'details', label: t(settingsInDialog ? conversation.kind === 'channel' ? 'tw_channel_settings' : 'tw_conversation_settings' : 'teams_conversation_details'), icon: settingsInDialog ? 'gear' as const : 'info' as const,
      onSelect: () => onOpenDetails(conversation.id, mainRef.current ?? undefined) }] : []),
    { id: 'open', label: t('tw_home_open'), onSelect: () => onSelect(conversation.id) },
    ...(link && typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function' ? [{ id: 'link', label: t('tw_team_copy_link'),
      detail: conversation.kind === 'bot_dm' ? t('teams_share_bot_note') : undefined, onSelect: copyLink }] : []),
  ] : undefined;
  const open = () => { cancelHold(); onMenu(conversation.id); };
  return <li className="tw-row" data-selected={selected} data-unread={markedUnread} data-kind={conversation.kind}>
    <button ref={mainRef} type="button" className="tw-row-main" data-row={conversation.id} title={[label, formatPreview({ byline, preview }, locale)].join('\n')} aria-current={selected ? 'page' : undefined} tabIndex={tabStop ? 0 : -1}
      onPointerDown={event => {
        cancelHold();
        suppressClick.current = false;
        if (event.button !== 0 || !event.isPrimary) return;
        const timer = setTimeout(() => { suppressClick.current = true; open(); }, 520);
        hold.current = { timer, x: event.clientX, y: event.clientY, pointer: event.pointerId };
      }}
      onPointerMove={event => {
        const start = hold.current;
        if (start && (start.pointer !== event.pointerId || Math.hypot(event.clientX - start.x, event.clientY - start.y) > 9)) cancelHold();
      }}
      onPointerCancel={cancelHold} onPointerUp={event => {
        if (event.pointerId === hold.current?.pointer) cancelHold();
      }}
      onClick={event => {
        if (suppressClick.current && event.detail !== 0) { suppressClick.current = false; event.preventDefault(); return; }
        if (menuOpen) onMenu('');
        else onSelect(conversation.id);
      }} onFocus={event => {
        onFocusRow(conversation.id);
        if (event.currentTarget.matches(':focus-visible')) onPrefetch(conversation.id);
      }}
      onBlur={() => onCancelPrefetch(conversation.id)}
      onPointerEnter={event => { if (event.pointerType === 'mouse') onPrefetch(conversation.id); }}
      onPointerLeave={event => { cancelHold(); if (event.pointerType === 'mouse') onCancelPrefetch(conversation.id); }}
      aria-haspopup="menu" aria-expanded={menuOpen} aria-keyshortcuts="Shift+F10 ContextMenu"
      onKeyDown={event => {
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          event.preventDefault();
          open();
        }
      }}
      onContextMenu={event => { event.preventDefault(); open(); }}>
      <ConversationRowContent
        avatar={conversation.kind === 'channel' ? <Avatar identity={{ kind: 'user', id: conversation.id, name: label }} size={conversationAvatarSize} />
          : <ConversationLead conversation={conversation} label={label} snapshot={snapshot} locale={locale} size={conversationAvatarSize} render={renderAvatar} />}
        title={label} time={time} dateTime={at} byline={byline} preview={preview}
        badges={<UnreadBadge count={unread} manual={conversation.manualUnread} locale={locale} />} />
    </button>
    {notice ? <span className="tw-row-notice" role="status">{notice}</span> : null}
    {items ? <PopupMenu label={label} items={items} anchor={mainRef} align="end"
      onClose={restore => { onMenu(''); if (restore) mainRef.current?.focus(); }} /> : null}
  </li>;
}
