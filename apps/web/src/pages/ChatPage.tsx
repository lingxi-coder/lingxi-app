import { Suspense, useState } from 'react';
import { auth } from '../app/firebase';
import type { ChatTarget } from '../app/router';
import { useAuthUser } from '../app/useAuthUser';
import { OpenInAppBanner } from '../chat/OpenInAppBanner';
import { SignInCard } from '../teams/SignInCard';
import { lazyWorkspace, WorkspaceLoadFailure } from '../utils/lazyWorkspace';
import type { Locale } from '../utils/locale';
import { cameViaLink, sharedPrompt } from './openLinkTarget';
import '../teams/teams-web.css';
import '../chat/chat.css';

const SignedIn = lazyWorkspace(() => import('./SignedInChatPage'), WorkspaceLoadFailure);

export interface ChatPageProps {
  locale: Locale;
  target: ChatTarget;
  theme: 'light' | 'dark';
  onLocaleChange(locale: Locale): void;
  onThemeToggle(): void;
}

/** `/chat…`: the signed-in workspace. Signed out, sign-in happens in place so a shared link continues at the same URL. */
export default function ChatPage(props: ChatPageProps) {
  const { locale, target } = props;
  const user = useAuthUser();
  const zh = locale === 'zh';
  // A shared link that continued here still offers the app before sign-in; the workspace offers it again after.
  const [viaLink, setViaLink] = useState(() => cameViaLink(window.location.search) ? { prompt: sharedPrompt(window.location.hash) } : undefined);
  const loading = <main className="teams-web" role="status"><p className="teams-web-note">{zh ? '正在加载…' : 'Loading…'}</p></main>;
  if (user === undefined) return loading;
  if (!user) return <main className="teams-web chat-signin">
    <a className="chat-side-brand" href="/?home"><img src="/brand/lockup-bilingual-ink.svg" alt="灵犀 LingXi" width={120} height={28} /></a>
    {viaLink ? <OpenInAppBanner target={target} prompt={viaLink.prompt} locale={locale} onClose={() => setViaLink(undefined)} /> : null}
    <SignInCard title={zh ? '登录' : 'Sign in'} auth={auth} locale={locale} note={zh ? '登录后继续对话' : 'Sign in to continue to your chats'} />
  </main>;
  return <Suspense fallback={loading}><SignedIn key={user.uid} user={user} {...props} /></Suspense>;
}
