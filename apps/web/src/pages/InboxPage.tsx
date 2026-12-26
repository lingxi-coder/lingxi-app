import { Suspense } from 'react';
import { useAuthUser } from '../app/useAuthUser';
import { auth } from '../app/firebase';
import { SignInCard } from '../teams/SignInCard';
import { lazyWorkspace, WorkspaceLoadFailure } from '../utils/lazyWorkspace';
import type { Locale } from '../utils/locale';
import '../teams/teams-web.css';

const SignedInInbox = lazyWorkspace(() => import('./SignedInInbox'), WorkspaceLoadFailure);

export default function InboxPage({ locale, focusKey, projects = false, embedded = false }: { locale: Locale; focusKey?: string; projects?: boolean; embedded?: boolean }) {
  const user = useAuthUser();
  const title = projects ? (locale === 'zh' ? '项目' : 'Projects') : (locale === 'zh' ? '私聊' : 'Private chats');
  return (
    <main className="teams-web">
      {!embedded && <header className="teams-web-nav">
        <a href="/">LingXi</a>
        {!user && <h1>{title}</h1>}
        <a href="/teams">{locale === 'zh' ? '团队' : 'Teams'}</a>
        <a href="/friends">{locale === 'zh' ? '好友' : 'Friends'}</a>
        <a href="/remote">{locale === 'zh' ? '设备' : 'Devices'}</a>
      </header>}
      <div style={{ height: embedded ? '100%' : 'min(75dvh, 860px)', padding: '1rem' }}>
        {user ? (
          <Suspense fallback={<p role="status" className="teams-web-note">{locale === 'zh' ? '正在加载…' : 'Loading…'}</p>}>
            <SignedInInbox projects={projects} focusKey={focusKey} key={user.uid} user={user} locale={locale} title={title} />
          </Suspense>
        ) : user === null ? (
          <SignInCard
            title={locale === 'zh' ? '登录' : 'Sign in'}
            auth={auth}
            locale={locale}
            note={locale === 'zh' ? '登录查看会话' : 'Sign in to view your conversations.'}
          />
        ) : null}
      </div>
    </main>
  );
}
