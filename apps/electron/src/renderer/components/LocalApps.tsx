import { coalescedRefresh, localAppLogFormatter, watchLocalAppLogs } from '../bridge/localAppRefresh';
import { desktopFeatures } from '../../shared/releaseFeatures.js';
import { ErrorBanner } from './ErrorBanner';
import { Icon } from './Icon';
import { LocalAppDataSettings } from './LocalAppDataSettings';
import { LocalAppPublish } from './LocalAppPublish';
import { desktopHost } from '../bridge/bridgeConnection';
import { localAppErrorMessage } from '../bridge/localAppErrors';
import { useI18n } from '../i18n/useI18n';
import { tr } from '../i18n/locale';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { DesktopLocalApp, LocalAppLog, LocalAppPhase, LocalAppVersion } from '../../shared/localApps';
import { localAppDataSchemaVersion } from '../../shared/localApps';
import type { ToolRunItem } from '../model/runItem';
import { localAppReference } from '../model/localAppReference';
import { useT } from '../theme/ThemeContext';
import { LocalAppAgentQuestions, LocalAppAgentSettingsDialog } from './LocalAppAgentSettings';
import { BotReachList } from './BotReachList';

function appsApi() { const api = desktopHost()?.localApps; if (!api) throw new Error('Desktop application host is unavailable'); return api; }
const phaseLabels: Record<LocalAppPhase, string> = { stopped: 'desktop_apps_ready', installing: 'desktop_apps_installing', building: 'desktop_apps_building', starting: 'desktop_apps_starting', running: 'desktop_apps_running', stopping: 'desktop_apps_stopping', failed: 'desktop_apps_attention' };
export function AppsGlyph({ size = 20 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1.8"/><rect x="14" y="3" width="7" height="7" rx="1.8"/><rect x="3" y="14" width="7" height="7" rx="1.8"/><rect x="14" y="14" width="7" height="7" rx="1.8"/></svg>;
}
export function LocalAppsTopBar({ title = tr('apps_title'), actions, onOpenMarket }: { title?: string; actions?: ReactNode; onOpenMarket?: () => void }) {
  const t = useT();
  return <header className="drag-region desktop-topbar local-app-topbar" style={{
    '--toolbar-material': t.sidebarBg, '--topbar-action-color': t.text3,
    '--topbar-action-hover-color': t.text, '--topbar-action-focus': t.surfaceHover,
    '--topbar-action-ring': t.borderStrong,
  } as CSSProperties}>
    <span className="local-app-topbar-title">{title}</span>
    {actions}
    {onOpenMarket && <button type="button" className="no-drag desktop-topbar-action local-app-market-button"
      aria-label="Market · Open in browser" title="Market · Open in browser" onClick={onOpenMarket}>
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" aria-hidden="true">
        <path d="M3 10h18l-2-6H5l-2 6Z"/><path d="M3 10v2a3 3 0 0 0 6 0 3 3 0 0 0 6 0 3 3 0 0 0 6 0v-2M5 15v6h14v-6M10 21v-5h4v5M9 10l1-6m5 6-1-6"/>
      </svg>
    </button>}
  </header>;
}
export function LocalApps({ visible, onCreate, onDevelopmentBlocked, canDevelop }: { sidebarTarget?: HTMLElement | null; visible: boolean; onCreate: () => void; onDevelopmentBlocked: () => void; canDevelop: boolean }) {
  const t = useT();
  const { locale } = useI18n();
  const [publication, setPublication] = useState<DesktopLocalApp>();
  const [apps, setApps] = useState<DesktopLocalApp[]>([]);
  const [remoteSettings, setRemoteSettings] = useState<Record<string, boolean>>({});
  const [remoteConfigured, setRemoteConfigured] = useState(false);
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [agentSettings, setAgentSettings] = useState<string | null>(null);
  const [logs, setLogs] = useState<LocalAppLog[]>([]);
  const [versions, setVersions] = useState<LocalAppVersion[]>([]);
  const request = useRef(0);
  const reportedErrors = useRef(new Map<string, string>());
  const dismissError = useCallback(() => setError(''), []);
  useEffect(() => {
    if (!visible) return;
    const current = new Map(apps.filter(app => app.error).map(app => [app.id, app.error!]));
    const fresh = apps.filter(app => app.error && reportedErrors.current.get(app.id) !== app.error);
    reportedErrors.current = current;
    if (fresh.length) setError(fresh.map(app => `${app.name}: ${app.error}`).join('\n'));
  }, [apps, visible]);
  const refresh = useMemo(() => coalescedRefresh(async token => {
    if (request.current !== token) return;
    try {
      const [rows, releases, sharing, configuration] = await Promise.all([appsApi().list(), selected ? appsApi().versions(selected) : Promise.resolve([]), appsApi().remoteSettings(), appsApi().remoteConfiguration()]);
      if (request.current === token) { setApps(rows); setVersions(releases); setRemoteSettings(sharing); setRemoteConfigured(configuration.configured); }
    } catch (error) { if (request.current === token) setError(localAppErrorMessage(error)); }
  }, () => ++request.current), [selected, canDevelop]);
  useEffect(() => {
    setLogs([]);
    if (!visible || !selected || !desktopHost()?.localApps) return;
    return watchLocalAppLogs(appsApi(), selected, setLogs, error => setError(localAppErrorMessage(error)));
  }, [selected, visible]);
  useEffect(() => {
    if (!visible || !desktopHost()?.localApps) return;
    void refresh(); const unsubscribe = appsApi().onChanged(() => { void refresh(); });
    return () => { request.current++; unsubscribe(); };
  }, [visible, refresh]);
  const act = async (id: string, operation: () => Promise<unknown>) => {
    setBusy(id); setError('');
    try { await operation(); await refresh(); } catch (error) { setError(localAppErrorMessage(error)); }
    finally { setBusy(null); }
  };
  const requireDevelopment = (): boolean => {
    if (canDevelop) return true;
    onDevelopmentBlocked();
    return false;
  };
  const filtered = apps.filter(app => `${app.name} ${app.summary}`.toLocaleLowerCase(locale).includes(query.trim().toLocaleLowerCase(locale)));
  const selectedApp = apps.find(app => app.id === selected);
  return <>
    {visible && <ErrorBanner bridge={{ error: error || null, clearError: dismissError }}/>}
    <section className="local-app-library" aria-label={tr('apps_title')} style={{ '--apps-background': t.stageBg, '--apps-text': t.text, '--apps-muted': t.text3, '--apps-surface': t.surface, '--apps-border': t.border, '--apps-accent': t.accent, '--apps-tint': t.accentBg, '--apps-ok': t.ok, '--apps-error': t.danger } as CSSProperties}>
    <header className="local-app-library-header"><h1>{tr('apps_library')}</h1><button className="local-app-create-primary" onClick={onCreate}><Icon name="plus" size={16} />{tr('apps_create')}</button></header>
    <div className="local-app-library-toolbar">
      <label className="local-app-search"><Icon name="search" size={16}/><span className="sr-only">{tr('desktop_apps_search')}</span><input type="search" placeholder={tr('desktop_apps_search')} value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === 'Escape') setQuery(''); }}/></label>
      <button type="button" onClick={() => { dismissError(); void refresh(); }}>{tr('apps_refresh')}</button>
    </div>
    {!apps.length && !error ? <div className="local-app-empty"><AppsGlyph size={38}/><h2>{tr('desktop_apps_empty_title')}</h2><p>{tr('desktop_apps_empty_body')}</p><button onClick={onCreate}>{tr('desktop_apps_start_creating')}</button></div> : <div className="local-app-grid">
      {filtered.map(app => {
        const migrationNotice = app.dataMigrationRequired && app.currentRevision !== undefined
          ? tr('desktop_apps_migration_pending', app.revision, app.currentRevision) : undefined;
        const migrationNoticeId = `local-app-migration-${app.id}`;
        return <article className="local-app-tile" key={app.id}>
        <button className="local-app-tile-open" aria-describedby={migrationNotice ? migrationNoticeId : undefined} onClick={() => void act(app.id, () => appsApi().open(app.id))} disabled={busy === app.id}>
          <span className="local-app-avatar">{Array.from(app.name)[0]?.toLocaleUpperCase(locale)}</span><h2>{app.name}</h2><p>{app.summary || tr('desktop_apps_fallback_summary')}</p>
        </button>
        {app.phase !== 'stopped' && <div className="local-app-tile-footer"><span className="local-app-phase" data-phase={app.phase}>{tr(phaseLabels[app.phase])}</span></div>}
        {remoteSettings[app.id] && <p className="local-app-update">{tr('desktop_apps_remote_shared')}</p>}
        {migrationNotice
          ? <p id={migrationNoticeId} className="local-app-update">{migrationNotice}</p>
          : app.runningRevision && app.runningRevision !== app.revision
            ? <p className="local-app-update">{tr('desktop_apps_update', app.revision)}</p> : null}
        <div className="local-app-actions"><button disabled={Boolean(canDevelop && app.marketOrigin && !app.authoring?.sourceDirectory && !app.manifest.remix?.allowed)} onClick={() => { if (requireDevelopment()) void act(app.id, () => app.marketOrigin && !app.authoring?.sourceDirectory ? appsApi().remix(app.id) : appsApi().edit(app.id)); }}>{app.marketOrigin && !app.authoring?.sourceDirectory && canDevelop ? 'Customize' : tr('desktop_modify')}</button>
          {app.manifest.capabilities?.includes('agent') && <button onClick={() => setAgentSettings(app.id)}>Agent</button>}
          <details><summary aria-label={`Manage ${app.name}`}><Icon name="more" size={17} /></summary><div className="local-app-menu">
            <span className="local-app-menu-version">v{app.revision}</span>
            <button onClick={() => { setSelected(selected === app.id ? null : app.id); }}>{tr('desktop_logs')}</button>
            <button onClick={() => void act(app.id, () => appsApi().restart(app.id))}>{tr('desktop_restart')}</button>
            <button onClick={() => void act(app.id, () => appsApi().stop(app.id))}>{tr('desktop_stop')}</button>
            <button onClick={() => void act(app.id, () => appsApi().repair(app.id))}>{tr('desktop_apps_repair')}</button>
            <button onClick={() => void act(app.id, () => appsApi().openData(app.id))}>Open data folder</button>
            <label><input type="checkbox" checked={app.background} onChange={event => void act(app.id, () => appsApi().setBackground(app.id, event.target.checked))}/> {tr('desktop_apps_background')}</label>
            <label><input type="checkbox" checked={remoteSettings[app.id] === true} disabled={busy === app.id || (!remoteConfigured && !remoteSettings[app.id])} onChange={event => void act(app.id, () => appsApi().setRemoteAccess(app.id, event.target.checked))}/> {tr('desktop_apps_remote_access')}</label>
            <button onClick={() => { if (requireDevelopment()) setPublication(app); }}>Publish to market…</button>
            {app.marketOrigin && !app.marketOrigin.remixedFrom && <button onClick={() => void act(app.id, () => appsApi().marketInstall(app.marketOrigin!.appId, app.id, app.revision))}>Check for update</button>}
            {(!app.marketOrigin || app.authoring?.sourceDirectory) && <button onClick={() => { if (requireDevelopment()) void act(app.id, () => appsApi().restoreSource(app.id)); }}>Restore source copy</button>}
            {app.manifest.remix?.allowed && <button onClick={() => { if (requireDevelopment()) void act(app.id, () => appsApi().remix(app.id)); }}>Create a custom copy</button>}
            <button onClick={() => void act(app.id, () => appsApi().revoke(app.id))}>{tr('desktop_apps_revoke')}</button>
            <button className="local-app-delete" onClick={() => void act(app.id, () => appsApi().remove(app.id))}>{tr('desktop_apps_delete')}</button>
          </div></details>
        </div>
      </article>;
      })}
    </div>}
    {apps.length > 0 && !filtered.length && <p className="local-app-no-results">{tr('desktop_apps_no_results', query)}</p>}
    {selected && <aside className="local-app-logs" aria-label={tr('desktop_apps_logs')}><header><strong>{selectedApp?.name ?? tr('desktop_app')} · {tr('desktop_logs')}</strong><button onClick={() => setSelected(null)} aria-label={tr('desktop_close_logs')}>×</button></header>
      <h3>Versions</h3><p>Switching code keeps application data. Data format changes require a verified migration.</p>
      {versions.map(version => {
        const current = selectedApp?.currentRevision;
        const schema = selectedApp?.dataSchemaVersion;
        const active = current === version.revision;
        const migrationRequired = schema !== undefined && localAppDataSchemaVersion(version.manifest) !== schema;
        return <div key={version.revision} className="local-app-actions">
          <span>v{version.revision} · {new Date(version.createdAtMs).toLocaleString(locale)}{active ? ' · Current' : ''}</span>
          {migrationRequired
            ? <span>{tr('desktop_apps_migration_required')}</span>
            : <button disabled={busy === selected || current === undefined || active}
                onClick={() => current !== undefined && void act(selected, () => appsApi().useVersion(selected, version.revision, current))}>Use version</button>}
        </div>;
      })}
      <h3>Permissions</h3><p>{selectedApp?.grants.join(', ') || 'No capabilities granted for the latest release.'}</p>
      {apps.filter(app => app.id === selected && Object.keys(app.manifest.dataBindings ?? {}).length > 0).map(app =>
        <LocalAppDataSettings key={app.id + ':' + app.revision} app={app} api={appsApi()}/>)}
      <BotReachList target={{ kind: 'localApp', appId: selected }}/>
      <h3>{tr('desktop_logs')}</h3><pre>{logs.length ? <LogLines logs={logs} locale={locale}/> : tr('desktop_apps_log_empty')}</pre></aside>}
    {publication && <LocalAppPublish key={publication.id} app={publication} canDevelop={canDevelop} onClose={() => setPublication(undefined)}/>}
    {agentSettings && apps.find(app => app.id === agentSettings) && <LocalAppAgentSettingsDialog key={agentSettings} app={apps.find(app => app.id === agentSettings)!} onClose={() => setAgentSettings(null)} onSaved={() => void refresh()}/>}
    <LocalAppAgentQuestions/>
  </section></>;
}

