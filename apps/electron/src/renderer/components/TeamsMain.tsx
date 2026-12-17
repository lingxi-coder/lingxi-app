import { lazy, Suspense, useMemo, useState } from 'react';
import type { TeamMember } from '../../../../../packages/teams';
import { InviteFriendsDialog, InviteNotice, MemberFriendDialog } from '../../../../../packages/teams/friend-dialogs';
import { HostedServices, type HostedServicesProps } from '../../../../../packages/teams/HostedServices';
import { serviceLink, type HostedServicesApi } from '../../../../../packages/teams/hosted-service';
import type { ChannelInvite } from '../../../../../packages/teams/channel-settings';
import type { ChannelPostTarget } from '../../../../../packages/teams/share';
import { useTeamsText } from '../../../../../packages/teams/i18n';
import type { TeamsDrawer } from '../bridge/useTeamsDrawer';
import { DesktopTeamVoice } from './DesktopTeamVoice';
import { TeamConversationView } from '../../../../../packages/teams/TeamConversationView';
import { TeamLoadingFallback } from '../../../../../packages/teams/TeamLoading';
import { TeamSettingsSurface, type TeamsPanel } from '../../../../../packages/teams/TeamSettingsSurface';
import type { UseFriends } from '../../../../../packages/teams/useFriendsWorkspace';
import type { UseTeams } from '../../../../../packages/teams/useTeamsWorkspace';
import { Dialog } from '../../../../../packages/teams/ui';
import { renderTeamAvatar } from './TeamAvatar';
import { renderTeamMarkdown } from './TeamMarkdown';
import { TeamsSignIn } from './TeamsSignIn';
import type { InboxNoticeTarget } from '../../../../../packages/inbox/contracts';

const TeamSettingsDialog = lazy(() => import('../../../../../packages/teams/TeamSettingsDialog').then(module => ({ default: module.TeamSettingsDialog })));
const TeamDetailsDrawer = lazy(() => import('../../../../../packages/teams/TeamDetailsDrawer').then(module => ({ default: module.TeamDetailsDrawer })));
const ChannelJoinDialog = lazy(() => import('../../../../../packages/teams/ChannelManagement').then(module => ({ default: module.ChannelJoinDialog })));

/**
 * The Teams page: the open conversation, its details panel, and the settings window. The sidebar
 * (`TeamsSidebar`) is the other half; both read the one workspace the window holds. The conversation UI
 * loads when the Teams page is first shown.
 * A member of the team can be added as a friend (D15) and, by a manager, friends can be invited to it (D26) once the window has a
 * Friends workspace. `locale` orders the friends of the picker as the Friends list is ordered (D5).
 */
