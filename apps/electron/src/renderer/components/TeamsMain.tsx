import { lazy, Suspense, useMemo, useState } from 'react';
import type { TeamMember } from '../../../../../packages/teams';
import { InviteFriendsDialog, InviteNotice, MemberFriendDialog } from '../../../../../packages/teams/friend-dialogs';
import { HostedServices, type HostedServicesProps } from '../../../../../packages/teams/HostedServices';
import { serviceLink, type HostedServicesApi } from '../../../../../packages/teams/hosted-service';
import type { ChannelInvite } from '../../../../../packages/teams/channel-settings';
import type { ChannelPostTarget } from '../../../../../packages/teams/share';
import { useTeamsText } from '../../../../../packages/teams/i18n';
import { DesktopTeamVoice } from './DesktopTeamVoice';
import { TeamConversationView } from '../../../../../packages/teams/TeamConversationView';
import { TeamSettingsSurface, type TeamsPanel } from '../../../../../packages/teams/TeamSettingsSurface';
import type { UseFriends } from '../../../../../packages/teams/useFriendsWorkspace';
import type { UseTeams } from '../../../../../packages/teams/useTeamsWorkspace';
import type { TeamsDrawer } from '../bridge/useTeamsDrawer';
import { Dialog } from '../../../../../packages/teams/ui';
import { tr } from '../i18n/locale';
import { renderTeamAvatar } from './TeamAvatar';
import { renderTeamMarkdown } from './TeamMarkdown';
import { TeamsSignIn } from './TeamsSignIn';
import type { InboxNoticeTarget } from '../../../../../packages/inbox/contracts';

const TeamDetailsDrawer = lazy(() => import('../../../../../packages/teams/TeamDetailsDrawer').then(module => ({ default: module.TeamDetailsDrawer })));
const ChannelJoinDialog = lazy(() => import('../../../../../packages/teams/ChannelManagement').then(module => ({ default: module.ChannelJoinDialog })));

/**
 * The Teams page: the open conversation and its details panel. The sidebar
 * (`TeamsSidebar`) is the other half; both read the one workspace the window holds. This is a separate chunk, so
 * the conversation and the Bot cards in it load when the page is first shown and not when the window opens.
 * A member of the team can be added as a friend (D15) and, by a manager, friends can be invited to it (D26) once the window has a
 * Friends workspace. `locale` orders the friends of the picker as the Friends list is ordered (D5).
 */
export function TeamsMain({ teams, friends, locale, drawer, panel, services, inboxTarget, notificationTarget, sharedPost, onExitPost,
  channelInvite, channelInviteVisible, channelTeamCode, isCurrentChannelInvite, onChannelInviteHandled, onChannelInviteDismissed,
  onChannelTeamCodeUsed, onResumeChannelInvite, onCloseServices, onVisibleService }: { teams: UseTeams; friends: UseFriends; locale: string; drawer: TeamsDrawer;
  panel: TeamsPanel;
  inboxTarget?: { serviceId: string; sessionId: string };
  onVisibleService?: HostedServicesProps['onVisibleSession'];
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
  if (!workspace || !snapshot) return <p role="status" style={{ margin: 'auto' }}>{tr('desktop_teams_loading')}</p>;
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
  const drawerLoading = panel.open ? <aside id={panel.id} className="tw-scope tw-drawer" style={panel.covered ? undefined : { width: drawer.width ?? 360 }}
    onKeyDown={event => {
      if (event.key === 'Escape' && !event.defaultPrevented) { event.stopPropagation(); panel.close(); }
    }}>
    <div className="tw-drawer-body">
      {loading}
      <button type="button" autoFocus={panel.covered} onClick={panel.close}>{t('common_close')}</button>
    </div>
  </aside> : null;
  return (
    <div className="teams-page">
      <TeamSettingsSurface controller={panel} panel={panel.hasSession ? <Suspense fallback={drawerLoading}>
        <TeamDetailsDrawer controller={panel} workspace={workspace} snapshot={snapshot} locale={locale}
          renderAvatar={renderTeamAvatar} status={status} width={drawer.width} onWidthChange={drawer.setWidth}
          onClose={panel.close} onAddFriend={addFriend} onInviteFriends={friends.workspace ? () => setInviting(memberScope) : undefined} />
      </Suspense> : undefined}>
        <div className="teams-conversation">
          {!panel.open ? status : null}
          {channelInvite && !currentChannelInvite && onResumeChannelInvite ? <button type="button" className="tw-link" onClick={onResumeChannelInvite}>{t('teams_settings_resume_channel_invite')}</button> : null}
          <DesktopTeamVoice><TeamConversationView workspace={workspace} snapshot={snapshot} locale={locale} notificationTarget={notificationTarget} renderAvatar={renderTeamAvatar} renderMarkdown={renderTeamMarkdown}
            sharedPostId={sharedPost && sharedPost.teamId === snapshot.team?.id && sharedPost.conversationId === snapshot.conversation?.id ? sharedPost.postId : undefined} onExitPost={onExitPost}
            panelId={panel.id} covered={panel.covered || !!addingCurrent || currentInvite || !!currentChannelInvite}
            onOpenTeamSettings={opener => panel.show({ scope: 'team', teamId: snapshot.selectedTeamId }, opener)}
            detailsOpen={panel.open} onToggleDetails={opener => {
              if (snapshot.conversation) panel.toggle({ scope: 'conversation', teamId: snapshot.selectedTeamId, conversationId: snapshot.conversation.id }, opener);
            }} /></DesktopTeamVoice>
        </div>
      </TeamSettingsSurface>
      {currentChannelInvite && dismissChannelInvite ? <Suspense fallback={<div className="tw-scope">
        <Dialog title={t('teams_settings_channel_join')} closeLabel={t('common_close')} onClose={dismissChannelInvite}>{loading}</Dialog>
      </div>}>
        <ChannelJoinDialog key={currentChannelInvite.code} workspace={workspace} snapshot={snapshot} locale={locale} invite={currentChannelInvite}
          teamCode={channelTeamCode} friendsWorkspace={friends.workspace} onTeamCodeUsed={onChannelTeamCodeUsed}
          isCurrent={isCurrentChannelInvite ? () => isCurrentChannelInvite(currentChannelInvite) : undefined}
          onClose={dismissChannelInvite} onJoined={onChannelInviteHandled} />
      </Suspense> : null}
      {addingCurrent && friends.workspace && snapshot.team ? <MemberFriendDialog key={memberScope} workspace={friends.workspace} locale={locale} teamId={snapshot.team.id} member={addingCurrent.member}
        renderAvatar={renderTeamAvatar} onClose={() => setAdding(current => current === addingCurrent ? undefined : current)} /> : null}
      {currentInvite && friends.workspace && snapshot.team ? <InviteFriendsDialog key={memberScope} workspace={friends.workspace} locale={locale} team={snapshot.team} members={snapshot.directory}
        renderAvatar={renderTeamAvatar} refreshMembers={() => void workspace.refresh()} onClose={names => { setInviting(undefined); setInvited(names.length ? { scope: memberScope, names } : undefined); }} /> : null}
    </div>
  );
}
