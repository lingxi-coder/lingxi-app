import { PanelTabs } from './SettingsLayout';
import { ChannelDirectory, ChannelPanelContent } from './ChannelManagement';
import { TeamSettingsPage } from './TeamSettingsPage';
import { ChatTopbarHeader, TopbarConnection } from './ChatTopbar';
import type { TeamsPanel } from './TeamSettingsSurface';
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type PointerEvent as ReactPointerEvent } from 'react';
import { useTeamsText } from './i18n.js';
import { TEAM_DUTIES, hasTeamDuty, type TeamMember } from './index.js';
import { Avatar, ConversationLead, Icon, TeamMark, type RenderAvatar } from './ui';
import { conversationLabel, panelParticipants, type TeamsSnapshot, type TeamsWorkspace } from './workspace.js';

export const DRAWER_MIN = 280;
export const DRAWER_MAX = 480;
export const DRAWER_DEFAULT = 360;

/** A drawer width kept within its limits. Anything that is not a finite number becomes the default. */
export const clampDrawerWidth = (width: number): number => Number.isFinite(width) ? Math.min(DRAWER_MAX, Math.max(DRAWER_MIN, Math.round(width))) : DRAWER_DEFAULT;
/** The drawer is on the right, so dragging its left edge to the left widens it. */
export const drawerWidthForDrag = (startWidth: number, startX: number, x: number): number => clampDrawerWidth(startWidth + (startX - x));
export function drawerWidthForKey(width: number, key: string, shift = false): number | undefined {
  const step = shift ? 48 : 16;
  if (key === 'ArrowLeft') return clampDrawerWidth(width + step);
  if (key === 'ArrowRight') return clampDrawerWidth(width - step);
  if (key === 'Home') return DRAWER_MIN;
  if (key === 'End') return DRAWER_MAX;
  return undefined;
}

export interface TeamDetailsDrawerProps {
  snapshot: TeamsSnapshot;
  workspace?: TeamsWorkspace;
  controller?: TeamsPanel;
  onInviteFriends?(): void;
  status?: ReactNode;
  /** The width in CSS pixels, when the host keeps it; otherwise the drawer does. */
  width?: number;
  defaultWidth?: number;
  onWidthChange?(width: number): void;
  onClose(): void;
  renderAvatar?: RenderAvatar;
  locale: string;
  onAddFriend?(member: TeamMember): void;
}

