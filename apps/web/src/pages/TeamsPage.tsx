import { Suspense, useEffect, useRef, useState } from 'react';
import { signOut, type User } from 'firebase/auth';
import { useAuthUser } from '../app/useAuthUser';
import { auth } from '../app/firebase';
import { SignInCard } from '../teams/SignInCard';
import { clearChannelInviteIntent, clearInviteIntent, readChannelInviteIntent, readInviteIntent, retainChannelInviteIntent, retainInviteIntent } from '../teams/invite-intent';
import { buildDeepLink, productWebOrigin, teamInviteOrigin } from '../../../../packages/deep-links';
import type { ChannelInvite } from '../../../../packages/teams/channel-settings';
import { ChatTopbarTarget } from '../../../../packages/teams/ChatTopbar';
import { useTeamsText } from '../../../../packages/teams/i18n';
import { lazyWorkspace, WorkspaceLoadFailure } from '../utils/lazyWorkspace';
import type { Locale } from '../utils/locale';
import '../teams/teams-web.css';

const inviteStorage = {
  getItem(key: string) { return localStorage.getItem(key); },
  setItem(key: string, value: string) { localStorage.setItem(key, value); },
  removeItem(key: string) { localStorage.removeItem(key); },
};
const channelStorage = {
  getItem(key: string) { return sessionStorage.getItem(key); },
  setItem(key: string, value: string) { sessionStorage.setItem(key, value); },
  removeItem(key: string) { sessionStorage.removeItem(key); },
};

function clearQuery(...keys: string[]) {
  const query = new URLSearchParams(location.search);
  for (const key of keys) query.delete(key);
  const rest = query.toString();
  history.replaceState(null, '', `${location.pathname}${rest ? '?' + rest : ''}${location.hash}`);
}

type SignedInProps = { user: User; locale: string; invite: string; channelInvite?: ChannelInvite; channelTeamCode?: string;
  onChannelInviteHandled(): void; onChannelInviteDismissed(): void; onChannelTeamCodeUsed(): void; onInviteHandled(): void; onInviteResolved(): void };

const SignedIn = lazyWorkspace(async () => {
  const [{ teamsDatabase }, { webFriendsApi }, { webTeamsApi }, { TeamsWorkspaceView }] = await Promise.all([
    import('../teams/firestore'), import('../friends/api'), import('../teams/api'), import('../teams/TeamsWorkspaceView'),
  ]);
  function SignedInWorkspace({ user, ...intent }: SignedInProps) {
    const [apis, setApis] = useState<{ user: User; teams: ReturnType<typeof webTeamsApi>; friends: ReturnType<typeof webFriendsApi> }>();
    useEffect(() => {
      const db = teamsDatabase(auth.app), current = { user, teams: webTeamsApi(user, db), friends: webFriendsApi(user, db) };
      setApis(current);
      return () => { current.teams.close(); current.friends.close(); };
    }, [user]);
    return apis?.user === user ? <TeamsWorkspaceView api={apis.teams} friends={apis.friends} uid={user.uid} {...intent} /> : null;
  }
  return { default: SignedInWorkspace };
}, WorkspaceLoadFailure);
export default function TeamsPage({ locale, embedded = false }: { locale: Locale; embedded?: boolean }) {
  const t = useTeamsText(locale);
  const user = useAuthUser();
  const projectId = auth.app.options.projectId;
  const inviteOrigin = teamInviteOrigin(projectId);
  const [code, setCode] = useState(() => readInviteIntent(`${inviteOrigin}${location.pathname}${location.search}${location.hash}`, inviteStorage, Date.now(), projectId));
  const handledInvite = useRef(code);
  const [channelInvite, setChannelInvite] = useState(() => readChannelInviteIntent(location.search, channelStorage));
  const [showChannelInvite, setShowChannelInvite] = useState(true);
  const [chatTopbar, setChatTopbar] = useState<HTMLDivElement | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    // Strip the link only after the continuation intent is retained. A browser
    // denying storage can still recover it from the URL after a refresh.
    let retained = !code;
    if (code) retained = retainInviteIntent(code, inviteStorage);
    if (channelInvite) retainChannelInviteIntent(channelInvite, channelStorage);
    if (code && retained && (location.search || location.hash)) clearQuery('code');
  }, []);
  const resolveTeamCode = () => {
    clearInviteIntent(inviteStorage, handledInvite.current);
    setCode('');
    if (location.search) clearQuery('code');
  };
  const signOutNow = async () => {
    setBusy(true);
    try { await signOut(auth); } catch { /* The person stays signed in. */ }
    finally { setBusy(false); }
  };
  const content = <>
    {channelInvite && !showChannelInvite && user ? <p className="teams-web-note"><button type="button" onClick={() => setShowChannelInvite(true)}>{t('teams_settings_resume_channel_invite')}</button></p> : null}
    {channelInvite && inviteOrigin === productWebOrigin && /Macintosh|Windows|X11/u.test(navigator.userAgent) ? <p className="teams-web-note"><a href={buildDeepLink({
      route: 'team/join-channel', params: { team: channelInvite.teamId, conversation: channelInvite.conversationId, code: channelInvite.code },
    }, 'scheme')}>{t('tw_channel_open_desktop')}</a></p> : null}
    {user === undefined ? <p role="status" className="teams-web-note">{t('teams_loading')}</p> : user
      ? <Suspense fallback={<p role="status" className="teams-web-note">{t('teams_loading')}</p>}>
        <SignedIn key={user.uid} user={user} locale={locale} invite={channelInvite ? '' : code} channelInvite={showChannelInvite ? channelInvite : undefined}
          channelTeamCode={code} onChannelTeamCodeUsed={resolveTeamCode} onChannelInviteDismissed={() => setShowChannelInvite(false)}
          onChannelInviteHandled={() => {
            if (channelInvite) clearChannelInviteIntent(channelInvite, channelStorage);
            setChannelInvite(undefined);
            clearQuery('channelTeam', 'channel', 'channelCode');
          }}
          onInviteHandled={() => setCode('')}
          onInviteResolved={resolveTeamCode} />
      </Suspense> : <SignInCard auth={auth} locale={locale} note={code || channelInvite ? t('tw_signin_note_invite') : t('tw_signin_note_teams')} />}
  </>;
  if (embedded) return content;
  return <ChatTopbarTarget.Provider value={chatTopbar}><main className="teams-web"><header className="teams-web-nav"><a href="/">LingXi</a><a href="/inbox">{locale === 'zh' ? '私聊' : 'Private chats'}</a><a href="/friends">{t('friends_title')}</a><h1>{t('teams_title')}</h1><a href="/remote">{t('tw_nav_remote')}</a><div ref={setChatTopbar} className="teams-web-chat-slot" /><span>{user?.displayName || user?.email}</span>{user ? <button disabled={busy} onClick={() => void signOutNow()}>{t('tw_sign_out')}</button> : null}</header>
    {content}
  </main></ChatTopbarTarget.Provider>;
}
