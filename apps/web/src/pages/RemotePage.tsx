import { teamsFeatures } from '../../../../packages/teams/releaseFeatures.js';
import { DecisionSettings } from '../remote/DecisionSettings';
import { useEffect, useState, type ReactNode } from 'react';
import type { User } from 'firebase/auth';
import { navigateTo, parseRemoteBotRoute, parseRemoteRoute, remoteBotRoute, remoteSessionRoute, type AppRoute } from '../app/router';
import type { Locale } from '../utils/locale';
import { BotList, BotPage } from '../remote/Bots';
import { ConnectionScreen } from '../remote/ConnectionScreen';
import { HostList } from '../remote/HostList';
import { LocalApps } from '../remote/LocalApps';
import { SessionList } from '../remote/SessionList';
import { t } from '../remote/strings';
import { browserDeviceName } from '../remote/deviceKey';
import {
  getDeviceKeys,
  supportsRemoteCrypto,
  useConnectionState,
  useHosts,
  usePersistentPairing,
  usePins,
  useRemoteHost,
  useRtdb,
} from '../remote/useRemote';
import '../remote/remote.css';

interface RemotePageProps {
  locale: Locale;
  route: AppRoute;
  user: User | null | undefined;
}

function signInHref(): string {
  return `/login/remote?next=${encodeURIComponent(window.location.pathname)}`;
}

