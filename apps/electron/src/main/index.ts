import { DesktopConsent } from './desktopSafety.js';
import { safetyCopy, PRIVACY_URL, TERMS_URL, SAFETY_VERSION } from '../shared/desktopSafety.js';
import { nativeLocale } from '../shared/nativeLocale.js';
import { desktopFeatures, publicDesktop } from '../shared/releaseFeatures.js';
import { TeamModelCatalog } from './teams/modelCatalog.js';
import { desktopHost } from './bots/desktopHost.js';
import { presentMainWindow, watchMacWindow } from './mainWindowRecovery.js';
import { DailyUsage } from './dailyUsage.js';
import { DesktopProviderUsage } from './provider-usage.js';
import { DatasetTaskHost } from './teams/datasetTasks.js';
import { BotMarketHost } from './bots/marketHost.js';
import { systemDecisionCredentials } from './decisionCredentials.js';
import { DecisionHost } from './decision.js';
import { CH_DECISION_CHANGED } from '../shared/decision.js';
import { providerById, providersFromCatalog } from '../shared/providers.js';
import { DesktopProviderAccounts, providerAccountSessionStore, runtimeAccountCredential, withFileRefreshIntents, withProviderAccountLock } from './provider-accounts.js';
import { loginCodex } from './codex-auth.js';
import { promises as fs, writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { LocalAppCoreClient } from './local-apps/coreClient.js';
import { RemoteFileStore } from './remoteControl/fileStore.js';
import { parseVisualizationActionScopes, startVisualizationActions } from './teams/visualizationActions.js';
import { LocalAppHost } from './local-apps/host.js';
import { resolveDesktopAuthoringBinding } from './local-apps/authoring.js';
import { LocalAppAgentBroker } from './local-apps/agentBroker.js';
import { LocalAppAgentExecutor } from './local-apps/agentExecutor.js';
import { LocalAppAgentError } from './local-apps/agentPolicy.js';
import { confirmVoice, reviewRoomSpeech } from './teams/roomReview.js';
import { configureNativeLocale, nativeTr, onNativeLocaleChange } from '../shared/nativeLocale.js';
import { persistInterfaceLocale, restoreInterfaceLocale } from './localePreferences.js';
import { LOCAL_APP_SCHEME } from '../shared/localApps.js';
import { installDeepLinks, workspaceLinkKey, type SessionLinkOwner } from './deepLinks.js';
import { browserOwner, isSessionId } from './sessionIdentity.js';
import { installCrashReporting } from './crashReporting.js';
import { ProviderVaultLinks } from './provider-vault-links.js';
import { AccountService } from './account.js';
import { AccountSkillsService } from './accountSkills.js';
import { CH_ACCOUNT_SKILLS_CHANGED } from '../shared/accountSkills.js';
import { TeamsService } from './teams/service.js';
import { installTeamsIpc } from './teams/ipc.js';
import { FriendsService } from './teams/friends.js';
import { installFriendsIpc } from './teams/friendsIpc.js';
import { TeamConnector } from './teams/connector.js';
import { TeamPrivateStore } from './teams/privateStore.js';
import { DataProviders, dataBinary } from './teams/dataProviders.js';
import { personalBotData } from './teams/personalBotData.js';
import type { DesktopDataHost } from './dataToolBridge.js';
import { AgentDataError, cloudAgentData } from './teams/agentData.js';
import { cleanScheduledWork, resolveTeamBinaries } from './teams/process.js';
import { accountSessionStore } from './account-storage.js';
import { accountSessionDiagnosticScope, brokerAccountSessionStore } from './account-broker-storage.js';
import { desktopTeamEnvironment } from './teams/environment.js';
import { ScheduledTaskService } from './scheduled.js';
import { GitService } from './git.js';
import { app, BrowserWindow, dialog, Menu, net, powerMonitor, powerSaveBlocker, protocol, safeStorage, session as electronSession, shell, Notification, type Session } from 'electron';
import { applicationMenuTemplate } from './applicationMenu.js';
import { VoiceOverlay } from './voiceOverlay.js';
import { CH_APPLICATION_MENU } from '../shared/applicationMenu.js';
import { installDesktopUpdates } from './desktopUpdates.js';
import { desktopUpdateManifestUrl } from '../shared/productConfig.js';
import { seedDefaultPluginMarketplaces } from './defaultPluginMarketplaces.js';
import { ipcMain } from 'electron';
import { IM_COMMAND, type ImCommand } from '../shared/imChannels.js';
import { ImChannels, connectOwner } from './imChannels.js';
import { CH_BOTS_PROMPT_SENT, CH_BOTS_SKILLS_CHANGED, CH_BOTS_TASKS_CHANGED, CH_BOTS_WORKSPACE_REQUESTS_CHANGED, type BotPromptSentUi, type BotTasksChangedUi, type BotWorkspaceRequestsChangedUi } from '../shared/bots.js';
import { join } from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type { SessionRef } from './bridgeTypes.js';
import { TelemetryUploads } from './firebaseTelemetry.js';
import { SessionRuntimeManager } from './sessionRuntimeManager.js';
import {
  createMacCredentialBrokerClient,
  resolveSessionLaunchPluginSecrets,
} from './credential-broker.js';
import { CodexTokenManager } from './codex-tokens.js';
import { createRemoteControl } from './remoteControl/electronBindings.js';
import { RemotePolicy, managedSettingsDirectory } from './remoteControl/policy.js';
import { RemoteCommands } from './remoteControl/remoteCommands.js';
import { nativeImageCodec } from './remoteControl/nativeImageCodec.js';
import { PushRequester, RemotePush } from './remoteControl/pushRequests.js';
import { RemoteControlUi } from './remoteControl/rendererIpc.js';
import { BotContent } from './bots/content.js';
import { KeepAwake } from './bots/keepAwake.js';
import { LoginItem } from './bots/loginItem.js';
import { modelPreferenceHooks, ownerPreferenceHooks } from './bots/ownerPreferences.js';
import { BotsUi } from './bots/rendererIpc.js';
import { BotRouter } from './bots/router.js';
import { BotService } from './bots/service.js';
import { rebuildBotSettings } from './bots/backgroundSettings.js';
import { BotStore } from './bots/store.js';
import { TaskChangeAnnouncer } from './bots/taskChanges.js';
import { BotTasks } from './bots/taskService.js';
import { WorkspaceRequests } from './bots/workspaceRequests.js';
import { SessionGateway } from './remoteControl/sessionGateway.js';
import type { RemoteBotFolderSource } from './remoteControl/remoteBots.js';
import { historyTail } from './remoteControl/snapshot.js';
import { LocalAppsGateway } from './remoteControl/localAppsGateway.js';
import { createRemoteLocalAppsDelegate } from './remoteControl/localAppsBindings.js';
import { LocalAppRtc } from './local-apps/remoteRtc.js';
import { PeerHost } from './remoteControl/peerHost.js';
import { VoiceExchange } from './audio/voiceExchange.js';
import { createRtcWindow } from './remoteControl/rtcWindow.js';
import { parseRtcIceServers } from '../shared/remoteRtc.js';
import { remoteControlConfig } from './remoteControl/config.js';
import { DEFAULT_STUN_URLS, systemClock } from '@lingxi/bridge-client/remote';
import type { RemoteControlService } from './remoteControl/RemoteControlService.js';
import { localTeamVoice } from './teams/replyVoice.js';
import { ProviderAudioHost } from './audio/providerAudioHost.js';
import { NativeAudioManager } from './audio/nativeAudioManager.js';
import { audioConfigurationDefaults } from '../shared/generatedAudioConfiguration.js';
import { TerminalManager } from './terminal.js';
import { HostController, resolveSavedConversationTranscript } from './host.js';
import { HostNotifier } from './notifications.js';
import { InboxService } from './inbox/service.js';
import { installInboxIpc } from './inbox/ipc.js';
import { clearOldNotificationFiles, NotificationDeliveryLedger } from './inbox/deliveryLedger.js';
import { hostname as inboxSourceName } from 'node:os';
import { notificationPresentation } from './notificationPresentation.js';
import { BOT_PERMISSION_TIMEOUT_SECS, DiagnosticBuffer, diagnosticEvent, sanitizeDiagnostic, resolveModBunExecutable } from './host-utils.js';
import { SettingsStore } from './settings.js';
import { ComputerSettingsStore } from './computerSettings.js';
import { BrowserIntegration } from './browserIntegration.js';
import { resolveServerBin } from './bridgeDiscovery.js';
import { CH_COMPUTER_SETTINGS_CHANGED } from '../shared/computerSettings.js';
import { requestMicrophoneAccess } from './microphoneAccess.js';
import { ProjectSessionCatalog } from './session-catalog.js';
import { ignoreBrokenPipe } from './process-streams.js';
import { PROVIDER_IDS } from '../shared/providers.js';
import {
  guardVisualizationWebview,
  hardenVisualizationGuest,
  installVisualizationSession,
} from './visualization.js';
import {
  guardPrivatePageWebview,
  hardenPrivatePageGuest,
  installPrivatePageSession,
} from './privatePage.js';
import {
  CH_VISUALIZATION_GUEST_EVENT,
  VISUALIZATION_PARTITION,
  VISUALIZATION_SCHEME,
} from '../shared/visualization.js';
import { parsePrivatePageUrl, PRIVATE_PAGE_PARTITION, PRIVATE_PAGE_SCHEME } from '../shared/privatePage.js';

ignoreBrokenPipe(process.stdout);
ignoreBrokenPipe(process.stderr);

const imDiagnostic = process.argv.includes('--lingxi-im-offline-smoke');
if (!imDiagnostic) installCrashReporting();

// Inline visualization guests load `lingxi-viz://visualization/...` only. The
// scheme must be privileged before `app.ready` so its pages get a real origin
// and secure context; its handler is installed on the dedicated partition.
protocol.registerSchemesAsPrivileged([...(desktopFeatures.localApps ? [{
  scheme: LOCAL_APP_SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, allowServiceWorkers: true },
}] : []), {
  scheme: VISUALIZATION_SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: false, corsEnabled: false, stream: false, codeCache: false },
}, {
  scheme: PRIVATE_PAGE_SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: false, corsEnabled: false, stream: false, codeCache: false },
}]);

const moduleDirectory = dirname(fileURLToPath(import.meta.url));
const securedSessions = new WeakSet<Session>();
const teamEnvironment = desktopTeamEnvironment(process.env.LINGXI_STAGING_FIREBASE, process.env.LINGXI_TEAMS_API_ORIGIN);
let bridge: SessionRuntimeManager | null = null;
let host: HostController | null = null;
let browserIntegration: BrowserIntegration | null = null;
let scheduled: ScheduledTaskService | null = null;
let git: GitService | null = null;
let terminals: TerminalManager | null = null;
let nativeAudio: NativeAudioManager | null = null;
let voiceOverlay: VoiceOverlay | null = null;
let notifier: HostNotifier | null = null;
let inboxService: InboxService | null = null;
/** The signed-in owner's data plane for the Agent data tools, once Teams is up. */
let agentData: DesktopDataHost | undefined;
let notificationAccountUid: string | null = null;
let notificationAccountEpoch = 0;
let shutdownState: 'running' | 'draining' | 'drained' = 'running';
let shutdownDiagnostics: DiagnosticBuffer | undefined;
let disposeProviderAccounts: (() => Promise<void>) | undefined;
let dailyUsageStore: DailyUsage | undefined;
let flushConversationSpaces: (() => Promise<void>) | undefined;
// Only abort once the windows and pending metadata writers both permit quit.
const shutdownController = new AbortController();
let marketplaceSeedStopped: Promise<void> | undefined;
let localApps: LocalAppHost | null = null;
let remoteControl: RemoteControlService | null = null;
let remotePolicy: RemotePolicy | null = null;
let remoteGateway: SessionGateway | null = null;
let remotePush: RemotePush | null = null;
let remoteUi: RemoteControlUi | null = null;
/** Desktop Bots; absent until the product paths are known. */
let imChannels: ImChannels | undefined;
let bots: BotService | null = null;
let stopTeams: (() => void) | undefined;
let teamConnector: TeamConnector | undefined;
/** The endpoint through which Bots hand tasks to each other; made with the Bots. */
let botRouter: BotRouter | null = null;
let botTasks: BotTasks | null = null;
/** What the Bots ask the owner for and the desktop's projects, as Remote Control answers on them; made with the Bots. */
let remoteBotFolders: RemoteBotFolderSource | null = null;
let remotePolicyTimer: NodeJS.Timeout | undefined;
/** How often the administrator's `managed-settings.json` is read again. */
const REMOTE_POLICY_RECHECK_MS = 30_000;
const mainWindows = new Set<BrowserWindow>();
let desktopUpdates: ReturnType<typeof installDesktopUpdates> | null = null;
// On macOS the app remains alive and the bridge stays available for reopen.
// Elsewhere it quits with its last window, unless a background app or a
// connected phone or browser still needs it.
function quitIfNothingNeedsTheApp(): void {
  if (process.platform === 'darwin' || shutdownState !== 'running') return;
  void (async () => {
    const background = await localApps?.hasBackgroundApps();
    const viewers = (remoteControl?.status().connections.length ?? 0) > 0;
    if (!background && !localApps?.hasRemoteAccess() && !viewers && BrowserWindow.getAllWindows().length === 0) app.quit();
  })().catch(error => console.error('Unable to check background applications', error));
}
const visibilityObservers = new WeakMap<Electron.WebContents, (hiddenAndFocused: boolean) => void>();
function getMainWindow(): BrowserWindow | undefined { return [...mainWindows].find(window => !window.isDestroyed()); }
let deepLinkProjects: () => string[] = () => [];
let resolveDeepLinkSession: (sessionId: string, projectPath?: string, workspaceKey?: string) => Promise<SessionLinkOwner | undefined> = async () => undefined;
let resolveDeepLinkReady: () => void;
const deepLinkReady = new Promise<void>(resolve => { resolveDeepLinkReady = resolve; });
const deepLinks = installDeepLinks(() => deepLinkProjects(), () => {
  let window = getMainWindow();
  if (!window && host) { createWindow(); window = getMainWindow(); }
  if (window) presentMainWindow(window);
}, () => deepLinkReady, (...args) => resolveDeepLinkSession(...args), teamEnvironment.accountConfig.projectId);


