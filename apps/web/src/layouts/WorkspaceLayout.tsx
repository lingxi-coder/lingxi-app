import { useEffect, useState, type ReactNode } from 'react';
import { onAuthStateChanged, signOut, type User } from 'firebase/auth';
import { ChatTopbarTarget } from '../../../../packages/teams/ChatTopbar';
import { useTeamsText } from '../../../../packages/teams/i18n';
import { auth } from '../app/firebase';
import { IconChat, IconDesktop, IconPeople, IconPerson } from '../components/Icons';
import { RouteLink } from '../components/RouteLink';
import type { Locale } from '../utils/locale';
import '../teams/teams-web.css';
import './workspace-web.css';

type WorkspaceSection = 'messages' | 'teams' | 'friends' | 'services' | 'remote';

interface WorkspaceLayoutProps {
  locale: Locale;
  section: WorkspaceSection;
  friendsBadge: string | null;
  headerActions?: ReactNode;
  children(user: User | null | undefined): ReactNode;
}

export function WorkspaceLayout({ locale, section, friendsBadge, headerActions, children }: WorkspaceLayoutProps) {
  const t = useTeamsText(locale);
  const [user, setUser] = useState<User | null>();
  const [topbar, setTopbar] = useState<HTMLDivElement | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => onAuthStateChanged(auth, setUser), []);

  const messages = locale === 'zh' ? '消息' : 'Messages';
  const links = [
    { href: '/inbox', section: 'messages', label: messages, Icon: IconChat },
    { href: '/teams', section: 'teams', label: t('teams_title'), Icon: IconPeople },
    { href: '/friends', section: 'friends', label: t('friends_title'), Icon: IconPerson },
    { href: '/remote', section: 'remote', label: t('tw_nav_remote'), Icon: IconDesktop },
  ] as const;
  const title = section === 'services' ? t('services_title') : links.find(link => link.section === section)?.label;

  const signOutNow = async () => {
    setBusy(true);
    try { await signOut(auth); } catch { /* The current account stays signed in. */ }
    finally { setBusy(false); }
  };

  return <ChatTopbarTarget.Provider value={topbar}>
    <main className="teams-web workspace-web" data-section={section}>
      <header className="workspace-web-header">
        <div className="workspace-web-brand">
          <RouteLink href="/">LingXi</RouteLink>
          <h1 className="workspace-web-sr">{title}</h1>
          {user ? <>
            <span className="workspace-web-account" title={user.displayName || user.email || undefined}>{user.displayName || user.email}</span>
            <button type="button" disabled={busy} onClick={() => void signOutNow()}>{t('tw_sign_out')}</button>
          </> : null}
          {headerActions}
        </div>
        <div ref={setTopbar} className="teams-web-chat-slot workspace-web-toolbar" />
      </header>
      <nav className="workspace-web-rail" aria-label={locale === 'zh' ? '主导航' : 'Main navigation'}>
        {links.map(({ href, section: destination, label, Icon }) => {
          const unread = destination === 'friends' ? friendsBadge : null;
          return <RouteLink key={href} href={href} aria-current={destination === section ? 'page' : undefined} title={label}
            aria-label={unread ? `${label} · ${t('tw_unread_fmt', unread)}` : label}>
            <Icon width={20} height={20} />
            <span className="workspace-web-rail-label">{label}</span>
            {unread ? <span className="workspace-web-badge" aria-hidden="true">{unread}</span> : null}
          </RouteLink>;
        })}
      </nav>
      {children(user)}
    </main>
  </ChatTopbarTarget.Provider>;
}
