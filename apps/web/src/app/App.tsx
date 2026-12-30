import { OpenLinkPage } from '../pages/OpenLinkPage';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { hasTeamsCatalog } from '../../../../packages/teams/i18n';
import { ConsoleLayout } from '../layouts/ConsoleLayout';
import { PrivacyPage, DataDeletionPage, TermsPage } from '../pages/PrivacyPage';
import { LoginPage } from '../pages/LoginPage';
import { DownloadPage, HomePage, PricingPage } from '../pages/PublicPages';
import { IconMoon, IconSun } from '../components/Icons';
import { PublicLayout } from '../layouts/PublicLayout';
import { loadTeamsCatalog } from '../teams/locale';
import { detectInitialRegion, Locale, Region } from '../utils/locale';
import { usePersistentState } from './usePersistentState';
import { isRemoteRoute, parseChatRoute, parseServiceRoute, useRouter } from './router';
import { useTheme } from './useTheme';

const loadWorkspaceNotifications = () => import('../inbox/WorkspaceNotifications');
const WorkspaceNotifications = lazy(loadWorkspaceNotifications);
const ConsolePages = lazy(() => import('../pages/ConsolePages'));
const loadUsagePage = () => import('../pages/UsagePage');
const UsagePage = lazy(loadUsagePage);
const AdminModelsPage = lazy(() => import('../pages/AdminModelsPage'));
const DocsPage = lazy(async () => {
  const [page] = await Promise.all([import('../pages/DocsPage'), import('../docs.css')]);
  return { default: page.DocsPage };
});
const loadRemoteSignIn = () => import('../pages/RemoteSignInPage');
const RemoteSignInPage = lazy(loadRemoteSignIn);
const workspacePages = {
  remote: () => import('../pages/RemotePage'),
  inbox: () => import('../pages/InboxPage'),
  teams: () => import('../pages/TeamsPage'),
  friends: () => import('../pages/FriendsPage'),
  services: () => import('../pages/ServicesPage'),
  chat: () => import('../pages/ChatPage'),
};
const RemotePage = lazy(workspacePages.remote);
const InboxPage = lazy(workspacePages.inbox);
const TeamsPage = lazy(workspacePages.teams);
const FriendsPage = lazy(workspacePages.friends);
const ServicesPage = lazy(workspacePages.services);
const ChatPage = lazy(workspacePages.chat);
const WorkspaceLayout = lazy(() => import('../layouts/WorkspaceLayout').then(module => ({ default: module.WorkspaceLayout })));