/**
 * Whether the main window currently has OS focus. Net-new state: nothing in
 * this app tracked window focus before, and `HostNotifier` needs it to avoid
 * banners over the window the user is already looking at.
 */
let windowFocused = false;


function developmentRendererUrl(): string | undefined {
  if (app.isPackaged) return undefined;
  const raw = process.env['ELECTRON_RENDERER_URL'];
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1';
    if ((url.protocol === 'http:' || url.protocol === 'https:') && loopback) return url.toString();
  } catch {
    // Invalid development URL falls back to the bundled renderer.
  }
  return undefined;
}

function isLocalRendererUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === 'file:'
      || ((url.protocol === 'http:' || url.protocol === 'https:')
        && (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1'));
  } catch {
    return false;
  }
}

function secureSession(session: Session): void {
  if (securedSessions.has(session)) return;
  securedSessions.add(session);
  // Keep legacy renderer media access scoped to the local app origin. The
  // production voice path is the signed native Audio Helper; this remains for
  // compatibility tests and cannot authorize an arbitrary navigation.
  session.setPermissionCheckHandler((_webContents, permission, requestingOrigin) => (
    permission === 'media' && isLocalRendererUrl(requestingOrigin)
  ));
  session.setPermissionRequestHandler((webContents, permission, callback) => callback(
    permission === 'media' && isLocalRendererUrl(webContents.getURL())
  ));
  session.on('will-download', (event) => event.preventDefault());
}

function rendererTarget(): { url: string; load: (window: BrowserWindow) => Promise<void> } {
  const devUrl = developmentRendererUrl();
  if (devUrl) return { url: devUrl, load: (window) => window.loadURL(devUrl) };
  const file = join(moduleDirectory, '../renderer/index.html');
  return { url: pathToFileURL(file).toString(), load: (window) => window.loadFile(file) };
}

/** Another page of the app's renderer: the dev server's in development, the built file otherwise. */
function rendererPage(name: string): (window: BrowserWindow) => Promise<void> {
  const devUrl = developmentRendererUrl();
  if (devUrl) {
    const url = new URL(name, devUrl).toString();
    return (window) => window.loadURL(url);
  }
  const file = join(moduleDirectory, '../renderer', name);
  return (window) => window.loadFile(file);
}

function isHttpsUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch { return false; }
}

function createWindow(): BrowserWindow | undefined {
  if (shutdownState !== 'running') return;
  const target = rendererTarget();
  const mainWindow = new BrowserWindow({
    icon: join(app.isPackaged ? process.resourcesPath : join(moduleDirectory, '../../assets/icons'), 'icon.png'),
    width: 1320,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    show: false,
    backgroundColor: '#0c0b10',
    titleBarStyle: 'hiddenInset',
    // Expose the native traffic-light exclusion area to the renderer.
    titleBarOverlay: process.platform === 'darwin' ? true : undefined,
    // Center the 12px native buttons in the renderer's 40px desktop toolbar.
    trafficLightPosition: { x: 14, y: 14 },
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(moduleDirectory, '../preload/index.cjs'),
      additionalArguments: [`--lingxi-teams-project=${teamEnvironment.accountConfig.projectId}`],
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      // Enabled only for inline visualizations: `will-attach-webview` below
      // refuses every other webview and overwrites the guest's preferences.
      webviewTag: true,
      navigateOnDragDrop: false,
      webSecurity: true,
      devTools: !app.isPackaged,
    },
  });

  mainWindows.add(mainWindow);
  if (process.platform === 'darwin') {
    visibilityObservers.set(mainWindow.webContents, watchMacWindow(mainWindow,
      () => shutdownState === 'running' && !app.isHidden() && powerMonitor.getSystemIdleState(60) === 'active',
      phase => shutdownDiagnostics?.add('warn', 'host', diagnosticEvent('window_visibility_recovery', {
        phase, windowId: mainWindow.id, visible: mainWindow.isVisible(), fullScreen: mainWindow.isFullScreen(),
      }))));
  }
  mainWindow.once('closed', () => mainWindows.delete(mainWindow));
  localApps?.registerMainWindow(mainWindow, target.url);
  secureSession(mainWindow.webContents.session);
  host?.registerWindow(mainWindow.webContents, target.url);
  desktopUpdates?.registerWindow(mainWindow.webContents, target.url);
  mainWindow.webContents.on('did-finish-load', () => {
    // Permission requests travel on their own IPC channel and are not part of
    // the sequenced event replay. Re-deliver any still-pending request after a
    // renderer reload so a parked engine turn never loses its only UI owner.
    host?.replayPendingInteractions(mainWindow.webContents);
  });
  const releaseAudio = (): void => {
    void nativeAudio?.suspend('window hidden').catch(() => undefined);
  };
  // A conversation the overlay shows above every app goes on without this window.
  const releaseUnseenAudio = (): void => { if (!voiceOverlay?.covers(mainWindow)) releaseAudio(); };
  mainWindow.on('hide', releaseUnseenAudio);
  mainWindow.on('minimize', releaseUnseenAudio);
  mainWindow.on('closed', releaseAudio);
  // Taking focus is the strongest available proof the user came back, which is
  // exactly what `idle_prompt` re-checks before firing.
  mainWindow.on('focus', () => { windowFocused = true; notifier?.noteInteraction(); });
  mainWindow.on('blur', () => { windowFocused = false; });
  mainWindow.on('hide', () => { windowFocused = false; });
  mainWindow.on('minimize', () => { windowFocused = false; });
  mainWindow.on('closed', () => { windowFocused = false; });

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isHttpsUrl(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-attach-webview', (event, webPreferences, params) => {
    if (guardPrivatePageWebview(event, webPreferences, params)) return;
    guardVisualizationWebview(
      event,
      webPreferences,
      params,
      join(moduleDirectory, '../preload/visualization.cjs'),
      !app.isPackaged,
    );
  });
  mainWindow.webContents.on('did-attach-webview', (_event, guest) => {
    const notify = (guestEvent: { webContentsId: number; reason: 'crashed' | 'escape' }) => {
      if (!mainWindow.isDestroyed()) mainWindow.webContents.send(CH_VISUALIZATION_GUEST_EVENT, guestEvent);
    };
    const harden = (url: string) => {
      if (parsePrivatePageUrl(url)) hardenPrivatePageGuest(guest);
      else hardenVisualizationGuest(guest, notify);
    };
    const current = guest.getURL();
    if (current) harden(current);
    else guest.once('did-start-navigation', (_navigation, url) => harden(url));
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const expected = new URL(target.url);
    const proposed = new URL(url);
    const sameDocumentOrigin = expected.protocol === 'file:'
      ? proposed.protocol === 'file:' && proposed.pathname === expected.pathname
      : proposed.origin === expected.origin;
    if (!sameDocumentOrigin) event.preventDefault();
  });

  void target.load(mainWindow);
  return mainWindow;
}

function makeImChannels(userData: string, owner: () => string, epoch?: () => number, legacyUid?: () => string | undefined): ImChannels {
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const imBin = join(process.resourcesPath, 'bin');
  return new ImChannels({
    root: join(userData, 'im-channels', 'v2'), vault: safeStorage, account: owner, epoch,
    legacy: legacyUid ? { root: join(userData, 'im-channels'), uid: legacyUid } : undefined,
    openLocal: url => shell.openExternal(url),
    bun: app.isPackaged ? join(imBin, 'bun' + suffix) : 'bun',
    cli: app.isPackaged ? join(imBin, 'lingxi-cli' + suffix) : process.env.LINGXI_IM_CLI || 'lingxi-cli',
    entry: app.isPackaged ? join(imBin, 'channels', 'main.mjs') : join(app.getAppPath(), '../cli/channels/main.mjs'),
  });
}

// Exercise the signed preload, settings page and bundled worker without starting
// any account, credential broker, telemetry, scheduler or remote integration.
async function offlineImWindow(): Promise<void> {
  if (!app.isPackaged || !process.argv.includes('--lingxi-host-diagnostics') ||
      !process.argv.some(arg => arg.startsWith('--user-data-dir='))) throw Error('Isolated diagnostic profile required');
  const channels = makeImChannels(join(app.getPath('userData'), 'offline-smoke'), () => 'fakechat');
  const window = new BrowserWindow({ show: false, webPreferences: {
    sandbox: true, contextIsolation: true, nodeIntegration: false,
    preload: join(moduleDirectory, '../preload/index.cjs'),
  } });
  const file = join(moduleDirectory, '../renderer/index.html');
  const expected = pathToFileURL(file).href + '?im-offline';
  window.webContents.session.webRequest.onBeforeRequest((details, next) => next({cancel: !details.url.startsWith('file:')}));
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  ipcMain.handle(IM_COMMAND, (event, cmd: ImCommand) => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame ||
        event.senderFrame.url !== expected || (cmd.action !== 'list' && cmd.id !== 'fakechat')) throw Error('Simulation only');
    return channels.execute(cmd);
  });
  app.once('before-quit', event => {
    event.preventDefault();
    void channels.dispose().then(() => app.exit(0), () => app.exit(1));
  });
  window.once('closed', () => app.quit());
  await window.loadURL(expected);
}

// Chromium waits for native workers after the last JS quit event. Under
// sustained macOS CPU pressure its throttled worker startup can stall here.
// Reuse the signed desktop addon only at the irreversible shutdown boundary.
if (app.isPackaged && process.platform === 'darwin') {
  app.once('quit', () => {
    try {
      const native = createRequire(import.meta.url)(join(process.resourcesPath, 'crashlytics', 'crashlytics.node'));
      const workers = native.assistQuit();
      if (process.argv.includes('--lingxi-host-diagnostics')) writeSync(2, `[desktop] quit scheduling workers=${workers}\n`);
    } catch { /* Native scheduling support must never prevent a normal exit. */ }
  });
}

if (app.isPackaged && process.argv.includes('--lingxi-host-diagnostics')) {
  // The JS quit event precedes native Chromium teardown. This is diagnostic
  // evidence only. The verifier still requires the actual process exit.
  app.once('quit', (_event, code) => {
    try { writeSync(2, `[desktop] quit pid=${process.pid} code=${code}\n`); } catch { /* parent pipe closed */ }
  });
}
const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) app.quit();

