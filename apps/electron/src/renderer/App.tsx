import { BrowserPanel } from './components/BrowserPanel';
import { desktopFeatures } from '../shared/releaseFeatures.js';
import { BotDesktop } from './components/BotDesktop';
import { LocalAppsSidebar } from './components/LocalAppsSidebar';
import { useLocalAppWorkspace } from './bridge/useLocalAppWorkspace';
import type { AppDevelopmentChat } from './bridge/localAppWorkspace';
import { tr } from './i18n/locale';
import { useI18n } from './i18n/useI18n';
import { teamsText } from '../../../../packages/teams/i18n';
import { DesktopIcon } from './components/DesktopIcon';
import './components/DesktopNotifications.css';
import { LocalApps, LocalAppsTopBar } from './components/LocalApps';
import './components/LocalApps.css';
import { Bots } from './components/Bots';
import { BotProposalAction } from './components/BotProposalCard';
import { prepareBotCreationChat, type BotCreationProposal } from './bridge/botCreation';
import './components/Bots.css';
import { useBots } from './bridge/useBots';
import { useBotSessions } from './bridge/useBotSessions';
import { useSidebarMode } from './bridge/useSidebarMode';
import { modeForSettledChat, pageForMode, type AppPage } from './bridge/sidebarMode';
import type { SidebarMode, SessionRef } from '../shared/settings';
import { BotsSidebar } from './components/BotsSidebar';
import { TeamsSidebar, focusTeamsSidebarSoon } from './components/TeamsSidebar';
import { FriendsPanel } from './components/FriendsPanel';
// The Teams workspace's stylesheet (sidebar, page, panel and dialogs), imported once, here, as the package asks. Its rules are scoped to its own classes.
import '../../../../packages/teams/styles';
import { ChatTopbarTarget } from '../../../../packages/teams/ChatTopbar';
import { TeamLoadingFallback } from '../../../../packages/teams/TeamLoading';
import { useTeams } from './bridge/useTeams';
import { useTeamsDrawer } from './bridge/useTeamsDrawer';
import { useFriends } from './bridge/useFriends';
import { useDesktopInbox, useAssistantInboxReading, useProjectAssistantReads } from './bridge/useDesktopInbox';
import { useInboxNotificationDelivery } from './bridge/useInboxNotificationDelivery';
import { DesktopInboxPanel } from './components/DesktopInboxPanel';
import { DesktopInboxToast } from './components/DesktopInboxToast';
import { inboxKey, type InboxItem, type InboxNotice, type InboxRoute } from '../../../../packages/inbox/contracts';
import { NotificationsContext, useNotificationCount } from '../../../../packages/inbox/notification-context';
import { isTranscriptOccluded, watchTranscriptOcclusion } from '../../../../packages/inbox/visibility';
import type { InboxNotification } from '../shared/inbox';
import { friendLink, type FriendLink } from '../../../../packages/teams/friends';
import { teamsThemeVariables } from './theme/teamsTheme';
import { useTeamsPanel } from '../../../../packages/teams/TeamSettingsSurface';
import { botScopesKey } from './bridge/botRoutines';
import { LocalAppAuthoringError, localAppChatTarget, type LocalAppDraft } from './bridge/localAppChat';
import { localAppAuthoringErrorPresentation, localAppErrorMessage } from './bridge/localAppErrors';
import type { ActionableError } from './bridge/errors';
import type { LocalAppEditRequest } from '../shared/localApps';
import type { TerminalScope } from '../shared/terminal';
import { settingsLinkRequest, runtimeLinkItem, teamLinkRequest, teamLinkStep, pairLinkFriend, type SettingsLinkRequest, type ScheduledLinkRequest, type TeamLinkRequest } from './deepLinkRoutes';
import { SETTINGS_NAV } from './components/settings/nav';
import { useSideChats } from './bridge/useSideChats';
import { SideChatPanel } from './components/SideChatPanel';
import './components/SideChatPanel.css';
import { conversationPlans } from './bridge/planDocuments';
import { selectedGitScope } from './bridge/gitScope';
import {
  lazy,
  Suspense,
  useEffect,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type CSSProperties,
} from 'react';

import { DesktopDictationProvider } from './components/DesktopDictationProvider';
import { useBridge } from './bridge/useBridge.js';
import {
  BetaComposer,
  BetaSidebar,
  BetaTopBar,
  ErrorBanner,
} from './components/BetaDesktop';
import { ComputerAccessPrompt } from './components/ComputerAccessPrompt';
import { AskUserQuestionPrompt } from './components/AskUserQuestionPrompt';
import { PermissionPrompt } from './components/PermissionPrompt';
import type { SettingsScreenProps } from './components/settings/SettingsScreen';
import { ScheduledTasks, ScheduledTasksTopBar } from './components/ScheduledTasks';
import { Stage } from './components/Stage';
import { ModUiAbovePrompt, ModUiParentSite, ModUiSurfaceClientIdProvider } from './components/modUiAbovePrompt';
import { askUserQuestionWithResponseProps, nativeAskUserQuestionProps } from './components/nativeUiSiteProps';
import { Theme } from './theme/ThemeContext';
import { tokens, watchThemePreference, type ThemeMode } from './theme/tokens';
import { RuntimeCenterInspector, RuntimeCenterOverview } from './components/RuntimeCenter';
import './components/RuntimeCenter.css';
import './components/GitReview.css';
import { GitChangesPage, GitWorkspaceProvider } from './components/GitReview';
import './components/TranscriptAgents.css';
import './components/TerminalPanel.css';
import { TerminalPanel, useTerminalPanel } from './components/TerminalPanel';
import { restoreSessionPickerFocus, SessionPicker } from './components/SessionPicker';
import './components/SessionPicker.css';
import { SESSION_PICKER_EVENT, type SessionOpenSelection } from '../shared/sessionWorkspace';
import { CreateProjectDialog } from './components/CreateProjectDialog';
import { AccountGate } from './components/AccountGate';

interface SessionPickerRequest {
  id: number;
  projectPath?: string;
  query: string;
  opener: HTMLElement | null;
}

// The Teams page loads with its first visit: the conversation and the Bot cards in it are the weight. The sidebar and the workspace behind both are not lazy, so the rail can count unread messages from the start.
const TeamsMain = lazy(() => import('./components/TeamsMain').then(module => ({ default: module.TeamsMain })));
// Likewise the Friends page; its sidebar and workspace are not lazy, so the rail can badge requests and unread chats from the start.
const FriendsPage = lazy(() => import('./components/FriendsPage').then(module => ({ default: module.FriendsPage })));
const LocalAppDatasets = lazy(() => import('./components/LocalAppDatasets').then(module => ({ default: module.LocalAppDatasets })));
const NotificationCenter = lazy(() => import('../../../../packages/inbox/NotificationCenter')
  .then(module => ({ default: module.NotificationCenter })));
const noPairSubscription = () => () => {};
const noPairSnapshot = () => undefined;

function SettingsStatus({ failed, onClose }: { failed?: boolean; onClose(): void }) {
  return <div role="dialog" aria-modal="true" aria-label={tr('settings_title_main')}
    style={{ margin: 'auto', display: 'flex', gap: 16, alignItems: 'center' }}>
    <button type="button" autoFocus onClick={onClose} onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); onClose(); }
      if (event.key === 'Tab') event.preventDefault();
    }}>{tr('desktop_back')}</button>
    <p role={failed ? 'alert' : 'status'}>{tr(failed ? 'desktop_shell_settings_error' : 'desktop_shell_settings_loading')}</p>
  </div>;
}

function SettingsRouteView(props: SettingsScreenProps) {
  // A rejected lazy import is cached by React. A new open should retry it.
  const [SettingsScreen] = useState(() => lazy(async () => {
    try { return { default: (await import('./components/settings/SettingsScreen')).SettingsScreen }; }
    catch { return { default: ({ onClose }: SettingsScreenProps) => <SettingsStatus failed onClose={onClose} /> }; }
  }));
  return <Suspense fallback={<SettingsStatus onClose={props.onClose} />}>
    <SettingsScreen {...props} />
  </Suspense>;
}

