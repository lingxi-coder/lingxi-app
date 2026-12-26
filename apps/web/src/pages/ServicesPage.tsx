import { Suspense, useState } from 'react';
import { signOut } from 'firebase/auth';
import { useAuthUser } from '../app/useAuthUser';
import { auth } from '../app/firebase';
import { SignInCard } from '../teams/SignInCard';
import { ChatTopbarTarget } from '../../../../packages/teams/ChatTopbar';
import { useTeamsText } from '../../../../packages/teams/i18n';
import { lazyWorkspace, WorkspaceLoadFailure } from '../utils/lazyWorkspace';
import type { Locale } from '../utils/locale';
import '../teams/teams-web.css';

const SignedInServices = lazyWorkspace(() => import('./SignedInServices'), WorkspaceLoadFailure);

/** `/services` and `/services/<id>`: the Bots people offer outside their Teams, for a signed-in account. A link opens the service it names; nothing is entered before the person agrees. */
export default function ServicesPage({ locale, serviceId, embedded = false }: { locale: Locale; serviceId?: string; embedded?: boolean }) {
  const t = useTeamsText(locale);
  const user = useAuthUser(), [busy, setBusy] = useState(false);
  const [chatTopbar, setChatTopbar] = useState<HTMLDivElement | null>(null);
  const signOutNow = async () => { setBusy(true); try { await signOut(auth); } catch { /* The person stays signed in. */ } finally { setBusy(false); } };
  const content = <>
    {user === undefined ? <p role="status" className="teams-web-note">{t('teams_loading')}</p>
      : user ? <Suspense fallback={<p role="status" className="teams-web-note">{t('teams_loading')}</p>}>
        <SignedInServices key={user.uid} user={user} locale={locale} serviceId={serviceId} />
      </Suspense>
      : <SignInCard title={t('remote_sign_in')} auth={auth} locale={locale} note={serviceId ? t('tw_signin_note_service') : t('tw_signin_note_services')} />}
  </>;
  if (embedded) return content;
  return <ChatTopbarTarget.Provider value={chatTopbar}><main className="teams-web"><header className="teams-web-nav"><a href="/">LingXi</a><a href="/inbox">{locale === 'zh' ? '私聊' : 'Private chats'}</a><a href="/teams">{t('teams_title')}</a><a href="/friends">{t('friends_title')}</a><h1>{t('services_title')}</h1>
      <div ref={setChatTopbar} className="teams-web-chat-slot" />
      <span>{user?.displayName || user?.email}</span>{user ? <button disabled={busy} onClick={() => void signOutNow()}>{t('tw_sign_out')}</button> : null}</header>
    {content}
  </main></ChatTopbarTarget.Provider>;
}