configureNativeLocale(() => app.getPreferredSystemLanguages());
const interfaceLocalePath = join(app.getPath('userData'), 'interface-language.json');
restoreInterfaceLocale(interfaceLocalePath);
if (hasSingleInstanceLock) void app.whenReady().then(async () => {
  if (imDiagnostic) return offlineImWindow();
  let safetyAccount: AccountService | undefined;
  const consent = publicDesktop ? new DesktopConsent(join(app.getPath('userData'), 'desktop-consent.json'),
    () => safetyAccount, async recipients => {
      const parent = BrowserWindow.getFocusedWindow();
      if (!parent || !mainWindows.has(parent) || !parent.isVisible()) return false;
      const copy = safetyCopy[nativeLocale()];
      const result = await dialog.showMessageBox(parent, {
        type: 'question', buttons: [copy.deny, copy.accept], defaultId: 0, cancelId: 0, noLink: true,
        message: copy.consent, detail: copy.disclosure + '\n\n' + recipients,
      });
      return result.response === 1 && !parent.isDestroyed();
    }) : undefined;
  if (consent && !await consent.acceptTerms(async () => {
    const copy = safetyCopy[nativeLocale()];
    for (;;) {
      const { response } = await dialog.showMessageBox({
        type: 'question', buttons: [copy.decline, copy.terms, copy.policy, copy.agree],
        defaultId: 0, cancelId: 0, noLink: true, message: copy.terms + ' · ' + SAFETY_VERSION, detail: copy.conduct,
      });
      if (response === 1 || response === 2) await shell.openExternal(response === 1 ? TERMS_URL : PRIVACY_URL);
      else return response === 3;
    }
  })) { app.quit(); return; }
  const refreshApplicationMenu = () => Menu.setApplicationMenu(Menu.buildFromTemplate(applicationMenuTemplate(process.platform, (action) => {
    if (action === 'open-link') { deepLinks.openClipboard(); return; }
    const window = getMainWindow() ?? createWindow();
    if (!window) return;
    const send = () => {
      if (window.isDestroyed()) return;
      presentMainWindow(window);
      window.webContents.send(CH_APPLICATION_MENU, action);
    };
    if (window.webContents.isLoading()) window.webContents.once('did-finish-load', send);
    else send();
  }, !app.isPackaged)));
  onNativeLocaleChange(refreshApplicationMenu);
  refreshApplicationMenu();
  const userData = app.getPath('userData');
  const diagnostics = new DiagnosticBuffer(join(userData, 'logs', 'desktop.jsonl'));
  shutdownDiagnostics = diagnostics;
  onNativeLocaleChange(() => {
    try { persistInterfaceLocale(interfaceLocalePath); }
    catch (error) { diagnostics.add('warn', 'host', `interface language persistence failed: ${sanitizeDiagnostic(error)}`); }
  });
  diagnostics.add('info', 'host', `desktop start: app=${app.getVersion()} electron=${process.versions.electron} platform=${process.platform} arch=${process.arch}`);
  const bridgeRoot = join(userData, 'bridge-runtime');
  const credentialBroker = createMacCredentialBrokerClient({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
  });
  const diagnosticAccountScope = accountSessionDiagnosticScope(process.argv, credentialBroker?.credentialChannel);
  diagnostics.add('info', 'host', credentialBroker
    ? 'credential store: macOS credential broker'
    : 'credential store: shared engine secure storage');
  const catalogOptions = {
    appVersion: app.getVersion(),
    providerAccountChannel: credentialBroker?.credentialChannel ?? 'development',
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    serverBin: app.isPackaged ? undefined : process.env['LINGXI_BRIDGE_SERVER_BIN'],
  };
  const sessionCatalog = new ProjectSessionCatalog(catalogOptions);
  const productPaths = await sessionCatalog.productPaths();
  const settings = new SettingsStore(userData, productPaths.workspaceRoot);
  clearOldNotificationFiles(userData, dirname(settings.settingsPath));
  flushConversationSpaces = () => settings.conversationSpaces.flush();
  let lastComputerRevision = '';
  let desktopPolicyChanged: (() => void) | undefined;
  const computerSettings = new ComputerSettingsStore(userData, {
    showExtension: async path => { const error = await shell.openPath(path); if (error) throw new Error(error); },
    onChanged: () => {
      const state = computerSettings.snapshot();
      if (lastComputerRevision && state.revision !== lastComputerRevision) {
        try { desktopPolicyChanged?.(); }
        catch (error) { diagnostics.add('warn', 'host', sanitizeDiagnostic(error)); }
        for (const summary of bridge?.runtimeSummaries ?? []) {
          try {
            const runtime = bridge?.get(summary.sessionId);
            if (state.error) void runtime?.stopForComputerPolicyFailure().catch(error => diagnostics.add('warn', 'host', sanitizeDiagnostic(error)));
            else runtime?.revokeComputerAccess();
          }
          catch (error) { diagnostics.add('warn', 'host', sanitizeDiagnostic(error)); }
        }
      }
      lastComputerRevision = state.revision;
      host?.sendToWindows(CH_COMPUTER_SETTINGS_CHANGED, state);
    },
  });
  lastComputerRevision = computerSettings.policy().revision;
  let browserExecutable = '';
  try { browserExecutable = resolveServerBin({ isPackaged: app.isPackaged, resourcesPath: process.resourcesPath }); }
  catch { /* The setup action reports missing bridge resources. */ }
  const browserDescriptor = join(userData, 'computer-use', 'browser-connection.json');
  browserIntegration = new BrowserIntegration({
    audience: session => host?.browserAudience(session),
    policy: () => computerSettings.policy(),
    descriptorPath: browserDescriptor,
    nativeHostPath: join(userData, 'computer-use', 'browser-native-host'),
    bridgeExecutable: browserExecutable,
    extensionDirectory: app.isPackaged ? join(process.resourcesPath, 'browser-extension') : join(app.getAppPath(), 'browser-extension'),
    onChanged: () => host?.sendToWindows(CH_COMPUTER_SETTINGS_CHANGED, computerSettings.snapshot()),
  });
  computerSettings.attachBrowser(browserIntegration);
  app.once('will-quit', computerSettings.observePolicy());
  try { await browserIntegration.start(); }
  catch (error) {
    const failedBrowser = browserIntegration;
    browserIntegration = null;
    await failedBrowser.close().catch(() => {});
    computerSettings.browserUnavailable('Browser integration could not start. Restart Desktop to try again.');
    diagnostics.add('warn', 'host', `browser integration startup failed: ${sanitizeDiagnostic(error)}`);
  }
  const audioSessionContext = (owner?: import('@lingxi/bridge-client').AudioOwnerDto) => {
    const sessionId = owner?.type === 'session' ? owner.session_id : owner?.type === 'attached' && owner.logical_kind === 'session' ? owner.logical_owner_id : settings.getPublic().activeSession?.sessionId;
    return sessionId ? bridge?.get(sessionId)?.audioSessionContext : undefined;
  };
  let providerAccounts: DesktopProviderAccounts | undefined;
  const providerAudio = new ProviderAudioHost({
    consent, providerSettings: async () => (await sessionCatalog.providerSettings()).effective,
    resolveProviderAccounts: (signal, check) => providerAccounts?.launch(signal, check) ?? Promise.resolve(undefined),
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    cwd: () => settings.getPublic().activeSession?.projectPath ?? settings.getWorkspace() ?? app.getPath('home'),
    session: () => audioSessionContext(),
    realtimeSupported: () => { const sessionId = settings.getPublic().activeSession?.sessionId; return !!sessionId && bridge?.get(sessionId)?.realtimeAudioSupported === true; },
  });
  nativeAudio = process.platform === 'darwin'
    ? new NativeAudioManager({
        isPackaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        userDataPath: userData,
        diagnostics,
        providerAudio,
        getAudioSessionContext: audioSessionContext,
        requestMicrophoneAccess: () => requestMicrophoneAccess(),
        getAudioConfiguration: () => {
          const error = settings.getAudioConfigurationError();
          if (error) throw new Error(error);
          return settings.getPublic().voice ?? audioConfigurationDefaults();
        },
        getAudioDurationSeconds: () => settings.getPublic().audioDurationSeconds,
        getAudioConfigurationRevision: () => settings.getPublic().voiceRevision ?? 0,
        // The overlay keeps the open microphone in sight, so its next turn may start from any app.
        isForeground: () => windowFocused || voiceOverlay?.visible() === true,
      })
    : null;
  voiceOverlay = new VoiceOverlay({
    preload: join(moduleDirectory, '../preload/voiceOverlay.cjs'),
    load: rendererPage('voice-overlay.html'),
    isOwner: window => mainWindows.has(window),
    releaseAudio: () => { void nativeAudio?.suspend('voice overlay closed').catch(() => undefined); },
  });
  nativeAudio?.onEvent(event => { if (event.type === 'input_level') voiceOverlay?.level(event.level); });
  // Nobody sees the overlay on a locked or sleeping computer.
  powerMonitor.on('lock-screen', () => voiceOverlay?.stop());
  powerMonitor.on('suspend', () => voiceOverlay?.stop());
  // Off unless the owner (or, unpackaged, LINGXI_REMOTE_CONTROL=1) turns Remote Control on for this computer.
  const remoteControlOn = (): boolean => settings.getRemoteControlEnabled() || (!app.isPackaged && process.env.LINGXI_REMOTE_CONTROL === '1');
  // The one refresher of the Codex session. Engines get only access tokens.
  // The wall clock is checked every minute and on wake: a timer alone would
  // sleep with the laptop.
  const accountBroker = credentialBroker;
  const accountLockDirectory = () => sessionCatalog.productPaths().then(paths => join(paths.brandHome, 'provider-account-locks', accountBroker?.credentialChannel ?? 'development'));
  const codexTokens = accountBroker ? new CodexTokenManager({
    store: withFileRefreshIntents(providerAccountSessionStore(accountBroker, reference => providerAccounts?.latestSnapshot?.accounts.find(a => a.credentialRef.secretRef === reference)?.identityGeneration, version => sessionCatalog.publishProviderAccountCredentialVersion(version)), accountLockDirectory),
    withAccountLock: (accountId, operation) => accountLockDirectory().then(directory => withProviderAccountLock(directory, accountId, operation)),
    onError: (message) => diagnostics.add('warn', 'host', message),
  }) : undefined;
  providerAccounts = accountBroker && codexTokens ? new DesktopProviderAccounts({
    accountHome: () => sessionCatalog.productPaths().then(paths => paths.brandHome),
    identityFetch: (url, init) => {
      if (settings.getPublic().apiBaseUrl) throw new Error('Custom API endpoint');
      return fetch(url, init);
    },
    customProfiles: () => sessionCatalog.providerSettings().then(value => value.effective.providers),
    queryHistory: query => sessionCatalog.providerUsage(query),
    queryLimits: grant => sessionCatalog.providerLimits(grant),
    configuredApiBinding: async (providerId, bindingId) => {
      if (providerId !== bindingId) return false;
      const providers = (await sessionCatalog.providerSettings()).effective.providers;
      return !!providers && typeof providers === 'object' && !Array.isArray(providers) && Object.hasOwn(providers, bindingId);
    },
    providerDefinition: bindingId => {
      const ref = settings.getPublic().activeSession;
      const catalog = ref ? bridge?.get(ref.sessionId)?.officialProviderCatalog ?? [] : [];
      return providersFromCatalog(catalog).find(provider => provider.id === bindingId) ?? providerById(bindingId);
    },
    withAccountMutationLock: (reference, operation) => accountLockDirectory().then(directory => withProviderAccountLock(directory, reference, operation)),
    registry: (request, presence) => sessionCatalog.providerAccountCommand(request, undefined, presence),
    broker: accountBroker,
    publishVersions: async versions => { for (const version of versions) await sessionCatalog.publishProviderAccountCredentialVersion(version); },
    tokens: codexTokens,
    onCredentialDiagnostic: event => {
      const accountId = /^[a-f0-9-]{36}$/.test(event.accountId) ? event.accountId : 'invalid';
      diagnostics.add(event.outcome === 'failed' ? 'warn' : 'info', 'host', diagnosticEvent('provider_account_launch_credential', { ...event, accountId }));
    },
    login: (signal, onAuthorized) => loginCodex({ openExternal: url => shell.openExternal(url), signal, onAuthorized }),
    changed: async () => {
      decisionHost.providerSettingsChanged();
      if (bridge) await bridge.refreshProviderAccounts();
    },
    probe: async (account, credential) => {
      const secret = JSON.stringify(runtimeAccountCredential(credential));
      await sessionCatalog.providerAccountCommand({ action: 'test', expectedRevision: (await sessionCatalog.providerAccountCommand({ action: 'list', expectedRevision: 0 })).configRevision,
        accountId: account.accountId }, secret);
    },
  }) : undefined;
  const renewProviderAccount = async (accountId: string, identityGeneration: number, credentialRevision: number): Promise<void> => {
    if (!providerAccounts) throw new Error('Provider account storage is unavailable.');
    await providerAccounts.renewForRuntime(accountId, identityGeneration, credentialRevision);
  };
  disposeProviderAccounts = () => providerAccounts?.dispose() ?? codexTokens?.dispose() ?? Promise.resolve();
  codexTokens?.start();
  codexTokens?.subscribe((_session, _accountId, source) => {
    // Explicit sign-in already delivers the directory via changed() after releasing
    // the account lock. Only independent token changes need a separate refresh.
    if (source !== 'sign-in') void bridge?.refreshProviderAccounts().catch(() => {});
  });
  app.on('browser-window-focus', () => bridge?.refreshProviderCatalog('foreground'));
  app.on('browser-window-blur', () => {
    setImmediate(() => {
      if (!BrowserWindow.getFocusedWindow()) bridge?.refreshProviderCatalog('background');
    });
  });
  let catalogOnline = net.isOnline();
  const catalogConnectivity = setInterval(() => {
    const online = net.isOnline();
    if (online !== catalogOnline) {
      catalogOnline = online;
      bridge?.refreshProviderCatalog(online ? 'network_restored' : 'network_lost');
    }
  }, 5_000);
  catalogConnectivity.unref();
  shutdownController.signal.addEventListener('abort', () => clearInterval(catalogConnectivity), { once: true });
  powerMonitor.on('resume', () => {
    codexTokens?.check();
    bridge?.refreshProviderCatalog('foreground');
    remoteControl?.reconnect();
    // Timers stand still while the Mac sleeps: the routines that came due and the
    // tasks whose deadline has passed are looked for by the clock.
    scheduled?.wake();
    botTasks?.checkDeadlines();
  });
  /**
   * The one place an OS notification is raised. Shared by the scheduled-task
   * service and `HostNotifier` so both get the same click behaviour: show
   * the session the notification came from, then raise the window.
   */
  const showNotification = (title: string, body: string, ref?: SessionRef): boolean => {
    if (!Notification.isSupported()) return false;
    // A Bot's workspace is a folder nobody named; the notification names the Bot.
    const notification = new Notification(notificationPresentation(title, body, undefined, process.platform));
    notification.on('click', () => {
      const shown = ref ? host?.showNotifiedSession(ref).catch((error) => diagnostics.add('error', 'host', sanitizeDiagnostic(error))) : undefined;
      const window = getMainWindow();
      if (window) { presentMainWindow(window); return; }
      // Opened at login, the app has no window: the click makes one, once the session is
      // chosen, so that the window opens on it.
      void Promise.resolve(shown).then(() => {
        if (!host) return;
        const created = getMainWindow() ?? createWindow();
        if (created) { presentMainWindow(created); }
      });
    });
    notification.show();
    return true;
  };
  notifier = new HostNotifier({
    show: showNotification,
    isWindowFocused: () => windowFocused,
    ledger: new NotificationDeliveryLedger(userData, () => notificationAccountUid),
    isConversationVisible: (sessionId, ref) => inboxService?.isVisible(ref?.sessionId ?? sessionId) ?? false,
    conversationNotificationsEnabled: (sessionId, kind) => inboxService?.allowsNotifications(sessionId, kind) ?? true,
    hasCommittedActivity: sessionId => inboxService?.hasLocalSource(sessionId) ?? false,
    inApp: (title, body, ref, presentation) => inboxService?.notifyInApp({ title, body, ref }, presentation),
    // Remote Control is built after the notifier; both are looked up when used.
    remote: (kind, sessionId) => remotePush?.notify(kind, sessionId),
    systemIdleSeconds: () => powerMonitor.getSystemIdleTime(),
    // The tasks between Bots are made after the notifier too.
    delegation: (sessionKey) => botTasks?.doing(sessionKey),
  });
  notifier.setPreferences(settings.getPublic().notifications);
  const decisionHost = new DecisionHost({
    consent,
    userData, isPackaged: app.isPackaged, resourcesPath: process.resourcesPath,
    directory: providerAccounts,
    providerSettings: () => sessionCatalog.providerSettings().then(value => value.effective),
    broker: credentialBroker ?? systemDecisionCredentials(userData),
    changed: snapshot => host?.sendToWindows(CH_DECISION_CHANGED, snapshot),
  });
  // A chat of a Bot may work in any of the Bot's folders: which chats are its is the Bot's record, not where they are.
  const resolveSavedTranscript = (ref: SessionRef) => bots?.ownsSession(ref)
    ? bots.resolveSavedTranscript(ref) : resolveSavedConversationTranscript(settings, sessionCatalog, ref);
  const telemetryUploads = new TelemetryUploads({
    epoch: () => accountConfig.projectId === 'lingxi-5e4b2' && account.snapshot().user
      ? account.sessionEpoch() : undefined,
    token: () => account.getIdToken(),
  }, app.getVersion(), counts => diagnostics.add('info', 'host', diagnosticEvent('telemetry_delivery', { ...counts })));
  let accountSkills: AccountSkillsService | undefined;
  const dailyUsage = new DailyUsage(join(userData, 'daily-usage.json'), () =>
    host?.sendToWindows('lingxi:usage:changed', undefined));
  dailyUsageStore = dailyUsage;
  bridge = new SessionRuntimeManager({
    consent,
    assertTurnStartAllowed: workspace => git?.assertTurnStartAllowed(workspace),
    getPendingMessagePriority: (sessionId, flow) => host ? host.pendingMessagePriority(sessionId, flow) : settings.getPublic().pendingMessagePriority,
    onRendererVisibility: (sender, hiddenAndFocused) => visibilityObservers.get(sender)?.(hiddenAndFocused),
    retainDailyUsage: (scope, session) => dailyUsage.retain(scope, session),
    onDailyUsage: (scope, session, rows, baseline) => {
      void dailyUsage.record(scope, session, rows, baseline).catch(() =>
        diagnostics.add('warn', 'host', 'Unable to save daily token usage.'));
    },
    sideChatStorage: {
      root: join(userData, 'side-chats'), vault: safeStorage,
      ready: () => account.execute({ type: 'status' }),
      account: () => account.snapshot().user?.uid ?? 'local',
    },
    accountSkills: (projectPath, sessionId) => {
      const botId = bots?.botIdForSession({ projectPath, sessionId });
      return botId ? bots!.accountSkillPayload(botId, sessionId) : accountSkills?.runtimePayload();
    },
    getTelemetryConfig: () => settings.getTelemetryConfig(),
    telemetryUploads,
    // A Bot's working directory is not a project: it has its own configuration home and grants.
    workspaceSettings: async (projectPath, ref) => {
      if (ref.expectedBotId !== undefined && bots?.botIdForSession(ref) !== ref.expectedBotId) {
        throw new Error('paused: The Bot is unavailable.');
      }
      if (bots?.ownsSession({ projectPath, sessionId: ref.sessionId })) return bots.launchSettings(projectPath, ref.sessionId);
      const startedAt = performance.now();
      const config = await sessionCatalog.workspaceSettings(projectPath);
      diagnostics.add('info', 'host', diagnosticEvent('session_launch_config_phase', {
        phase: 'workspace_settings', sessionId: ref.sessionId, durationMs: Math.round(performance.now() - startedAt),
      }));
      const additionalDirectories = ref.projectId ? settings.getProjectAdditionalFolders(ref.projectId) : [];
      return additionalDirectories.length ? { ...config, additionalDirectories } : config;
    },
    appVersion: app.getVersion(),
    ...ownerPreferenceHooks(settings, (ref) => bots?.ownsSession(ref) === true),
    resolveSessionMode: async (ref) => {
      const owner = settings.conversationSpaces.find(ref);
      if (owner) return owner.mode;
      if (bots?.ownsSession(ref)) return (await bots.resolveSavedTranscript(ref))?.mode;
      return undefined;
    },
    resolveSavedTranscript,
    captureSessionSource: async (ref, runtime, scheduled) => {
      if (bots?.ownsSession(ref)) return bots.captureSessionSource(ref, runtime);
      if (!host) throw new Error('Desktop host is unavailable.');
      return host.rememberCreatedSessionSource(ref, runtime, scheduled);
    },
    notifier,
    onInboxActivity: (ref) => { sessionCatalog.invalidate(ref.projectPath, { preserveImages: true }); },
    onCronRunRequested: (runtime, event) => scheduled ? scheduled.run(runtime, event.run_id, event.task) : Promise.reject(new Error('Scheduled task service unavailable')),
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    bridgeRoot,
    // Runtime assembly includes live MCP discovery before publishing the
    // bridge lockfile. A healthy project can exceed the generic 15s default
    // on a cold network; keep the test-injected short timeout untouched while
    // giving the real Desktop launch enough room to finish.
    lockfileTimeoutMs: 30_000,
    providerIds: PROVIDER_IDS,
    diagnostics,
    audioService: nativeAudio ?? undefined,
    decisionService: decisionHost,
    dataHost: { agent: (call, signal, runtime) => agentData ? agentData.agent(call, signal, runtime) : Promise.reject(new AgentDataError('DATA_UNAVAILABLE')) },
    getMediaAudioConfigurationJson: () => JSON.stringify(
      settings.getPublic().voice ?? audioConfigurationDefaults(),
    ),
    accessState: (ref: SessionRef) => {
      try {
        // Adding a Project is the Desktop trust decision. Repository edits must
        // not silently revoke a live session or reintroduce the removed setup
        // prompt; removal from the Project list revokes access instead.
        return { workspace: ref.projectPath, trusted: settings.isTrustedWorkspace(ref.projectPath) || bots?.ownsSession(ref) === true };
      } catch {
        return { workspace: ref.projectPath, trusted: false };
      }
    },
    ...modelPreferenceHooks(settings, ref => bots?.ownsSession(ref) === true),
    resolveProviderAccounts: () => providerAccounts?.launch() ?? Promise.resolve(undefined),
    renewProviderAccount,
    onProviderAccountRouting: event => { if (providerAccounts?.recordRouting(event)) host?.sendToWindows('lingxi:provider-accounts:routing', event); },
    onFirstPromptSent: (ref, isActive) => {
      // A Bot's session is not one of the owner's: it is neither the one to restore at startup nor one to share.
      if (bots?.ownsSession(ref)) return;
      if (isActive) settings.setActiveSession(ref);
      void host?.commitConversationDraft(ref).catch(error => diagnostics.add('warn', 'host', `conversation navigation: ${sanitizeDiagnostic(error)}`));
      // `remoteControlAtStartup`: a new chat starts shared with the user's other devices.
      try { remotePolicy?.sessionCreated(ref); } catch (error) { diagnostics.add('warn', 'host', `remote control: ${sanitizeDiagnostic(error)}`); }
    },
    onPromptAdmitted: ref => {
      void localApps?.completeAuthoringSession(ref).catch(error => diagnostics.add('warn', 'host', `Local App session recovery: ${sanitizeDiagnostic(error)}`));
    },
    confirmBypassPermissions: async () => {
      // Shown ONCE per install (persisted), mirroring the oracle's
      // `bypassPermissionsModeAccepted`. Body text is the oracle's Bypass
      // Permissions acceptance copy.
      if (settings.getBypassPermissionsAccepted()) return true;
      const options = {
        type: 'warning' as const,
        buttons: [nativeTr('common_cancel'), nativeTr('native_bypass_accept')],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        title: nativeTr('native_bypass_title'),
        message: nativeTr('native_bypass_message'),
        detail: nativeTr('native_bypass_detail') + '\n\nhttps://code.claude.com/docs/en/security',
      };
      const parent = getMainWindow();
      const confirmation = parent
        ? await dialog.showMessageBox(parent, options)
        : await dialog.showMessageBox(options);
      if (confirmation.response !== 1) return false;
      settings.setBypassPermissionsAccepted(true);
      return true;
    },
    launchConfig: async (ref: SessionRef, resumeModel?: string) => {
      const workspace = ref.projectPath;
      const configured = settings.getPublic();
      const botWorkspace = bots?.ownsSession(ref) === true;
      const model = settings.getSessionModel(ref) ?? resumeModel
        ?? (botWorkspace ? bots?.modelFor(workspace, ref.sessionId) : undefined) ?? configured.model;
      const startedAt = Date.now();
      diagnostics.add('info', 'host', diagnosticEvent('session_launch_config_ready', {
        durationMs: Date.now() - startedAt,
        parallel: true,
        model,
        projectPath: workspace,
        providerAccountCount: providerAccounts?.latestSnapshot?.accounts.length ?? 0,
        providerAccountsDeferred: true,
        sessionId: ref.sessionId,
      }));
      return {
        workspace,
        openBrowserTransport: () => browserIntegration?.openRuntime(browserOwner(ref.sessionId)),
        computerUseEnvironment: {
          LINGXI_DESKTOP_COMPUTER_POLICY: computerSettings.executionPolicyPath,
          LINGXI_DESKTOP_BROWSER_DESCRIPTOR: browserDescriptor,
        },
        sessionId: ref.sessionId,
        // Making a Bot is the owner's decision to trust its folders; they are not in the project list.
        trusted: settings.isTrustedWorkspace(workspace) || botWorkspace,
        telemetry: settings.getTelemetryConfig(),
        allowInsights: settings.getInsightsAllowed(),
        allowTeamOnboarding: settings.getTeamOnboardingAllowed(),
        // A Bot's sessions are launched for remote devices when the Bot's own switch is on as well; its owner may be away for a day.
        remoteControlEnabled: botWorkspace
          ? remotePolicy?.botReachable(workspace) === true
          : remoteControlOn() && (remotePolicy?.allows() ?? true),
        ...(botWorkspace ? { permissionTimeoutSecs: BOT_PERMISSION_TIMEOUT_SECS } : {}),
        scheduledController: scheduled?.isControllerSession(workspace, ref.sessionId) ?? false,
        providerAccountHome: productPaths.brandHome,
        providerAccountBackend: credentialBroker ? `desktop-broker:${credentialBroker.credentialChannel ?? 'development'}` : undefined,
        model,
        apiBaseUrl: configured.apiBaseUrl,
      };
    },
    loadPluginSecrets: credentialBroker ? async (ref) => {
      const startedAt = Date.now();
      try {
        const secrets = await resolveSessionLaunchPluginSecrets(credentialBroker);
        diagnostics.add('info', 'host', diagnosticEvent('session_launch_config_phase', {
          durationMs: Date.now() - startedAt,
          parallel: true,
          phase: 'plugin_secrets',
          projectPath: ref.projectPath,
          sessionId: ref.sessionId,
        }));
        return secrets;
      } catch (error) {
        diagnostics.add('warn', 'host', diagnosticEvent('session_launch_config_phase_failed', {
          durationMs: Date.now() - startedAt,
          error: sanitizeDiagnostic(error),
          phase: 'plugin_secrets',
          projectPath: ref.projectPath,
          sessionId: ref.sessionId,
        }));
        return {};
      }
    } : undefined,
  }, sessionCatalog);
  host = new HostController(
    settings,
    bridge,
    diagnostics,
    sessionCatalog,
    undefined,
    undefined,
    credentialBroker,
    nativeAudio ?? undefined,
  );
  flushConversationSpaces = host.flushConversationSpaces.bind(host);
  host.attachDailyUsage(dailyUsage);
  host.attachDecision(decisionHost);
  host.attachVoiceApproval((id, message, detail, signal) => {
    const parent = id === undefined ? getMainWindow() :
      [...mainWindows].find(window => !window.isDestroyed() && window.webContents.id === id);
    return confirmVoice(parent, message, detail, signal);
  });
  if (providerAccounts) host.attachProviderAccounts(providerAccounts);
  else host.attachUsageService(new DesktopProviderUsage({
    directory: () => sessionCatalog.engineUsageDirectory(),
    accountHome: () => sessionCatalog.productPaths().then(paths => paths.brandHome),
    customProfiles: () => sessionCatalog.providerSettings().then(value => value.effective.providers),
    limits: key => sessionCatalog.engineAccountLimits(key),
    history: query => sessionCatalog.providerUsage(query),
  }));
  if (desktopFeatures.localApps) {
    host.attachLocalAppAuthoring((appId, ref, version) => {
      if (!localApps) throw new Error('The Local App authoring host is unavailable');
      return localApps.captureAuthoringSession(appId, ref, version);
    });
    host.attachLocalAppSessions({
      isAuthoringProject: path => { if (!localApps) throw new Error('The Local App authoring host is unavailable'); return localApps.isAuthoringProject(path); },
      begin: intent => { if (!localApps) throw new Error('The Local App authoring host is unavailable'); return localApps.beginAuthoringSession(intent); },
      get: requestId => { if (!localApps) throw new Error('The Local App authoring host is unavailable'); return localApps.getAuthoringSession(requestId); },
      recordSource: (requestId, source) => { if (!localApps) throw new Error('The Local App authoring host is unavailable'); return localApps.recordAuthoringSessionSource(requestId, source); },
      finish: saved => { if (!localApps) throw new Error('The Local App authoring host is unavailable'); return localApps.finishAuthoringSession(saved); },
    });
  }
  host.attachComputerSettings(computerSettings);
  // Whether the Mac may sleep while Bots work is the owner's to say; the switch is in the Bots page.
  const keepAwake = new KeepAwake({
    start: () => powerSaveBlocker.start('prevent-app-suspension'),
    stop: (id) => powerSaveBlocker.stop(id),
    enabled: settings.getPublic().botsKeepAwake === true,
  });
  host.attachKeepAwake(keepAwake);
  // Opened at login, the app waits in the background: the Bots work without a window.
  const loginItem = new LoginItem({ app, openExternal: (url) => shell.openExternal(url) });
  let datasetTasks: DatasetTaskHost | undefined;
  scheduled = new ScheduledTaskService(settings, bridge, sessionCatalog, (title, body, ref) => {
    // Propagate the refusal: `scheduledRun` returns false when the kind is off
    // or the notifier is disposed, and the caller keeps its dedupe key.
    return notifier?.scheduledRun(title, body, ref) ?? false;
  }, (error) => diagnostics.add('warn', 'host', sanitizeDiagnostic(error)), { keepAwake, datasetTasks: () => datasetTasks });
  const { accountConfig, apiOrigin: teamsOrigin, staged } = teamEnvironment;
  if (staged && !diagnosticAccountScope) throw new Error('Staging requires an isolated development account');
  const account = new AccountService(accountConfig, credentialBroker
    ? brokerAccountSessionStore(credentialBroker, diagnosticAccountScope)
    : accountSessionStore(join(app.getPath('userData'), 'firebase-account.enc'), safeStorage), url => shell.openExternal(url));
  if (credentialBroker) {
    const retryRestore = () => { void account.retryLockedRestore(); };
    powerMonitor.on('unlock-screen', retryRestore);
    powerMonitor.on('resume', retryRestore);
    app.on('browser-window-focus', retryRestore);
    shutdownController.signal.addEventListener('abort', () => {
      powerMonitor.off('unlock-screen', retryRestore);
      powerMonitor.off('resume', retryRestore);
      app.off('browser-window-focus', retryRestore);
    }, { once: true });
    void account.execute({ type: 'status' }).then(state => {
      if (!state.storageLocked) return;
      diagnostics.add('info', 'host', 'Account restore waiting for protected storage');
      const stop = account.onChanged(next => {
        if (next.storageLocked) return;
        stop();
        diagnostics.add('info', 'host', 'Account restore resumed after protected storage became available');
        void bridge?.refreshProviderAccounts().catch(() => diagnostics.add('warn', 'host', 'Provider refresh after unlock failed'));
      });
    });
  }
  if (consent) {
    void account.execute({ type: 'status' }).then(() => { safetyAccount = account; });
    host.attachSafety(consent, !staged && accountConfig.projectId === 'lingxi-5e4b2');
  }
  host.attachAccount(account, undefined, new ProviderVaultLinks(app.getPath('userData')));
  accountSkills = new AccountSkillsService(account, accountConfig.projectId, userData, (refreshRuntime, retryOnly) => {
    try { if (refreshRuntime) bridge?.refreshAccountSkills(retryOnly); }
    finally {
      host?.sendToWindows(CH_ACCOUNT_SKILLS_CHANGED, null);
      // Sync progress alone does not change any Bot's skill inventory.
      if (refreshRuntime) host?.sendToWindows(CH_BOTS_SKILLS_CHANGED, null);
    }
  });
  host.attachAccountSkills(accountSkills);
  const teamsService = new TeamsService(account, accountConfig, teamsOrigin);
  if (consent) teamsService.attachConsent(consent);
  const callPeers = new PeerHost({
    createWindow: () => createRtcWindow({preload:join(moduleDirectory,'../preload/remoteRtc.cjs'),load:rendererPage('remote-rtc.html')}),
  });
  host.liveVoice.bind(new VoiceExchange(teamsService,callPeers));
  shutdownController.signal.addEventListener('abort', () => callPeers.dispose(), { once: true });
  const datasetOrigin = process.env.LINGXI_DATASET_PRODUCT_ORIGIN ?? (staged ? teamsOrigin : undefined);
  if (credentialBroker?.datasetTaskVault && datasetOrigin) {
    datasetTasks = new DatasetTaskHost(join(userData, 'dataset-task-bindings'), datasetOrigin, account,
      credentialBroker.datasetTaskVault(), (uid, request) => teamsService.datasets(uid, request));
  }
  notificationAccountUid = account.snapshot().user?.uid ?? null;
  notificationAccountEpoch = account.sessionEpoch();
  const stopInboxAccount = account.onChanged(() => {
    const uid = account.snapshot().user?.uid ?? null, epoch = account.sessionEpoch();
    if (uid === notificationAccountUid && epoch === notificationAccountEpoch) return;
    void telemetryUploads.close(true);
    notificationAccountUid = uid; notificationAccountEpoch = epoch;
    notifier?.accountChanged();
  });
  inboxService = new InboxService({
    account, teams: teamsService, userData,
    endpoint: `${teamsOrigin}/v1/inbox`,
    configHome: productPaths.brandHome,
    sourceCredentials: accountSessionStore(join(userData, 'inbox', 'source-credentials.enc'), safeStorage),
    isFocused: () => windowFocused,
    notificationsEnabled: kind => {
      const preferences = settings.getPublic().notifications;
      return preferences?.enabled !== false &&
        (!['approval', 'input'].includes(kind ?? '') || preferences?.inputNeededNotifEnabled !== false) &&
        (!['completion', 'failure'].includes(kind ?? '') || preferences?.taskCompleteNotifEnabled !== false);
    },
    localSessions: async () => {
      const spaces = settings.conversationSpaces.snapshot();
      const { sessions } = await sessionCatalog.listComplete(spaces.globalWorkspaces.chat, 'all');
      const archived = settings.getPublic().archivedSessions ?? [];
      return sessions.flatMap(row => {
        const owner = settings.conversationSpaces.findBySessionId(row.uuid);
        const projectPath = owner?.projectPath ?? row.workspace_path;
        if (!projectPath) return [];
        const ref: SessionRef = { projectPath, sessionId: row.uuid, mode: owner?.mode ?? row.mode,
          ...(owner ? { projectId: owner.projectId } : {}) };
        const runtime = bridge?.get(row.uuid);
        const pending = runtime?.remotePending();
        const state = pending && (pending.permissions.length > 0 || pending.computer_access.length > 0) ? 'waiting_for_approval' as const
          : pending && pending.questions.length > 0 ? 'waiting_for_input' as const : runtime?.turnActive ? 'running' as const : undefined;
        const remoteHostId = remotePolicy?.find(row.uuid) ? remoteControl?.status().host_id : undefined;
        return [{ row, ref, state, remoteHostId, cloudTitle: row.user_title ?? undefined,
          sourceLabel: inboxSourceName(), archived: archived.some(item => item.sessionId === row.uuid && item.projectPath === projectPath) }];
      });
    },
    activityPage: async (ref, after) => {
      const row = await sessionCatalog.find(ref.projectPath, ref.sessionId);
      if (!row) throw new Error('SOURCE_ACCESS_REQUIRED');
      return sessionCatalog.readActivity(ref.projectPath, ref.sessionId, row.path, after);
    },
    activityPreview: async (ref, through) => {
      const row = await sessionCatalog.find(ref.projectPath, ref.sessionId);
      if (!row) throw new Error('SOURCE_ACCESS_REQUIRED');
      return sessionCatalog.readActivityPreview(ref.projectPath, ref.sessionId, row.path, through);
    },
    notify: notice => {
      if (!Notification.isSupported()) return false;
      const activate = inboxService?.notificationActivation(notice);
      const notification = new Notification({ title: notice.title, body: notice.body });
      notification.on('click', () => {
        activate?.();
        const current = getMainWindow();
        if (current) { presentMainWindow(current); }
        else {
          const opened = createWindow();
          opened?.once('ready-to-show', () => { presentMainWindow(opened); });
        }
      });
      notification.show();
      return true;
    },
  });
  const stopInboxIpc = installInboxIpc(inboxService, () => [...mainWindows], rendererTarget().url);
  const stopInboxInvalidation = sessionCatalog.onInvalidated(() => inboxService?.invalidateLocal());
  // Friends listens in the Teams service's Firestore session, so it stops first.
  const stopFriendsIpc = installFriendsIpc(new FriendsService(account, teamsService, teamsOrigin), () => [...mainWindows]);
  const dataProviders = desktopFeatures.localProviders ? new DataProviders(account, teamsService, {
    userData, endpoint: teamsService.datasetsUrl,
    binary: dataBinary(process.env, process.platform, { isPackaged: app.isPackaged, resourcesPath: process.resourcesPath }),
  }) : undefined;
  agentData = personalBotData({
    ordinary: dataProviders ?? cloudAgentData(teamsService),
    teams: teamsService,
    bot(runtime) {
      const id = bots?.botIdForSession(runtime);
      if (!id || !bots) return undefined;
      if (bots.isDeleting(id)) throw new AgentDataError('DATA_ACCESS_REQUIRED');
      return bots.get(id);
    },
    foreground: runtime => bridge?.foregroundRuntime === runtime && runtime.foregroundTurnActive,
    zh: () => app.getLocale().toLowerCase().startsWith('zh'),
    async confirm(options) {
      const parent = BrowserWindow.getFocusedWindow();
      if (!parent || !mainWindows.has(parent) || parent.isDestroyed()) return false;
      const answer = await dialog.showMessageBox(parent, options);
      return !parent.isDestroyed() && answer.response === 1;
    },
  });
  const stopTeamsIpc = installTeamsIpc(teamsService, () => [...mainWindows], dataProviders, datasetTasks, scheduled);
  stopTeams = () => {
    stopInboxInvalidation();
    stopInboxAccount();
    stopInboxIpc();
    inboxService = null;
    agentData = undefined;
    dataProviders?.close();
    stopFriendsIpc();
    stopTeamsIpc();
  };
  // Off unless the user (or, unpackaged, LINGXI_REMOTE_CONTROL=1) turns it on.
  const remoteDiagnostics = (level: 'info' | 'warn' | 'error', message: string): void => {
    diagnostics.add(level, 'host', `remote control: ${message}`);
  };
  const policy = new RemotePolicy({
    settings,
    managedDirectory: managedSettingsDirectory(process.env, process.platform),
    computerEnabled: remoteControlOn,
    bots: () => bots,
  });
  remotePolicy = policy;
  const runtimes = bridge;
  const desktop = desktopHost({
    shutdownSignal: shutdownController.signal,
    parentWindow: getMainWindow,
    diagnostic: (stage, turn) => diagnostics.add('warn','host', 'Desktop assistance ' + stage + ' failed for turn ' + turn),
    foreground: (remote = false) => {
      const runtime = runtimes.foregroundRuntime;
      const bot = runtime && bots?.botIdForSession(runtime);
      if (!runtime || !bots || !bot || bots.isDeleting(bot)) return undefined;
      const record = bots.get(bot);
      if (record.permission_mode === 'bypassPermissions' || runtime.desktopAssistanceBlocked) return undefined;
      return { runtime, bot, name: record.name, shared: remote && policy.botChat(runtime.sessionId, record)?.reachable === true };
    },
    botName: id => {
      if (!bots || bots.isDeleting(id)) throw new Error('Bot unavailable');
      return bots.get(id).name;
    },
    local: fresh => computerSettings.desktopAvailability(fresh),
    account: () => remoteControlOn() && policy.allows() && remoteControl?.online
      ? account.snapshot().user?.uid : undefined,
    token: refresh => account.getIdToken(refresh),
    hostId: () => remoteControl?.hostId,
    echo: (sessionId, turnId, text, deviceName) => remoteUi?.echo({ sessionId, turnId, text, deviceName, origin: 'device', images: [] }),
  });
  desktopPolicyChanged = () => desktop.computerPolicyChanged();
  runtimes.onForegroundActivity(() => desktop.activityChanged());
  runtimes.onForegroundChanged(() => desktop.foregroundChanged());
  policy.onChange(() => desktop.revalidate());
  const gateway = new SessionGateway({
    liveVoice: host.liveVoice,
    desktop,
    files: new RemoteFileStore(join(userData, 'remote-files')),
    runtimes,
    policy,
    bots: () => bots,
    botFolders: () => remoteBotFolders,
    previewOf: async ref => {
      const source = await resolveSavedTranscript(ref);
      if (!source) return undefined;
      const page = await sessionCatalog.readLatestHistory(ref.projectPath, ref.sessionId, source.path, source.mode);
      if (!page || !page.messages.length) return undefined;
      // A preview is display only. Its image slots have no downloadable refs
      // until the authoritative runtime snapshot replaces the preview.
      const messages = historyTail(page.messages, page.messages.length, 0,
        (row, image) => [ref.sessionId, 'v', row, image].join(':'));
      return { session_id: ref.sessionId, session_mode: source.mode, messages };
    },
    commands: new RemoteCommands({
      providerAccounts,
      decision: decisionHost,
      authorizeProviderAccounts: viewer => remoteControlOn() && policy.allows() && account.snapshot().user?.uid === viewer.account_uid,
      allowAlwaysAllow: () => policy.allowAlwaysAllow(),
      echo: (echo) => remoteUi?.echo(echo),
      codec: nativeImageCodec,
      readHistory: async (runtime, before, limit) => {
        const owner = runtimes.get(runtime.sessionId);
        if (!owner || owner !== runtime) throw new Error('The transcript owner is unavailable');
        const workspace = await owner.getWorkspaceState();
        if (runtimes.get(runtime.sessionId) !== owner || !workspace.transcript_path) throw new Error('The transcript owner changed');
        return sessionCatalog.readHistory(owner.projectPath, owner.sessionId, workspace.transcript_path, before, limit);
      },
      readHistoryImage: async (runtime, reference, size, signal) => {
        const owner = runtimes.get(runtime.sessionId);
        if (!owner || owner !== runtime) throw new Error('The image session is unavailable');
        return sessionCatalog.readRuntimeImage(owner, reference, size, signal);
      },
      clock: systemClock,
    }),
    sessionInfo: ref => sessionCatalog.find(ref.projectPath, ref.sessionId),
    activityPreview: async (ref, through) => {
      const row = await sessionCatalog.find(ref.projectPath, ref.sessionId);
      if (!row) throw new Error('SOURCE_ACCESS_REQUIRED');
      return sessionCatalog.readActivityPreview(ref.projectPath, ref.sessionId, row.path, through);
    },
    activityPage: async (ref, after) => {
      const row = await sessionCatalog.find(ref.projectPath, ref.sessionId);
      if (!row) throw new Error('SOURCE_ACCESS_REQUIRED');
      return sessionCatalog.readActivity(ref.projectPath, ref.sessionId, row.path, after);
    },
    modelOf: (ref) => settings.getSessionModel(ref),
    clock: systemClock,
    diagnostics: remoteDiagnostics,
  });
  remoteGateway = gateway;
  let remoteAccessGeneration = 0;
  const remoteOwnerGenerations = new Map<string, number>();
  const remoteOwnerKey = (owner: { accountUid: string; deviceId: string; hostId: string }) => JSON.stringify([owner.accountUid, owner.deviceId, owner.hostId]);
  const revokeRemoteAppAccess = (): void => {
    remoteAccessGeneration++;
    remoteOwnerGenerations.clear();
    localApps?.remoteRevokeAll();
  };
  let remoteAccountUid = account.snapshot().user?.uid;
  account.onChanged(() => {
    const uid = account.snapshot().user?.uid;
    if (uid !== remoteAccountUid) { remoteAccountUid = uid; browserIntegration?.policyChanged(); desktop.shutdown(); revokeRemoteAppAccess(); }
  });
  const appsGateway = desktopFeatures.localApps ? new LocalAppsGateway(gateway, createRemoteLocalAppsDelegate({
    host: () => localApps,
    accountUid: () => account.snapshot().user?.uid,
    hostId: () => remoteControl?.status().host_id,
    active: () => remoteControl?.status().state === 'online' && policy.allows(),
    generation: viewer => `${remoteAccessGeneration}:${remoteOwnerGenerations.get(remoteOwnerKey({ accountUid: viewer.account_uid!, deviceId: viewer.device_id, hostId: viewer.host_id })) ?? 0}`,
    approvedDevice: deviceId => remoteControl?.listDevices().some(device => device.device_id === deviceId) ?? false,
  })) : gateway;
  remoteControl = createRemoteControl({
    account,
    settings,
    gateway: appsGateway,
    deviceRevoked: owner => { const key = remoteOwnerKey(owner); remoteOwnerGenerations.set(key, (remoteOwnerGenerations.get(key) ?? 0) + 1); localApps?.remoteRevokeOwner(owner); },
    accessStopped: () => { desktop.remoteStopped(); revokeRemoteAppAccess(); },
    policyAllows: () => policy.allows(),
    credentialBroker,
    userData,
    preload: join(moduleDirectory, '../preload/remoteRtc.cjs'),
    loadPage: rendererPage('remote-rtc.html'),
    parentWindow: getMainWindow,
    diagnostics: remoteDiagnostics,
  });
  const service = remoteControl;
  remotePush = new RemotePush({
    requester: new PushRequester({
      baseUrl: remoteControlConfig(process.env, app.isPackaged).pushApiUrl,
      hostId: () => service.status().host_id,
      getIdToken: (forceRefresh) => account.getIdToken(forceRefresh),
      fetch: (url, init) => net.fetch(url, init),
      diagnostics: remoteDiagnostics,
    }),
    presence: gateway,
    active: () => teamEnvironment.accountConfig.projectId === 'lingxi-5e4b2' && service.status().state === 'online' && policy.allows(),
    clock: systemClock,
  });
  remoteUi = new RemoteControlUi({
    service,
    settings,
    policy,
    gateway,
    runtimeRef: (sessionId) => {
      const runtime = bridge?.get(sessionId);
      // A Bot's chats stay on this computer: `/remote-control` in one finds no session to share.
      return runtime && !bots?.ownsSession({ projectPath: runtime.projectPath, sessionId }) ? { projectPath: runtime.projectPath, sessionId } : undefined;
    },
    signedIn: () => account.snapshot().user !== null,
    onAccountChanged: (callback) => account.onChanged(() => callback()),
    send: (channel, payload) => host?.sendToWindows(channel, payload),
  });
  host.attachRemoteControl(remoteUi);
  // The last viewer leaving a windowless app is the other moment to quit.
  let hadViewers = false;
  let lastDesktopHost: string | undefined;
  service.onStatus((status) => {
    const current = status.state === 'online' ? status.host_id : undefined;
    if (lastDesktopHost !== current) {
      if (lastDesktopHost) desktop.remoteStopped();
      lastDesktopHost = current;
      desktop.revalidate();
    }
    const has = status.connections.length > 0;
    if (hadViewers && !has && mainWindows.size === 0) quitIfNothingNeedsTheApp();
    hadViewers = has;
  });
  // A change to the administrator's veto or to the shared sessions re-evaluates whether the service runs.
  policy.onChange(() => { if (!policy.allows()) revokeRemoteAppAccess(); service.refresh(); });
  remotePolicyTimer = setInterval(() => { policy.recheck(); }, REMOTE_POLICY_RECHECK_MS);
  remotePolicyTimer.unref();
  void remoteControl.start();
  host.attachScheduled(scheduled);
  host.attachNotifier(notifier);
  terminals = new TerminalManager({ isPackaged: app.isPackaged, resourcesPath: process.resourcesPath });
  host.attachTerminals(terminals);
  git = new GitService({ activeWorkspaces: () => {
    const paths: string[] = [];
    for (const summary of bridge?.runtimeSummaries ?? []) {
      const runtime = bridge?.get(summary.sessionId);
      if (summary.turnActive || summary.pendingInteractions || runtime?.hasWorkspaceActivity)
        paths.push(runtime?.engineWorkspacePath || summary.projectPath);
    }
    return paths;
  } });
  const connectUid = () => account.snapshot().user?.uid;
  const channels = makeImChannels(userData,
    () => connectOwner(accountConfig.projectId, diagnosticAccountScope, connectUid()),
    () => account.sessionEpoch(), staged || diagnosticAccountScope ? undefined : connectUid);
  imChannels = channels;
  account.onChanged(() => channels.accountChanged());
  host.imApi = command => channels.execute(command);
  host.attachGit(git);
  host.registerIpc();
  // Guest partitions can install their scheme, network and permission rules while
  // independent services recover. Wait for both before the first normal window.
  const guestRuntimes = bridge;
  const guestPartitionsReady = Promise.allSettled([
    () => installVisualizationSession(electronSession.fromPartition(VISUALIZATION_PARTITION), guestRuntimes.visualizations),
    () => installPrivatePageSession(electronSession.fromPartition(PRIVATE_PAGE_PARTITION), guestRuntimes.pages),
  ].map(async install => install()));
  if (productPaths) {
    let teamBotStore: BotStore | undefined;
    // The Bots live beside the app's other data and keep clear of the default configuration home.
    try {
      const botStore = new BotStore({ userData, home: app.getPath('home'), defaultConfigHome: productPaths.brandHome, defaultWorkspaceRoot: productPaths.workspaceRoot,
        marketFileBinary: () => resolveServerBin({ isPackaged: app.isPackaged, resourcesPath: process.resourcesPath }) });
      teamBotStore = botStore;
      const manager = bridge;
      const botWarn = (message: string): void => { diagnostics.add('warn', 'host', `bots: ${message}`); };
      // Tasks between Bots, and the endpoint they are handed through. The router listens
      // before any session of a Bot is launched, which asks it for an address and a token.
      const taskChanges = new TaskChangeAnnouncer((botIds) => host?.sendToWindows(CH_BOTS_TASKS_CHANGED, { botIds } satisfies BotTasksChangedUi));
      const tasks = new BotTasks({
        store: botStore,
        runtimes: { withSession: (ref, empty, model, operation) => {
          if (!bots || !ref.expectedBotId) throw new Error('Bot task owner unavailable');
          bots.claimSession(ref.expectedBotId, ref.sessionId);
          return manager.withBackgroundSession(ref, empty, model, operation);
        } },
        available: () => bots !== null,
        isDeleting: (botId) => bots?.isDeleting(botId) === true,
        warn: botWarn,
        keepAwake,
        changed: (botIds) => taskChanges.changed(botIds),
        // The engine's events carry no user prompts: the window shows the one the task began with.
        promptSent: (sessionId, text) => host?.sendToWindows(CH_BOTS_PROMPT_SENT, { sessionId, text } satisfies BotPromptSentUi),
      });
      await tasks.load();
      if (shutdownState !== 'running') return;
      botTasks = tasks;
      // What the Bots ask of their owner: a folder to work in. The owner answers in the window.
      const workspaceRequests = new WorkspaceRequests({
        store: botStore,
        grant: (botId, input) => { if (bots === null) throw new Error('Bots are unavailable.'); return bots.grantWorkspace(botId, input); },
        usable: (botId) => bots !== null && bots.isDeleting(botId) === false,
        changed: (botIds) => {
          host?.sendToWindows(CH_BOTS_WORKSPACE_REQUESTS_CHANGED, { botIds: [...botIds] } satisfies BotWorkspaceRequestsChangedUi);
          // A phone that lists the Bots hears that one asked for a folder, or that the request was answered.
          remotePolicy?.notifySessionsChanged();
        },
        notify: (request, botName) => {
          // The window shows the request itself when the owner is looking at it.
          if (windowFocused) return;
          showNotification(nativeTr('native_workspace_request_title', botName),
            nativeTr(request.mode === 'write' ? 'native_workspace_request_write' : 'native_workspace_request_read', request.path, request.reason));
        },
        warn: botWarn,
      });
      // A phone or a browser gives a Bot only what the desktop already lists as a project, and answers what the Bots ask for.
      remoteBotFolders = {
        projects: () => settings.getPublic().projects,
        requests: (botId) => workspaceRequests.pending(botId),
        decide: (botId, requestId, decision) => workspaceRequests.decide(botId, requestId, decision),
      };
      const router = new BotRouter({ backend: tasks, workspaces: workspaceRequests, warn: botWarn });
      botRouter = router;
      router.start().catch((error: unknown) => botWarn(`the router cannot listen: ${sanitizeDiagnostic(error)}`));
      router.watchRuntimes(manager);
      bots = new BotService({
        store: botStore,
        rebuildSettings: rebuildBotSettings,
        runtimes: bridge,
        router,
        delegation: tasks,
        // The Local Apps start below, after the Bots: what a Bot was given is passed on to them once they are there.
        ...(desktopFeatures.localApps ? { localApps: { publish: audience => localApps?.publishBot(audience) ?? Promise.resolve(), revoke: botId => localApps?.revokeBot(botId) ?? Promise.resolve() } } : {}),
        // Remote devices reach a Bot's chats by session id, and its switch decides whether they may.
        openProject: (sessionId) => manager.get(sessionId)?.projectPath,
        changed: () => remotePolicy?.notifySessionsChanged(),
        skillsChanged: botId => host?.sendToWindows(CH_BOTS_SKILLS_CHANGED, botId),
        accountLibrary: () => accountSkills?.botLibrary(),
        deleted: (botId) => { desktop.removeBot(botId); workspaceRequests.dropBot(botId); },
        teamRevoking: (botId) => teamConnector?.botChanged(botId),
        catalogFor: (configHome) => new ProjectSessionCatalog({ ...catalogOptions, configHome }),
        // The scheduler was made first; it learns of the Bots below, and is asked for these only when used.
        routines: {
          isControllerSession: (workspace, sessionId) => scheduled?.isControllerSession(workspace, sessionId) === true,
          releaseScope: (workspace) => scheduled?.releaseScope(workspace),
        },
        warn: botWarn,
      });
      scheduled?.attachBots(bots);
      host.attachBots(new BotsUi({ desktop: command => desktop.execute(command),
        watchDesktop: (bot, directory, publish) => desktop.subscribe(bot,directory,publish), service: bots,
        content: new BotContent(botStore, request => sessionCatalog.botSkillImports(request), (id, folders) => bots!.skillCatalog(id, folders)), tasks, loginItem, workspaceRequests,
        market: new BotMarketHost({store:botStore,service:bots,accountToken:()=>account.getIdToken(),accountId:()=>account.snapshot().user?.uid??undefined,changed:()=>remotePolicy?.notifySessionsChanged()}) }));
    } catch (error) {
      diagnostics.add('warn', 'host', `bots unavailable: ${sanitizeDiagnostic(error)}`);
    }
    const modelCatalogOptions = {
      configHome: productPaths.brandHome,
      globalConfigPath: productPaths.globalConfigPath,
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      catalogCredentials: async () => providerAccounts ? { providerAccounts: await providerAccounts.snapshot(), providerAccountCredentials: {}, providerAccountHome: productPaths.brandHome } : {},
    };
    const teamModels = new TeamModelCatalog({ ...modelCatalogOptions, root: join(userData, 'team-model-catalog') });
    // Where this computer cannot isolate a Bot (Windows, or Linux without bubblewrap) the connector serves nobody and says why when asked.
    if (teamBotStore) {
      try {
        const teamBinaries = () => resolveTeamBinaries({ isPackaged: app.isPackaged, resourcesPath: process.resourcesPath });
        teamConnector = new TeamConnector({
          datasetTasks: () => datasetTasks,
          service: teamsService, store: teamBotStore,
          registerVoiceHost:(uid,request)=>teamsService.voiceSeat(uid,request),
          reviewVoice: (name, reply, signal) => reviewRoomSpeech(getMainWindow(), name, reply, signal),
          ...(nativeAudio ? { replyVoice: localTeamVoice(nativeAudio, instanceId => {
            if (!teamBotStore || settings.getAudioConfigurationError()) return;
            return { global: settings.getPublic().voice ?? audioConfigurationDefaults(), voice: teamBotStore.get(instanceId).voice };
          }) } : {}),
          privateStore: new TeamPrivateStore(userData, async occurrence => cleanScheduledWork((await teamBinaries()).host, occurrence)),
          binaries: teamBinaries,
          defaultModel: () => settings.getPublic().model,
          modelRoute: selected => teamModels.teamModelRoute(selected),
          probeModel: (binding, profiles, signal, context) =>
            providerAccounts?.probeTeamAccount(binding, profiles, signal, JSON.stringify([context.uid, context.epoch])) ?? Promise.resolve(false),
          modelAccounts: async (credentialId, bindingId, profiles, probeSignal) => {
            const checkOwner = consent?.captureOwner();
            const accounts = await providerAccounts?.launch(probeSignal);
            probeSignal?.throwIfAborted();
            if (!accounts) return undefined;
            const managed = accounts.providerAccounts.accounts.filter(account => account.executionBindingId === (bindingId ?? credentialId));
            if (!managed.length) return undefined;
            const providerId = managed[0]!.providerId;
            const bindings = new Set(profiles.map(profile => profile['profile_name']));
            const candidates = accounts.providerAccounts.accounts.filter(account => account.providerId === providerId && account.enabled && bindings.has(account.executionBindingId));
            const usable = candidates.some(candidate => {
              const credential = accounts.providerAccountCredentials[candidate.accountId];
              if (!credential || credential.identity_generation !== candidate.identityGeneration) return false;
              const health = accounts.providerAccounts.health.find(value => value.accountId === candidate.accountId && value.identityGeneration === candidate.identityGeneration);
              return !health || health.status === 'ready' || health.status === 'cooling_down' && (health.cooldownUntilMs ?? Infinity) <= Date.now();
            });
            if (!usable) return undefined;
            if (consent) {
              const route = { service: 'Bot' as const, model: bindingId ?? credentialId, profiles,
                directory: { ...accounts.providerAccounts, accounts: candidates } };
              checkOwner?.();
              await consent.request(route);
              checkOwner?.();
              probeSignal?.throwIfAborted();
              consent.assert(route);
            }
            const ids = new Set(candidates.map(account => account.accountId));
            return { ...accounts, providerAccountCredentials: Object.fromEntries(Object.entries(accounts.providerAccountCredentials).filter(([id]) => ids.has(id))) };
          },
          renewModelAccount: renewProviderAccount,
          diagnostics: (event, details) => diagnostics.add('warn', 'host', diagnosticEvent(event, details)),
          // The switches of the Bots page serve the published Bots too: the Mac stays awake for them, and the login item opens the app that hosts them.
          keepAwake,
          background: () => ({ openAtLogin: loginItem.status(), keepAwake: settings.getPublic().botsKeepAwake === true, onBattery: powerMonitor.isOnBatteryPower() }),
          // Whether a published Bot answers a message nobody asked it about is judged by this Desktop's Decision service.
          decision: decisionHost,
          // The Local Apps a run may use. The host is made below, so each use asks for it.
          ...(desktopFeatures.localApps ? { localApps: {
            list: async () => (await localApps?.list()) ?? [],
            tools: allowed => localApps?.mcpTools(allowed) ?? [],
            call: (request, signal, discovered, allowed) => {
              if (!localApps) throw new Error('The Local App host is unavailable');
              return localApps.mcpCall(request, signal, discovered, allowed);
            },
          } } : {}),
          chooseFiles: async () => {
            const parent = [...mainWindows].find(window => !window.isDestroyed());
            const options = { title: 'Choose files to share with Team members', properties: ['openFile', 'multiSelections'] as Array<'openFile' | 'multiSelections'>,
              filters: [{ name: 'Text and Skill documents', extensions: ['md', 'txt', 'csv', 'json'] }] };
            const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
            return result.canceled ? [] : result.filePaths;
          },
        });
        teamsService.attachHost(teamConnector);
        // Asleep, the Mac answers nobody: the Bots are said to be offline before it sleeps and checked again when it wakes.
        powerMonitor.on('suspend', () => { void teamConnector?.rest(); });
        powerMonitor.on('resume', () => { teamConnector?.awake(); });
        powerMonitor.on('on-ac', () => { teamConnector?.powerChanged(); });
        powerMonitor.on('on-battery', () => { teamConnector?.powerChanged(); });
      } catch { diagnostics.add('warn', 'host', 'Team Bot host is unavailable'); }
    }
    if (desktopFeatures.localApps) {
      const agentRoot = join(productPaths.brandHome, 'local-apps', 'v2');
      const agentExecutor = new LocalAppAgentExecutor({
        ...modelCatalogOptions,
        root: agentRoot,
        workspaceRoot: join(productPaths.workspaceRoot, 'app-agents'),
        credentials: async (providerId, refresh, accountRequest) => {
          if (accountRequest) await renewProviderAccount(accountRequest.accountId, accountRequest.identityGeneration, accountRequest.credentialRevision);
          if (providerAccounts) {
            const launch = await providerAccounts.launch();
            if (launch.providerAccounts.accounts.some(a => a.enabled && a.executionBindingId === providerId)) {
              if (refresh && !accountRequest) throw new LocalAppAgentError('model_unavailable', 'The Agent host must request refresh for a specific account.');
              return launch;
            }
          }
          throw new LocalAppAgentError('model_unavailable', 'Configure an enabled account for the selected Agent model in settings.');
        },
        permission: (input, signal) => localApps!.promptAgentPermission(input, signal),
        question: (input, signal) => localApps!.promptAgentQuestion(input, signal),
      });
      localApps = new LocalAppHost({
        configHome: productPaths.brandHome,
        appProjectsRoot: productPaths.appProjectsRoot,
        bots: () => bots?.localAppAudiences() ?? [],
        onRemoteAccessEnded: quitIfNothingNeedsTheApp,
        accountToken: () => account.getIdToken(),
        accountId: () => account.snapshot().user?.uid ?? undefined,
        dataRequest: (input, uid) => teamsService.datasets(uid, input),
        currentConversationMode: () => host?.currentConversationMode(),
        core: new LocalAppCoreClient(resolveServerBin({ isPackaged: app.isPackaged, resourcesPath: process.resourcesPath }), productPaths.brandHome, message => diagnostics.add('warn', 'host', message)),
        resolveAuthoringBinding: async (_appId, session, source) => {
          const activeSession = settings.getPublic().activeSession ?? undefined;
          const liveDraft = bridge?.getActiveDraftSession(session, activeSession);
          const remembered = settings.getSessionTranscriptSelection(session);
          if (remembered && (remembered.catalogProjectPath !== session.projectPath
            || (source && (source.scope !== remembered.scope || source.transcriptPath !== remembered.transcriptPath)))) {
            throw new Error('The Local App session source changed');
          }
          const exact = source ?? (remembered && { scope: remembered.scope, transcriptPath: remembered.transcriptPath });
          return resolveDesktopAuthoringBinding(sessionCatalog, session, liveDraft, exact);
        },
        preload: join(moduleDirectory, '../preload/localApp.cjs'),
        nodeExecutable: process.execPath,
        bunExecutable: resolveModBunExecutable({ isPackaged: app.isPackaged, resourcesPath: process.resourcesPath, configuredPath: process.env.LINGXI_MOD_BUN_EXECUTABLE }),
        mainWindow: () => getMainWindow() ?? createWindow(),
        agentCatalog: () => agentExecutor.catalog(),
        voice: nativeAudio ?? undefined,
        onMcpChanged: () => agentExecutor.invalidateCatalog(),
        edit: async request => {
          const window = getMainWindow() ?? createWindow();
          if (!window) throw new Error('Desktop is quitting');
          presentMainWindow(window);
          // The renderer owns navigation and must apply the selected chat's bootstrap
          // before placing an edit request in its session-bound composer draft.
          window.webContents.send('lingxi:local-app:edit', request);
        },
      });
      const agentBroker = new LocalAppAgentBroker({
        datasetTasks: () => datasetTasks,
        root: agentRoot,
        workspaceRoot: join(productPaths.workspaceRoot, 'app-agents'),
        authorize: owner => localApps!.authorizeAgent(owner),
        revalidate: (owner, authorization) => localApps!.revalidateAgent(owner, authorization),
        execute: execution => agentExecutor.execute(execution),
      });
      try {
        await agentBroker.initialize();
        localApps.setAgentBroker(agentBroker);
      } catch {
        diagnostics.add('error', 'host', 'Application Agent task storage is unavailable. Existing task records were preserved.');
      }
      await localApps.initialize();
      const actionScopes = process.env.TEAM_VISUALIZATION_ACTION_SCOPES;
      if (staged && actionScopes) {
        try {
          const dispose = startVisualizationActions(parseVisualizationActionScopes(actionScopes), {
            apps: localApps,
            account: () => {
              const uid = account.snapshot().user?.uid;
              return uid ? { uid, epoch: account.sessionEpoch?.() ?? 0 } : undefined;
            },
            command: (uid, request, signal) => teamsService.datasets(uid, request, signal),
          }, () => diagnostics.add('warn', 'host', 'Visualization action needs retry'));
          shutdownController.signal.addEventListener('abort', dispose, { once: true });
        } catch {
          diagnostics.add('error', 'host', 'Visualization action configuration is invalid');
        }
      }
      if (localApps.remoteConfiguration().configured) {
        try {
          const ice = parseRtcIceServers(process.env.LINGXI_LOCAL_APP_ICE_SERVERS
            ? JSON.parse(process.env.LINGXI_LOCAL_APP_ICE_SERVERS)
            : [...DEFAULT_STUN_URLS]);
          if (!ice) throw new Error('Invalid ICE configuration');
          const appHost = localApps;
          const peers = new PeerHost({
            createWindow: () => createRtcWindow({ preload: join(moduleDirectory, '../preload/remoteRtc.cjs'), load: rendererPage('remote-rtc.html') }),
            diagnostics: remoteDiagnostics,
          });
          appHost.setRemoteRtc(new LocalAppRtc({
            peerHost: peers,
            current: run => appHost.remoteCurrent(run),
            resource: (run, request) => appHost.remoteResource(run, request),
            iceServers: ice,
          }));
        } catch {
          diagnostics.add('warn', 'host', 'Local App WebRTC configuration is unavailable; HTTPS access remains available.');
        }
      }
    }
  }
  for (const result of await guestPartitionsReady) {
    if (result.status === 'rejected') {
      diagnostics.add('warn', 'host', `inline content setup failed: ${sanitizeDiagnostic(result.reason)}`);
    }
  }
  deepLinkProjects = () => settings.getPublic().projects;
  resolveDeepLinkSession = async (sessionId, requestedPath, requestedKey) => {
    if (!isSessionId(sessionId)) return undefined;
    sessionId = sessionId.toLowerCase();
    const owner = settings.conversationSpaces.findBySessionId(sessionId);
    const scheduledOwner = settings.scheduledSessionWorkspace(sessionId);
    const projectPath = owner?.projectPath ?? scheduledOwner?.projectPath;
    if (!projectPath || (requestedPath && requestedPath !== projectPath)) return undefined;
    const workspaceKey = scheduledOwner ? 'scheduled' : owner!.projectId === null
      ? 'global' : workspaceLinkKey(owner!.projectId);
    if (requestedKey && requestedKey !== workspaceKey) return undefined;
    const mode = owner?.mode ?? bridge?.get(sessionId)?.sessionMode ?? (await sessionCatalog.find(projectPath, sessionId))?.mode;
    return mode ? { projectPath, workspaceKey, mode } : undefined;
  };
  deepLinks.register();
  desktopUpdates = installDesktopUpdates({
    currentVersion: app.getVersion(),
    manifestUrl: desktopUpdateManifestUrl,
    preferencePath: join(userData, 'desktop-update-reminder.json'),
    onError: error => diagnostics.add('warn', 'host', `Desktop update check failed: ${sanitizeDiagnostic(error)}`),
  });
  // Wait for local account storage before choosing a draft namespace, including offline starts.
  await account.execute({ type: 'status' });
  host.enableComposerDrafts(userData, JSON.stringify([accountConfig.projectId, diagnosticAccountScope]));
  // Read once, here: the system says "opened at login" only for the start that it did.
  if (!loginItem.openedInBackground()) createWindow();
  marketplaceSeedStopped = seedDefaultPluginMarketplaces({
    brandHome: productPaths.brandHome,
    signal: shutdownController.signal,
    pluginAdmin: command => sessionCatalog.projectSettings(app.getPath('home'), { type: 'plugin_admin', command }, shutdownController.signal),
    onAdded: () => {
      const active = settings.getPublic().activeSession;
      const runtime = active && bridge?.get(active.sessionId);
      if (runtime?.connectionState.status === 'connected') {
        void runtime.dispatchCommand({ type: 'plugin_admin', command: { action: 'get_catalog' } }).catch(() => undefined);
      }
    },
    onError: (source, error) => diagnostics.add('warn', 'host', `Could not register the default marketplace ${source}: ${sanitizeDiagnostic(error)}`),
  }).catch(error => {
    if (!shutdownController.signal.aborted) diagnostics.add('warn', 'host', `Default plugin marketplaces could not be loaded: ${sanitizeDiagnostic(error)}`);
  });
  if (app.isPackaged) {
    desktopUpdates.start();
    powerMonitor.on('resume', () => { void desktopUpdates?.check(); });
  }

  const foregroundRestore = host.restoreConversationNavigation().catch((error: unknown) => {
    diagnostics.add('error', 'host', sanitizeDiagnostic(error));
  });
  // Scheduled-task controllers are engine sessions too. Started beside the
  // restored chat, every runtime contended for CPU, disk and the credential
  // broker; start them once the foreground chat is up, or after a bound so a
  // stuck restore cannot hold the schedule.
  let scheduledStarted = false;
  const startScheduled = (): void => {
    if (scheduledStarted || shutdownState !== 'running') return;
    scheduledStarted = true;
    scheduled?.start();
  };
  const scheduledFallback = setTimeout(startScheduled, 10_000);
  void foregroundRestore.then(() => {
    resolveDeepLinkReady();
    clearTimeout(scheduledFallback);
    startScheduled();
  });

  app.on('activate', (_event, hasVisibleWindows) => {
    if (shutdownState !== 'running') return;
    const window = getMainWindow();
    if (!window) createWindow();
    else if (!hasVisibleWindows || (!BrowserWindow.getFocusedWindow() && (window.isMinimized() || !window.isVisible()))) {
      presentMainWindow(window);
    }
  });

  });

  app.on('second-instance', () => {
  const window = getMainWindow() ?? (host ? createWindow() : undefined);
  if (!window) return;
  presentMainWindow(window);
  });

  app.on('window-all-closed', quitIfNothingNeedsTheApp);

  let metadataQuitPending = false;
  function deferQuitForMetadata(event: { preventDefault(): void }): boolean {
    if (metadataQuitPending) { event.preventDefault(); return true; }
    const manager = bridge;
    if (shutdownState !== 'running' || !manager?.hasActiveMetadata) return false;
    event.preventDefault();
    metadataQuitPending = true;
    void (async () => {
      try {
        if (!await manager.waitForMetadataIdle()) {
          shutdownDiagnostics?.add('warn', 'host', 'Quit deferred while a session metadata writer is still active.');
          // A late write can reach will-quit after the last window closed.
          const window = getMainWindow() ?? createWindow();
          if (window) presentMainWindow(window);
          const options = {
            type: 'warning' as const,
            message: nativeTr('native_quit_pending_message'),
            detail: nativeTr('native_quit_pending_detail'),
            buttons: [nativeTr('common_cancel'), nativeTr('native_quit_retry')],
            cancelId: 0, defaultId: 0, noLink: true,
          };
          const result = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
          if (result.response !== 1) return;
        }
      } catch (error) {
        shutdownDiagnostics?.add('error', 'host', `Quit deferred: ${sanitizeDiagnostic(error)}`);
        return;
      } finally {
        metadataQuitPending = false;
      }
      // Re-enter Electron so new writes and window vetoes are checked again.
      app.quit();
    })();
    return true;
  }
  app.on('before-quit', deferQuitForMetadata);

  // Renderers can still invoke IPC or cancel the quit while their windows close.
  // Electron emits will-quit only after those windows have finished closing.
  app.on('will-quit', (event) => {
  if (shutdownState === 'drained' || deferQuitForMetadata(event)) return;
  event.preventDefault();
  if (shutdownState === 'draining') return;
  shutdownState = 'draining';
  bridge?.closeMetadataAdmission();
  shutdownController.abort();
  // Quitting ends the service, unlike closing the window: the published Bots are said to be offline first, then Teams stops.
  const currentStopTeams = stopTeams, currentTeamConnector = teamConnector;
  stopTeams = undefined; teamConnector = undefined;
  desktopUpdates?.dispose();
  desktopUpdates = null;
  // Close admission now, but retain the catalog until in-flight credential
  // publications finish. Host teardown must not poison their durable state.
  const providerAccountsStopped = disposeProviderAccounts?.() ?? Promise.resolve();
  const catalogStopped = host?.dispose(providerAccountsStopped) ?? Promise.resolve();
  host = null;
  notifier?.dispose();
  notifier = null;
  const currentLocalApps = localApps;
  localApps = null;
  const currentGit = git;
  git = null;
  const currentTerminals = terminals;
  terminals = null;
  voiceOverlay?.dispose();
  voiceOverlay = null;
  const currentAudio = nativeAudio;
  nativeAudio = null;
  const currentBridge = bridge;
  const currentBrowser = browserIntegration;
  browserIntegration = null;
  bridge = null;
  const currentRemote = remoteControl;
  remoteControl = null;
  clearInterval(remotePolicyTimer);
  remotePolicyTimer = undefined;
  remoteGateway?.dispose();
  remoteGateway = null;
  remotePush = null;
  remoteUi = null;
  remotePolicy = null;
  bots = null;
  botTasks = null;
  const currentBotRouter = botRouter;
  botRouter = null;
  const shutdownPhases: Array<[string, () => Promise<void>]> = [
    ['teams', async () => { try { await currentTeamConnector?.rest(); } finally { currentStopTeams?.(); } }],
    ['provider_accounts', () => providerAccountsStopped],
    ['default_marketplaces', () => marketplaceSeedStopped ?? Promise.resolve()],
    ['session_catalog', () => catalogStopped],
    ['im_channels', () => imChannels?.dispose() ?? Promise.resolve()],
    ['bot_router', () => currentBotRouter?.dispose() ?? Promise.resolve()],
    ['browser', () => currentBrowser?.close() ?? Promise.resolve()],
    ['local_apps', () => currentLocalApps?.dispose() ?? Promise.resolve()],
    ['git', () => currentGit?.dispose() ?? Promise.resolve()],
    ['terminals', () => currentTerminals?.dispose() ?? Promise.resolve()],
    ['audio', () => currentAudio?.dispose() ?? Promise.resolve()],
    ['bridge', async () => { try { await currentBridge?.dispose(); } finally { await dailyUsageStore?.flush(); } }],
    ['remote', () => currentRemote?.dispose() ?? Promise.resolve()],
  ];
  void Promise.allSettled(shutdownPhases.map(async ([phase, dispose]) => {
    const started = Date.now();
    const record = (status: string): void => shutdownDiagnostics?.add('info', 'host', JSON.stringify({
      event: 'shutdown_phase', phase, status, durationMs: Date.now() - started,
    }));
    record('started');
    try { await dispose(); record('completed'); }
    catch (error) { record('failed'); throw error; }
  })).finally(async () => {
    const started = Date.now();
    const record = (status: string): void => shutdownDiagnostics?.add('info', 'host', JSON.stringify({
      event: 'shutdown_phase', phase: 'conversation_spaces', status, durationMs: Date.now() - started,
    }));
    record('started');
    try { await flushConversationSpaces?.(); record('completed'); }
    catch (error) {
      record('failed');
      shutdownDiagnostics?.add('error', 'host', `Conversation state flush failed: ${sanitizeDiagnostic(error)}`);
    } finally {
      try { await shutdownDiagnostics?.flush(); }
      finally {
        shutdownState = 'drained';
        app.quit();
      }
    }
  });
  });
