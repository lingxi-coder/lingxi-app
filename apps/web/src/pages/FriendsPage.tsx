import {noticeTargetFromSearch} from '../inbox/route';
import {type InboxNoticeTarget} from '../../../../packages/inbox/contracts';
import { Suspense, useEffect, useRef, useState } from 'react';
import { signOut, type User } from 'firebase/auth';
import { useAuthUser } from '../app/useAuthUser';
import { auth } from '../app/firebase';
import { clearAddIntent, friendAddCodeFromPage, readAddIntent, retainAddIntent } from '../friends/add-intent';
import { SignInCard } from '../teams/SignInCard';
import { ChatTopbarTarget } from '../../../../packages/teams/ChatTopbar';
import { useTeamsText } from '../../../../packages/teams/i18n';
import { lazyWorkspace, WorkspaceLoadFailure } from '../utils/lazyWorkspace';
import type { Locale } from '../utils/locale';
import '../teams/teams-web.css';

const intentStorage = {
  getItem(key: string) { return localStorage.getItem(key); },
  setItem(key: string, value: string) { localStorage.setItem(key, value); },
  removeItem(key: string) { localStorage.removeItem(key); },
};

type Page = { route: '/friends' | '/friends/add'; badge: string | null; onBadge(text: string | null): void };

type SignedInProps = { target?: InboxNoticeTarget; user: User; locale: string; chat?: string; offer?: string; code: string; onCodeHandled(): void } & Pick<Page, 'route' | 'onBadge'>;

const SignedIn = lazyWorkspace(async () => {
  const [{ teamsDatabase }, { webFriendsApi }, { webTeamsApi }, { FriendsWorkspaceView }] = await Promise.all([
    import('../teams/firestore'), import('../friends/api'), import('../teams/api'), import('../friends/FriendsWorkspaceView'),
  ]);
  function SignedInWorkspace({ user, target, ...layout }: SignedInProps) {
    const [apis, setApis] = useState<{ friends: ReturnType<typeof webFriendsApi>; teams: ReturnType<typeof webTeamsApi> }>();
    useEffect(() => {
      const db = teamsDatabase(auth.app), current = { friends: webFriendsApi(user, db), teams: webTeamsApi(user, db) };
      setApis(current);
      return () => { current.friends.close(); current.teams.close(); };
    }, [user]);
    return apis ? <FriendsWorkspaceView notificationTarget={target} friends={apis.friends} teams={apis.teams} uid={user.uid} {...layout} /> : null;
  }
  return { default: SignedInWorkspace };
}, WorkspaceLoadFailure);

/** A friend to open from `/friends?chat=<uid>`; the same shape the deep link allows. */
const chatParameter = (): string | undefined => {
  const value = new URLSearchParams(location.search).get('chat');
  return value && /^[A-Za-z0-9_-]{1,128}$/u.test(value) ? value : undefined;
};

export default function FriendsPage({ locale, route, badge, onBadge, embedded = false }: { locale: Locale; embedded?: boolean } & Page) {
  const t = useTeamsText(locale);
  const user = useAuthUser();
  const addressCode = friendAddCodeFromPage(location.pathname, location.search);
  const [code, setCode] = useState(() => readAddIntent(addressCode ?? '', intentStorage));
  const handled = useRef(code), chat = useRef(chatParameter()), target=useRef(noticeTargetFromSearch(location.search));
  const offer = useRef(new URLSearchParams(location.search).get('offer') ?? undefined);
  const [chatTopbar, setChatTopbar] = useState<HTMLDivElement | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (code && retainAddIntent(code, intentStorage) && addressCode === code) {
      const query = new URLSearchParams(location.search);
      query.delete('code');
      const search = query.toString();
      history.replaceState(history.state, '', `${location.pathname}${search ? '?' + search : ''}${location.hash}`);
    }
  }, []);
  const signOutNow = async () => {
    setBusy(true);
    try { await signOut(auth); } catch { /* The person stays signed in. */ }
    finally { setBusy(false); }
  };
  const done = () => { clearAddIntent(intentStorage, handled.current); setCode(''); };
  const content = <>
    {user === undefined ? <p role="status" className="teams-web-note">{t('teams_loading')}</p> : user
      ? <Suspense fallback={<p role="status" className="teams-web-note">{t('teams_loading')}</p>}>
        <SignedIn target={target.current} key={user.uid} user={user} locale={locale} route={route} chat={chat.current} offer={offer.current} code={code} onCodeHandled={done} onBadge={onBadge} />
      </Suspense>
      : <SignInCard title={t('remote_sign_in')} auth={auth} locale={locale} note={t('friends_signin')} />}
  </>;
  if (embedded) return content;
  return <ChatTopbarTarget.Provider value={chatTopbar}><main className="teams-web"><header className="teams-web-nav"><a href="/">LingXi</a><a href="/inbox">{locale === 'zh' ? '私聊' : 'Private chats'}</a><h1>{t('friends_title')}{badge ? <b className="teams-web-badge" role="img" aria-label={t('tw_unread_fmt', badge)}>{badge}</b> : null}</h1><a href="/teams">{t('teams_title')}</a><a href="/remote">{t('tw_nav_remote')}</a><div ref={setChatTopbar} className="teams-web-chat-slot" /><span>{user?.displayName || user?.email}</span>{user ? <button disabled={busy} onClick={() => void signOutNow()}>{t('tw_sign_out')}</button> : null}</header>
    {content}
  </main></ChatTopbarTarget.Provider>;
}
