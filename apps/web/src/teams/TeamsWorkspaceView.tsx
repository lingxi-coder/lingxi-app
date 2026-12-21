import { TeamBotSpeech } from '../../../../packages/teams/VoiceComposer';
import { WebSpeechTools } from './WebSpeechTools';
import { noticeTargetFromSearch } from '../inbox/route';
import { lazy, Suspense, useState } from 'react';
import { Markdown } from '../remote/markdown';
import type { TeamMember, TeamsApi } from '../../../../packages/teams';
import { InviteNotice } from '../../../../packages/teams/friend-dialogs';
import type { FriendsApi } from '../../../../packages/teams/friends';
import { ChatTopbarControl } from '../../../../packages/teams/ChatTopbar';
import { useTeamsText } from '../../../../packages/teams/i18n';
import '../../../../packages/teams/styles';
import type { ChannelInvite } from '../../../../packages/teams/channel-settings';
import { TeamConversationView } from '../../../../packages/teams/TeamConversationView';
import { TeamConnectionNotice, TeamSettingsSurface, useTeamsPanel } from '../../../../packages/teams/TeamSettingsSurface';
import { TeamSidebar } from '../../../../packages/teams/TeamSidebar';
import { Dialog, type RenderMarkdown } from '../../../../packages/teams/ui';
import { useTeamsWorkspace, type UseTeams } from '../../../../packages/teams/useTeamsWorkspace';
import { InviteFriends } from '../friends/InviteFriends';
import { MemberFriend } from '../friends/MemberFriend';
import { renderTeamAvatar } from './teamAvatar';
import './teams-web.css';

const TeamDetailsDrawer = lazy(() => import('../../../../packages/teams/TeamDetailsDrawer').then(module => ({ default: module.TeamDetailsDrawer })));
const ChannelJoinDialog = lazy(() => import('../../../../packages/teams/ChannelManagement').then(module => ({ default: module.ChannelJoinDialog })));

/** A shared Bot's messages and documents use the Markdown renderer of Web's own chat (`Transcript`): React elements only, links limited to http(s) and mailto. */
const renderMarkdown: RenderMarkdown = text => <Markdown text={text} />;