export function TeamDetailsDrawer({ snapshot, width: controlledWidth, defaultWidth, onWidthChange, onClose, renderAvatar, locale, onAddFriend, workspace, controller, onInviteFriends, status }: TeamDetailsDrawerProps) {
  const t = useTeamsText(locale);
  const id = useId();
  const embedded = !!workspace && !!controller;
  const [drawer, setDrawer] = useState<HTMLElement | null>(null);
  const [vertical, setVertical] = useState(false);
  const layoutButton = useRef<HTMLButtonElement>(null);
  const restoreLayoutFocus = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const teamPane = useRef<HTMLDivElement>(null);
  const manageButton = useRef<HTMLButtonElement>(null);
  const profileButton = useRef<HTMLButtonElement>(null);
  const moveTeamFocus = useRef<boolean>();
  const drag = useRef<{ x: number; width: number }>();
  const [ownWidth, setOwnWidth] = useState(() => clampDrawerWidth(defaultWidth ?? DRAWER_DEFAULT));
  const { conversation, directory, bots, uid } = snapshot;
  const hasConversation = !!conversation;
  const channel = conversation?.kind === 'channel';
  const showLegacyRoster = !embedded || !!conversation && !channel;
  const memberById = useMemo(() => showLegacyRoster ? new Map(directory.map(member => [member.uid, member])) : undefined,
    [directory, showLegacyRoster]);
  const scope = controller?.scope ?? 'conversation';
  const mode = controller?.mode ?? 'docked';
  const covering = mode === 'overlay' || mode === 'expanded';
  const team = snapshot.team;
  const [manageTeam, setManageTeam] = useState(false);
  const canManageTeam = TEAM_DUTIES.some(duty => hasTeamDuty(snapshot.detail?.team ?? team, duty));
  const teamOpen = controller?.target?.scope === 'team' ? controller.revision : undefined;
  const requestedTeamSection = controller?.target?.scope === 'team' ? controller.target.section : undefined;
  const setTeamMode = (managing: boolean) => {
    moveTeamFocus.current = managing;
    setManageTeam(managing);
  };
  useEffect(() => { setManageTeam(false); }, [team?.id]);
  useEffect(() => {
    if (teamOpen !== undefined) setManageTeam(requestedTeamSection !== undefined);
  }, [teamOpen, requestedTeamSection]);
  useEffect(() => {
    const managing = moveTeamFocus.current;
    if (managing === undefined) return;
    moveTeamFocus.current = undefined;
    if (scope !== 'team') return;
    const target = managing ? teamPane.current?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]') ?? profileButton.current
      : manageButton.current;
    (target ?? heading.current)?.focus({ preventScroll: true });
  }, [manageTeam, scope]);
  useEffect(() => {
    if (!restoreLayoutFocus.current) return;
    restoreLayoutFocus.current = false;
    layoutButton.current?.focus({ preventScroll: true });
  }, [mode]);
  useEffect(() => {
    if (controller && !controller.open || !hasConversation && !embedded) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    heading.current?.focus({ preventScroll: true });
    return () => { if (!embedded && opener?.isConnected) opener.focus({ preventScroll: true }); };
  }, [hasConversation, embedded, controller?.open]);
  useEffect(() => {
    if (!drawer || typeof ResizeObserver === 'undefined') return;
    const measure = () => setVertical(drawer.clientWidth >= 42 * (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16));
    const observer = new ResizeObserver(measure);
    observer.observe(drawer);
    measure();
    return () => observer.disconnect();
  }, [drawer, mode]);
  if (!conversation && (!embedded || !team)) return null;

  const width = clampDrawerWidth(controlledWidth ?? ownWidth);
  const setWidth = (next: number) => {
    const value = clampDrawerWidth(next);
    if (controlledWidth === undefined) setOwnWidth(value);
    if (value !== width) onWidthChange?.(value);
  };
  const resizeDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    drag.current = { x: event.clientX, width };
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* A pointer can end before capture. */ }
  };
  const resizeMove = (event: ReactPointerEvent<HTMLDivElement>) => { if (drag.current) setWidth(drawerWidthForDrag(drag.current.width, drag.current.x, event.clientX)); };
  const resizeUp = () => { drag.current = undefined; };
  const resizeKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const next = drawerWidthForKey(width, event.key, event.shiftKey);
    if (next === undefined) return;
    event.preventDefault();
    setWidth(next);
  };

  const label = conversation ? conversationLabel(conversation, directory, uid, { bots, locale }) : team?.name ?? '';
  const people = showLegacyRoster && conversation ? panelParticipants(conversation, snapshot, locale) : [];
  const memberCount = channel && !showLegacyRoster ? (conversation.participants.length
    ? conversation.participants.filter(id => id.startsWith('user:')).length : directory.length)
    : people.filter(person => person.kind === 'user').length;
  const count = t(memberCount === 1 ? 'teams_members_count_one_fmt' : 'teams_members_count_other_fmt', memberCount);
  const detailsLabel = t(scope === 'team' ? 'tw_team_settings' : channel ? embedded ? 'tw_channel_details_settings' : 'tw_channel_details' : 'teams_conversation_details');
  const teamSection = requestedTeamSection;
  const title = scope === 'team' ? team?.name ?? label : label;
  const header = <header className={covering ? 'tw-conv-head tw-drawer-head' : 'tw-drawer-head'}>
    {scope === 'team' && team ? <TeamMark id={team.id} name={team.name} avatar={snapshot.detail?.profile?.avatar} />
      : conversation ? <ConversationLead conversation={conversation} label={label} snapshot={snapshot} locale={locale} size={40} render={renderAvatar} /> : null}
    <div className="tw-drawer-title"><h2 ref={heading} tabIndex={-1} title={embedded ? title : undefined}>{title}</h2>
      <p>{scope === 'team' && team ? t(team.memberCount === 1 ? 'teams_members_count_one_fmt' : 'teams_members_count_other_fmt', team.memberCount)
        : channel ? `${t('teams_conversation_channel')} · ${count}` : count}</p></div>
    {covering && workspace ? <TopbarConnection snapshot={snapshot} workspace={workspace} locale={locale} /> : null}
    {controller && mode !== 'overlay' ? <button ref={layoutButton} type="button" className="tw-icon-btn"
      aria-label={t(mode === 'expanded' ? 'tw_panel_restore' : 'tw_panel_expand')} onClick={() => {
        restoreLayoutFocus.current = true;
        controller.setExpanded(mode !== 'expanded');
      }}><Icon name={mode === 'expanded' ? 'collapse' : 'expand'} /></button> : null}
    <button type="button" className="tw-icon-btn" aria-label={t(mode === 'overlay' ? conversation ? 'tw_panel_back_chat' : 'tw_panel_back_home' : 'tw_team_close_details')} onClick={onClose}>
      <Icon name={mode === 'overlay' ? 'chevronLeft' : 'x'} />
    </button>
  </header>;
  return <aside ref={setDrawer} className="tw-scope tw-drawer" role="complementary" aria-label={detailsLabel} id={controller?.id} hidden={controller ? !controller.open : undefined} style={covering ? undefined : { width }} onKeyDown={event => {
    if (event.key === 'Escape' && !event.defaultPrevented && !(event.target as HTMLElement | undefined)?.closest?.('dialog') && !document.querySelector?.('dialog[open]')) { event.stopPropagation(); onClose(); }
  }}>
    {!covering ? <div className="tw-resize" role="separator" aria-orientation="vertical" aria-label={t('tw_team_resize')}
      aria-valuemin={DRAWER_MIN} aria-valuemax={DRAWER_MAX} aria-valuenow={width} tabIndex={0}
      onPointerDown={resizeDown} onPointerMove={resizeMove} onPointerUp={resizeUp} onPointerCancel={resizeUp}
      onLostPointerCapture={resizeUp} onKeyDown={resizeKey} /> : null}
    {covering ? <ChatTopbarHeader>{header}</ChatTopbarHeader> : header}
    {embedded && conversation ? <PanelTabs scope id={id} className="tw-tabs tw-drawer-scope" label={t('tw_panel_scope')}
      items={[{ id: 'conversation', text: t(channel ? 'teams_conversation_channel' : 'drawer_tab_chat') }, { id: 'team', text: t('tw_team') }]}
      active={scope} onSelect={next => controller?.setScope(next)} /> : null}
    {channel && !embedded ? <div className="tw-tabs" role="tablist" aria-label={detailsLabel}>
      <button type="button" role="tab" className="tw-tab" id={`${id}-members`} aria-selected="true" aria-controls={`${id}-people`}>{t('teams_members')}</button>
    </div> : null}
    <div className="tw-drawer-body" {...(channel && !embedded ? { role: 'tabpanel', id: `${id}-people`, 'aria-labelledby': `${id}-members`, tabIndex: 0 } : {})}>
      {workspace && team ? <div ref={teamPane} hidden={scope !== 'team'} {...(conversation ? { role: 'tabpanel', id: id + '-body-team', 'aria-labelledby': id + '-team' } : {})}>
        {manageTeam && (canManageTeam || teamSection === 'bots') ? <>
          <button ref={profileButton} type="button" className="tw-link tw-settings-back" onClick={() => setTeamMode(false)}>{t('tw_back_profile')}</button>
          <TeamSettingsPage key={`${snapshot.uid}:${team.id}:${team.generation}`} embedded visible={controller?.open && scope === 'team'} workspace={workspace} snapshot={snapshot} locale={locale} initialSection={teamSection} sectionRequest={controller?.target?.scope === 'team' ? controller.revision : undefined} vertical={vertical}
            renderAvatar={renderAvatar} status={status} botsOnly={!canManageTeam} onClose={() => setTeamMode(false)} onOpenChat={() => controller?.finishNavigation(workspace.getSnapshot().selectedConversationId)} onAddFriend={onAddFriend} onInviteFriends={onInviteFriends} />
        </> : <div className="tw-profile-content">
          {status}
          {snapshot.detail?.profile?.description ? <p className="tw-profile-description">{snapshot.detail.profile.description}</p> : null}
          {canManageTeam ? <button ref={manageButton} type="button" className="tw-primary" onClick={() => setTeamMode(true)}>{t('teams_settings_manage_team')}</button> : null}
          {controller?.open && scope === 'team' ? <ChannelDirectory key={JSON.stringify([snapshot.uid, team.id, team.generation])}
            workspace={workspace} snapshot={snapshot} locale={locale} navigationRevision={controller.revision} onOpen={(id, channelGeneration) => {
            workspace.openConversation(team.id, id, { joined: true, channelGeneration }); controller.finishNavigation(id);
          }} /> : null}
          {scope === 'team' ? <>
            <h3>{t('teams_members')}</h3>
            <ul className="tw-channel-roster">{snapshot.directory.map(member => <li key={member.uid}>
              <Avatar identity={{ kind: 'user', id: member.uid, name: member.displayName }} size={32} render={renderAvatar} />
              <div className="tw-person-text"><b>{member.displayName}</b><small>{t(member.role === 'owner' ? 'teams_owner' : member.role === 'admin' ? 'teams_admin' : 'teams_member')}</small></div>
              {member.uid !== uid && onAddFriend ? <button type="button" onClick={() => onAddFriend(member)}>{t('friends_add')}</button> : null}
            </li>)}</ul>
          </> : null}
          {!canManageTeam ? <TeamSettingsPage embedded visible={false} workspace={workspace} snapshot={snapshot} locale={locale}
            profileActionsOnly onClose={onClose} onOpenChat={() => {}} /> : null}
        </div>}
      </div> : null}
      {workspace && conversation && channel ? <div hidden={scope !== 'conversation'} role="tabpanel" id={id + '-body-conversation'} aria-labelledby={id + '-conversation'}>
        <ChannelPanelContent key={conversation.id} vertical={vertical} onAddFriend={onAddFriend} visible={controller?.open && scope === 'conversation'} workspace={workspace} snapshot={snapshot} conversation={conversation} locale={locale} renderAvatar={renderAvatar} />
      </div> : null}
      {showLegacyRoster ? <div hidden={embedded && scope !== 'conversation'} {...(embedded ? { role: 'tabpanel', id: id + '-body-conversation', 'aria-labelledby': id + '-conversation' } : {})}><ul className="tw-people" aria-label={t('teams_members')}>
        {people.map(person => {
          const member = person.kind === 'user' && !person.self ? memberById?.get(person.id) : undefined;
          const identity = <>
            <Avatar identity={person} size={40} render={renderAvatar} />
            <div className="tw-person-text"><b>{person.name}</b>{person.self && person.name !== t('teams_you') ? <small>{t('teams_you')}</small>
              : person.kind === 'bot' ? <small>{t('teams_bot_tag')}</small> : null}</div>
          </>;
          return <li key={`${person.kind}:${person.id}`}>
            {member && onAddFriend ? <details className="tw-member-actions">
              <summary className="tw-person-row" aria-label={`${person.name} · ${t('tw_more')}`}>
                {identity}<span className="tw-person-more"><Icon name="more" /></span>
              </summary>
              <div className="tw-person-actions"><button type="button" onClick={() => onAddFriend(member)}>{t('friends_add')}</button></div>
            </details> : <div className="tw-person-row">{identity}</div>}
          </li>;
        })}
      </ul></div> : null}
    </div>
  </aside>;
}