export function TeamsMain({ teams, friends, locale, settings, details, drawer, services, inboxTarget, notificationTarget, sharedPost, onExitPost,
  channelInvite, channelInviteVisible, channelTeamCode, isCurrentChannelInvite, onChannelInviteHandled, onChannelInviteDismissed,
  onChannelTeamCodeUsed, onResumeChannelInvite, onCloseServices, onVisibleService, onOpenFriendChat }: { teams: UseTeams; friends: UseFriends; locale: string;
  settings: TeamsPanel;
  details: TeamsPanel;
  drawer: TeamsDrawer;
  inboxTarget?: { serviceId: string; sessionId: string };
  onVisibleService?: HostedServicesProps['onVisibleSession'];
  onOpenFriendChat?(): void;
  notificationTarget?: InboxNoticeTarget;
  sharedPost?: ChannelPostTarget; onExitPost?(): void;
  channelInvite?: ChannelInvite; channelInviteVisible?: boolean; channelTeamCode?: string; isCurrentChannelInvite?(invite: ChannelInvite): boolean;
  onChannelInviteHandled?(): void; onChannelInviteDismissed?(): void; onChannelTeamCodeUsed?(): void; onResumeChannelInvite?(): void;
  /** Bot services are shown in place of the Team. */ services: boolean; onCloseServices(): void }) {
  const { workspace, snapshot, signedIn } = teams;
  const t = useTeamsText(locale);
  const [adding, setAdding] = useState<{ scope: string; member: TeamMember }>();
  const [inviting, setInviting] = useState<string>();
  const [invited, setInvited] = useState<{ scope: string; names: string[] }>();
  // One object for as long as the account's workspace lives: the services page reads again whenever it changes.
  const servicesApi = useMemo<HostedServicesApi | undefined>(() => {
    const api = workspace?.api;
    return api?.services && api.serviceMessages ? { services: api.services, serviceMessages: api.serviceMessages, localBots: api.localBots, publishLocalBot: api.publishLocalBot, hostStatus: api.hostStatus } : undefined;
  }, [workspace]);
  if (!signedIn) return <TeamsSignIn />;
  if (!workspace || !snapshot) return <TeamLoadingFallback locale={locale} />;
  if (services && servicesApi) return (
    <div className="teams-page">
      <div className="teams-conversation" style={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        <div style={{ flex: 1, minHeight: 0 }}>
          <HostedServices key={snapshot.uid} api={servicesApi} uid={snapshot.uid} locale={locale}
            notificationTarget={notificationTarget}
            initialServiceId={inboxTarget?.serviceId} initialSessionId={inboxTarget?.sessionId}
            onVisibleSession={onVisibleService}
            renderMarkdown={renderTeamMarkdown} link={id => serviceLink('https://lingxios.net', id)} onBackToTeams={onCloseServices} />
        </div>
      </div>
    </div>
  );
  const memberScope = JSON.stringify([snapshot.uid, snapshot.team?.id, snapshot.team?.generation]);
  const addingCurrent = adding?.scope === memberScope && snapshot.directory.some(member =>
    member.uid === adding.member.uid && member.generation === adding.member.generation) ? adding : undefined;
  const currentInvite = inviting === memberScope;
  const currentChannelInvite = channelInviteVisible === false ? undefined : channelInvite;
  const dismissChannelInvite = onChannelInviteDismissed ?? onChannelInviteHandled;
  const addFriend = friends.workspace ? (member: TeamMember) => setAdding({ scope: memberScope, member }) : undefined;
  const status = invited?.scope === memberScope ? <InviteNotice names={invited.names} locale={locale} onDone={() => setInvited(undefined)} /> : null;
  const loading = <p role="status">{t('teams_loading')}</p>;
  const isChannel = snapshot.conversation?.kind === 'channel';
  const conversationTarget = snapshot.conversation
    ? { scope: 'conversation' as const, teamId: snapshot.selectedTeamId, conversationId: snapshot.conversation.id } : undefined;
  const detailsTitle = t(!snapshot.conversation ? 'teams_team_details' : isChannel ? 'tw_channel_details' : 'teams_conversation_details');
  const settingsTitle = t(settings.target?.scope === 'team' ? 'tw_team_settings' : isChannel ? 'tw_channel_settings' : 'tw_conversation_settings');
  const finishSettingsNavigation = (id: string) => {
    if (id) details.followSelection(snapshot.selectedTeamId, id);
    else details.dismiss();
    settings.finishNavigation(id);
  };
  return (
    <div className="teams-page">
      <TeamSettingsSurface connection={{ workspace, snapshot, locale }} controller={details} panel={details.open ? <Suspense fallback={
        <aside id={details.id} className="tw-scope tw-drawer" aria-label={detailsTitle}
          style={details.covered ? undefined : { width: drawer.width ?? 360 }}>
          <div className="tw-drawer-body">{loading}
            <button type="button" autoFocus={details.covered} onClick={details.close}>{t('common_close')}</button>
          </div>
        </aside>
      }>
        <TeamDetailsDrawer conversationOnly={!!snapshot.conversation}
          onOpenSettings={opener => settings.show(conversationTarget ?? { scope: 'team', teamId: snapshot.selectedTeamId }, opener)}
          onInviteFriends={friends.workspace ? () => setInviting(memberScope) : undefined} controller={details} workspace={workspace} snapshot={snapshot} locale={locale}
          renderAvatar={renderTeamAvatar} onClose={details.close} onAddFriend={addFriend} width={drawer.width} onWidthChange={drawer.setWidth} />
      </Suspense> : undefined}>
        <div className="teams-conversation" ref={settings.setSurface}>
          {!settings.open ? status : null}
          {channelInvite && !currentChannelInvite && onResumeChannelInvite ? <button type="button" className="tw-link" onClick={onResumeChannelInvite}>{t('teams_settings_resume_channel_invite')}</button> : null}
          <DesktopTeamVoice><TeamConversationView onOpenMember={addFriend} workspace={workspace} snapshot={snapshot} locale={locale} notificationTarget={notificationTarget} renderAvatar={renderTeamAvatar} renderMarkdown={renderTeamMarkdown} showMemberHome={false}
            sharedPostId={sharedPost && sharedPost.teamId === snapshot.team?.id && sharedPost.conversationId === snapshot.conversation?.id ? sharedPost.postId : undefined} onExitPost={onExitPost}
            panelId={details.id} covered={details.covered || settings.open || !!addingCurrent || currentInvite || !!currentChannelInvite}
            onOpenConversationSettings={opener => { if (conversationTarget) settings.show(conversationTarget, opener); }}
            detailsOpen={details.open} onToggleDetails={opener => {
              details.toggle(conversationTarget ?? { scope: 'team', teamId: snapshot.selectedTeamId }, opener);
            }} /></DesktopTeamVoice>
        </div>
      </TeamSettingsSurface>
      {settings.open ? <Suspense fallback={<div className="tw-scope">
        <Dialog id={settings.id} title={settingsTitle} closeLabel={t('common_close')} onClose={settings.close}>{loading}</Dialog>
      </div>}>
        <TeamSettingsDialog controller={settings} workspace={workspace} snapshot={snapshot} locale={locale}
          renderAvatar={renderTeamAvatar} status={status} onNavigate={finishSettingsNavigation}
          onAddFriend={addFriend} onInviteFriends={friends.workspace ? () => setInviting(memberScope) : undefined} />
      </Suspense> : null}
      {currentChannelInvite && dismissChannelInvite ? <Suspense fallback={<div className="tw-scope">
        <Dialog title={t('teams_settings_channel_join')} closeLabel={t('common_close')} onClose={dismissChannelInvite}>{loading}</Dialog>
      </div>}>
        <ChannelJoinDialog key={currentChannelInvite.code} workspace={workspace} snapshot={snapshot} locale={locale} invite={currentChannelInvite}
          teamCode={channelTeamCode} friendsWorkspace={friends.workspace} onTeamCodeUsed={onChannelTeamCodeUsed}
          isCurrent={isCurrentChannelInvite ? () => isCurrentChannelInvite(currentChannelInvite) : undefined}
          onClose={dismissChannelInvite} onJoined={onChannelInviteHandled} />
      </Suspense> : null}
      {addingCurrent && friends.workspace && snapshot.team ? <MemberFriendDialog key={memberScope} workspace={friends.workspace} locale={locale} teamId={snapshot.team.id} member={addingCurrent.member} onOpenChat={onOpenFriendChat}
        renderAvatar={renderTeamAvatar} onClose={() => setAdding(current => current === addingCurrent ? undefined : current)} /> : null}
      {currentInvite && friends.workspace && snapshot.team ? <InviteFriendsDialog key={memberScope} workspace={friends.workspace} locale={locale} team={snapshot.team} members={snapshot.directory}
        renderAvatar={renderTeamAvatar} refreshMembers={() => void workspace.refresh()} onClose={names => { setInviting(undefined); setInvited(names.length ? { scope: memberScope, names } : undefined); }} /> : null}
    </div>
  );
}