export function App() {
  const route = useRouter();
  const [locale, setLocale] = usePersistentState<Locale>('lingxi.web.locale', 'zh');
  const [region, setRegion] = usePersistentState<Region>('lingxi.web.region', detectInitialRegion);
  const [theme, setTheme] = useTheme();
  // The unread badge of Friends (D14), reported by the page for its header and the document title.
  const [friendsBadge, setFriendsBadge] = useState<string | null>(null);
  const chat = parseChatRoute(route);
  const remote = isRemoteRoute(route);
  const inbox = route === '/inbox' || route.startsWith('/inbox/');
  const teams = route === '/teams' || route === '/teams/join';
  const friends = route === '/friends' || route === '/friends/add';
  const services = route === '/services' || route.startsWith('/services/');
  const preparePage = route === '/login/remote' ? loadRemoteSignIn
    : route === '/console/usage' ? loadUsagePage : chat ? workspacePages.chat : remote ? workspacePages.remote : inbox ? workspacePages.inbox
    : teams ? workspacePages.teams : friends ? workspacePages.friends : services ? workspacePages.services : undefined;
  const [catalog, setCatalog] = useState<{ locale: Locale; failed: boolean }>();
  const [languageSwitchFailed, setLanguageSwitchFailed] = useState(false);
  const languageRequest = useRef(0);

  useEffect(() => {
    if (!preparePage) return;
    if (preparePage !== loadUsagePage) void loadWorkspaceNotifications().catch(() => {});
    // Start the destination alongside the notification boundary, even with a warm catalog.
    if (hasTeamsCatalog(locale)) {
      void preparePage().catch(() => {});
      return;
    }
    let active = true;
    // Begin both imports together. The lazy view reuses the page module when the catalog is ready.
    void preparePage().catch(() => {});
    void loadTeamsCatalog(locale).then(
      () => { if (active) setCatalog({ locale, failed: false }); },
      () => { if (active) setCatalog({ locale, failed: true }); },
    );
    return () => { active = false; };
  }, [preparePage, locale]);

  const changeLanguage = (next: Locale) => {
    const request = ++languageRequest.current;
    setLanguageSwitchFailed(false);
    if (!preparePage || hasTeamsCatalog(next)) {
      setLocale(next);
      return;
    }
    void loadTeamsCatalog(next).then(
      () => { if (request === languageRequest.current) setLocale(next); },
      () => { if (request === languageRequest.current) setLanguageSwitchFailed(true); },
    );
  };

  useEffect(() => {
    document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
    document.documentElement.dataset.theme = theme;
    if (route === '/chat' || route.startsWith('/chat/')) {
      document.title = locale === 'zh' ? '对话 — 灵犀 LingXi' : 'Chat — LingXi';
    } else if (route === '/inbox' || route.startsWith('/inbox/')) {
      document.title = locale === 'zh' ? '消息 — 灵犀 LingXi' : 'Messages — LingXi';
    } else if (route === '/notifications' || route.startsWith('/notifications/')) {
      document.title = locale === 'zh' ? '通知 — 灵犀 LingXi' : 'Notifications — LingXi';
    } else if (route === '/services' || route.startsWith('/services/')) {
      document.title = locale === 'zh' ? 'Bot 服务 — 灵犀 LingXi' : 'Bot services — LingXi';
    } else if (route === '/teams' || route === '/teams/join') {
      document.title = locale === 'zh' ? '团队 — 灵犀 LingXi' : 'Teams — LingXi';
    } else if (route === '/friends' || route === '/friends/add') {
      const title = locale === 'zh' ? '好友 — 灵犀 LingXi' : 'Friends — LingXi';
      document.title = friendsBadge ? `(${friendsBadge}) ${title}` : title;
    } else if (isRemoteRoute(route) || route === '/login/remote') {
      document.title = locale === 'zh' ? '灵犀远控 — LingXi Remote' : 'LingXi Remote';
    } else if (route === '/console/usage') {
      document.title = locale === 'zh' ? '用量 — 灵犀 LingXi' : 'Usage — LingXi';
    } else if (!route.startsWith('/docs')) {
      document.title = route === '/privacy' ? (locale === 'zh' ? '隐私政策 — 灵犀 LingXi' : 'Privacy policy — LingXi')
        : route === '/terms' ? (locale === 'zh' ? '使用条款与安全规范 — 灵犀 LingXi' : 'Terms and safety — LingXi')
        : route === '/data-deletion' ? (locale === 'zh' ? '数据与账号删除 — 灵犀 LingXi' : 'Data and account deletion — LingXi')
        : locale === 'zh' ? '灵犀 LingXi — 你的个人辅助 Agent' : 'LingXi — Your personal AI agent';
      const description = document.querySelector<HTMLMetaElement>('meta[name="description"]');
      if (description) description.content = locale === 'zh'
        ? '灵犀是你的个人辅助 Agent。帮你梳理想法、查找资料、处理日常任务，与你一起把事情做好。'
        : 'LingXi is your personal AI agent for thinking things through, finding information, and getting everyday tasks done.';
    }
  }, [locale, route, theme, friendsBadge]);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      let target: HTMLElement | null = null;
      try { target = document.getElementById(decodeURIComponent(window.location.hash.slice(1))); } catch { /* Invalid fragments use the page top. */ }
      if (target) target.scrollIntoView({ behavior: 'instant' });
      else window.scrollTo({ top: 0, behavior: 'instant' });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [route]);

  const common = {
    locale,
    region,
    onLocaleChange: changeLanguage,
    onRegionChange: setRegion,
  };

  const languageError = locale === 'zh' ? '无法加载语言包。' : 'Could not load the language pack.';
  if (preparePage && !hasTeamsCatalog(locale)) {
    return catalog?.locale === locale && catalog.failed ? <main>
      <p role="alert">{languageError}</p>
      <button type="button" onClick={() => window.location.reload()}>
        {locale === 'zh' ? '重试' : 'Retry'}
      </button>
    </main> : <main role="status">{locale === 'zh' ? '正在加载…' : 'Loading…'}</main>;
  }
  const workspace = (content: React.ReactNode, httpOnly = false) =>
    <Suspense fallback={<main role="status">{locale === 'zh' ? '正在加载…' : 'Loading…'}</main>}>
      <WorkspaceNotifications httpOnly={httpOnly}>
        {languageSwitchFailed && <p role="alert">{languageError}</p>}
        {content}
      </WorkspaceNotifications>
    </Suspense>;
  const section = remote || route === '/login/remote' ? 'remote' : teams ? 'teams' : friends ? 'friends'
    : services ? 'services' : inbox ? 'messages' : undefined;
  const toggleTheme = () => setTheme(current => current === 'light' ? 'dark' : 'light');
  const chatPage = chat ? <ChatPage locale={locale} target={chat} theme={theme} onLocaleChange={changeLanguage} onThemeToggle={toggleTheme} /> : null;
  if (section) {
    const workspaceActions = <>
      <button type="button" aria-label={locale === 'zh' ? 'Switch to English' : '切换为中文'} onClick={() => changeLanguage(locale === 'zh' ? 'en' : 'zh')}>{locale === 'zh' ? 'EN' : '中文'}</button>
      <button type="button" aria-label={locale === 'zh' ? '切换主题' : 'Toggle theme'} aria-pressed={theme === 'dark'} onClick={toggleTheme}>
        {theme === 'light' ? <IconMoon width={16} height={16} /> : <IconSun width={16} height={16} />}
      </button>
    </>;
    return workspace(<WorkspaceLayout locale={locale} section={section} friendsBadge={friendsBadge} headerActions={workspaceActions}>
      {user => <Suspense fallback={<p className="teams-web-note" role="status">{locale === 'zh' ? '正在加载…' : 'Loading…'}</p>}>
        {section === 'remote' ? route === '/login/remote' ? <RemoteSignInPage locale={locale} /> : <RemotePage locale={locale} route={route} user={user} />
          : section === 'friends' ? <FriendsPage key={route} locale={locale} route={route as '/friends' | '/friends/add'} badge={friendsBadge} onBadge={setFriendsBadge} embedded />
          : section === 'teams' ? <TeamsPage key={route} locale={locale} embedded />
          : section === 'services' ? <ServicesPage key={route} locale={locale} serviceId={parseServiceRoute(route) ?? undefined} embedded />
          : <div className="workspace-web-surface workspace-web-messages">{chatPage ?? <InboxPage locale={locale} embedded focusKey={decodeURIComponent(route.slice(7))} />}</div>}
      </Suspense>}
    </WorkspaceLayout>, section === 'remote');
  }
  if (chatPage) return workspace(chatPage);
  if (route.startsWith('/open/')) return <OpenLinkPage locale={locale} />;

  if (route === '/admin/models') return <Suspense fallback={<main role="status">{locale === 'zh' ? '正在加载管理后台…' : 'Loading administration…'}</main>}><AdminModelsPage locale={locale} /></Suspense>;

  if (route === '/docs' || route.startsWith('/docs/')) {
    return (
      <Suspense fallback={<main role="status">{locale === 'zh' ? '正在加载文档…' : 'Loading documentation…'}</main>}>
        <DocsPage
          pageId={route === '/docs' ? 'overview' : route.slice('/docs/'.length)}
          {...common}
          theme={theme}
          onThemeToggle={() => setTheme((current) => (current === 'light' ? 'dark' : 'light'))}
        />
      </Suspense>
    );
  }

  if (route.startsWith('/console')) {
    const content = route === '/console/usage'
      ? <Suspense fallback={<p>{locale === 'zh' ? '正在读取用量…' : 'Loading usage…'}</p>}><UsagePage locale={locale} /></Suspense>
      : <Suspense fallback={<p role="status">{locale === 'zh' ? '正在加载控制台…' : 'Loading console…'}</p>}>
          <ConsolePages route={route} locale={locale} region={region} />
        </Suspense>;

    return (
      <ConsoleLayout
        {...common}
        activeRoute={route}
        theme={theme}
        onThemeToggle={() => setTheme((current) => (current === 'light' ? 'dark' : 'light'))}
      >
        {content}
      </ConsoleLayout>
    );
  }

  const page = route === '/privacy'
    ? <PrivacyPage locale={locale} />
    : route === '/terms'
      ? <TermsPage locale={locale} />
    : route === '/data-deletion'
      ? <DataDeletionPage locale={locale} />
    : route === '/download'
    ? <DownloadPage locale={locale} />
    : route === '/pricing'
      ? <PricingPage locale={locale} region={region} />
      : route === '/login'
        ? <LoginPage locale={locale} region={region} onRegionChange={setRegion} />
        : <HomePage locale={locale} region={region} />;

  return (
    <PublicLayout {...common} activeRoute={route} theme={theme} onThemeToggle={() => setTheme((current) => current === 'light' ? 'dark' : 'light')}>
      {page}
    </PublicLayout>
  );
}