interface LayoutProps {
  locale: string;
  /** An invitation from a link: the join dialog opens with it filled in, but never joins by itself. */
  invite?: string;
  channelInvite?: ChannelInvite;
  channelTeamCode?: string;
  onChannelInviteHandled?(): void;
  onChannelInviteDismissed?(): void;
  onChannelTeamCodeUsed?(): void;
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
export function TeamsWorkspaceLayout({ teams: { workspace, snapshot }, locale, invite, channelInvite, channelTeamCode, onChannelInviteHandled,
  onChannelInviteDismissed, onChannelTeamCodeUsed, onInviteHandled, onInviteResolved, friends }: LayoutProps & { teams: UseTeams }) {
  const t = useTeamsText(locale);
  const panel = useTeamsPanel(snapshot, { breakpoint: 69 });
  const [adding, setAdding] = useState<{ scope: string; member: TeamMember }>();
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
  const memberScope = JSON.stringify([snapshot.uid, teamId, snapshot.team?.generation]);
  const addingCurrent = adding?.scope === memberScope && snapshot.directory.some(member =>
    member.uid === adding.member.uid && member.generation === adding.member.generation) ? adding : undefined;
  const currentInvite = inviting === memberScope;
  const dismissChannelInvite = onChannelInviteDismissed ?? onChannelInviteHandled;
  const addFriend = friends ? (member: TeamMember) => setAdding({ scope: memberScope, member }) : undefined;
  const status = invited ? <InviteNotice names={invited} locale={locale} onDone={() => setInvited(undefined)} /> : null;
  const loading = <p role="status">{t('teams_loading')}</p>;
  const drawerLoading = panel.open ? <aside id={panel.id} className="tw-scope tw-drawer" style={panel.covered ? undefined : { width: 360 }}
    onKeyDown={event => {
      if (event.key === 'Escape' && !event.defaultPrevented) { event.stopPropagation(); panel.close(); }
    }}>
    <div className="tw-drawer-body">
      {loading}
      <button type="button" autoFocus={panel.covered} onClick={panel.close}>{t('common_close')}</button>
    </div>
  </aside> : null;
  return (
    <div className="teams-web-body" data-pane={activePane}>
      <div className="teams-web-sidebar">
        <TeamSidebar workspace={workspace} snapshot={snapshot} locale={locale} renderAvatar={renderTeamAvatar} initialInvite={invite} onInviteHandled={onInviteHandled} onInviteResolved={() => { setPane('conversation'); onInviteResolved?.(); }}
          onOpenSettings={opener => { panel.show({ scope: 'team', teamId }, opener); setPane('conversation'); }}
          onTeamSelected={clearNotification}
          onConversationSelected={id => { clearNotification(); panel.followSelection(teamId, id); setPane('conversation'); }}
          onOpenDetails={(id, opener) => { clearNotification(); panel.show({ scope: 'conversation', teamId, conversationId: id }, opener); workspace.selectConversation(id); setPane('conversation'); }} />
      </div>
      <TeamConnectionNotice workspace={workspace} snapshot={snapshot} locale={locale} />
      <TeamSettingsSurface controller={panel} panel={panel.hasSession ? <Suspense fallback={drawerLoading}>
        <TeamDetailsDrawer controller={panel} workspace={workspace} snapshot={snapshot} locale={locale}
          renderAvatar={renderTeamAvatar} status={status} onClose={panel.close} onAddFriend={addFriend}
          onInviteFriends={friends ? () => setInviting(memberScope) : undefined} />
      </Suspense> : undefined}>
        <div className="teams-web-conversation">
          {activePane === 'conversation' ? <ChatTopbarControl><button type="button" className="teams-web-back" onClick={() => {
            setPane('list');
            panel.dismiss();
          }}>{t('tw_back_conversations')}</button></ChatTopbarControl> : null}
          {!panel.open ? status : null}
          <TeamBotSpeech.Provider value={WebSpeechTools}><TeamConversationView onOpenMember={addFriend} notificationTarget={notificationTarget} workspace={workspace} snapshot={snapshot} locale={locale} renderAvatar={renderTeamAvatar} renderMarkdown={renderMarkdown}
            panelId={panel.id} covered={panel.covered || activePane === 'list' || !!addingCurrent || currentInvite || !!channelInvite}
            detailsOpen={panel.open}
            onToggleDetails={opener => {
              panel.toggle(snapshot.conversation ? { scope: 'conversation', teamId, conversationId: snapshot.conversation.id } : { scope: 'team', teamId }, opener);
            }} /></TeamBotSpeech.Provider>
        </div>
      </TeamSettingsSurface>
      {channelInvite && dismissChannelInvite ? <Suspense fallback={<div className="tw-scope">
        <Dialog title={t('teams_settings_channel_join')} closeLabel={t('common_close')} onClose={dismissChannelInvite}>{loading}</Dialog>
      </div>}>
        <ChannelJoinDialog key={channelInvite.code} workspace={workspace} snapshot={snapshot} locale={locale} invite={channelInvite} friendsApi={friends}
          teamCode={channelTeamCode} onTeamCodeUsed={onChannelTeamCodeUsed} onClose={dismissChannelInvite}
          onJoined={() => { setPane('conversation'); onChannelInviteHandled?.(); }} />
      </Suspense> : null}
      {addingCurrent && friends ? <MemberFriend key={memberScope} friends={friends} teams={workspace.api} uid={snapshot.uid} teamId={teamId} member={addingCurrent.member} locale={locale}
        onClose={() => setAdding(current => current === addingCurrent ? undefined : current)} /> : null}
      {currentInvite && friends && snapshot.team ? <InviteFriends key={memberScope} friends={friends} teams={workspace.api} uid={snapshot.uid} team={snapshot.team} members={snapshot.directory} locale={locale}
        refreshMembers={() => void workspace.refresh()} onClose={names => { setInviting(undefined); setInvited(names.length ? names : undefined); }} /> : null}
    </div>
  );
}
