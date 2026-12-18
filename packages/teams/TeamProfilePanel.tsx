import { MemberStatus, useMemberPresence } from './MemberPresence';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ChannelDirectory } from './ChannelManagement';
import { TEAM_DUTIES, hasTeamDuty, type TeamMember } from './index';
import { TeamSettingsPage } from './TeamSettingsPage';
import type { TeamsPanel } from './TeamSettingsSurface';
import { useTeamsText } from './i18n';
import type { RenderAvatar } from './ui';
import { MemberAvatar } from './ConversationPeople';
import type { TeamsSnapshot, TeamsWorkspace } from './workspace';

interface TeamProfilePanelProps {
  controller: TeamsPanel;
  workspace: TeamsWorkspace;
  snapshot: TeamsSnapshot;
  locale: string;
  vertical?: boolean;
  renderAvatar?: RenderAvatar;
  status?: ReactNode;
  onAddFriend?(member: TeamMember): void;
  onInviteFriends?(): void;
  onOpenSettings?(opener: HTMLButtonElement): void;
}

export function TeamProfilePanel({ controller, workspace, snapshot, locale, vertical,
  renderAvatar, status, onAddFriend, onInviteFriends, onOpenSettings }: TeamProfilePanelProps) {
  const t = useTeamsText(locale);
  const { team, uid, directory } = snapshot;
  const { section, revision } = controller.teamRequest ?? {};
  const [override, setOverride] = useState<{ revision: number | undefined; managing: boolean }>();
  const managing = override && override.revision === revision
    ? override.managing : section !== undefined;
  const canManage = TEAM_DUTIES.some(duty => hasTeamDuty(snapshot.detail?.team ?? team, duty));
  const visible = controller.open && controller.scope === 'team';
  const manageButton = useRef<HTMLButtonElement>(null), backButton = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const moveFocus = useRef(false);
  const showManagement = managing && (canManage || section === 'bots');
  const presence = useMemberPresence(workspace, snapshot, visible && !showManagement);
  useLayoutEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    if (!visible) return;
    const activeSection = panel.current?.querySelector<HTMLButtonElement>(
      '.tw-settings-nav [aria-selected="true"], .tw-settings-nav [aria-current="page"]',
    );
    (showManagement ? activeSection ?? backButton.current : manageButton.current)?.focus({ preventScroll: true });
  }, [showManagement, visible]);

  function setManaging(next: boolean) {
    moveFocus.current = true;
    setOverride({ revision, managing: next });
  }

  if (!team) return null;
  if (showManagement) return <div ref={panel} className="tw-team-management">
    <button ref={backButton} type="button" className="tw-link tw-settings-back" onClick={() => setManaging(false)}>{t('tw_back_profile')}</button>
    <TeamSettingsPage embedded visible={visible} workspace={workspace} snapshot={snapshot} locale={locale}
      initialSection={section} sectionRequest={revision} vertical={vertical} renderAvatar={renderAvatar}
      status={status} botsOnly={!canManage} onClose={() => setManaging(false)}
      onOpenChat={() => controller.finishNavigation(workspace.getSnapshot().selectedConversationId)}
      onAddFriend={onAddFriend} onInviteFriends={onInviteFriends} />
  </div>;

  return <div className="tw-profile-content">
    {status}
    {snapshot.detail?.profile?.description ? <p className="tw-profile-description">{snapshot.detail.profile.description}</p> : null}
    {canManage ? <button ref={manageButton} type="button" className="tw-primary"
      aria-haspopup={onOpenSettings ? 'dialog' : undefined}
      onClick={event => onOpenSettings ? onOpenSettings(event.currentTarget) : setManaging(true)}>{t('teams_settings_manage_team')}</button> : null}
    {visible ? <>
      <ChannelDirectory workspace={workspace} snapshot={snapshot} locale={locale} navigationRevision={controller.revision}
        onOpen={(id, channelGeneration) => {
          workspace.openConversation(team.id, id, { joined: true, channelGeneration });
          controller.finishNavigation(id);
        }} />
      <h3>{t('teams_members')}</h3>
      <ul className="tw-channel-roster">{directory.map(member => <li key={member.uid}>
        <MemberAvatar identity={{ kind: 'user', id: member.uid, name: member.displayName }} size={32} render={renderAvatar} />
        <div className="tw-person-text"><b>{member.displayName}</b><MemberStatus presence={presence} uid={member.uid} locale={locale} /><small>{t(member.role === 'owner' ? 'teams_owner' : member.role === 'admin' ? 'teams_admin' : 'teams_member')}</small></div>
        {member.uid !== uid && onAddFriend ? <button type="button" aria-haspopup="dialog"
          onClick={() => onAddFriend(member)}>{t('friends_menu_view_profile')}</button> : null}
      </li>)}</ul>
    </> : null}
    {!canManage ? <TeamSettingsPage embedded visible={false} workspace={workspace} snapshot={snapshot} locale={locale}
      profileActionsOnly onClose={controller.close} onOpenChat={() => {}} /> : null}
  </div>;
}
