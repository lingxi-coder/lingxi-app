import './ComputerUse.css';
import { useI18n } from '../../../i18n/useI18n';
import { desktopHost } from '../../../bridge/bridgeConnection';
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useT } from '../../../theme/ThemeContext';
import { Icon } from '../../Icon';
import { BotDesktop } from '../../BotDesktop';
import type { SettingsScreenProps } from '../SettingsScreen';
import { Toggle } from '../primitives';
import { BrowserSettings, PermissionSelect } from './ComputerUseBrowser';
import { browserDefinition } from '../../../../shared/browserCatalog';
import { useComputerSettings, type ComputerSettingsController } from './useComputerSettings';
import type { ComputerApplicationPermission } from '../../../../shared/computerSettings';

function ApplicationIcon({ bundleId, fallback }: { bundleId: string; fallback: ReactNode }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    void desktopHost()?.applicationIcon?.get(bundleId).then((icon) => {
      if (active && icon?.startsWith('data:image/png;base64,')) setUrl(icon);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [bundleId]);
  return url
    ? <img src={url} alt="" width={44} height={44} draggable={false} onError={() => setUrl(null)} />
    : <>{fallback}</>;
}

function ControlRow({ icon, title, description, children }: {
  icon: ReactNode; title: string; description: ReactNode; children: ReactNode;
}) {
  return (
    <div className="computer-use-control-row">
      <span className="computer-use-app-icon" aria-hidden="true">{icon}</span>
      <div className="computer-use-row-copy">
        <div className="computer-use-row-title">{title}</div>
        <div className="computer-use-row-description">{description}</div>
      </div>
      <div className="computer-use-row-action">{children}</div>
    </div>
  );
}

/** Device settings are owned by the host and enforced by active runtimes. */
export function ComputerUse({ embedded = false, computerUseBots }: Pick<SettingsScreenProps, 'computerUseBots'> & { embedded?: boolean } = {}) {
  const { tr } = useI18n();
  const t = useT();
  const settings = useComputerSettings();
  const { state, pending, error } = settings;
  const bots = desktopHost()?.bots;
  const [botId, setBotId] = useState('');
  const selectedBot = computerUseBots?.find(bot => bot.botId === botId);
  const selectedBrowser = browserDefinition(state?.browserStatus.browserId);
  const [helpOpen, setHelpOpen] = useState(false);
  const [browserOpen, setBrowserOpen] = useState(false);
  const manageRef = useRef<HTMLButtonElement>(null);
  const helpRef = useRef<HTMLDetailsElement>(null);
  const returningFromBrowser = useRef(false);
  useEffect(() => {
    if (!browserOpen && returningFromBrowser.current) {
      manageRef.current?.focus();
      returningFromBrowser.current = false;
    }
  }, [browserOpen]);
  const feedback = (
    <div className="computer-settings-feedback" aria-live="polite" aria-atomic="true">
      {error ? <p role="alert" className="computer-settings-error">{error} <button type="button" onClick={() => void settings.refresh()} disabled={pending}>{tr('desktop_computer_reload')}</button></p>
        : pending ? <p role="status">{tr('desktop_computer_saving')}</p> : !state ? <p role="status">{tr('desktop_computer_loading')}</p> : null}
    </div>
  );
  return (
    <article className="computer-use-settings" data-embedded={embedded || undefined} style={{
      '--computer-settings-text': t.text,
      '--computer-settings-muted': t.text3,
      '--computer-settings-border': t.border,
      '--computer-settings-surface': t.windowBg,
      '--computer-settings-hover': t.surfaceHover,
      '--computer-settings-accent': t.accent,
      '--computer-settings-risk': t.dark ? '#ff9f66' : '#c74300',
      '--computer-settings-danger': t.danger,
    } as CSSProperties}>
      {browserOpen ? <BrowserSettings settings={settings} feedback={feedback} embedded={embedded} onBack={() => {
        returningFromBrowser.current = true;
        setBrowserOpen(false);
      }} /> : <>
      {!embedded && <header className="computer-use-page-heading">
        <h1>{tr('desktop_computer_title')}</h1>
        <p>{tr('desktop_computer_description')}</p>
      </header>}
      {feedback}
      {!embedded && bots?.desktop && !!computerUseBots?.length && <section className="computer-use-bots" aria-labelledby="computer-use-bots-heading">
        <div className="computer-browser-section-heading">
          <h2 id="computer-use-bots-heading">{tr('desktop_computer_bots')}</h2>
          <select className="computer-browser-select" aria-label={tr('desktop_computer_choose_bot')} value={selectedBot?.botId ?? ''} onChange={event => setBotId(event.target.value)}>
            <option value="">{tr('desktop_computer_choose_bot')}</option>
            {computerUseBots.map(bot => <option key={bot.botId} value={bot.botId}>{bot.name} · {bot.botId.slice(-8)}</option>)}
          </select>
        </div>
        {selectedBot
          ? <BotDesktop key={selectedBot.botId} bot={selectedBot.botId} api={bots} fullAccess={selectedBot.permissionMode === 'bypassPermissions'} />
          : <p className="computer-use-scope">{tr('desktop_computer_choose_bot_hint')}</p>}
      </section>}

      <section aria-labelledby="computer-use-control-heading">
        <h2 id="computer-use-control-heading">{tr('desktop_computer_device_settings')}</h2>
        <p className="computer-use-scope">{tr('desktop_computer_shared_scope')}</p>
        {state?.capabilities.computer && desktopHost()?.openSystemSettings && <SystemPermissions />}
        <div className="computer-use-settings-card">
          <ControlRow
            icon={<span className="computer-use-any-app"><svg width="30" height="30" viewBox="0 0 32 32" fill="none"><path d="m7 5 19 9-9 3-3 10L7 5Z" fill="white" fillOpacity=".8" stroke="white" strokeWidth="1.5" strokeLinejoin="round" /></svg></span>}
            title={tr('desktop_computer_any_app')}
            description={tr('desktop_computer_any_app_description')}
          >
            <Toggle value={state?.enabled ?? false} disabled={!state?.capabilities.computer || pending} label={tr('desktop_computer_enable')} onChange={(enabled) => { if (state) void settings.execute({ action: 'setEnabled', revision: state.revision, enabled }); }} />
          </ControlRow>
          <ControlRow
            icon={<svg width="40" height="40" viewBox="0 0 40 40" fill="none" stroke="currentColor" strokeWidth="1.6"><circle cx="20" cy="20" r="16"/><ellipse cx="20" cy="20" rx="7" ry="16"/><path d="M5 14h30M5 26h30M4 20h32"/></svg>}
            title={tr('desktop_computer_browser_title')}
            description={selectedBrowser ? `${selectedBrowser.name} · ${state?.browserStatus.connected ? tr('desktop_computer_browser_connected') : state?.browserStatus.installed ? tr('desktop_computer_browser_waiting') : tr('desktop_computer_browser_not_setup')}` : tr('desktop_computer_browser_choose_description')}
          >
            <button className="computer-use-manage" type="button" ref={manageRef} onClick={() => setBrowserOpen(true)} aria-label={tr('desktop_computer_manage_browser')}>{tr('desktop_computer_manage')}</button>
          </ControlRow>
          <ControlRow
            icon={<ApplicationIcon bundleId="com.microsoft.Excel" fallback={<span className="computer-use-excel">X</span>} />}
            title="Microsoft Excel"
            description={tr('desktop_computer_excel_unavailable')}
          >
            <Toggle value={false} disabled label={tr('desktop_computer_excel_unavailable_label')} onChange={() => {}} />
          </ControlRow>
        </div>
        <div className="computer-use-settings-card computer-use-locked-card">
          <ControlRow
            icon={<span className="computer-use-locked-icon"><svg width="36" height="36" viewBox="0 0 36 36" fill="none"><rect x="5" y="5" width="26" height="20" rx="2" fill="#68aee0" stroke="currentColor" strokeWidth="1.5"/><path d="M2 27h32" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/></svg><Icon name="lock" size={19} /></span>}
            title={tr('desktop_computer_locked')}
            description={<>{tr('desktop_computer_locked_description')} <button type="button" className="computer-use-help-link" onClick={() => {
              setHelpOpen(true);
              helpRef.current?.querySelector('summary')?.focus();
            }}>{tr('desktop_computer_learn_more')}</button></>}
          >
            <Toggle value={false} disabled label={tr('desktop_computer_locked_unavailable')} onChange={() => {}} />
          </ControlRow>
        </div>
      </section>

      <section aria-labelledby="computer-use-always-heading">
        <h2 id="computer-use-always-heading">{tr('desktop_computer_always_apps')}</h2>
        <div className="computer-use-settings-card">
          {state?.apps.filter((app) => app.permission === 'allow').map((app) => (
            <ControlRow key={app.bundleId}
              icon={<ApplicationIcon bundleId={app.bundleId} fallback={<Icon name="shield" size={25} />} />}
              title={app.displayName} description={app.bundleId}
            >
              <button type="button" className="computer-settings-revoke" aria-label={tr('desktop_computer_revoke_app', app.displayName)} disabled={!state.capabilities.computer || pending}
                onClick={() => void settings.execute({ action: 'removeApplication', revision: state.revision, bundleId: app.bundleId })}>
                <Icon name="trash" size={18} />
              </button>
            </ControlRow>
          ))}
          {!state?.apps.some((app) => app.permission === 'allow') ? <div className="computer-use-empty">
            <span className="computer-use-empty-icon" aria-hidden="true"><Icon name="shieldCheck" size={25} /></span>
            <div><p>{tr('desktop_computer_no_always_apps')}</p><span>{tr('desktop_computer_app_ask_description')}</span></div>
          </div> : null}
        </div>
        <p className="computer-browser-table-note">{tr('desktop_computer_revoke_description')}</p>
      </section>

      {state?.apps.some((app) => app.permission !== 'allow') ? <section aria-labelledby="computer-use-other-heading">
        <h2 id="computer-use-other-heading">{tr('desktop_computer_other_apps')}</h2>
        <div className="computer-use-settings-card">
          {state.apps.filter((app) => app.permission !== 'allow').map((app) => <ApplicationPermissionRow key={app.bundleId} app={app} settings={settings} />)}
        </div>
      </section> : null}

      <ApplicationPermissionForm settings={settings} />
      <details ref={helpRef} className="computer-use-help" open={helpOpen} onToggle={(event) => setHelpOpen(event.currentTarget.open)}>
        <summary>{tr('desktop_computer_about')}</summary>
        <p>{tr('desktop_computer_about_description')}</p>
        <p>{tr('desktop_computer_about_revocation')}</p>
        <p>{tr('desktop_computer_about_unavailable')}</p>
      </details>
      </>}
    </article>
  );
}

function SystemPermissions() {
  const { tr } = useI18n();
  const [failed, setFailed] = useState(false);
  return <div className="computer-system-permissions">
    <span>{tr('desktop_computer_system_permissions')}</span>
    {(['accessibility', 'screen_recording'] as const).map(pane => {
      const label = pane === 'accessibility' ? tr('desktop_computer_accessibility') : tr('desktop_computer_screen_recording');
      return <button key={pane} type="button" className="computer-use-manage" aria-label={tr('desktop_computer_open_system_settings', label)}
        onClick={() => {
          setFailed(false);
          void desktopHost()?.openSystemSettings(pane).catch(() => setFailed(true));
        }}>{label}</button>;
    })}
    {failed && <p role="alert" className="computer-settings-error">{tr('desktop_computer_system_failed')}</p>}
  </div>;
}

function ApplicationPermissionForm({ settings }: { settings: ComputerSettingsController }) {
  const { tr } = useI18n();
  const [bundleId, setBundleId] = useState('');
  const [permission, setPermission] = useState<ComputerApplicationPermission['permission']>('ask');
  const { state, pending } = settings;
  const duplicate = state?.apps.some(app => app.bundleId === bundleId.trim());
  const disabled = !state?.capabilities.computer || pending;
  return <form className="computer-settings-add-form" onSubmit={(event) => {
    event.preventDefault();
    if (!state || disabled || duplicate || !bundleId.trim()) return;
    void settings.execute({ action: 'setApplication', revision: state.revision, bundleId: bundleId.trim(), permission }).then((saved) => {
      if (saved) { setBundleId(''); setPermission('ask'); }
    });
  }}>
    <label htmlFor="computer-app-bundle-id">{tr('desktop_computer_add_installed_app')}</label>
    <div className="computer-settings-form-controls">
      <input id="computer-app-bundle-id" value={bundleId} onChange={(event) => setBundleId(event.target.value)} placeholder="com.example.app" autoCapitalize="none" autoCorrect="off" spellCheck={false} maxLength={255} required disabled={disabled} />
      <PermissionSelect label={tr('desktop_computer_new_app_permission')} value={permission} disabled={disabled} onChange={setPermission} />
      <button type="submit" className="computer-use-manage" disabled={disabled || duplicate || !bundleId.trim()}><Icon name="plus" size={16} />{tr('desktop_computer_add_app')}</button>
    </div>
    <p aria-live="polite">{tr(duplicate ? 'desktop_computer_duplicate_app' : 'desktop_computer_bundle_description')}</p>
  </form>;
}

function ApplicationPermissionRow({ app, settings }: { app: ComputerApplicationPermission; settings: ComputerSettingsController }) {
  const { tr } = useI18n();
  const { state, pending } = settings;
  return <ControlRow icon={<ApplicationIcon bundleId={app.bundleId} fallback={<Icon name="shield" size={25} />} />} title={app.displayName}
    description={<>{app.permission === 'deny' ? tr('desktop_computer_blocked') : tr('desktop_computer_ask')} · {app.bundleId}</>}>
    <PermissionSelect label={tr('desktop_computer_app_permission', app.displayName)} value={app.permission} disabled={!state?.capabilities.computer || pending}
      onChange={permission => { if (state) void settings.execute({ action: 'setApplication', revision: state.revision, bundleId: app.bundleId, permission }); }} />
    <button type="button" className="computer-settings-revoke" aria-label={tr('desktop_computer_remove_rule', app.displayName)} disabled={!state?.capabilities.computer || pending}
      onClick={() => { if (state) void settings.execute({ action: 'removeApplication', revision: state.revision, bundleId: app.bundleId }); }}>
      <Icon name="trash" size={17} />
    </button>
  </ControlRow>;
}
