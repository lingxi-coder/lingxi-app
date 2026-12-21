import { TeamBotSpeech } from '../../../../../packages/teams/VoiceComposer';
import { WebSpeechTools } from '../../teams/WebSpeechTools';
import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import type { InboxNoticeTarget } from '../../../../../packages/inbox/contracts';
import type { TeamMember } from '../../../../../packages/teams';
import type { FriendsApi } from '../../../../../packages/teams/friends';
import { TeamConversationView } from '../../../../../packages/teams/TeamConversationView';
import type { TeamDetailsDrawerProps } from '../../../../../packages/teams/TeamDetailsDrawer';
import { TeamSettingsSurface, useTeamsPanel, type TeamsPanel } from '../../../../../packages/teams/TeamSettingsSurface';
import { useTeamsText } from '../../../../../packages/teams/i18n';
import type { UseTeams } from '../../../../../packages/teams/useTeamsWorkspace';
import type { ChatTarget } from '../../app/router';
import { MemberFriend } from '../../friends/MemberFriend';
import { renderTeamAvatar } from '../../teams/teamAvatar';
import { lazyWorkspace } from '../../utils/lazyWorkspace';
import { renderMarkdown } from '../markdown';
import { PaneNotice } from './PaneNotice';

const TeamDetailsDrawer = lazyWorkspace<TeamDetailsDrawerProps>(
  () => import('../../../../../packages/teams/TeamDetailsDrawer').then(module => ({ default: module.TeamDetailsDrawer })),
  ({ controller, locale }) => <DrawerStatus panel={controller} locale={locale} failed />,
);

function DrawerStatus({ panel, locale, failed = false }: { panel?: TeamsPanel; locale: string; failed?: boolean }) {
  const t = useTeamsText(locale);
  if (!panel?.open) return null;
  return <aside id={panel.id} className="tw-scope tw-drawer" style={panel.covered ? undefined : { width: 360 }}
    onKeyDown={event => {
      if (event.key === 'Escape' && !event.defaultPrevented) { event.stopPropagation(); panel.close(); }
    }}>
    <div className="tw-drawer-body">
      <p role={failed ? 'alert' : 'status'}>{t(failed ? 'friends_error_network' : 'teams_loading')}</p>
      <button type="button" autoFocus={panel.covered} onClick={panel.close}>{t('common_close')}</button>
      {failed ? <button type="button" onClick={() => location.reload()}>{t('common_retry')}</button> : null}
    </div>
  </aside>;
}

interface Props {
  teams: UseTeams;
  teamId: string;
  conversationId: string;
  postId?: string;
  notificationTarget?: InboxNoticeTarget;
  locale: string;
  friends?: FriendsApi;
  covered?: boolean;
  /** The open conversation changed inside the pane (a new Bot DM, a details action): follow it in the address bar. */
  onFollow(target: ChatTarget): void;
}

