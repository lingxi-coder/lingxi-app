import { noticeTargetFromSearch } from '../inbox/route';
import { useState } from 'react';
import { Markdown } from '../remote/markdown';
import type { TeamMember, TeamsApi } from '../../../../packages/teams';
import { InviteNotice } from '../../../../packages/teams/friend-dialogs';
import type { FriendsApi } from '../../../../packages/teams/friends';
import { ChatTopbarControl } from '../../../../packages/teams/ChatTopbar';
import { useTeamsText } from '../../../../packages/teams/i18n';
import '../../../../packages/teams/styles';
import { ChannelJoinDialog } from '../../../../packages/teams/ChannelManagement';
import type { ChannelInvite } from '../../../../packages/teams/channel-settings';
import { TeamConversationView } from '../../../../packages/teams/TeamConversationView';
import { TeamDetailsDrawer } from '../../../../packages/teams/TeamDetailsDrawer';
import { TeamSettingsSurface, useTeamsPanel } from '../../../../packages/teams/TeamSettingsSurface';
import { TeamSidebar } from '../../../../packages/teams/TeamSidebar';
import type { RenderMarkdown } from '../../../../packages/teams/ui';
import { useTeamsWorkspace, type UseTeams } from '../../../../packages/teams/useTeamsWorkspace';
import { InviteFriends } from '../friends/InviteFriends';
import { MemberFriend } from '../friends/MemberFriend';
import { renderTeamAvatar } from './teamAvatar';
import './teams-web.css';

/** A shared Bot's messages and documents use the Markdown renderer of Web's own chat (`Transcript`): React elements only, links limited to http(s) and mailto. */
const renderMarkdown: RenderMarkdown = text => <Markdown text={text} />;

interface LayoutProps {
  locale: string;
  /** An invitation from a link: the join dialog opens with it filled in, but never joins by itself. */
  invite?: string;
  channelInvite?: ChannelInvite;
  onChannelInviteHandled?(): void;
  onInviteHandled?(): void;
  onInviteResolved?(): void;
  /** Without it members have no Add friend action (D15) and owners and admins no Invite friends action (D26). */
  friends?: FriendsApi;
}

/** The Teams workspace of a signed-in account, opened with it and closed when the account or the page goes. */
export function TeamsWorkspaceView({ api, uid, ...layout }: LayoutProps & { api: TeamsApi; uid: string }) {
  const query = new URLSearchParams(typeof location==='undefined'?'':location.search);
  const teams = useTeamsWorkspace(api, uid, {initialTeamId: query.get('team') ?? undefined, initialConversationId: query.get('chat') ?? undefined});
  return <TeamsWorkspaceLayout teams={teams} {...layout} />;
}

/**
 * The team's conversations on the left and the open conversation or settings on the right.
 * Under 760px wide only one of the sidebar and the content is shown at a time. Wrap it in
 * `.teams-web`, which sets the workspace's colors from the site's theme.
 */