/** Remote Control: the signed-in user's computers, their sessions, and one session at a time. */
export default function RemotePage({ locale, route, user }: RemotePageProps) {
  const [crypto, setCrypto] = useState<boolean | undefined>(undefined);
  const persistent = usePersistentPairing();

  useEffect(() => {
    // The strict policy is set for the exact paths /remote and /remote/**; a differently-cased URL would load without it.
    const prefix = /^\/remote(?=\/|$)/iu.exec(window.location.pathname)?.[0];
    if (prefix !== undefined && prefix !== '/remote') {
      window.location.replace(`/remote${window.location.pathname.slice(prefix.length)}${window.location.search}${window.location.hash}`);
    }
  }, []);

  useEffect(() => {
    let live = true;
    void supportsRemoteCrypto().then((ok) => live && setCrypto(ok));
    return () => {
      live = false;
    };
  }, []);

  return (
    <div className="workspace-web-surface rc-workspace">
      {!persistent ? <p className="rc-banner" role="status">{t(locale, 'storageUnavailable')}</p> : null}
      {user && crypto === true ? <SignedIn key={user.uid} uid={user.uid} locale={locale} route={route} /> : (
        <div className="rc-main">
          {user === undefined || crypto === undefined ? (
            <p className="rc-note" role="status">{t(locale, 'loading')}</p>
          ) : crypto === false ? (
            <section className="rc-panel" role="alert"><p>{t(locale, 'unsupportedBrowser')}</p></section>
          ) : (
            <section className="rc-panel">
              <h2>{t(locale, 'signedOutTitle')}</h2>
              <p>{t(locale, 'signedOutBody')}</p>
              <div className="rc-actions">
                <a className="button primary" href={signInHref()}>{t(locale, 'signIn')}</a>
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
}

function SignedIn({ uid, locale, route }: { uid: string; locale: Locale; route: AppRoute }) {
  const rtdb = useRtdb(uid);
  const hosts = useHosts(uid, rtdb);
  const target = parseRemoteRoute(route);
  const botTarget = parseRemoteBotRoute(route);
  const [SessionView, setSessionView] = useState<typeof import('../remote/SessionView').SessionView>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const needsSession = target !== null && !SessionView;
  useEffect(() => {
    if (!needsSession) return;
    // Load alongside the connection, including for direct links. Keep the device pane usable on failure.
    let active = true;
    setLoadFailed(false);
    void import('../remote/SessionView').then(
      module => { if (active) setSessionView(() => module.SessionView); },
      () => { if (active) setLoadFailed(true); },
    );
    return () => { active = false; };
  }, [needsSession, retry]);
  const [chosen, setChosen] = useState<string | null>(null);
  const hostId = target?.hostId ?? botTarget?.hostId ?? chosen;
  const remote = useRemoteHost(uid, rtdb, hostId);
  const state = useConnectionState(remote?.connection ?? null);
  const [pinVersion, setPinVersion] = useState(0);
  const [forgetFailed, setForgetFailed] = useState<string>();
  const pins = usePins(`${pinVersion}:${hostId}:${state?.phase}`);
  const usable = remote !== null && state !== null
    && (state.phase === 'ready' || (state.everReady && state.phase === 'reconnecting'));
  const hostName = hosts.hosts.find((host) => host.hostId === hostId)?.name ?? state?.host?.name ?? hostId;
  const detailRoute = target !== null || botTarget !== null;
  const selectHost = (id: string): void => {
    setChosen(id);
    if (route !== '/remote') navigateTo('/remote');
  };
  const leave = (): void => {
    setChosen(null);
    navigateTo('/remote');
  };
  const forget = (id: string): void => {
    void getDeviceKeys().unpair(id).then(() => {
      setForgetFailed(previous => previous === id ? undefined : previous);
      setPinVersion(version => version + 1);
    }, () => setForgetFailed(id));
    if (id === hostId) leave();
  };

  const openSession = (sessionId: string): void => {
    if (hostId !== null) navigateTo(remoteSessionRoute(hostId, sessionId));
  };

  const detail = (): ReactNode => {
    if (hostId === null) return (
      <div className="rc-device-placeholder"><p>{t(locale, 'computersIntro')}</p></div>
    );
    if (remote === null || state === null) return (
      <div className="rc-main"><p className="rc-note" role="status">{t(locale, 'loading')}</p></div>
    );
    if (!usable) return (
      <div className="rc-main">
        <ConnectionScreen locale={locale} hostName={hostName ?? hostId} state={state}
          connection={remote.connection} onLeave={leave} onForget={() => forget(hostId)} />
      </div>
    );
    const toComputer = () => selectHost(hostId);
    if (target !== null) {
      if (!SessionView) return (
        <div className="rc-main">{loadFailed
          ? <div role="alert"><p>{t(locale, 'sessionLoadFailed')}</p>
              <button className="button" type="button" onClick={() => setRetry(n => n + 1)}>{t(locale, 'retry')}</button></div>
          : <p className="rc-note" role="status">{t(locale, 'loading')}</p>}</div>
      );
      return (
        <SessionView
          uid={uid}
          key={`${uid}:${hostId}:${target.sessionId}`}
          locale={locale}
          client={remote.client}
          sessionId={target.sessionId}
          hostId={hostId}
          connection={state}
          deviceName={browserDeviceName()}
          onBack={() => {
            // A Bot's chat goes back to its Bot, when this browser knows which; one opened by its address goes to the computer.
            const botId = remote.client.botOfThread(target.sessionId);
            if (botId === undefined) toComputer();
            else navigateTo(remoteBotRoute(hostId, botId));
          }}
        />
      );
    }
    if (botTarget !== null) {
      return (
        <div className="rc-main"><BotPage
          key={`${uid}:${hostId}:bots:${botTarget.botId}`}
          locale={locale}
          client={remote.client}
          hostName={hostName ?? hostId}
          botId={botTarget.botId}
          connection={state}
          onBack={toComputer}
          onOpenSession={openSession}
        /></div>
      );
    }
    return <DeviceOverview key={hostId} locale={locale} hostId={hostId} hostName={hostName ?? hostId}
      remote={remote} ready={state.phase === 'ready'} onDisconnect={leave} />;
  };

  return (
    <div className="rc-device-workspace">
      {forgetFailed && <p className="rc-banner" role="alert">
        {t(locale, 'forgetFailed')} <button type="button" className="rc-link" onClick={() => forget(forgetFailed)}>{t(locale, 'retry')}</button>
      </p>}
      <div className="rc-device-split" data-pane={detailRoute ? 'detail' : hostId === null ? 'list' : 'overview'}>
        <HostList locale={locale} hosts={hosts} pins={pins} selectedHostId={hostId}
          onConnect={selectHost} onForget={forget} onRetry={hosts.retry}>
          {usable && remote ? <SessionList locale={locale} client={remote.client} currentSession={target?.sessionId}
            botId={botTarget?.botId} onOpen={openSession} /> : null}
        </HostList>
        <div className="rc-device-detail">{detail()}</div>
      </div>
    </div>
  );
}

function DeviceOverview({ locale, hostId, hostName, remote, ready, onDisconnect }: {
  locale: Locale;
  hostId: string;
  hostName: string;
  remote: NonNullable<ReturnType<typeof useRemoteHost>>;
  ready: boolean;
  onDisconnect(): void;
}) {
  const [view, setView] = useState<'bots' | 'apps' | 'decision'>('bots');
  return (
    <div className="rc-main">
      <div className="rc-crumb">
        <h2>{hostName}</h2>
        <button type="button" className="rc-link" onClick={onDisconnect}>{t(locale, 'disconnect')}</button>
      </div>
      <nav className="rc-view-switch" aria-label={t(locale, 'remoteViews')}>
        <button type="button" className="control-chip" aria-current={view === 'bots' ? 'page' : undefined}
          onClick={() => setView('bots')}>{t(locale, 'bots')}</button>
        {teamsFeatures.localApps && <button type="button" className="control-chip" aria-current={view === 'apps' ? 'page' : undefined}
          onClick={() => setView('apps')}>{t(locale, 'apps')}</button>}
        <button type="button" className="control-chip" aria-current={view === 'decision' ? 'page' : undefined}
          onClick={() => setView('decision')}>Decision</button>
      </nav>
      {view === 'bots' && <BotList locale={locale} client={remote.client} onOpen={botId => navigateTo(remoteBotRoute(hostId, botId))} />}
      {teamsFeatures.localApps && view === 'apps' && <LocalApps connection={remote.connection} locale={locale} ready={ready} />}
      {view === 'decision' && (ready
        ? <DecisionSettings locale={locale} connection={remote.connection} />
        : <p role="status">{t(locale, 'reconnecting')}</p>)}
    </div>
  );
}