function LogLines({ logs, locale }: { logs: LocalAppLog[]; locale: string }) {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const format = useMemo(() => localAppLogFormatter(locale, zone), [locale, zone]);
  return <>{logs.map((line, index) => <Fragment key={`${line.runId}:${line.sequence}`}>
    {index > 0 && '\n'}{format(line)}
  </Fragment>)}</>;
}

export function LocalAppCard({ item }: { item: ToolRunItem }) {
  const t = useT();
  const app = desktopFeatures.localApps ? localAppReference(item) : null;
  const [error, setError] = useState('');
  const [opening, setOpening] = useState(false);
  const openingRef = useRef(false);
  if (!app) return null;
  return <div className="local-app-chat-card" style={{
    '--apps-text': t.text, '--apps-muted': t.text2, '--apps-surface': t.surface,
    '--apps-border': t.border, '--apps-accent': t.accent, '--apps-accent-bg': t.accentBg,
    '--apps-hover': t.surfaceHover, '--apps-error': t.danger,
  } as CSSProperties}>
    <span className="local-app-chat-icon"><AppsGlyph size={20}/></span>
    <div className="local-app-chat-info">
      <strong>{app.name}</strong>
      {app.summary && <p>{app.summary}</p>}
    </div>
    <button type="button" disabled={opening} aria-busy={opening} aria-label={tr(opening ? 'desktop_opening_app_named' : 'desktop_open_app_named', app.name)} onClick={async () => {
      if (openingRef.current) return;
      openingRef.current = true;
      setOpening(true); setError('');
      try { await appsApi().open(app.id); }
      catch (error) { setError(error instanceof Error ? error.message : String(error)); }
      finally { openingRef.current = false; setOpening(false); }
    }}>{opening ? tr('desktop_opening') : tr('desktop_open_app')}</button>
    {error && <p className="local-app-chat-error" role="alert">{error}</p>}
  </div>;
}