export function TeamsWorkspaceLayout({ teams: { workspace, snapshot }, locale, invite, channelInvite, onChannelInviteHandled, onInviteHandled, onInviteResolved, friends }: LayoutProps & { teams: UseTeams }) {
  const t = useTeamsText(locale);
  const panel = useTeamsPanel(snapshot, { breakpoint: 69 });
  const [adding, setAdding] = useState<{ teamId: string; member: TeamMember }>();
  const [inviting, setInviting] = useState<string>();
  const [invited, setInvited] = useState<string[]>();
  const [pane, setPane] = useState<'list' | 'conversation'>();
  const [notificationTarget, setNotificationTarget] = useState(() =>
    noticeTargetFromSearch(globalThis.location?.search ?? ''));
  const clearNotification = () => {
    if (!notificationTarget) return;
    setNotificationTarget(undefined);
    const url = new URL(location.href);
    for (const key of ['preview', 'through', 'messageId', 'taskId', 'inbox', 'generation', 'kind', 'noticeId']) url.searchParams.delete(key);
    history.replaceState(history.state, '', url);
  };
  if (!workspace || !snapshot) return <p role="status" className="teams-web-note">{t('teams_loading')}</p>;
  const activePane = panel.open ? 'conversation' : pane ?? (snapshot.team ? 'conversation' : 'list');
  const teamId = snapshot.selectedTeamId;
  const addFriend = friends ? (member: TeamMember) => setAdding({ teamId: snapshot.selectedTeamId, member }) : undefined;
  const status = invited ? <InviteNotice names={invited} locale={locale} onDone={() => setInvited(undefined)} /> : null;
  return (
    <div className="teams-web-body" data-pane={activePane}>
      <div className="teams-web-sidebar">
        <TeamSidebar workspace={workspace} snapshot={snapshot} locale={locale} renderAvatar={renderTeamAvatar} initialInvite={invite} onInviteHandled={onInviteHandled} onInviteResolved={() => { setPane('conversation'); onInviteResolved?.(); }}
          onOpenSettings={opener => { panel.show({ scope: 'team', teamId }, opener); setPane('conversation'); }}
          onTeamSelected={clearNotification}
          onConversationSelected={id => { clearNotification(); panel.followSelection(teamId, id); setPane('conversation'); }}
          onOpenDetails={(id, opener) => { clearNotification(); panel.show({ scope: 'conversation', teamId, conversationId: id }, opener); workspace.selectConversation(id); setPane('conversation'); }} />
      </div>
      <TeamSettingsSurface controller={panel} panel={panel.hasSession ? <TeamDetailsDrawer controller={panel} workspace={workspace} snapshot={snapshot} locale={locale}
        renderAvatar={renderTeamAvatar} status={status} onClose={panel.close} onAddFriend={addFriend}
        onInviteFriends={friends ? () => setInviting(teamId) : undefined} /> : undefined}>
        <div className="teams-web-conversation">
          {activePane === 'conversation' ? <ChatTopbarControl><button type="button" className="teams-web-back" onClick={() => {
            setPane('list');
            panel.dismiss();
          }}>{t('tw_back_conversations')}</button></ChatTopbarControl> : null}
          {!panel.open ? status : null}
          <TeamConversationView notificationTarget={notificationTarget} workspace={workspace} snapshot={snapshot} locale={locale} renderAvatar={renderTeamAvatar} renderMarkdown={renderMarkdown}
            panelId={panel.id} covered={panel.covered || activePane === 'list' || !!adding || !!inviting || !!channelInvite}
            onOpenTeamSettings={opener => panel.show({ scope: 'team', teamId }, opener)} detailsOpen={panel.open}
            onToggleDetails={opener => {
              if (snapshot.conversation) panel.toggle({ scope: 'conversation', teamId, conversationId: snapshot.conversation.id }, opener);
            }} />
        </div>
      </TeamSettingsSurface>
      {channelInvite && onChannelInviteHandled ? <ChannelJoinDialog key={channelInvite.code} workspace={workspace} snapshot={snapshot} locale={locale} invite={channelInvite} onClose={onChannelInviteHandled} onJoined={() => setPane('conversation')} /> : null}
      {adding && friends && adding.teamId === snapshot.selectedTeamId ? <MemberFriend friends={friends} teams={workspace.api} uid={snapshot.uid} teamId={adding.teamId} member={adding.member} locale={locale} onClose={() => setAdding(undefined)} /> : null}
      {inviting && friends && snapshot.team?.id === inviting ? <InviteFriends friends={friends} teams={workspace.api} uid={snapshot.uid} team={snapshot.team} members={snapshot.directory} locale={locale}
        refreshMembers={() => void workspace.refresh()} onClose={names => { setInviting(undefined); setInvited(names.length ? names : undefined); }} /> : null}
    </div>
  );
}