export function App() {
  const { locale, preference } = useI18n();
  useEffect(() => { void window.lingxi?.setInterfaceLocale?.(locale, preference === '').catch(() => undefined); }, [locale, preference]);
  const [messageRequest, setMessageRequest] = useState<{ projectPath: string; sessionId: string; uuid: string } | null>(null);
  const [locatedTarget, setMessageTarget] = useState<typeof messageRequest>(null);
  const messageCompletion = useRef<((found: boolean) => void) | null>(null);
  const [terminalLinkScope, setTerminalLinkScope] = useState<TerminalScope | null>(null);
  const [scheduledTarget, setScheduledTarget] = useState<ScheduledLinkRequest | undefined>();
  const [pageSidebar, setPageSidebar] = useState<HTMLDivElement | null>(null);
  const [datasetsToolbar, setDatasetsToolbar] = useState<HTMLDivElement | null>(null);
  const [activityView, setActivityView] = useState(false);
  const [localAppDraft, setLocalAppDraft] = useState<LocalAppDraft>();
  const [localAppInstallStatus, setLocalAppInstallStatus] = useState('');
  const [localAppNavigationError, setLocalAppNavigationErrorState] = useState('');
  const [localAppNavigationPresentation, setLocalAppNavigationPresentation] = useState<ActionableError>();
  const setLocalAppNavigationError = useCallback((message: string, presentation?: ActionableError) => {
    setLocalAppNavigationErrorState(message);
    setLocalAppNavigationPresentation(presentation);
  }, []);
  const clearLocalAppNavigationError = useCallback(() => setLocalAppNavigationError(''), [setLocalAppNavigationError]);
  const localAppNavigation = useRef(0);
  const localAppProjectTarget = useRef<string>();
  const localAppNavigationQueue = useRef<Promise<void>>(Promise.resolve());
  const [page, setPage] = useState<AppPage>('chat');
  const [projectBrowser, setProjectBrowser] = useState(true);
  const [channelInvite, setChannelInvite] = useState<import('../../../../packages/teams/channel-settings').ChannelInvite>();
  const [channelInviteVisible, setChannelInviteVisible] = useState(false);
  const [channelTeamCode, setChannelTeamCode] = useState<string>();
  const activeChannelInvite = useRef<typeof channelInvite>();
  const dismissChannelInvite = () => {
    if (activeChannelInvite.current === channelInvite) setChannelInviteVisible(false);
  };
  const completeChannelInvite = () => {
    if (activeChannelInvite.current !== channelInvite) return;
    activeChannelInvite.current = undefined;
    setChannelInvite(undefined);
    setChannelInviteVisible(false);
    setChannelTeamCode(undefined);
  };
  const [teamInvite, setTeamInvite] = useState<string>();
  const activeTeamInvite = useRef<string>();
  const handledTeamInvite = useCallback((code: string) => setTeamInvite(current => current === code ? undefined : current), []);
  const isCurrentTeamInvite = useCallback((code: string) => activeTeamInvite.current === code, []);
  // A friend link waits here, in memory only (D8), until the Friends workspace of a signed-in account can take it.
  const [friendTarget, setFriendTarget] = useState<FriendLink>();
  const [teamLink, setTeamLink] = useState<{ request: TeamLinkRequest; navigation: number; isCurrent?(): boolean }>();
  const openedTeamLink = useRef<{ link: NonNullable<typeof teamLink>; workspace: NonNullable<ReturnType<typeof useTeams>['workspace']> }>();
  const [sharedPost, setSharedPost] = useState<import('../../../../packages/teams/share').ChannelPostTarget>();
  const handledFriendCode = useCallback((code: string) => {
    setFriendTarget(current => current?.kind === 'add' && current.code === code ? undefined : current);
  }, []);
  const [theme, setTheme] = useState<ThemeMode>('dark');
  const [settingsRoute, setSettingsRoute] = useState<SettingsRoute | null>(null);
  const [sessionPicker, setSessionPicker] = useState<SessionPickerRequest | null>(null);
  const sessionPickerRequest = useRef<SessionPickerRequest | null>(null);
  const sessionPickerSequence = useRef(0);
  const palette = useMemo(() => tokens(theme === 'dark'), [theme, locale]);
  const bridge = useBridge();
  // Keep text typed before the first bootstrap. Only a later login change
  // should discard the previous account's in-memory composer and attachments.
  const composerScope = bridge.bootstrap?.conversationSpaces.composer?.scope;
  const firstComposerScope = useRef<string>();
  firstComposerScope.current ??= composerScope;
  const inbox = useDesktopInbox();
  const inboxOwner = useMemo(() => ({ uid: inbox.uid, api: inbox.api }), [inbox.uid, inbox.api]);
  const notificationOwner = useRef(inboxOwner);
  notificationOwner.current = inboxOwner;
  const projectReads = useProjectAssistantReads(inbox);
  const notificationCount = useNotificationCount(inbox.notifications);
  const botsApi = window.lingxi?.bots;
  const bots = useBots(botsApi);
  const { setMode: setSidebarMode, mode: sidebarMode } = useSidebarMode({
    page, setPage, botsAvailable: bots.available, botsKnown: bots.state.availability !== undefined,
    settings: bridge.bootstrap?.settings, save: bridge.updateSidebarPreferences,
    unifiedInbox: Boolean(inbox.api),
  });
  const restoredModeChecked = useRef(false);
  useEffect(() => {
    if (restoredModeChecked.current || !bridge.bootstrap) return;
    restoredModeChecked.current = true;
    if (!desktopFeatures.localApps && bridge.bootstrap.settings.sidebar?.mode === 'apps') {
      setLocalAppNavigationError(tr('desktop_link_destination_unavailable'));
    }
  }, [bridge.bootstrap, setLocalAppNavigationError]);
  const appWorkspace = useLocalAppWorkspace(bridge);
  const localAppBridge = useRef(bridge);
  localAppBridge.current = bridge;
  // The Scheduled page lists the workspace of every Bot as a scope; ask for the scopes again when Bots are made, renamed or deleted.
  const botScopes = botScopesKey(bots.state.bots);
  const seenBotScopes = useRef<string>();
  const { refreshScheduledScopes } = bridge;
  useEffect(() => {
    const before = seenBotScopes.current;
    seenBotScopes.current = botScopes;
    if (before !== undefined && before !== botScopes) refreshScheduledScopes();
  }, [botScopes, refreshScheduledScopes]);
  const sessionNavigationBlocked = useCallback(() => localAppBridge.current.projectCreationOpen
    || localAppBridge.current.resumeApprovalPending, []);
  const openLocalAppChat = useCallback((app?: LocalAppEditRequest) => {
    if (!desktopFeatures.localApps) return;
    if (sessionNavigationBlocked()) return;
    const nonce = ++localAppNavigation.current;
    setLocalAppDraft(undefined);
    setLocalAppNavigationError('');
    const navigate = async () => {
      if (localAppBridge.current.bootstrap?.conversationSpaces.activeMode !== 'code') {
        const switched = await localAppBridge.current.switchConversationSpace('code');
        if (!switched || localAppNavigation.current !== nonce) return;
      }
      const current = localAppBridge.current;
      const target = await localAppChatTarget(app, {
        mode: 'code',
        requiresCodeMessage: tr('local_app_development_requires_code'),
        hasProject: path => Boolean(current.bootstrap?.settings.projects.includes(path)
          || current.bootstrap?.scheduledWorkspace === path),
        openSession: (projectPath, sessionId) => localAppBridge.current.openSession(projectPath, sessionId, undefined, 'code', app?.id, app?.authoringVersion),
        addProject: current.addProject,
        newSession: (projectPath, intent) => localAppBridge.current.newSession(projectPath, { kind: 'local-app', intent }),
        recoverSession: requestId => localAppBridge.current.newSession(undefined, { kind: 'recover-local-app', requestId }),
      }, () => localAppNavigation.current === nonce);
      if (!target || localAppNavigation.current !== nonce) return;
      localAppProjectTarget.current = target.projectPath;
      setSidebarMode('apps');
      setPage('chat');
      setActivityView(false);
      setLocalAppDraft({ id: app?.id ?? '', name: app?.name ?? '', nonce, target });
    };
    localAppNavigationQueue.current = localAppNavigationQueue.current.then(navigate, navigate).catch(error => {
      if (localAppNavigation.current === nonce) {
        if (error instanceof LocalAppAuthoringError) setLocalAppNavigationError(error.message, localAppAuthoringErrorPresentation(error));
        else setLocalAppNavigationError(localAppErrorMessage(error));
      }
    });
  }, [sessionNavigationBlocked, setLocalAppNavigationError, setSidebarMode]);
  const consumeLocalAppDraft = useCallback((nonce: number) => {
    setLocalAppDraft(current => current?.nonce === nonce ? undefined : current);
  }, []);
  const cancelLocalAppNavigation = useCallback(() => {
    localAppNavigation.current++;
    setLocalAppDraft(undefined);
    setLocalAppNavigationError('');
  }, [setLocalAppNavigationError]);
  const openPage = useCallback((next: AppPage) => {
    if ((next === 'apps' && !desktopFeatures.localApps) || (next === 'datasets' && !desktopFeatures.datasetManagement)) {
      setLocalAppNavigationError(tr('desktop_link_destination_unavailable'));
      return;
    }
    if (sessionNavigationBlocked()) return;
    if (next === 'chat') setProjectBrowser(true);
    if (next !== 'chat' && localAppBridge.current.handoffPending) void localAppBridge.current.cancelSessionHandoff();
    cancelLocalAppNavigation();
    setPage(next);
  }, [cancelLocalAppNavigation, sessionNavigationBlocked, setLocalAppNavigationError]);
  useEffect(() => () => { localAppNavigation.current++; }, []);
  const [visibleModToast, setVisibleModToast] = useState<typeof bridge.conversation.modToast>(null);
  useEffect(() => {
    const toast = bridge.conversation.modToast;
    setVisibleModToast(toast);
    if (!toast) return;
    const timer = window.setTimeout(() => setVisibleModToast(null), toast.timeoutMs);
    return () => window.clearTimeout(timer);
  }, [bridge.conversation.modToast]);
  useEffect(() => {
    const toggle = (event: KeyboardEvent) => {
      if (sessionNavigationBlocked()) return;
      if ((event.metaKey || event.ctrlKey) && event.altKey && !event.shiftKey && event.key.toLowerCase() === 'u' && !settingsRoute && !sessionPicker) {
        event.preventDefault();
        cancelLocalAppNavigation();
        setPage('chat');
        setActivityView(!activityView);
        bridge.setRuntimeCenterOverviewOpen(!activityView);
      }
    };
    window.addEventListener('keydown', toggle);
    return () => window.removeEventListener('keydown', toggle);
  }, [settingsRoute, sessionPicker, activityView, bridge.setRuntimeCenterOverviewOpen, cancelLocalAppNavigation, sessionNavigationBlocked]);
  useEffect(() => window.lingxi?.onLocalAppEdit?.(openLocalAppChat), [openLocalAppChat]);
  useEffect(() => window.lingxi?.onConversationShown?.(() => {
    setMessageTarget(null);
    cancelLocalAppNavigation();
    setSettingsRoute(null);
    setProjectBrowser(true);
    setPage('chat');
    setActivityView(false);
  }), [cancelLocalAppNavigation]);
  // The host made a chat of a Bot the displayed one on its own (a notification was clicked): bring the window to it.
  useEffect(() => botsApi?.onSessionShown?.((session) => {
    cancelLocalAppNavigation();
    setSettingsRoute(null);
    setPage('chat');
    setActivityView(false);
    void localAppBridge.current.showBotSession(session);
  }), [botsApi, cancelLocalAppNavigation]);
  const botRoutineRequests = useRef(0);
  /** Send the owner to the Scheduled page, to what a Bot's routines panel pointed at. */
  const openRoutine = useCallback((target: { kind: 'new'; scope: string } | { kind: 'job'; id: string; scope: string }) => {
    if (sessionNavigationBlocked()) return;
    cancelLocalAppNavigation();
    setScheduledTarget({ requestId: `bot-routine:${++botRoutineRequests.current}`, ...target });
    setPage('scheduled');
  }, [cancelLocalAppNavigation, sessionNavigationBlocked]);
  const workspace = bridge.bootstrap?.workspace;
  // A Bot's folder is not a project: with a Bot's chat on screen, project-bound parts of the window follow the selected project instead.
  const activeBotId = bridge.activeBotId;
  const botChat = activeBotId !== undefined;
  const activeBot = botChat ? bots.state.bots.find((bot) => bot.botId === activeBotId) : undefined;
  const botSessions = useBotSessions(botsApi);
  // Teams: one workspace for the window, which the sidebar, the page and the rail's unread count all read.
  const teams = useTeams({}, bridge.setBotsKeepAwake);
  const friends = useFriends();
  const [addFriendWorkspace, setAddFriendWorkspace] = useState<typeof friends.workspace>();
  const openAddFriend = useCallback(() => setAddFriendWorkspace(friends.workspace), [friends.workspace]);
  const closeAddFriend = useCallback(() => setAddFriendWorkspace(undefined), []);
  useEffect(() => {
    if (addFriendWorkspace && (page !== 'friends' || addFriendWorkspace !== friends.workspace)) closeAddFriend();
  }, [page, addFriendWorkspace, friends.workspace, closeAddFriend]);
  const teamSettings = useTeamsPanel(teams.snapshot, { presentation: 'dialog' });
  const { show: showTeamSettings, dismiss: dismissTeamSettings } = teamSettings;
  const teamDetails = useTeamsPanel(teams.snapshot);
  const { toggle: toggleTeamDetails, dismiss: dismissTeamDetails, followSelection: followTeamDetails } = teamDetails;
  const teamsDrawer = useTeamsDrawer({
    savedWidth: bridge.bootstrap?.settings.sidebar?.teamsDrawerWidth,
    save: width => { void bridge.updateSidebarPreferences({ teamsDrawerWidth: width }).catch(() => undefined); },
  });
  const dismissTeamSurfaces = useCallback(() => { dismissTeamSettings(); dismissTeamDetails(); }, [dismissTeamSettings, dismissTeamDetails]);
  useEffect(() => { if (page !== 'teams') dismissTeamSurfaces(); }, [page, dismissTeamSurfaces]);
  const teamId = teams.snapshot?.team?.id;
  const conversationId = teams.snapshot?.conversation?.id;
  const teamsTheme = useMemo(() => teamsThemeVariables(palette), [palette]);
  // The sidebar follows the chat on screen when that changes from a Bot's chat to a project's or back (a link, the picker, a notification),
  // so the chat is always listed beside it. Only settled changes count: a chat that is still opening says nothing yet.
  const appChat = desktopFeatures.localApps && !botChat && bridge.activeSession?.mode === 'code' && (Boolean(appWorkspace.activeGroup)
    || (localAppProjectTarget.current !== undefined && localAppProjectTarget.current === bridge.activeSession.projectId));
  const ordinaryChat = useRef<SessionRef>();
  useEffect(() => {
    if (sidebarMode === 'home' && page === 'chat' && !bridge.sessionLoading && !appChat && !botChat && bridge.activeSession)
      ordinaryChat.current = bridge.activeSession;
  }, [sidebarMode, page, bridge.sessionLoading, appChat, botChat, bridge.activeSession]);
  const settledChatOwner = useRef(`${botChat}:${appChat}:${bridge.activeSession?.sessionId}`);
  useEffect(() => {
    const owner = `${botChat}:${appChat}:${bridge.activeSession?.sessionId}`;
    if (bridge.sessionLoading) return;
    if (page === 'chat' && sidebarMode === 'home' && !botChat && !appChat) setProjectBrowser(true);
    if (settledChatOwner.current === owner) return;
    settledChatOwner.current = owner;
    const next = modeForSettledChat(sidebarMode, page, botChat, appChat);
    if (next !== sidebarMode) setSidebarMode(next);
  }, [botChat, appChat, bridge.activeSession?.sessionId, bridge.sessionLoading, page, sidebarMode, setSidebarMode]);
  // Whether the sidebar is hidden. The View menu toggles it here, and the sidebar's own button reports its change here too.
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const leaveBots = useCallback((go: () => void) => {
    // The settings dialog shows over any page, but the New Bot form asks inside the Bots page: when a link has
    // moved past that page, the question could not be seen, so the hidden form keeps its edits and `go` goes.
    if (page !== 'bots' && bots.view.kind !== 'detail') { go(); return; }
    bots.guard.leave(() => {
      if (bots.view.kind === 'detail') bots.setView({ kind: 'list' });
      go();
    });
  }, [bots.guard, bots.view.kind, bots.setView, page]);
  /** The rail's Home, Apps, Bots and Teams: the sidebar lists what the mode is for, and the main area goes to the page that goes with it. `after` runs once it does. */
  const selectSidebarMode = useCallback((mode: SidebarMode, after?: () => void) => {
    if (mode === 'apps' && !desktopFeatures.localApps) return;
    if (sessionNavigationBlocked() || (mode === 'bots' && !bots.available)) return;
    const next = pageForMode(mode, { page, botChat, appChat });
    const finish = () => { setSidebarMode(mode); openPage(next); after?.(); };
    const go = () => {
      if (mode !== 'home' || (!appChat && !botChat)) { finish(); return; }
      cancelLocalAppNavigation();
      const nonce = localAppNavigation.current;
      const previous = ordinaryChat.current;
      const target = previous && !appWorkspace.projectPaths.includes(previous.projectPath) ? previous : undefined;
      void (async () => {
        const opened = target
          ? await localAppBridge.current.openSession(target.projectPath, target.sessionId, undefined, target.mode)
          : await localAppBridge.current.newSession();
        if (!opened || localAppNavigation.current !== nonce) return;
        localAppProjectTarget.current = undefined;
        finish();
      })().catch(error => {
        if (localAppNavigation.current === nonce) setLocalAppNavigationError(localAppErrorMessage(error));
      });
    };
    if (next === page && bots.view.kind !== 'detail') go(); else leaveBots(go);
  }, [bots.available, bots.view.kind, botChat, appChat, leaveBots, openPage, page, sessionNavigationBlocked, setSidebarMode, cancelLocalAppNavigation, appWorkspace.projectPaths, setLocalAppNavigationError]);
  /** Bring Teams forward when its sidebar is shown beside a utility page. */
  const showTeams = useCallback(() => { if (page !== 'teams') openPage('teams'); }, [openPage, page]);
  // Bot services (Bots offered outside Teams) take the place of the Team's conversation in the Teams page.
  const [botServices, setBotServices] = useState(false);
  const [serviceInboxTarget, setServiceInboxTarget] = useState<{ serviceId: string; sessionId: string }>();
  const [visibleService, setVisibleService] = useState<{ serviceId: string; sessionId: string; generation: number }>();
  const [browserSessions,setBrowserSessions] = useState<string[]>([]);
  const [expandedBrowserId, setExpandedBrowserId] = useState<string>();
  const [chatTopbar, setChatTopbar] = useState<HTMLDivElement | null>(null);
  const closeBotServices = useCallback(() => setBotServices(false), []);
  const onTeamConversationSelected = useCallback((id: string) => {
    cancelLocalAppNavigation();
    dismissTeamSettings();
    if (id && teamId) followTeamDetails(teamId, id);
    else dismissTeamDetails();
    closeBotServices();
  }, [teamId, followTeamDetails, dismissTeamSettings, dismissTeamDetails, closeBotServices, cancelLocalAppNavigation]);
  const navigateInbox = useCallback(async (navigate: (current: () => boolean) => Promise<void>) => {
    if (sessionNavigationBlocked()) throw new Error('NAVIGATION_BLOCKED');
    if (notificationOwner.current !== inboxOwner) throw new Error('INVALID_SESSION');
    cancelLocalAppNavigation();
    const navigation = localAppNavigation.current;
    const current = () => localAppNavigation.current === navigation && notificationOwner.current === inboxOwner && !sessionNavigationBlocked();
    try { await navigate(current); }
    catch (error) { if (current()) throw error; }
  }, [inboxOwner, cancelLocalAppNavigation, sessionNavigationBlocked]);
  const routeInboxItem = useCallback(async (item: InboxRoute, current: () => boolean) => {
    if (!current()) return;
    if (item.ref.kind === 'assistant') {
      const ref = await inbox.api?.localRef(item.key);
      if (!current()) return;
      if (ref) {
        const opened = await localAppBridge.current.openSession(ref.projectPath, ref.sessionId, undefined, ref.mode);
        if (!current()) return;
        if (!opened) throw new Error(locale.startsWith('zh') ? '暂时无法打开此会话，请重试。' : 'This conversation could not be opened. Please retry.');
        setMessageTarget(null);
        setProjectBrowser(true); setSidebarMode('home'); setPage('chat'); setActivityView(false);
      } else if (item.remoteHostId && /^[A-Za-z0-9_-]{22}$/.test(item.remoteHostId)) {
        const url = new URL(`https://lingxios.net/remote/${item.remoteHostId}/${encodeURIComponent(item.ref.conversationId)}`);
        url.searchParams.set('inbox', item.key);
        window.open(url.toString(), '_blank', 'noopener,noreferrer');
      } else throw new Error(locale.startsWith('zh') ? '请在原设备开启此会话的远程访问，并确认设备在线。' : 'Enable remote access for this conversation on its source device and make sure it is online.');
    } else if (item.category === 'friend') {
      if (!item.peerUid) throw new Error('SOURCE_ACCESS_REQUIRED');
      if (!friends.workspace || friends.workspace.uid !== inbox.uid) throw new Error('WORKSPACE_NOT_READY');
      setMessageTarget(null);
      friends.workspace.openChat(item.peerUid);
      setProjectBrowser(false); setSidebarMode('home'); setPage('friends');
    } else if (item.ref.kind === 'service') {
      if (!teams.workspace || teams.workspace.uid !== inbox.uid) throw new Error('WORKSPACE_NOT_READY');
      setMessageTarget(null);
      dismissTeamSurfaces();
      setServiceInboxTarget({ serviceId: item.ref.sourceId, sessionId: item.ref.conversationId });
      setBotServices(true); setProjectBrowser(false); setSidebarMode('home'); setPage('teams');
    } else {
      const workspace = teams.workspace;
      if (!workspace || workspace.uid !== inbox.uid) throw new Error('WORKSPACE_NOT_READY');
      await workspace.refresh();
      if (!current()) return;
      const directory = workspace.getSnapshot();
      if (!directory.teams.some(team => team.id === item.ref.sourceId && team.generation === item.ref.generation))
        throw new Error(directory.loading || directory.loadError ? 'WORKSPACE_NOT_READY' : 'SOURCE_ACCESS_REQUIRED');
      setMessageTarget(null);
      dismissTeamSurfaces();
      setTeamLink({ request: { kind: 'conversation', teamId: item.ref.sourceId, conversationId: item.ref.conversationId }, navigation: localAppNavigation.current, isCurrent: current });
      setBotServices(false); setProjectBrowser(false); setSidebarMode('home'); setPage('teams');
    }
  }, [inbox.api, inbox.uid, friends.workspace, teams.workspace, locale, setSidebarMode, dismissTeamSurfaces]);
  const routeNoticeItem = useCallback(async (notice: InboxNotice, current: () => boolean) => {
    if (!current()) return;
    if (notice.offerId) {
      if (notice.result === 'pending') {
        const workspace = friends.workspace;
        if (!workspace || workspace.uid !== inbox.uid) throw new Error('WORKSPACE_NOT_READY');
        workspace.showRequests(notice.offerId);
        setSidebarMode('friends');
        openPage('friends');
      } else if (notice.result === 'accepted') {
        const workspace = teams.workspace;
        if (!workspace || workspace.uid !== inbox.uid) throw new Error('WORKSPACE_NOT_READY');
        await workspace.refresh();
        if (!current()) return;
        const directory = workspace.getSnapshot();
        if (!directory.teams.some(team => team.id === notice.offerId))
          throw new Error(directory.loading || directory.loadError ? 'WORKSPACE_NOT_READY' : 'SOURCE_ACCESS_REQUIRED');
        workspace.selectTeam(notice.offerId);
        setSidebarMode('teams');
        openPage('teams');
      }
      return;
    }
    let route = notice.route;
    if (!route) {
      if (!inbox.api) throw new Error('SOURCE_UNAVAILABLE');
      const { item } = await inbox.api.request<{ item: InboxItem }>(inbox.uid, { action: 'get', key: notice.key, generation: notice.generation });
      route = item;
    }
    if (route.key !== notice.key || inboxKey(route.ref) !== notice.key || route.ref.generation !== notice.generation)
      throw new Error('STALE_MEMBERSHIP');
    await routeInboxItem(route, current);
  }, [inbox.api, inbox.uid, friends.workspace, teams.workspace, routeInboxItem, openPage, setSidebarMode]);
  const openInboxItem = useCallback((item: InboxRoute) => navigateInbox(current => routeInboxItem(item, current)), [navigateInbox, routeInboxItem]);
  const openNoticeItem = useCallback((notice: InboxNotice) => navigateInbox(current => routeNoticeItem(notice, current)), [navigateInbox, routeNoticeItem]);
  const openInboxNotification = useCallback((notice: InboxNotification) => navigateInbox(async current => {
    if (notice.recipient !== undefined && notice.recipient !== inbox.uid) throw new Error('INVALID_SESSION');
    if (notice.id) {
      if (!inbox.notifications) throw new Error('SOURCE_UNAVAILABLE');
      await routeNoticeItem(await inbox.notifications.open(notice.id), current);
    } else if (notice.ref) {
      const opened = await localAppBridge.current.openSession(notice.ref.projectPath, notice.ref.sessionId, undefined, notice.ref.mode);
      if (!current()) return;
      if (!opened) throw new Error('SOURCE_UNAVAILABLE');
      setMessageTarget(null);
      setProjectBrowser(true); setPage('chat'); setSidebarMode('home'); setActivityView(false);
    }
  }), [inbox.notifications, inbox.uid, routeNoticeItem, navigateInbox, setSidebarMode]);
  const pair = page === 'friends' && friends.snapshot?.page === 'chat' ? friends.snapshot.chat?.workspace : undefined;
  const pairSnapshot = useSyncExternalStore(pair?.subscribe ?? noPairSubscription, pair?.getSnapshot ?? noPairSnapshot);
  const activeTeam = page === 'teams' && !botServices ? teams.snapshot : pairSnapshot;
  const teamInboxKey = activeTeam?.team && activeTeam.conversation
    ? `team:${activeTeam.team.id}:${activeTeam.conversation.id}` : undefined;
  const shownService = page === 'teams' && botServices ? visibleService : undefined;
  const activeInboxKey = teamInboxKey ?? (shownService && `service:${shownService.serviceId}:${shownService.sessionId}`);
  const activeInboxGeneration = teamInboxKey ? activeTeam?.team?.generation : shownService?.generation;
  useEffect(() => {
    if (sharedPost && (page !== 'teams' || (!!teams.snapshot && !teams.snapshot.messagingConnecting &&
      (teams.snapshot.selectedTeamId !== sharedPost.teamId || teams.snapshot.selectedConversationId !== sharedPost.conversationId)))) setSharedPost(undefined);
  }, [page, sharedPost, teams.snapshot?.messagingConnecting, teams.snapshot?.selectedTeamId, teams.snapshot?.selectedConversationId]);
  const pickerPreview = Boolean(sessionPicker && !settingsRoute && bridge.sessionLoading
    && bridge.sessionResumePreview?.pickerRequestId === sessionPicker.id);
  const { notice: inboxNotice, dismiss: dismissInboxNotice, presented: presentInboxNotice } = useInboxNotificationDelivery(
    inbox.api, inbox.uid, Boolean(inbox.notifications && bridge.bootstrap && !bridge.projectCreationOpen),
    openInboxNotification,
    () => setLocalAppNavigationError(locale.startsWith('zh') ? '会话不可用，请确认设备在线和访问权限。' : 'This conversation is unavailable. Check its device and your access.'),
    !pickerPreview,
  );
  const sessionPickerSuspended = Boolean(sessionPicker && bridge.sessionLoading
    && (pickerPreview || bridge.pendingPermission || bridge.pendingAskUserQuestion || bridge.pendingComputerAccess));
  const conversationCovered = bridge.projectCreationOpen || settingsRoute !== null
    || (sessionPicker !== null && !sessionPickerSuspended);
  const activeActivity = bridge.activeSession ? bridge.bootstrap?.projectCatalogs?.[bridge.activeSession.projectPath]?.sessions.find(row => row.uuid === bridge.activeSession!.sessionId)?.activity_json : undefined;
  // A covered transcript should not mark incoming replies as read.
  const assistantVisible = page === 'chat' && !bridge.sessionLoading && !conversationCovered
    && !(expandedBrowserId && expandedBrowserId === bridge.activeSession?.sessionId);
  // Only an explicit message link owns the viewport. Inbox activity can arrive
  // after resume and must never move the reader to an older result.
  const messageTarget = locatedTarget && !bridge.sessionLoading
    && bridge.activeSession?.projectPath === locatedTarget.projectPath
    && bridge.activeSession.sessionId === locatedTarget.sessionId
    && bridge.conversation.sessionKey === locatedTarget.sessionId ? locatedTarget.uuid : null;
  useEffect(() => {
    if (locatedTarget && !messageTarget) setMessageTarget(null);
  }, [locatedTarget, messageTarget]);
  const assistantPreview = Boolean(messageTarget);
  const inboxReading = useAssistantInboxReading(inbox, bridge.activeSession?.sessionId,
    activeActivity, assistantVisible, assistantPreview);
  const assistantPresence = assistantVisible && !assistantPreview;
  const presenceSession = assistantPresence ? bridge.activeSession?.sessionId : undefined;
  const presenceKey = activeInboxKey ?? (assistantPresence ? inboxReading.item?.key : undefined);
  const presenceGeneration = activeInboxKey ? activeInboxGeneration : assistantPresence ? inboxReading.item?.ref.generation : undefined;
  const sentPresence = useRef<string>();
  useEffect(() => () => {
    sentPresence.current = undefined;
    void inbox.api?.setVisible(null, null).catch(() => {});
  }, [inbox.api, inbox.uid]);
  useEffect(() => {
    const api = inbox.api;
    if (!api) return;
    const transcriptSelector = presenceSession ? '.desktop-stage' : '.tw-stream[role="log"]';
    const report = () => {
      const transcript = document.querySelector(`.desktop-main ${transcriptSelector}`);
      const foreground = Boolean((presenceSession || presenceKey) && transcript?.getClientRects().length &&
        document.visibilityState === 'visible' && document.hasFocus() && !conversationCovered && !isTranscriptOccluded(transcript));
      const session = foreground ? presenceSession ?? null : null;
      const key = foreground ? presenceKey ?? null : null;
      const generation = key ? presenceGeneration : undefined;
      const signature = JSON.stringify([session, key, generation]);
      if (sentPresence.current === signature) return;
      sentPresence.current = signature;
      void api.setVisible(session, key, generation).catch(() => {
        if (sentPresence.current === signature) sentPresence.current = undefined;
      });
    };
    report();
    window.addEventListener('focus', report);
    window.addEventListener('blur', report);
    document.addEventListener('visibilitychange', report);
    let frame = 0;
    const containsTranscript = (node: Node) => node instanceof Element &&
      (node.matches(transcriptSelector) || !!node.querySelector(transcriptSelector));
    const observer = new MutationObserver(records => {
      if (!frame && records.some(record => record.type === 'attributes' ||
        Array.from(record.addedNodes).some(containsTranscript) || Array.from(record.removedNodes).some(containsTranscript)))
        frame = requestAnimationFrame(() => { frame = 0; report(); });
    });
    const stopOcclusion = presenceKey || presenceSession ? watchTranscriptOcclusion(report) : undefined;
    if (presenceKey || presenceSession) observer.observe(document.body, {
      childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'aria-hidden'],
    });
    return () => {
      window.removeEventListener('focus', report);
      window.removeEventListener('blur', report);
      document.removeEventListener('visibilitychange', report);
      cancelAnimationFrame(frame);
      observer.disconnect();
      stopOcclusion?.();
    };
  }, [inbox.api, inbox.uid, presenceSession, presenceKey, presenceGeneration, conversationCovered]);
  /** Likewise Friends. */
  const showFriends = useCallback(() => {
    if (page !== 'friends') openPage('friends');
    else cancelLocalAppNavigation();
  }, [openPage, page, cancelLocalAppNavigation]);
  // A link to the requests or to a friend's chat is carried out as soon as there is a workspace to carry it out in.
  const { workspace: friendsWorkspace } = friends;
  useEffect(() => {
    if (!friendsWorkspace || !friendTarget || friendTarget.kind === 'add') return;
    if (friendTarget.kind === 'chat') friendsWorkspace.openChat(friendTarget.uid); else friendsWorkspace.showRequests();
    setFriendTarget(undefined);
  }, [friendsWorkspace, friendTarget]);
  // A shared team conversation or Bot opens once Teams (or, for a friendship, Friends) has what it needs; one the viewer cannot
  // open says so instead of showing another team. A Bot never gets a chat by itself: without one the team's Bots are shown.
  useEffect(() => {
    if (!teamLink) { openedTeamLink.current = undefined; return; }
    if (teamLink.navigation !== localAppNavigation.current || teamLink.isCurrent?.() === false) { setTeamLink(undefined); return; }
    const request = teamLink.request;
    const unavailable = () => { setTeamLink(undefined); setLocalAppNavigationError(tr('desktop_link_destination_unavailable')); };
    if (request.kind === 'pair') {
      const uid = pairLinkFriend(request.teamId, friends.snapshot);
      if (uid === undefined || !friendsWorkspace) return;
      if (uid === null) { unavailable(); return; }
      friendsWorkspace.openChat(uid); setTeamLink(undefined);
      return;
    }
    if (!teams.workspace || !teams.snapshot) return;
    const opened = openedTeamLink.current?.link === teamLink && openedTeamLink.current.workspace === teams.workspace;
    const next = teamLinkStep(request, teams.snapshot, opened);
    if (next.step === 'wait') return;
    if (next.step === 'unavailable') { unavailable(); return; }
    // Opening or selecting the team is a step on the way: the effect runs again with the team's conversations.
    if (next.step === 'open') {
      openedTeamLink.current = { link: teamLink, workspace: teams.workspace };
      teams.workspace.openConversation(next.teamId, next.conversationId);
      return;
    }
    if (next.step === 'team') { teams.workspace.selectTeam(next.teamId); return; }
    if (next.step === 'select') {
      dismissTeamSurfaces();
      teams.workspace.selectConversation(next.conversationId);
      setSharedPost(request.kind === 'conversation' && request.postId
        ? { teamId: request.teamId, conversationId: next.conversationId, postId: request.postId } : undefined);
    }
    else { closeBotServices(); if (teamId) showTeamSettings({ scope: 'team', teamId, section: 'bots' }); }
    setTeamLink(undefined);
  }, [teamLink, teams.workspace, teams.snapshot, friendsWorkspace, friends.snapshot, closeBotServices, showTeamSettings, teamId, dismissTeamSurfaces, setLocalAppNavigationError]);
  const openTeamSettings = useCallback((opener?: HTMLButtonElement) => {
    showTeams();
    closeBotServices();
    if (teamId) showTeamSettings({ scope: 'team', teamId }, opener);
  }, [showTeams, closeBotServices, showTeamSettings, teamId]);
  const showChat = useCallback(() => {
    cancelLocalAppNavigation();
    setPage('chat');
    setActivityView(false);
  }, [cancelLocalAppNavigation]);
  const showAppLibrary = useCallback(() => { setSidebarMode('apps'); openPage('apps'); }, [openPage, setSidebarMode]);
  const showAppDatasets = useCallback(() => {
    if (sessionNavigationBlocked()) return;
    leaveBots(() => {
      setSidebarMode('apps');
      openPage('datasets');
    });
  }, [leaveBots, openPage, sessionNavigationBlocked, setSidebarMode]);
  const openAppDevelopmentChat = useCallback(async (chat: AppDevelopmentChat) => {
    if (sessionNavigationBlocked()) return;
    cancelLocalAppNavigation();
    try {
      const opened = await localAppBridge.current.openSession(chat.projectPath, chat.sessionId, chat.selection, 'code');
      if (opened) { setSidebarMode('apps'); setPage('chat'); setActivityView(false); }
    } catch (cause) { setLocalAppNavigationError(localAppErrorMessage(cause)); }
  }, [cancelLocalAppNavigation, sessionNavigationBlocked, setLocalAppNavigationError, setSidebarMode]);
  const appAction = useCallback(async (id: string, edit: boolean) => {
    if (sessionNavigationBlocked()) return;
    try {
      if (edit && localAppBridge.current.bootstrap?.conversationSpaces.activeMode !== 'code') {
        if (!await localAppBridge.current.switchConversationSpace('code')) return;
      }
      const app = appWorkspace.groups.find(group => group.app?.id === id)?.app;
      if (edit && app?.marketOrigin && !app.authoring?.sourceDirectory) await window.lingxi?.localApps?.remix(id);
      else if (edit) await window.lingxi?.localApps?.edit(id);
      else await window.lingxi?.localApps?.open(id);
    } catch (cause) { setLocalAppNavigationError(localAppErrorMessage(cause)); }
  }, [appWorkspace.groups, sessionNavigationBlocked, setLocalAppNavigationError]);
  const botDeleteRequests = useRef(0);
  const botSandboxRequests = useRef(0);
  const botVoiceRequests = useRef(0);
  const { available: botsAvailable, view: botsView, setView: setBotsView, guard: botsGuard } = bots;
  /** Replace the Bots view once its unsaved edits are given up. The New Bot form asks inside the Bots page, so a hidden one brings that page forward to show its question. */
  const replaceBotsView = useCallback((go: () => void) => {
    botsGuard.leave(go);
    if (botsGuard.getSnapshot().asking && page !== 'bots' && botsView.kind !== 'detail') { setSidebarMode('bots'); openPage('bots'); }
  }, [botsGuard, botsView.kind, openPage, page, setSidebarMode]);
  /**
   * Open the settings dialog from the sidebar or chat, optionally showing deletion or sandbox settings.
   */
  const openBot = useCallback((botId: string, intent?: 'delete' | 'sandbox' | 'devices' | 'voice') => {
    if (sessionNavigationBlocked() || !botsAvailable) return;
    const go = () => {
      setBotsView({ kind: 'detail', botId, devices: intent === 'devices', ...(intent === 'delete' ? { deleteRequest: ++botDeleteRequests.current } : {}), ...(intent === 'sandbox' ? { sandboxRequest: ++botSandboxRequests.current } : {}),
        ...(intent === 'voice' ? { voiceRequest: ++botVoiceRequests.current } : {}) });
    };
    if (botsView.kind === 'detail' && botsView.botId === botId) go(); else replaceBotsView(go);
  }, [botsAvailable, botsView, replaceBotsView, sessionNavigationBlocked, setBotsView]);
  const createBot = useCallback(() => {
    if (sessionNavigationBlocked() || !botsAvailable) return;
    replaceBotsView(() => {
      setBotsView({ kind: 'create' });
      setSidebarMode('bots');
      openPage('bots');
    });
  }, [botsAvailable, openPage, replaceBotsView, sessionNavigationBlocked, setBotsView, setSidebarMode]);
  const openBotCreationChat = useCallback(async (request: string) => {
    if (sessionNavigationBlocked() || !botsAvailable) throw new Error(tr('bots_assist_open_failed'));
    const nonce = ++localAppNavigation.current;
    setLocalAppDraft(undefined);
    const target = await prepareBotCreationChat(request, {
      newSession: purpose => localAppBridge.current.newSession(undefined, purpose),
      offerLinkDraft: draft => localAppBridge.current.offerLinkDraft(draft),
    }, () => localAppNavigation.current === nonce);
    if (localAppNavigation.current !== nonce) return;
    if (!target) throw new Error(tr('bots_assist_open_failed'));
    botsGuard.hold(false);
    setBotsView({ kind: 'list' });
    setSidebarMode('home');
    setPage('chat');
    setActivityView(false);
  }, [botsAvailable, botsGuard, sessionNavigationBlocked, setBotsView, setSidebarMode]);
  const reviewBotProposal = useCallback((proposal: BotCreationProposal) => {
    if (sessionNavigationBlocked() || !botsAvailable) return;
    replaceBotsView(() => {
      setBotsView({ kind: 'create', proposal, requestId: ++localAppNavigation.current });
      setSidebarMode('bots');
      openPage('bots');
    });
  }, [botsAvailable, openPage, replaceBotsView, sessionNavigationBlocked, setBotsView, setSidebarMode]);
  const sessionPickerProject = (botChat ? undefined : bridge.activeSession?.projectPath) ?? bridge.bootstrap?.settings.activeProject ?? (botChat ? undefined : workspace?.path) ?? bridge.bootstrap?.settings.projects[0];
  const closeSessionPicker = useCallback(() => {
    const request = sessionPickerRequest.current;
    sessionPickerRequest.current = null;
    setSessionPicker(null);
    window.requestAnimationFrame(() => {
      if (sessionPickerRequest.current) return;
      restoreSessionPickerFocus(request?.opener ?? null, document.querySelector<HTMLElement>('.beta-rich-prompt'));
    });
  }, []);
  const openedPickerSession = useCallback(() => {
    cancelLocalAppNavigation();
    setPage('chat');
    setActivityView(false);
    setSettingsRoute(null);
  }, [cancelLocalAppNavigation]);
  const openPickerSession = useCallback((projectPath: string, sessionId: string, selection?: SessionOpenSelection) => (
    bridge.openSession(projectPath, sessionId, selection, undefined, undefined, undefined, sessionPickerRequest.current?.id)
  ), [bridge.openSession]);
  useEffect(() => {
    const openPicker = (event: Event) => {
      if (sessionNavigationBlocked()) return;
      if (localAppBridge.current.handoffPending) void localAppBridge.current.cancelSessionHandoff();
      cancelLocalAppNavigation();
      const detail = (event as CustomEvent<{ query?: unknown }>).detail;
      const request: SessionPickerRequest = {
        id: ++sessionPickerSequence.current,
        projectPath: sessionPickerProject,
        query: typeof detail?.query === 'string' ? detail.query.trim() : '',
        opener: sessionPickerRequest.current?.opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null),
      };
      sessionPickerRequest.current = request;
      setSessionPicker(request);
    };
    window.addEventListener(SESSION_PICKER_EVENT, openPicker);
    return () => window.removeEventListener(SESSION_PICKER_EVENT, openPicker);
  }, [sessionPickerProject, sessionNavigationBlocked, cancelLocalAppNavigation]);
  const planCalls = useMemo(() => conversationPlans(bridge.conversation.items, bridge.runtimeCenter.submittedPlanState.calls), [bridge.runtimeCenter.submittedPlanState.calls, bridge.conversation.items]);
  const planBridge = { ...bridge, runtimeCenter: { ...bridge.runtimeCenter, submittedPlan: planCalls.at(-1) ?? bridge.runtimeCenter.submittedPlan, submittedPlanState: { ...bridge.runtimeCenter.submittedPlanState, calls: planCalls } } };
  // Stage's agent-anchor cache compares this prop BY REFERENCE, so an inline
  // `Object.values(...)` (or a bare `[]` literal) would hand it a new identity on
  // every render, invalidating the anchor map and, through it, the transcript
  // `rows` memo — turning a memoized transcript into a full re-walk per render.
  const stageAgents = useMemo(
    () => bridge.sessionLoading ? [] : Object.values(bridge.runtimeCenter.agents),
    [bridge.sessionLoading, bridge.runtimeCenter.agents],
  );
  // `newSession` publishes a synthetic `pending-new:<opId>` id until the engine
  // answers. It is not a session id the main process will ever accept, so keying
  // the scope-bound panels on it empties the terminal tab strip and makes any
  // terminal opened in that window fail validation.
  const settledSession = bridge.activeSession?.sessionId?.startsWith('pending-new:') ? undefined : bridge.activeSession;
  const sideChats = useSideChats(settledSession?.sessionId);
  const gitScope = botChat ? null : selectedGitScope(bridge.bootstrap?.settings.activeProject, settledSession, workspace?.path);
  const terminalProject = terminalLinkScope?.projectPath ?? (botChat ? undefined : bridge.activeSession?.projectPath ?? workspace?.path);
  const terminalScope = bridge.loading || bridge.sessionLoading ? null
    : terminalLinkScope ?? (terminalProject ? { projectPath: terminalProject, sessionId: settledSession?.sessionId ?? '__draft__' } : null);
  const terminal = useTerminalPanel(terminalScope, page === 'chat' && settingsRoute === null);
  useEffect(() => { if (!terminal.hasCommandReview) setTerminalLinkScope(null); }, [settledSession?.sessionId, terminal.hasCommandReview]);
  const providerConfigured = Boolean(bridge.bootstrap?.providerAccountSnapshot?.modelAvailability?.some(model => model.eligibleAccountIds.length > 0));
  const ready = Boolean(
    !bridge.loading
    && bridge.hosted
    && workspace?.path
    && workspace.trusted
    && providerConfigured
    && bridge.connected
    && !bridge.sessionLoading,
  );
  useEffect(() => {
    // `'system'` isn't a third palette (see `ThemeMode`) — it's a preference
    // that resolves to one of the two, and keeps following the OS via the
    // media query's `change` event for as long as this effect is mounted.
    const preference = bridge.bootstrap?.settings.theme;
    return watchThemePreference(preference, window.matchMedia('(prefers-color-scheme: dark)'), setTheme);
  }, [bridge.bootstrap?.settings.theme]);
  const changeTheme = (value: ThemeMode) => {
    setTheme(value);
    void bridge.setThemePreference(value).catch(() => undefined);
  };
  const openSettings = useCallback((route?: Pick<SettingsRoute, 'pageId' | 'providerId' | 'pendingModelReference' | 'linkRequest'>) => {
    if (sessionNavigationBlocked()) return;
    if (localAppBridge.current.handoffPending) void localAppBridge.current.cancelSessionHandoff();
    cancelLocalAppNavigation();
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSettingsRoute({ ...route, restoreFocus: () => opener?.focus() });
  }, [cancelLocalAppNavigation, sessionNavigationBlocked]);
  useEffect(() => window.lingxi?.onApplicationMenu?.((action) => {
    if (sessionPicker || sessionNavigationBlocked()) return;
    if (action === 'settings') {
      // Preserve the original focus restoration target when already open.
      if (!settingsRoute) {
        if (botsView.kind === 'detail') leaveBots(() => openSettings());
        else openSettings();
      }
    } else if (action === 'activity' && !settingsRoute) {
      leaveBots(() => {
        cancelLocalAppNavigation();
        setPage('chat');
        setActivityView(!activityView);
        bridge.setRuntimeCenterOverviewOpen(!activityView);
      });
    } else if ((action === 'home' || action === 'bots' || action === 'teams' || action === 'friends' || action === 'apps') && !settingsRoute) {
      // Bots is ignored where Bots cannot run: the menu shows that item dimmed.
      // A key brought the person to Teams, so the keyboard comes along: to the open conversation in the sidebar, unless it is in Teams already.
      selectSidebarMode(action, action === 'teams' ? () => { if (!document.activeElement?.closest('.teams-sidebar, .teams-page')) focusTeamsSidebarSoon(); } : undefined);
    } else if (action === 'toggle-sidebar' && !settingsRoute && page !== 'notifications') {
      setSidebarCollapsed((collapsed) => !collapsed);
    } else if (action === 'team-details' && !settingsRoute) {
      if (page === 'teams' && teamId && !botServices && !teamSettings.hasSession) {
        toggleTeamDetails(conversationId ? { scope: 'conversation', teamId, conversationId } : { scope: 'team', teamId });
      }
    }
  }), [openSettings, settingsRoute, sessionPicker, activityView, botsView.kind, leaveBots, bridge.setRuntimeCenterOverviewOpen, cancelLocalAppNavigation, sessionNavigationBlocked, selectSidebarMode, page, botServices, toggleTeamDetails, teamId, conversationId, teamSettings.hasSession]);

  const linkBusy = useRef(false);
  const linkSurfacePending = useRef(false);
  useEffect(() => { linkSurfacePending.current = Boolean(settingsRoute || sessionPicker || bridge.projectCreationOpen || terminal.hasCommandReview); }, [settingsRoute, sessionPicker, bridge.projectCreationOpen, terminal.hasCommandReview]);
  const linkHandler = useRef<() => void>(() => {});
  linkHandler.current = () => {
    const api = window.lingxi?.deepLinks;
    if (!api || !bridge.bootstrap || bridge.sessionLoading || bridge.projectCreationOpen || settingsRoute || sessionPicker || terminal.hasCommandReview || linkSurfacePending.current || linkBusy.current) return;
    linkBusy.current = true;
    let delivered = false;
    void (async () => {
      const delivery = await api.next();
      if (!delivery) return;
      if (sessionNavigationBlocked()) {
        await api.acknowledge(delivery.id, tr('desktop_link_wait'));
        return;
      }
      cancelLocalAppNavigation();
      delivered = true;
      let error: string | undefined;
      try {
        const { route, params } = delivery.target;
        const [kind, id, detailId] = route.split('/');
        const settingsTarget = settingsLinkRequest(delivery.target, delivery.id);
        // Project/local settings are owned by the selected conversation's engine.
        // Merely changing activeProject leaves that engine in the previous cwd.
        if ((settingsTarget || kind === 'settings' || kind === 'provider') && delivery.projectPath && delivery.projectPath !== bridge.activeSession?.projectPath) {
          const catalog = await bridge.listProjectSessions(delivery.projectPath);
          const session = catalog?.sessions.find((row) => {
            const owner = bridge.bootstrap?.conversationSpaces.sessions.find((entry) => entry.sessionId === row.uuid);
            return row.mode === bridge.bootstrap?.conversationSpaces.activeMode && (!owner || owner.projectId === delivery.projectPath);
          });
          if (!session) throw new Error(tr('desktop_link_open_project_config'));
          if (!await bridge.openSession(delivery.projectPath, session.uuid, { scope: 'current', transcriptPath: session.path })) throw new Error(tr('desktop_link_project_conversation_error'));
        }
        const friend = friendLink(delivery.target);
        // The join dialog (and the friend dialog likewise) opens in the sidebar, which cannot be used while it is hidden.
        if (route === 'team/join-channel') {
          const invite = { teamId: params.team!, conversationId: params.conversation!, code: params.code! };
          activeChannelInvite.current = invite;
          setChannelInvite(invite);
          setChannelInviteVisible(true);
          setChannelTeamCode(undefined);
          setBotServices(false); setSidebarMode('home'); setPage('teams'); setSidebarCollapsed(false);
        } else if (route === 'team/join' || route === 'team/inbox') {
          setBotServices(false); setPage('teams'); setSidebarCollapsed(false);
          if (route === 'team/join' && params.code) {
            if (activeChannelInvite.current && !teams.snapshot?.teams.some(team => team.id === activeChannelInvite.current?.teamId)) {
              setChannelTeamCode(params.code); setChannelInviteVisible(true);
            } else {
              activeTeamInvite.current = params.code;
              setTeamInvite(params.code); setSidebarMode('teams');
            }
          }
        }
        else if (friend) {
          setFriendTarget(friend);
          if (friend.kind !== 'chat') setSidebarMode('friends');
          setPage('friends'); setSidebarCollapsed(false);
        }
        else if (teamLinkRequest(delivery.target)) {
          // Like a friend link, it waits for its workspace: on a cold start the account may still be loading, and a
          // signed-out viewer is asked to sign in on the page it opens.
          const request = teamLinkRequest(delivery.target)!;
          setTeamLink({ request, navigation: localAppNavigation.current }); setBotServices(false); setSidebarMode('home'); setPage(request.kind === 'pair' ? 'friends' : 'teams');
        }
        else if (settingsTarget) { linkSurfacePending.current = true; openSettings(settingsTarget); }
        else if (kind === 'settings') {
          if (!SETTINGS_NAV.some(page => page.id === id)) throw new Error(tr('desktop_link_settings_unavailable'));
          linkSurfacePending.current = true;
          openSettings({ pageId: id });
        } else if (kind === 'provider') { linkSurfacePending.current = true; openSettings({ pageId: 'provider-credentials', providerId: id }); }
        else if (kind === 'session' || kind === 'project') {
          setMessageTarget(null);
          if (!delivery.projectPath) throw new Error(tr('desktop_link_project_unregistered'));
          if (kind === 'session') {
            if (params.mode !== 'chat' && params.mode !== 'code') throw new Error(tr('desktop_link_conversation_error'));
            if (!await bridge.openSession(delivery.projectPath, id!, undefined, params.mode)) throw new Error(tr('desktop_link_conversation_error'));
          }
          if (kind === 'project') await bridge.activateProject(delivery.projectPath);
          setPage('chat');
          setActivityView(false);
          if (params.message) {
            await new Promise<void>((resolve, reject) => {
              messageCompletion.current = found => { messageCompletion.current = null; found ? resolve() : reject(new Error(tr('desktop_link_message_unavailable'))); };
              setMessageRequest({ projectPath: delivery.projectPath!, sessionId: id!, uuid: params.message! });
            });
          }
        } else if (kind === 'new') {
          const session = await bridge.newSession(delivery.projectPath);
          if (!session) throw new Error(tr('desktop_link_create_error'));
          if (typeof delivery.target.payload?.prompt === 'string') bridge.offerLinkDraft({ sessionId: session.sessionId, text: delivery.target.payload.prompt, requestId: delivery.id });
          setPage('chat');
        } else if (kind === 'terminal') {
          const projectPath = delivery.projectPath ?? bridge.activeSession?.projectPath ?? bridge.bootstrap?.settings.activeProject;
          if (!projectPath) throw new Error(tr('desktop_link_terminal_project'));
          if (projectPath !== bridge.activeSession?.projectPath) await bridge.activateProject(projectPath);
          setPage('chat');
          setActivityView(false);
          const scope = { projectPath, sessionId: params.scope ?? (bridge.activeSession?.projectPath === projectPath ? settledSession?.sessionId ?? '__draft__' : '__draft__') };
          setTerminalLinkScope(scope);
          if (typeof delivery.target.payload?.command === 'string') linkSurfacePending.current = true;
          await terminal.openLink(scope, id!, typeof delivery.target.payload?.command === 'string' ? delivery.target.payload.command : undefined);
        } else if (kind === 'market' && id === 'bot') {
          const botApi = window.lingxi?.bots;
          if (!botApi) throw new Error('Bot host is unavailable');
          const result = await botApi.market({ action: 'install', listingId: detailId!, ...(params.versionId ? {versionId:params.versionId} : {}), ...(params.intentId ? {intentId:params.intentId} : {}) });
          if (result && 'botId' in result && 'revision' in result) { bots.controller.put(result); bots.setView({kind:'detail',botId:result.botId}); setPage('bots'); }
        } else if (kind === 'market') {
          if (!desktopFeatures.localApps) throw new Error(tr('desktop_link_destination_unavailable'));
          setPage('apps');
          setLocalAppNavigationError('');
          setLocalAppInstallStatus('Preparing local application…');
          try {
            const localApps = window.lingxi?.localApps;
            if (!localApps) throw new Error('Local application host is unavailable');
            const localApp = await localApps.marketInstallLink(id!);
            setLocalAppInstallStatus(localApp ? `${localApp.name} · Available in local apps` : '');
          } catch (error) { setLocalAppInstallStatus(''); throw error; }
        } else if (kind === 'cron') {
          setScheduledTarget({ requestId: delivery.id, kind: id as 'job' | 'run', id: detailId!, scope: delivery.projectPath ?? params.scope });
          setPage('scheduled');
        } else if (kind === 'runtime') {
          if (delivery.projectPath && delivery.projectPath !== bridge.activeSession?.projectPath) throw new Error(tr('desktop_link_runtime_project'));
          const item = runtimeLinkItem(id!, detailId!, bridge, planCalls);
          setPage('chat');
          if (item === 'activity') { setActivityView(true); bridge.setRuntimeCenterOverviewOpen(true); }
          else { setActivityView(false); bridge.openRuntimeItem(item); }
        } else throw new Error(tr('desktop_link_destination_unavailable'));
      } catch (cause) { linkSurfacePending.current = false; error = cause instanceof Error ? cause.message : tr('desktop_link_open_failed'); }
      await api.acknowledge(delivery.id, error);
    })().catch(() => undefined).finally(() => {
      linkBusy.current = false;
      if (delivered) queueMicrotask(() => linkHandler.current());
    });
  };
  useEffect(() => {
    const unsubscribe = window.lingxi?.deepLinks?.onAvailable(() => linkHandler.current());
    linkHandler.current();
    return unsubscribe;
  }, [bridge.bootstrap, bridge.sessionLoading, bridge.projectCreationOpen, settingsRoute, sessionPicker, terminal.hasCommandReview]);
  useEffect(() => {
    if (!messageRequest || bridge.sessionLoading) return;
    if (bridge.activeSession?.sessionId !== messageRequest.sessionId || bridge.activeSession?.projectPath !== messageRequest.projectPath) {
      messageCompletion.current?.(false);
      setMessageRequest(null);
      return;
    }
    if (bridge.conversation.sessionKey !== messageRequest.sessionId) return;
    setMessageTarget(messageRequest);
  }, [messageRequest, bridge.sessionLoading, bridge.activeSession?.sessionId, bridge.activeSession?.projectPath, bridge.conversation.sessionKey]);
  const onMessageLocated = useCallback((found: boolean) => {
    if (!messageCompletion.current) return;
    messageCompletion.current(found);
    setMessageRequest(null);
  }, []);

  const browserId = !bridge.sessionLoading && page === 'chat' ? settledSession?.sessionId : undefined;
  const browserOpen = !!browserId && browserSessions.includes(browserId) && !bridge.runtimeCenter.inspectorOpen && !sideChats.open;
  const needsChat = Boolean(bridge.pendingPermission || bridge.pendingComputerAccess || bridge.pendingAskUserQuestion
    || bridge.runtimeCenter.overviewOpen || messageTarget || pickerPreview);
  const browserExpanded = browserOpen && expandedBrowserId === browserId && !needsChat;
  useLayoutEffect(() => {
    if (!browserExpanded && expandedBrowserId) setExpandedBrowserId(undefined);
  }, [browserExpanded, expandedBrowserId]);
  // Expanded chat is inert. Keep one actionable notification in the browser
  // header, falling back to chat when an approval hides the compact panel.
  const dockBrowserNotice = browserOpen && !needsChat;
  const inboxToast = <DesktopInboxToast compact={dockBrowserNotice} notice={inboxNotice} onPresented={presentInboxNotice}
      api={inbox.api} uid={inbox.uid} locale={locale} onDismiss={dismissInboxNotice} onOpen={notice => {
        dismissInboxNotice(notice);
        void openInboxNotification(notice).catch(() => setLocalAppNavigationError(locale.startsWith('zh') ? '此会话暂时不可用。' : 'This conversation is unavailable.'));
      }} />;
  const hideBrowser = () => setBrowserSessions(ids => ids.filter(id => id !== browserId));
  const hasChatTopbar = page === 'teams' || page === 'friends' || page === 'bots';

  const displayedTranscript = bridge.sessionLoading ? bridge.sessionResumePreview?.conversation : bridge.conversation;
  const branchSource = !bridge.sessionLoading && !botChat && !appChat && !bridge.handoffPending
    && !sessionNavigationBlocked() && bridge.connection.status === 'connected'
    && settledSession && settledSession.projectPath !== bridge.bootstrap?.scheduledWorkspace
    && displayedTranscript?.sessionKey === settledSession.sessionId ? settledSession.sessionId : undefined;
  const emptyMessage = bridge.sessionLoading
    ? tr('desktop_shell_loading_session')
    : !workspace?.path
    ? tr('desktop_shell_start_project')
    : bridge.activeSession
      ? tr('desktop_shell_empty_session')
      : tr('desktop_shell_create_session');
  const askQuestion = bridge.pendingAskUserQuestion;
  const showTranscript = pickerPreview || page === 'chat';

  return (
    <Theme.Provider value={palette}>
      <NotificationsContext.Provider value={inbox.notifications}>
      <AccountGate>
      <ModUiSurfaceClientIdProvider clientId={bridge.uiSurfaceClientId}>
      <GitWorkspaceProvider scope={gitScope} onOpen={() => openPage('changes')} onTerminal={() => { openPage('chat'); if (!terminal.open) terminal.toggle(); }}>
      <div
        className="desktop-shell"
        data-screen-label="LingXi Code Desktop Beta"
        style={{ width: '100vw', height: '100vh', overflow: 'hidden', display: 'flex', position: 'relative', background: palette.sidebarBg, color: palette.text, colorScheme: theme, '--desktop-accent': palette.accent, '--rail-material': palette.sidebarBg, '--nav-panel-border': palette.border, ...teamsTheme } as CSSProperties}
      >
        <SettingsBackground active={conversationCovered}>
          <ChatTopbarTarget.Provider value={hasChatTopbar ? chatTopbar : undefined}>
          <BetaSidebar
            bridge={bridge}
            pageSidebarRef={setPageSidebar}
            apps={page === 'apps'}
            datasets={page === 'datasets'}
            changes={page === 'changes'}
            onOpenApps={desktopFeatures.localApps ? showAppLibrary : undefined}
            onOpenDatasets={desktopFeatures.datasetManagement ? showAppDatasets : undefined}
            botsAvailable={bots.available}
            teamsUnread={teams.snapshot?.totalUnread ?? 0}
            friendsUnread={friends.snapshot?.badge ?? 0}
            inboxBadge={inbox.snapshot.messageBadge}
            projectReads={projectReads}
            notifications={inbox.api ? {
              active: page === 'notifications', count: notificationCount,
              label: teamsText(locale)('settings_notifications'),
              open: () => leaveBots(() => openPage('notifications')),
            } : undefined}
            homePanel={inbox.api ? <DesktopInboxPanel inbox={inbox} locale={locale} activeKey={activeInboxKey ?? inboxReading.item?.key} onOpen={openInboxItem} /> : undefined}
            homeView={projectBrowser ? 'projects' : 'chats'}
            onHomeViewChange={view => {
              if (view === 'projects' || !inbox.api) {
                selectSidebarMode('home');
              } else if (!sessionNavigationBlocked()) {
                leaveBots(() => {
                  setProjectBrowser(false);
                  setSidebarMode('home');
                  if (sidebarMode !== 'home' || (page !== 'friends' && page !== 'teams')) openPage('messages');
                });
              }
            }}
            sidebarMode={sidebarMode}
            localAppProjects={appWorkspace.projectPaths}
            onSelectSidebarMode={selectSidebarMode}
            modePanel={(mode, search) => desktopFeatures.localApps && mode === 'apps'
              ? <LocalAppsSidebar groups={appWorkspace.groups} activeSessionId={bridge.activeSession?.sessionId}
                  chatVisible={page === 'chat'} libraryVisible={page === 'apps'} query={search}
                  busy={sessionNavigationBlocked()} loading={appWorkspace.loading} error={appWorkspace.error} onRetry={() => { void appWorkspace.refresh(); }}
                  onLibrary={showAppLibrary} onCreate={() => openLocalAppChat()}
                  onNewChat={group => openLocalAppChat({ id: group.app?.id ?? '', name: group.name,
                    authoring: group.app?.authoring ?? { sourceDirectory: group.projectPath! },
                    authoringAction: 'createSession', authoringSetCurrent: Boolean(group.app) })}
                  onOpen={id => { void appAction(id, false); }} onEdit={id => { void appAction(id, true); }}
                  onChat={chat => { void openAppDevelopmentChat(chat); }} />
              : mode === 'bots'
              ? <BotsSidebar bots={bots} sessions={botSessions} bridge={bridge} query={search} chatVisible={page === 'chat'}
                  onOpenChat={showChat} onLeave={leaveBots} onOpenBot={openBot} onCreateBot={createBot} />
              : mode === 'friends'
              ? <FriendsPanel friends={friends} locale={locale} initialCode={friendTarget?.kind === 'add' ? friendTarget.code : undefined}
                  onCodeHandled={handledFriendCode} onShowFriends={showFriends} onAddFriend={openAddFriend} />
              : <TeamsSidebar teams={teams} locale={locale} query={search} initialInvite={teamInvite} onInviteHandled={handledTeamInvite} isCurrentInvite={isCurrentTeamInvite}
                  onShowTeams={showTeams} onOpenSettings={openTeamSettings} onConversationSelected={onTeamConversationSelected} onOpenDetails={(id, opener) => {
                    showTeams();
                    cancelLocalAppNavigation();
                    closeBotServices();
                    if (teamId) {
                      if (id !== conversationId) followTeamDetails(teamId, id);
                      showTeamSettings({ scope: 'conversation', teamId, conversationId: id }, opener);
                    }
                    teams.workspace?.selectConversation(id);
                  }} />}
            sidebarCollapsed={sidebarCollapsed}
            onSidebarCollapsedChange={setSidebarCollapsed}
            scheduled={page === 'scheduled'}
            onOpenScheduled={() => openPage('scheduled')}
            onOpenChat={() => {
              openPage('chat');
            }}
            onOpenSettings={(pageId, providerId) => openSettings({ pageId, providerId })}
            topbar={<>
              {hasChatTopbar && <div ref={setChatTopbar} className="desktop-chat-topbar-slot" />}
              {page === 'scheduled' && <ScheduledTasksTopBar />}
              {desktopFeatures.localApps && page === 'apps' && <LocalAppsTopBar onOpenMarket={() => { void window.lingxi?.localApps?.marketBrowse().catch(error => setLocalAppNavigationError(error instanceof Error ? error.message : String(error))); }} />}
              {desktopFeatures.datasetManagement && page === 'datasets' && <LocalAppsTopBar title={tr('apps_datasets')}
                actions={<div className="no-drag" ref={setDatasetsToolbar} />} />}
              <div style={{ display: page === 'chat' && (sidebarMode === 'home' || sidebarMode === 'apps' || botChat) ? 'contents' : 'none' }}>
                <BetaTopBar
                  browserToggle={browserId && window.lingxi?.computerSettings?.panel ? {
                    label: locale.startsWith('zh') ? '共享浏览器' : 'Shared browser', open:browserOpen,
                    toggle: () => {
                      if (browserOpen) return hideBrowser();
                      sideChats.setOpen(false);
                      bridge.setRuntimeInspectorOpen(false);
                      setBrowserSessions(ids => [...new Set([...ids,browserId])]);
                    },
                  } : undefined}
                  bridge={bridge}
                  app={appChat ? { name: appWorkspace.activeGroup?.name ?? bridge.activeSession!.projectPath.split(/[\\/]+/).at(-1) ?? '', onOpen: showAppLibrary } : undefined}
                  bot={activeBotId !== undefined ? { botId: activeBotId, name: activeBot?.name ?? '', onOpen: () => openBot(activeBotId) } : undefined}
                  sideChatOpen={sideChats.open && Boolean(sideChats.selected)}
                  sideChatAvailable={sideChats.sides.length > 0}
                  onToggleSideChat={() => { const next = !sideChats.open; sideChats.setOpen(next); if (!next) bridge.setRuntimeInspectorOpen(false); }}
                  terminalOpen={terminal.open}
                  terminalAvailable={Boolean(terminalProject && window.lingxi?.terminal)}
                  onToggleTerminal={terminal.toggle}
                  runtimeCenterOpen={bridge.runtimeCenter.overviewOpen}
                  onToggleRuntimeCenter={() => bridge.setRuntimeCenterOverviewOpen(!bridge.runtimeCenter.overviewOpen)}
                />
              </div>
            </>}
          >
          <div className="desktop-workspace">
          <div className="desktop-content" style={{ background: palette.stageBg }}>
          <div className="desktop-workspace-upper">
          <main className="desktop-main" {...(browserExpanded ? { inert: '' } : {})} style={{ position: 'relative', flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', background: palette.stageBg }}>
          {!pickerPreview && page === 'apps' && localAppInstallStatus && <p role="status" className="local-app-update">{localAppInstallStatus}</p>}
          <ErrorBanner bridge={{ error: localAppNavigationError, clearError: clearLocalAppNavigationError }} presentation={localAppNavigationPresentation} />
          <ErrorBanner bridge={bridge} />
          <div style={{ display: pickerPreview ? 'none' : 'contents' }}>
          {page === 'messages' && <p style={{ margin: 'auto', color: palette.text3 }}>
            {locale.startsWith('zh') ? '选择一条会话以查看消息' : 'Select a conversation to view messages'}
          </p>}
          {page === 'notifications' && inbox.notifications ? (
            <Suspense fallback={<p role="status" style={{ margin: 'auto' }}>{teamsText(locale)('teams_loading')}</p>}>
              <NotificationCenter controller={inbox.notifications} locale={locale} onOpen={openNoticeItem}
                emptyIcon={<DesktopIcon name="bell" size={26} />} />
            </Suspense>
          ) : null}
          <DesktopDictationProvider bridge={bridge} onSettings={() => openSettings({ pageId: 'voice' })}>
            {page === 'teams' && <Suspense fallback={<TeamLoadingFallback locale={locale} snapshot={teams.snapshot} />}>
              <TeamsMain onOpenFriendChat={() => { setProjectBrowser(false); setSidebarMode('home'); setPage('friends'); }} teams={teams} friends={friends} locale={locale} settings={teamSettings} details={teamDetails} drawer={teamsDrawer} services={botServices}
                inboxTarget={serviceInboxTarget} sharedPost={sharedPost} onExitPost={() => setSharedPost(undefined)}
                channelInvite={channelInvite} channelInviteVisible={channelInviteVisible} channelTeamCode={channelTeamCode}
                isCurrentChannelInvite={invite => activeChannelInvite.current === invite}
                onChannelInviteDismissed={dismissChannelInvite} onChannelInviteHandled={completeChannelInvite}
                onResumeChannelInvite={() => setChannelInviteVisible(true)} onChannelTeamCodeUsed={() => setChannelTeamCode(undefined)}
                onCloseServices={closeBotServices} onVisibleService={setVisibleService} />
            </Suspense>}
          </DesktopDictationProvider>
          {!dockBrowserNotice && inboxToast}
          <DesktopDictationProvider bridge={bridge} onSettings={() => openSettings({ pageId: 'voice' })}>
            {page === 'friends' && <Suspense fallback={<p role="status" style={{ margin: 'auto' }}>{tr('friends_loading')}</p>}><FriendsPage friends={friends} locale={locale}
              addFriendOpen={!!addFriendWorkspace && addFriendWorkspace === friends.workspace} onAddFriend={openAddFriend} onCloseAddFriend={closeAddFriend} /></Suspense>}
          </DesktopDictationProvider>
          {desktopFeatures.localApps && <div style={{ display: page === 'apps' ? 'contents' : 'none' }}><LocalApps sidebarTarget={pageSidebar} visible={page === 'apps'} onCreate={() => openLocalAppChat()} onDevelopmentBlocked={() => setLocalAppNavigationError(tr('local_app_development_requires_code'))} canDevelop={bridge.bootstrap?.conversationSpaces.activeMode === 'code' && !bridge.sessionLoading} /></div>}
          {desktopFeatures.datasetManagement && page === 'datasets' && <Suspense fallback={<p role="status" style={{ margin: 'auto' }}>{teamsText(locale)('tw_dsw_loading')}</p>}>
            <LocalAppDatasets locale={locale} teamsTheme={teamsTheme} sidebarTarget={sidebarCollapsed ? null : pageSidebar} toolbarTarget={datasetsToolbar}
              workspace={teams.workspace && teams.snapshot ? { uid: teams.snapshot.uid, api: teams.workspace.api, teams: teams.snapshot.teams } : undefined} />
          </Suspense>}
          {bots.available && botsApi && <Bots visible={page === 'bots'} bots={bots} api={botsApi} bridge={bridge}
              onAssist={openBotCreationChat}
              onOpenChat={showChat}
              onNewRoutine={(scope) => openRoutine({ kind: 'new', scope })}
              onOpenRoutine={(scope, id) => openRoutine({ kind: 'job', id, scope })} />}
          <div style={{ display: page === 'scheduled' ? 'contents' : 'none' }}>
          {/* The run's chat is already open when this is called, as a Bot's chat is while it still reads as loading; the window must not wait for that to show it. */}
          <ScheduledTasks sidebarTarget={pageSidebar} initialTarget={scheduledTarget} bridge={bridge} visible={page === 'scheduled'} onOpenChat={() => { cancelLocalAppNavigation(); setPage('chat'); setActivityView(false); }} />
          </div>
          {page === 'changes' && <GitChangesPage />}
          {page === 'chat' && inboxReading.error ? <p className="desktop-inbox-read-status" role="status">
            {locale.startsWith('zh') ? '阅读位置暂未同步，可稍后重试或在会话菜单中手动标记。' : 'Your reading position has not synced. Try again later or mark the conversation read from its menu.'}
          </p> : null}
          </div>
          <div style={{ display: showTranscript ? 'contents' : 'none' }}>
          <div className="desktop-chat-layout" data-runtime-inspector-open={bridge.runtimeCenter.inspectorOpen ? 'true' : undefined}>
            <div className="desktop-message-list-view">
                {/* The transcript keeps all remaining height; Todos live in Summary. */}
                {bridge.sessionLoading && bridge.sessionResumePreview && <p role="status" style={{ margin: 0, padding: '6px 16px', color: palette.text3, fontSize: 12 }}>{tr('desktop_shell_loading_session')}</p>}
                <BotProposalAction.Provider value={botsAvailable && !bridge.sessionLoading ? reviewBotProposal : undefined}><Stage
                  replyAudio={page === 'chat' && !bridge.sessionLoading && settledSession ? { bridge, bot: activeBot } : undefined}
                  history={bridge.sessionLoading ? undefined : bridge.history}
                  onReopenHistory={() => bridge.restartBridge(bridge.activeSession?.sessionId)}
                  onPrepareHistory={bridge.prepareHistory}
                  onLoadMoreHistory={bridge.sessionLoading ? undefined : bridge.loadMoreHistory}
                  messageTarget={messageTarget}
                  readingPreview={assistantPreview}
                  readingOwner={inbox.uid}
                  onReadingPosition={bridge.sessionLoading ? undefined : inboxReading.onReadingPosition}
                  onMessageLocated={onMessageLocated}
                  activityView={activityView && !pickerPreview}
                  turnFileScope={bridge.sessionLoading || botChat ? undefined : settledSession}
                  onReviewFiles={bridge.sessionLoading ? undefined : (id, files, path) => bridge.openRuntimeItem({ kind: 'turn-review', id, files, path })}
                  submittedPlans={bridge.sessionLoading ? [] : planCalls}
                  onOpenPlan={bridge.sessionLoading ? undefined : (id) => bridge.openRuntimeItem({ kind: 'plan-document', id })}
                  liveItems={displayedTranscript?.items}
                  onBranch={branchSource ? uuid => {
                    cancelLocalAppNavigation();
                    void bridge.branchSession(branchSource, uuid);
                  } : undefined}
                  running={!bridge.sessionLoading && bridge.running}
                  apiRetry={bridge.sessionLoading ? null : bridge.desktop.apiRetry}
                  agents={stageAgents}
                  activeAgentId={bridge.runtimeCenter.inspectorOpen && bridge.runtimeCenter.activeItem?.kind === 'agent'
                    ? bridge.runtimeCenter.activeItem.id : undefined}
                  onOpenAgent={bridge.sessionLoading ? undefined : (agentId) => bridge.openRuntimeItem({ kind: 'agent', id: agentId })}
                  collapseThoughtsByDefault={bridge.bootstrap?.settings.collapseThoughtsByDefault ?? true}
                  emptyMessage={emptyMessage}
                  welcomeProject={botChat ? activeBot?.name ?? '' : bridge.activeSession?.projectId?.split(/[\\/]/).filter(Boolean).at(-1) ?? ''}
                  // Item ids restart at `i1` in every session; the Stage's
                  // collapse map is scoped by this and dropped when it changes.
                  sessionKey={displayedTranscript?.sessionKey}
                  modUiSessionId={bridge.sessionLoading ? '' : settledSession?.sessionId ?? ''}
                  historyImageSessionId={bridge.sessionLoading ? bridge.sessionResumePreview?.conversation.sessionKey : settledSession?.sessionId}
                  foldedItemIds={displayedTranscript?.foldedItemIds}
                  onVisualizationFollowup={bridge.sessionLoading ? undefined : bridge.offerVisualizationFollowup}
                /></BotProposalAction.Provider>
                {/* Approval surfaces belong above the composer, never below the input. */}
                <ComputerAccessPrompt
                  request={bridge.pendingComputerAccess}
                  key={JSON.stringify([settledSession?.sessionId, bridge.pendingComputerAccess?.request_id])}
                  onSubmit={(requestId, response, revision) => { void bridge.approveComputerAccess(requestId, response, revision).catch(() => undefined); }}
                  onDeny={(requestId) => { void bridge.denyComputerAccess(requestId).catch(() => undefined); }}
                  onOpenSystemSettings={(pane) => { void bridge.openSystemSettings(pane).catch(() => undefined); }}
                />
                <PermissionPrompt
                  request={bridge.pendingPermission}
                  onApprove={(requestId, response) => { void bridge.approve(requestId, response).catch(() => undefined); }}
                  onDeny={(requestId) => { void bridge.deny(requestId).catch(() => undefined); }}
                />
                {askQuestion && <ModUiParentSite
                  sessionId={settledSession?.sessionId ?? ''}
                  surface="desktop"
                  component="AskUserQuestion"
                  instanceId={`ask-user-question:${askQuestion.request_id}`}
                  props={nativeAskUserQuestionProps(askQuestion)}
                  engineFallback={({ responseProps }) => <AskUserQuestionPrompt
                    key={settledSession?.sessionId}
                    audio={bridge}
                    onAudioSettings={() => openSettings({ pageId: 'voice' })}
                    request={askUserQuestionWithResponseProps(askQuestion, responseProps)}
                    onSubmit={(requestId, answers) => { void bridge.answerAskUserQuestion(requestId, answers).catch(() => undefined); }}
                    onCancel={(requestId) => { void bridge.cancelAskUserQuestion(requestId).catch(() => undefined); }}
                  />}
                >
                  <AskUserQuestionPrompt
                    key={settledSession?.sessionId}
                    audio={bridge}
                    onAudioSettings={() => openSettings({ pageId: 'voice' })}
                    request={askQuestion}
                    onSubmit={(requestId, answers) => { void bridge.answerAskUserQuestion(requestId, answers).catch(() => undefined); }}
                    onCancel={(requestId) => { void bridge.cancelAskUserQuestion(requestId).catch(() => undefined); }}
                  />
                </ModUiParentSite>}
                {(bridge.bootstrap?.runtimes ?? []).map((runtime) => <div
                  key={runtime.sessionId}
                  style={{ display: page === 'chat' && settingsRoute === null && !bridge.sessionLoading
                    && settledSession?.sessionId === runtime.sessionId ? 'contents' : 'none' }}
                >
                  <ModUiAbovePrompt sessionId={runtime.sessionId} enabled={runtime.connection.status === 'connected'} />
                </div>)}
                {activeBot && botsApi && settledSession && !bridge.sessionLoading && <BotDesktop
                  key={settledSession.sessionId} bot={activeBot.botId} api={botsApi} session={settledSession.sessionId}
                  fullAccess={activeBot.permissionMode === 'bypassPermissions' || bridge.desktop.permissionMode === 'bypassPermissions'}
                  devices={() => openBot(activeBot.botId, 'devices')} ready={ready && !bridge.conversation.running} settings={() => openSettings({ pageId: 'computer-use' })} />}
                <BetaComposer
                  key={composerScope === firstComposerScope.current ? undefined : composerScope}
                  localAppSession={appChat}
                  bot={activeBot}
                  onOpenBotVoice={id => openBot(id, 'voice')}
                  localAppDraft={localAppDraft}
                  onLocalAppDraftConsumed={consumeLocalAppDraft}
                  bridge={bridge}
                  ready={ready}
                  onCreateSide={sideChats.create}
                  onOpenSettings={() => {
                    // `/config` from the composer opens the same full-page
                    // surface the gear does, so it owes the same focus contract:
                    // capture the opener HERE, before `SettingsBackground`'s
                    // layout effect marks the tree `inert` and the browser has
                    // already moved focus to <body>. See the sidebar handler.
                    openSettings();
                  }}
                  onOpenSettingsPage={(pageId) => openSettings({ pageId })}
                  onSetTheme={changeTheme}
                  onOpenProviderSettings={(providerId, modelReference, restoreFocus) => {
                    if (!sessionNavigationBlocked()) setSettingsRoute({ pageId: 'provider-credentials', providerId, pendingModelReference: modelReference, restoreFocus });
                  }}
                />
                {!bridge.sessionLoading && visibleModToast && (
                  <div role="status" aria-live="polite" style={{ padding: '7px 16px',
                    color: palette.text, background: palette.stageBg, fontSize: 12 }}>
                    {visibleModToast.text}
                  </div>
                )}
                {!bridge.sessionLoading && bridge.conversation.modStatuses.map((status) => (
                  <div key={status.plugin} role="status" style={{ padding: '4px 16px',
                    color: palette.text, background: palette.stageBg, fontSize: 12 }}>
                    {status.text}
                  </div>
                ))}
            </div>
            {!bridge.sessionLoading && <RuntimeCenterOverview bridge={planBridge} sideChats={sideChats} onManageSources={() => openSettings({ pageId: 'mcp' })} />}
          </div>

          </div>

          </main>
          {page === 'chat' && !bridge.sessionLoading && <>
            {browserOpen && browserId && <BrowserPanel key={browserId} session={browserId} zh={locale.startsWith('zh')}
              expanded={browserExpanded} needsChat={needsChat}
              notification={dockBrowserNotice ? inboxToast : undefined}
              onExpand={expanded => setExpandedBrowserId(expanded ? browserId : undefined)}
              close={hideBrowser} settings={() => openSettings({pageId:'computer-use'})}
              feedback={async text => {
                const turn = bridge.sendTrackedPrompt(text, [], [], [], { sessionId: browserId });
                if (!turn) throw new Error(locale.startsWith('zh') ? '无法发送，请重试' : 'Could not send feedback');
                await turn.queued;
              }}/>}
            <RuntimeCenterInspector bridge={planBridge} sideChats={sideChats} />
            {sideChats.open && sideChats.selected && <SideChatPanel key={sideChats.selected.id} controller={sideChats} bridge={bridge} onOpenSettingsPage={pageId => openSettings({ pageId })}
              onOpenProviderSettings={(providerId, _model, restoreFocus) => {
                if (!sessionNavigationBlocked()) setSettingsRoute({ pageId: 'provider-credentials', providerId, restoreFocus });
              }} />}
          </>}
          </div>
          <TerminalPanel controller={terminal} />
          </div>
          </div>
          </BetaSidebar>
          </ChatTopbarTarget.Provider>
        </SettingsBackground>

        {settingsRoute && (
          <SettingsBackground active={bridge.projectCreationOpen}>
            <SettingsRouteView
              bridge={bridge}
              computerUseBots={bots.available ? bots.state.bots : undefined}
              theme={theme}
              onTheme={changeTheme}
              linkRequest={settingsRoute.linkRequest}
              initialPageId={settingsRoute.pageId}
              initialProviderId={settingsRoute.providerId}
              pendingModelReference={settingsRoute.pendingModelReference}
              onClose={() => {
                const restoreFocus = settingsRoute.restoreFocus;
                setSettingsRoute(null);
                window.requestAnimationFrame(() => restoreFocus?.());
              }}
            />
          </SettingsBackground>
        )}
        {bridge.projectCreationOpen && <CreateProjectDialog localApp={bridge.projectCreationPurpose === 'local-app'}
          onDefaultFolder={bridge.defaultAppProjectFolder} onPickFolder={bridge.pickProjectFolder}
          onCreate={bridge.confirmProjectCreation} onClose={bridge.cancelProjectCreation} />}
        {sessionPicker && <SessionPicker key={sessionPicker.id} projectPath={sessionPicker.projectPath} mode={bridge.bootstrap?.conversationSpaces.activeMode ?? 'chat'} initialQuery={sessionPicker.query}
          suspended={sessionPickerSuspended}
          activeSessionId={bridge.activeSession?.sessionId} listProjectSessions={bridge.listProjectSessions} openSession={openPickerSession}
          onOpened={openedPickerSession} onClose={closeSessionPicker} />}
      </div>
      </GitWorkspaceProvider>
      </ModUiSurfaceClientIdProvider>
      </AccountGate>
      </NotificationsContext.Provider>
    </Theme.Provider>
  );
}

export function setSettingsBackgroundInert(
  element: Pick<HTMLElement, 'setAttribute' | 'removeAttribute'>,
  active: boolean,
): void {
  if (active) {
    element.setAttribute('inert', '');
    element.setAttribute('aria-hidden', 'true');
  } else {
    element.removeAttribute('inert');
    element.removeAttribute('aria-hidden');
  }
}

export function SettingsBackground({ active, children }: { active: boolean; children: ReactNode }) {
  const backgroundRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (backgroundRef.current) setSettingsBackgroundInert(backgroundRef.current, active);
  }, [active]);
  return <div ref={backgroundRef} aria-hidden={active ? 'true' : undefined} style={{ display: 'contents' }}>{children}</div>;
}

export interface SettingsRoute {
  pageId?: string;
  linkRequest?: SettingsLinkRequest;
  providerId?: string;
  pendingModelReference?: string;
  restoreFocus?: () => void;
}
