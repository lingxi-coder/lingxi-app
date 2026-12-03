import { Suspense, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from 'react';
import { signOut, type User } from 'firebase/auth';
import * as sdk from 'firebase/firestore';
import { InboxController, type InboxSnapshot } from '../../../../packages/inbox/controller';
import { shareInboxWatch, watchInbox } from '../../../../packages/inbox/firestore';
import { NotificationCenter } from '../../../../packages/inbox/NotificationCenter';
import { NotificationsContext } from '../../../../packages/inbox/notification-context';
import { orderItems, type InboxNotice, type InboxNoticeTarget } from '../../../../packages/inbox/contracts';
import '../../../../packages/teams/styles';
import { useFriendsWorkspace } from '../../../../packages/teams/useFriendsWorkspace';
import { useTeamsWorkspace } from '../../../../packages/teams/useTeamsWorkspace';
import { auth } from '../app/firebase';
import { chatRoute, navigateTo, resolveRoute, type ChatTarget } from '../app/router';
import { webFriendsApi } from '../friends/api';
import { webInboxRequest } from '../inbox/session';
import { noticeRoute, sourceRoute } from '../inbox/route';
import { useTeamsText } from '../../../../packages/teams/i18n';
import { SignedInInbox, type SharedMessages } from '../pages/InboxPage';
import { webTeamsApi } from '../teams/api';
import { teamsDatabase } from '../teams/firestore';
import { cameViaLink, sharedPrompt, withoutViaLink } from '../pages/openLinkTarget';
import type { Locale } from '../utils/locale';
import { OpenInAppBanner } from './OpenInAppBanner';
import type { AgentChatSummary } from './agent/history';
import { ChatSidebar } from './ChatSidebar';
import { PaneNotice } from './panes/PaneNotice';
import { lazyWorkspace, WorkspaceLoadFailure } from '../utils/lazyWorkspace';
import './chat.css';

const BotPane = lazyWorkspace<ComponentProps<typeof import('./panes/BotPane').BotPane>>(
  () => import('./panes/BotPane').then(module => ({ default: module.BotPane })), WorkspaceLoadFailure,
);
const FriendPane = lazyWorkspace<ComponentProps<typeof import('./panes/FriendPane').FriendPane>>(
  () => import('./panes/FriendPane').then(module => ({ default: module.FriendPane })), WorkspaceLoadFailure,
);
const TeamPane = lazyWorkspace<ComponentProps<typeof import('./panes/TeamPane').TeamPane>>(
  () => import('./panes/TeamPane').then(module => ({ default: module.TeamPane })), WorkspaceLoadFailure,
);

/** A friendship's chat lives in a pair team, whose id starts with `f_`; links name it so both friends can open them. */
export const isPairTeam = (teamId: string) => teamId.startsWith('f_');

const noInbox = (): (() => void) => () => undefined;
const noSnapshot = (): InboxSnapshot | undefined => undefined;

export interface ChatWorkspaceProps {
  user: User;
  locale: Locale;
  theme: 'light' | 'dark';
  target: ChatTarget;
  onLocaleChange(locale: Locale): void;
  onThemeToggle(): void;
  /** The saved Agent chats, for the sidebar whichever pane is open; an open Agent pane keeps the list current after that. */
  listAgentChats?(): Promise<AgentChatSummary[]>;
  /** The centre of the workspace for the targets the people panes do not handle: the Agent chat and model settings. */
  renderAgent(props: { target: ChatTarget; onAgentChats(chats: AgentChatSummary[]): void; open(target: ChatTarget, replace?: boolean): void }): ReactNode;
}

/** Move inside the Chat workspace; `replace` follows a change without a new history entry. */
export function openChat(target: ChatTarget, replace = false): void {
  const route = chatRoute(target);
  if (!replace) { navigateTo(route); return; }
  if (resolveRoute(window.location.pathname + window.location.search) === route) return;
  window.history.replaceState({}, '', route);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

export function ChatWorkspace({ user, locale, theme, target, onLocaleChange, onThemeToggle, listAgentChats, renderAgent }: ChatWorkspaceProps) {
  const zh = locale === 'zh';
  const t = useTeamsText(locale);
  const [startedApis, setApis] = useState<{
    uid: string; teams: ReturnType<typeof webTeamsApi>; friends: ReturnType<typeof webFriendsApi>;
    messages: SharedMessages; assistant: InboxController;
  }>();
  const apis = startedApis?.uid === user.uid ? startedApis : undefined;
  const [agentChats, setAgentChats] = useState<AgentChatSummary[]>([]);
  const [drawer, setDrawer] = useState(false);
  useEffect(() => {
    if (!drawer) return;
    const narrow = window.matchMedia('(max-width: 760px)');
    const closeOnResize = () => { if (!narrow.matches) setDrawer(false); };
    narrow.addEventListener('change', closeOnResize);
    closeOnResize();
    return () => narrow.removeEventListener('change', closeOnResize);
  }, [drawer]);
  // A shared link that continued here offers the app once, with the prompt a new-chat link brought; the marker leaves the
  // address straight away.
  const [viaLink, setViaLink] = useState(() => cameViaLink(window.location.search) ? { prompt: sharedPrompt(window.location.hash) } : undefined);
  useEffect(() => {
    if (!cameViaLink(window.location.search)) return;
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${withoutViaLink(window.location.search)}${window.location.hash}`);
  }, []);
  useEffect(() => {
    let live = true;
    void listAgentChats?.().then(list => { if (live) setAgentChats(list); }, () => undefined);
    return () => { live = false; };
  }, [listAgentChats]);
  useEffect(() => {
    const db = teamsDatabase(auth.app);
    const request = webInboxRequest(user);
    let live = true, startingBackfill = false, badgeReady = false;
    let retryBackfill: ReturnType<typeof setTimeout> | undefined;
    const startBackfill = () => {
      if (!live || startingBackfill || badgeReady) return;
      startingBackfill = true;
      void request({ action: 'bootstrapMessageUnread' }).catch(error => {
        if (!live || badgeReady || !(error instanceof TypeError || error?.message === 'INBOX_REQUEST_FAILED')) return;
        retryBackfill = setTimeout(() => {
          startingBackfill = false;
          startBackfill();
        }, 5_000);
      });
    };
    const watch = shareInboxWatch((dirty, badge, error, messageBadge, connection) =>
      watchInbox(sdk, db, user.uid, dirty, badge, error, count => {
        messageBadge?.(count);
        badgeReady = count !== undefined;
        if (badgeReady) clearTimeout(retryBackfill);
        else startBackfill();
      }, connection));
    const inbox = new InboxController({ uid: user.uid, scope: 'messages', request, watch });
    const assistant = new InboxController({ uid: user.uid, scope: 'assistant', request, watch });
    const messages = { controller: inbox, watch, request };
    const current = { uid: user.uid, teams: webTeamsApi(user, db), friends: webFriendsApi(user, db), messages, assistant };
    setApis(current);
    void inbox.start();
    void assistant.start();
    return () => {
      live = false;
      clearTimeout(retryBackfill);
      inbox.close(); assistant.close(); current.teams.close(); current.friends.close();
    };
  }, [user]);
  const messages = apis?.messages.controller;
  const inbox = useSyncExternalStore(messages?.subscribe ?? noInbox, messages?.getSnapshot ?? noSnapshot);
  const assistant = useSyncExternalStore(apis?.assistant.subscribe ?? noInbox, apis?.assistant.getSnapshot ?? noSnapshot);
  const sidebarRows = useMemo(() => [...(inbox?.items ?? []), ...(assistant?.items ?? [])].sort(orderItems), [inbox?.items, assistant?.items]);
  const notifications = useContext(NotificationsContext);
  const openNotice = useCallback(async (notice: InboxNotice, replace = false) => {
    if (auth.currentUser?.uid !== user.uid) throw new Error('INVALID_SESSION');
    const navigate = (path: string) => replace ? window.location.replace(path) : window.location.assign(path);
    if (notice.offerId) {
      if (notice.result === 'pending') navigate('/friends?offer=' + encodeURIComponent(notice.offerId));
      else if (notice.result === 'accepted') navigate('/teams?team=' + encodeURIComponent(notice.offerId));
      return;
    }
    const route = noticeRoute(notice);
    if (!route) throw new Error('SOURCE_UNAVAILABLE');
    const preview: InboxNoticeTarget = { key: notice.key, generation: notice.generation, through: notice.through,
      messageId: notice.messageId, taskId: notice.taskId, kind: notice.kind, noticeId: notice.id };
    if (route.ref.kind === 'team') {
      setDrawer(false);
      const destination: ChatTarget = route.category === 'friend' && route.peerUid
        ? { kind: 'friend', uid: route.peerUid, preview }
        : { kind: 'team', teamId: route.ref.sourceId, conversationId: route.ref.conversationId, preview };
      openChat(destination, replace);
      return;
    }
    const path = sourceRoute(route, preview);
    if (!path) throw new Error('SOURCE_UNAVAILABLE');
    navigate(path);
  }, [user.uid]);

  // The Teams and Friends workspaces open the first time a pane needs them, and stay open while the page lives.
  // A friendship's pair team (`f_…`) opens in Friends, whether the link names its chat or a Bot (as on every client).
  const pair = (target.kind === 'team' || target.kind === 'bot') && isPairTeam(target.teamId);
  const wantsTeams = !pair && (target.kind === 'bot' || target.kind === 'team');
  const wantsFriends = pair || target.kind === 'friend';
  const [needed, setNeeded] = useState({ teams: wantsTeams, friends: wantsFriends });
  useEffect(() => { if ((wantsTeams && !needed.teams) || (wantsFriends && !needed.friends)) setNeeded(current => ({ teams: current.teams || wantsTeams, friends: current.friends || wantsFriends })); }, [wantsTeams, wantsFriends, needed]);
  const teams = useTeamsWorkspace(needed.teams ? apis?.teams : undefined, user.uid);
  const friends = useFriendsWorkspace(needed.friends ? apis?.friends : undefined, apis?.teams, user.uid);

  const open = useCallback((next: ChatTarget, replace = false) => { setDrawer(false); openChat(next, replace); }, []);
  const follow = useCallback((next: ChatTarget) => openChat(next, true), []);

  let pane: ReactNode;
  if (target.kind === 'messages') pane = apis
    ? <SignedInInbox key={user.uid} shared={apis.messages} user={user} locale={locale} title={zh ? '私聊' : 'Private chats'} projects={false} />
    : null;
  else if (target.kind === 'notifications') pane = notifications
    ? <NotificationCenter controller={notifications} locale={locale} onOpen={openNotice}
      includeRoute focusId={target.id} showCachedPreview />
    : <p role="status">{t('teams_loading')}</p>;
  else if (pair) pane = <FriendPane friends={friends} pairTeamId={target.teamId} notificationTarget={target.kind === "team" ? target.preview : undefined} locale={locale} covered={drawer} />;
  else if (target.kind === 'team') pane = <TeamPane teams={teams} teamId={target.teamId} conversationId={target.conversationId} postId={target.postId} notificationTarget={target.preview} locale={locale} friends={apis?.friends} covered={drawer} onFollow={follow} />;
  else if (target.kind === 'friend') pane = <FriendPane friends={friends} uid={target.uid} notificationTarget={target.preview} locale={locale} covered={drawer} />;
  else if (target.kind === 'bot') pane = <BotPane teams={teams} teamId={target.teamId} botId={target.botId} locale={locale} onFollow={open} />;
  else pane = renderAgent({ target, onAgentChats: setAgentChats, open });

  return <div className="chat-shell teams-web" data-drawer={drawer ? 'open' : undefined}>
    <ChatSidebar locale={locale} theme={theme} target={target} rows={sidebarRows} rowsError={inbox?.error || assistant?.error || undefined} agentChats={agentChats}
      messageBadge={inbox?.messageBadge ?? 0}
      loadingRows={inbox?.busy || assistant?.busy} onMoreRows={inbox?.hasMore || assistant?.hasMore
        ? () => { if (inbox?.hasMore) void messages?.more(); if (assistant?.hasMore) void apis?.assistant.more(); }
        : undefined}
      account={user.displayName || user.email || (zh ? '我的账号' : 'My account')}
      onNewChat={() => open({ kind: 'home' })} onOpenAgent={id => open({ kind: 'agent', id })}
      onOpenRow={destination => destination.kind === 'chat' ? open(destination.target) : window.location.assign(destination.href)}
      onOpen={href => ['/notifications', '/inbox'].includes(href) || href.startsWith('/chat')
        ? (setDrawer(false), navigateTo(resolveRoute(href))) : window.location.assign(href)}
      onLocaleChange={onLocaleChange} onThemeToggle={onThemeToggle} onSignOut={() => void signOut(auth).catch(() => undefined)} />
    <button type="button" className="chat-drawer-scrim" aria-label={zh ? '关闭对话列表' : 'Close the conversation list'} onClick={() => setDrawer(false)} />
    <main className="chat-main">
      <button type="button" className="chat-drawer-toggle" aria-label={zh ? '打开对话列表' : 'Open the conversation list'} aria-expanded={drawer} onClick={() => setDrawer(true)}><span /><span /><span /></button>
      {viaLink && <OpenInAppBanner target={target} prompt={viaLink.prompt} locale={locale} onClose={() => setViaLink(undefined)} />}
      <Suspense fallback={<PaneNotice busy text={t('teams_loading')} />}>{pane}</Suspense>
    </main>
  </div>;
}