/** One conversation of one team. A team the viewer is not in shows that, never another team. */
export function TeamPane({ teams: { workspace, snapshot }, teamId, conversationId, postId, notificationTarget, locale, friends, covered, onFollow }: Props) {
  const t = useTeamsText(locale);
  const zh = locale === 'zh';
  const [adding, setAdding] = useState<{ scope: string; member: TeamMember }>();
  const memberScope = JSON.stringify([snapshot?.uid, teamId, snapshot?.team?.generation]);
  const addingCurrent = adding?.scope === memberScope && snapshot?.directory.some(member =>
    member.uid === adding.member.uid && member.generation === adding.member.generation) ? adding : undefined;
  const requested = `${teamId}\n${conversationId}`;
  const opening = useRef<{ workspace: NonNullable<typeof workspace>; route: string }>();
  const settled = useRef('');
  useEffect(() => {
    if (!workspace) return;
    settled.current = '';
    opening.current = { workspace, route: requested };
    workspace.openConversation(teamId, conversationId);
  }, [workspace, teamId, conversationId, requested]);
  const selected = snapshot?.selectedTeamId === teamId ? snapshot.selectedConversationId : '';
  const panel = useTeamsPanel(snapshot, { route: { teamId, conversationId } });
  // Follow only a change made after the requested conversation opened, never the previous one still selected.
  useEffect(() => {
    if (selected === conversationId) { settled.current = requested; return; }
    if (selected && settled.current === requested) onFollow({ kind: 'team', teamId, conversationId: selected });
  }, [workspace, selected, conversationId, teamId, requested, onFollow]);
  const { followSelection, dismiss } = panel;
  const previousRoute = useRef({ teamId, conversationId });
  useEffect(() => {
    const previous = previousRoute.current;
    previousRoute.current = { teamId, conversationId };
    if (previous.teamId !== teamId) dismiss();
    else if (previous.conversationId !== conversationId) followSelection(teamId, conversationId);
  }, [teamId, conversationId, followSelection, dismiss]);
  const retry = useMemo(() => workspace ? { label: zh ? '重试' : 'Try again', run() {
    workspace.reconnect(); void workspace.refresh();
  } } : undefined, [workspace, zh]);
  if (!workspace || !snapshot || snapshot.loading) return <PaneNotice busy text={t('teams_loading')} />;
  // A list that failed to load says nothing about membership: that is a retry, not "you are not a member".
  if (snapshot.loadError && !snapshot.teams.some(team => team.id === teamId)) return <PaneNotice title={zh ? '暂时无法打开这个对话' : 'This chat could not be loaded'}
    text={zh ? '团队列表加载失败，请检查网络后重试。' : 'Your teams could not be loaded. Check your connection and try again.'} retry={retry} />;
  if (!snapshot.teams.some(team => team.id === teamId)) return <PaneNotice title={zh ? '无法打开这个对话' : 'This chat is not available'}
    text={zh ? '你不是这个团队的成员，或者团队已不存在。请让成员重新邀请你。' : 'You are not a member of this team, or it no longer exists. Ask a member to invite you again.'}
    action={{ href: '/teams/join', label: zh ? '加入团队' : 'Join a team' }} />;
  if (snapshot.selectedTeamId !== teamId) return <PaneNotice busy text={t('teams_loading')} />;
  // A server-confirmed directory without the conversation (the model then drops the selection): say so, rather than the
  // team's home. Not while connecting (each selection reconnects) or offline, when the list may be the cache's.
  const opened = opening.current?.workspace === workspace && opening.current.route === requested;
  if (opened && conversationId && selected !== conversationId && !snapshot.messagingConnecting && !snapshot.offline
    && !snapshot.conversations.some(conversation => conversation.id === conversationId)) return <PaneNotice
    title={zh ? '无法打开这个对话' : 'This chat is not available'}
    text={zh ? '这个对话已不存在，或者你不在其中。' : 'This conversation no longer exists, or you are not in it.'} />;
  if (conversationId && (selected !== conversationId || snapshot.conversation?.id !== conversationId)) {
    return snapshot.offline && !snapshot.messagingConnecting
      ? <PaneNotice title={zh ? '暂时无法打开这个对话' : 'This chat could not be loaded'} text={t('teams_messages_offline')} retry={retry} />
      : <PaneNotice busy text={t('teams_loading')} />;
  }
  return <div className="chat-pane-team">
    <TeamSettingsSurface connection={{ workspace, snapshot, locale }} controller={panel} panel={panel.hasSession ? <Suspense fallback={<DrawerStatus panel={panel} locale={locale} />}>
      <TeamDetailsDrawer controller={panel} workspace={workspace} snapshot={snapshot} locale={locale}
        renderAvatar={renderTeamAvatar} onClose={panel.close} onAddFriend={friends ? member => setAdding({ scope: memberScope, member }) : undefined} />
    </Suspense> : undefined}>
      <div className="chat-pane-conversation">
        <TeamBotSpeech.Provider value={WebSpeechTools}><TeamConversationView onOpenMember={friends ? member => setAdding({ scope: memberScope, member }) : undefined}
          workspace={workspace} snapshot={snapshot} locale={locale} renderAvatar={renderTeamAvatar} renderMarkdown={renderMarkdown}
          notificationTarget={selected === conversationId ? notificationTarget : undefined}
          sharedPostId={selected === conversationId ? postId : undefined} onExitPost={() => onFollow({ kind: 'team', teamId, conversationId })}
          panelId={panel.id} detailsOpen={panel.open} onToggleDetails={opener => panel.toggle(conversationId ? { scope: 'conversation', teamId, conversationId } : { scope: 'team', teamId }, opener)}
          covered={covered || panel.covered || !!addingCurrent}
          /></TeamBotSpeech.Provider>
      </div>
    </TeamSettingsSurface>
    {addingCurrent && friends && snapshot.team ? <MemberFriend key={memberScope} friends={friends} teams={workspace.api} uid={snapshot.uid} teamId={snapshot.team.id}
      member={addingCurrent.member} locale={locale} onClose={() => setAdding(current => current === addingCurrent ? undefined : current)} /> : null}
  </div>;
}
