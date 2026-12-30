import { DataPermissions } from './ConversationData.js';
import { useBotNames, useMemberPresence } from './MemberPresence';
import { PanelTabs } from './SettingsLayout';
import { channelAdmins, ChannelPanelContent } from './ChannelManagement';
import { ChannelRoster, ConversationPeople } from './ConversationPeople';
import { conversationShareLink } from './share';
import { ShareLinkButton } from './ShareLinkButton';
import { TeamProfilePanel } from './TeamProfilePanel';
import { BotPanelMount, ChatTopbarHeader } from './ChatTopbar';
import type { TeamsPanel } from './TeamSettingsSurface';
import { useContext, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type PointerEvent as ReactPointerEvent } from 'react';
import { useTeamsText } from './i18n.js';
import type { TeamMember } from './index.js';
import { ConversationLead, Icon, TeamMark, type RenderAvatar } from './ui';
import { conversationLabel, conversationParticipants, firstById, panelParticipants, type TeamsSnapshot, type TeamsWorkspace } from './workspace.js';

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
  conversationOnly?: boolean;
  onOpenSettings?(opener: HTMLButtonElement): void;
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

export function TeamDetailsDrawer({ snapshot, width: controlledWidth, defaultWidth, onWidthChange, onClose, renderAvatar, locale, onAddFriend, workspace, controller, conversationOnly, onOpenSettings, onInviteFriends, status }: TeamDetailsDrawerProps) {
  const t = useTeamsText(locale);
  const id = useId();
  const mountBotPanel = useContext(BotPanelMount);
  const embedded = !!workspace && !!controller && !conversationOnly;
  const [drawer, setDrawer] = useState<HTMLElement | null>(null);
  const [vertical, setVertical] = useState(false);
  const layoutButton = useRef<HTMLButtonElement>(null);
  const restoreLayoutFocus = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const drag = useRef<{ x: number; width: number }>();
  const [ownWidth, setOwnWidth] = useState(() => clampDrawerWidth(defaultWidth ?? DRAWER_DEFAULT));
  const { conversation, directory, uid } = snapshot;
  const bots = useBotNames(snapshot.bots);
  const hasConversation = !!conversation;
  const channel = conversation?.kind === 'channel';
  const showRoster = !embedded || !!conversation && !channel;
  const roster = useMemo(() => {
    if (!conversationOnly || !channel) return;
    const members = firstById(directory, member => member.uid);
    const people = conversation.participants.length
      ? conversationParticipants(conversation, members, firstById(bots, bot => bot.sharedBotId), uid, locale)
      : panelParticipants(conversation, { directory, bots, uid }, locale);
    return { people, members, admins: channelAdmins(directory, new Set(conversation.participants), conversation.channelGrants) };
  }, [conversationOnly, channel, conversation, directory, bots, uid, locale]);
  const scope = embedded ? controller.scope : 'conversation';
  const mode = controller?.mode ?? 'docked';
  const covering = mode === 'overlay' || mode === 'expanded';
  const team = snapshot.team;
  const people = useMemo(() => roster?.people ?? (showRoster && conversation
    ? panelParticipants(conversation, { directory, bots, uid }, locale) : []),
  [roster, showRoster, conversation, directory, bots, uid, locale]);
  const presence = useMemberPresence(workspace, snapshot, showRoster && scope === 'conversation' && !!conversation, people);
  useEffect(() => {
    if (!restoreLayoutFocus.current) return;
    restoreLayoutFocus.current = false;
    layoutButton.current?.focus({ preventScroll: true });
  }, [mode]);
  useEffect(() => {
    if (controller && !controller.open || !hasConversation && !embedded) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    heading.current?.focus({ preventScroll: true });
    return () => { if (!controller && opener?.isConnected) opener.focus({ preventScroll: true }); };
  }, [hasConversation, embedded, controller?.open, !!controller]);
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

  const label = conversation ? conversationLabel(conversation, directory, uid, { bots: snapshot.bots, locale }) : team?.name ?? '';
  const memberCount = channel && !showRoster ? (conversation.participants.length
    ? conversation.participants.filter(id => id.startsWith('user:')).length : directory.length)
    : people.filter(person => person.kind === 'user').length;
  const count = t(memberCount === 1 ? 'teams_members_count_one_fmt' : 'teams_members_count_other_fmt', memberCount);
  const detailsLabel = t(scope === 'team' ? 'tw_team_settings' : channel ? embedded ? 'tw_channel_details_settings' : 'tw_channel_details' : 'teams_conversation_details');
  const title = scope === 'team' ? team?.name ?? label : label;
  const channelDetails = channel && scope === 'conversation';
  const toolsFor = scope === 'conversation' && conversation?.kind !== 'bot_dm' ? conversation : undefined;
  const link = toolsFor && team && conversationShareLink(team.id, toolsFor);
  const subtitle = scope === 'team' && team ? t(team.memberCount === 1 ? 'teams_members_count_one_fmt' : 'teams_members_count_other_fmt', team.memberCount)
    : channel ? `${t('teams_conversation_channel')} · ${count}` : count;
  const avatar = scope === 'team' && team ? <TeamMark id={team.id} name={team.name} avatar={snapshot.detail?.profile?.avatar} />
    : conversation ? <ConversationLead conversation={conversation} label={label} snapshot={snapshot} locale={locale} size={channelDetails ? 32 : 40} render={renderAvatar} /> : null;
  const header = <header className={covering ? 'tw-conv-head tw-drawer-head' : 'tw-drawer-head'}>
    {embedded && conversation && team ? <span className="tw-drawer-avatar">{avatar}</span> : avatar}
    <div className="tw-drawer-title" data-single-line={embedded || undefined}>
      <h2 ref={heading} tabIndex={-1} title={title}>{title}</h2>
      <p title={embedded ? subtitle : undefined}>{subtitle}</p>
    </div>
    {controller && mode !== 'overlay' ? <button ref={layoutButton} type="button" className="tw-icon-btn"
      aria-label={t(mode === 'expanded' ? 'tw_panel_restore' : 'tw_panel_expand')} onClick={() => {
        restoreLayoutFocus.current = true;
        controller.setExpanded(mode !== 'expanded');
      }}><Icon name={mode === 'expanded' ? 'collapse' : 'expand'} /></button> : null}
    <button type="button" className="tw-icon-btn" aria-label={t(mode === 'overlay' ? conversation ? 'tw_panel_back_chat' : 'tw_panel_back_home' : 'tw_team_close_details')} onClick={onClose}>
      <Icon name={mode === 'overlay' ? 'chevronLeft' : 'x'} />
    </button>
  </header>;
  return <aside ref={setDrawer} className="tw-scope tw-drawer" data-channel-details={channelDetails || undefined} role="complementary" aria-label={detailsLabel} id={controller?.id} hidden={controller ? !controller.open : undefined} style={covering ? undefined : { width }} onKeyDown={event => {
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
    <div className="tw-drawer-body">
      {conversationOnly && conversation?.description ? <p className="tw-profile-description">{conversation.description}</p> : null}
      {toolsFor && (link || onOpenSettings || workspace?.api.datasets) ? <div className="tw-channel-tools">
        {onOpenSettings ? <button type="button" aria-haspopup="dialog" onClick={event => onOpenSettings(event.currentTarget)}>
          <Icon name="sliders" size={16} />{t(channel ? 'tw_channel_settings' : 'tw_conversation_settings')}
        </button> : null}
        {workspace?.api.datasets && team && !snapshot.offline && <DataPermissions
          key={JSON.stringify([uid, team.id, team.generation, toolsFor.id, toolsFor.channelMemberGenerations?.['user:' + uid]])}
          participantName={id => directory.find(member => member.uid === id)?.displayName || id}
          scope={{ teamId: team.id, generation: team.generation, conversationId: toolsFor.id }}
          title={channel ? team.name + ' · ' + label : label} api={workspace.api} locale={locale} />}
        {link ? <ShareLinkButton showLabel key={link} link={link} title={label} locale={locale} /> : null}
      </div> : null}
      {embedded && workspace && team && controller ? <div hidden={scope !== 'team'} {...(conversation ? { role: 'tabpanel', id: id + '-body-team', 'aria-labelledby': id + '-team' } : {})}>
        <TeamProfilePanel key={JSON.stringify([snapshot.uid, team.id, team.generation])} controller={controller} workspace={workspace}
          snapshot={snapshot} locale={locale} vertical={vertical} renderAvatar={renderAvatar}
          status={status} onAddFriend={onAddFriend} onInviteFriends={onInviteFriends} onOpenSettings={onOpenSettings} />
      </div> : null}
      {embedded && workspace && conversation && channel ? <div hidden={scope !== 'conversation'} role="tabpanel" id={id + '-body-conversation'} aria-labelledby={id + '-conversation'}>
        <ChannelPanelContent key={conversation.id} vertical={vertical} onAddFriend={onAddFriend} visible={controller?.open && scope === 'conversation'} workspace={workspace} snapshot={snapshot} conversation={conversation} locale={locale} renderAvatar={renderAvatar} />
      </div> : null}
      {roster ? <ChannelRoster presence={presence} {...roster} selfRole={team?.role} locale={locale} renderAvatar={renderAvatar} onAddFriend={onAddFriend} />
      : showRoster ? <div hidden={embedded && scope !== 'conversation'} {...(embedded ? { role: 'tabpanel', id: id + '-body-conversation', 'aria-labelledby': id + '-conversation' } : {})}>
        {conversation?.kind === 'bot_dm' ? <div ref={mountBotPanel} /> : null}
        {conversationOnly ? <h3 className="tw-drawer-members-heading">{t('teams_members')}</h3> : null}
        <ConversationPeople presence={presence} people={people} directory={directory} locale={locale} renderAvatar={renderAvatar} onAddFriend={onAddFriend} />
      </div> : null}
    </div>
  </aside>;
}
