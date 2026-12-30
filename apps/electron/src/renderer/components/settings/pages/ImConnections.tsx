import '../SettingsScreen.css';
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import {
  channels,
  numericSenderChannels,
  secretField,
  validImPort,
  validImValue,
  type Channel,
  type ImState,
  type ImCommand,
  type ImStatus,
} from '../../../../shared/imChannels';
import { desktopHost } from '../../../bridge/bridgeConnection';
import { AccountStateContext } from '../../../bridge/useAccountState';
import { tr } from '../../../i18n/locale';
import { useI18n } from '../../../i18n/useI18n';
import { useT } from '../../../theme/ThemeContext';
import { Icon } from '../../Icon';
import { Card } from '../rows';
import { SettingsDiscardDialog } from '../useSettingsDraftGuard';
import './ImConnections.css';

const channelById = new Map(channels.map(channel => [channel.id, channel]));

const statusKeys: Record<ImStatus, string> = {
  stopped: 'desktop_connect_stopped',
  starting: 'desktop_apps_starting',
  stopping: 'desktop_apps_stopping',
  running: 'desktop_apps_running',
  connected: 'desktop_connect_connected',
  listening: 'desktop_connect_listening',
  retrying: 'desktop_connect_retrying',
  syncGap: 'desktop_connect_sync_gap',
  failed: 'desktop_connect_failed',
  deliveryError: 'desktop_connect_delivery_error',
};

function statusLabel(row: ImState | undefined, disconnected: boolean) {
  if (disconnected || row?.configError) return tr('desktop_connect_unavailable');
  if (!row?.revision) return tr('settings_parity_not_configured');
  if (row.id === 'fakechat' && row.status === 'retrying') return tr('desktop_connect_rechecking');
  return tr(statusKeys[row.status]);
}

function channelDescription(id: string) {
  if (id === 'fakechat') return tr('desktop_connect_local');
  const remote = tr('desktop_connect_remote');
  if (id === 'slack' || id === 'matrix') return remote + ' ' + tr('desktop_connect_shared');
  if (id === 'imessage') return remote + ' ' + tr('desktop_connect_messages');
  if (id === 'weixin') return remote + ' ' + tr('desktop_connect_weixin');
  return remote;
}

// Distinguish services with the same initial even when color is unavailable.
const channelMarks: Record<string, [string, string]> = {
  qq: ['QQ', '#1269b3'], teams: ['MT', '#514ca6'], googlechat: ['GC', '#137a56'],
  weixin: ['WX', '#087944'], slack: ['SL', '#6c376f'], discord: ['DC', '#505dc8'],
  imessage: ['iM', '#147b43'], wecom: ['WC', '#2066b6'], feishu: ['FS', '#275ac7'],
  lark: ['LK', '#10777e'], dingtalk: ['DT', '#2063c1'], whatsapp: ['WA', '#157746'],
  messenger: ['MS', '#3654df'], instagram: ['IG', '#ae3364'], line: ['LN', '#11723e'],
  viber: ['VB', '#754da7'], matrix: ['MX', '#353539'], zulip: ['ZU', '#166d78'],
};

function ChannelIcon({ channel }: { channel: Channel }) {
  if (channel.id === 'fakechat') return (
    <span className="im-channel-icon" aria-hidden="true">
        <svg viewBox="0 0 32 32" fill="currentColor">
          <path fillRule="evenodd" d="M16 4C8.27 4 2 8.92 2 15c0 3.5 2.08 6.61 5.33 8.63-.16 1.46-.94 3.12-2.21 4.51-.36.41-.07 1 .46.91 3.03-.48 5.4-1.68 7-3.38 1.1.22 2.24.33 3.42.33 7.73 0 14-4.92 14-11S23.73 4 16 4ZM8.9 15a1.65 1.65 0 1 0 3.3 0 1.65 1.65 0 1 0-3.3 0Zm5.45 0a1.65 1.65 0 1 0 3.3 0 1.65 1.65 0 1 0-3.3 0Zm5.45 0a1.65 1.65 0 1 0 3.3 0 1.65 1.65 0 1 0-3.3 0Z" />
        </svg>
      </span>
  );
  const [mark, background] = channelMarks[channel.id] ?? [channel.id[0]!.toUpperCase(), '#0c71a7'];
  return (
    <span className="im-channel-icon" aria-hidden="true" style={{ background }}>
      {channel.id === 'telegram' ? <Icon name="send" size={18} /> : mark}
    </span>
  );
}

function Status({ row, disconnected }: { row: ImState; disconnected: boolean }) {
  const t = useT();
  const color = disconnected || row.status === 'retrying' || row.status === 'syncGap' ? t.warn
    : ['failed', 'deliveryError'].includes(row.status) ? t.danger
    : ['running', 'listening', 'connected'].includes(row.status) ? t.ok : t.text3;
  return <span className="im-status" role="status" style={{ color }}>{statusLabel(row, disconnected)}</span>;
}

function ConnectionDialog({ title, onClose, onBack, children, busy, picker = false }: {
  title: string; onClose: () => void; onBack?: () => void;
  children: ReactNode; busy?: boolean; picker?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    dialog.querySelector<HTMLInputElement>('input:enabled:not([readonly])')?.focus({ preventScroll: true });
    return () => dialog.close();
  }, []);
  return (
    <dialog ref={ref} className={picker ? 'im-modal im-picker' : 'im-modal'} aria-labelledby="im-dialog-title"
      onCancel={event => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        if (!busy) onClose();
      }}>
      <header>
        {onBack && <button type="button" className="im-icon-button" onClick={onBack} disabled={busy}
          aria-label={tr('connect_choose')}><Icon name="arrowLeft" size={18} /></button>}
        <h2 id="im-dialog-title">{title}</h2>
        <button type="button" className="im-icon-button" aria-label={tr('common_close')}
          disabled={busy} onClick={onClose}><Icon name="x" size={17} /></button>
      </header>
      {children}
    </dialog>
  );
}

function ChannelPicker({ available, query, onQuery, onSelect, onClose }: {
  available: Channel[]; query: string; onQuery: (value: string) => void;
  onSelect: (id: string) => void; onClose: () => void;
}) {
  const search = query.trim().toLowerCase();
  const results = available.filter(channel => (channel.id + ' ' + channel.label).toLowerCase().includes(search));
  return (
    <ConnectionDialog title={tr('connect_choose')} onClose={onClose} picker>
      <label className="im-search">
        <Icon name="search" size={16} />
        <input type="search" value={query} placeholder={tr('desktop_connect_search')} aria-label={tr('desktop_connect_search')}
          onChange={event => onQuery(event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Enter' && results.length === 1) {
              event.preventDefault();
              onSelect(results[0].id);
            } else if (event.key === 'Escape' && query) {
              event.preventDefault();
              onQuery('');
            }
          }} />
      </label>
      <div className="im-channel-list">
        {results.map(channel => (
          <button type="button" key={channel.id} className="im-item" data-channel={channel.id}
            onClick={() => onSelect(channel.id)}>
            <ChannelIcon channel={channel} />
            <strong>{channel.label}</strong>
            {channel.id === 'fakechat' && <span>{tr('desktop_connect_test')}</span>}
            <Icon name="chevronR" size={15} />
          </button>
        ))}
        {!results.length && <p role="status">{tr('desktop_connect_no_results')}</p>}
      </div>
    </ConnectionDialog>
  );
}

function LocalAddress({ address, webhook }: { address: string; webhook: boolean }) {
  const [result, setResult] = useState<'copied' | 'error'>();
  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => setResult(undefined), 1800);
    return () => clearTimeout(timer);
  }, [result]);

  async function copy() {
    try {
      const host = desktopHost();
      if (host?.copyText) await host.copyText(address);
      else await navigator.clipboard.writeText(address);
      setResult('copied');
    } catch {
      setResult('error');
    }
  }

  return (
    <div className="im-row im-endpoint">
      <div>
        {tr(webhook ? 'desktop_connect_callback' : 'desktop_connect_address')}
        {webhook && <p>{tr('desktop_connect_forward')}</p>}
      </div>
      <div className="im-address">
        {address ? (
          <>
            <code dir="ltr">{address}</code>
            <button type="button" className="im-icon-button" aria-label={tr('desktop_connect_copy')}
              onClick={() => void copy()}>
              <Icon name={result === 'copied' ? 'check' : 'copy'} size={15} />
            </button>
          </>
        ) : '—'}
        <span className={result === 'error' ? 'im-error' : 'im-sr-only'} aria-live="polite">
          {result === 'copied' ? tr('chat_message_copied') : result === 'error' ? tr('desktop_ui_copy_failed') : ''}
        </span>
      </div>
    </div>
  );
}

const guidHint = 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx';
const fieldExamples: Record<string, string> = {
  PORT: '8787', GRAPH_VERSION: 'vXX.X', AUDIENCE: 'https://chat.example.org/events',
  ROOMS: '!room:example.org', USER: '@bot:example.org', EMAIL: 'bot@zulip.example.org',
  PHONE_ID: '123456789012345', PAGE_ID: '123456789012345', ACCOUNT_ID: '17841400000000000',
  DESTINATION: 'U…', TENANT_ID: guidHint, APP_SECRET: 'App Secret', VERIFY_TOKEN: 'Verify Token',
  ACCESS_TOKEN: 'Access Token', CHANNEL_SECRET: 'Channel Secret', API_KEY: 'API Key',
};
const channelExamples: Record<string, Record<string, string>> = {
  discord: { ALLOW: '123456789012345678', BOT_TOKEN: 'Discord · Bot Token' },
  telegram: { ALLOW: '123456789', BOT_TOKEN: '123456789:…' },
  slack: { ALLOW: 'U0123456789', APP_TOKEN: 'xapp-…', BOT_TOKEN: 'xoxb-…' },
  imessage: { ALLOW: '+12025550123, mail@example.org' },
  weixin: { BOT_TOKEN: 'iLink · Bot Token' },
  wecom: { BOT_ID: 'aibot…', SECRET: 'Bot Secret' },
  feishu: { ALLOW: 'ou_…', APP_ID: 'cli_0123456789abcdef' },
  lark: { ALLOW: 'ou_…', APP_ID: 'cli_0123456789abcdef' },
  dingtalk: { CLIENT_ID: 'ding…' },
  whatsapp: { ALLOW: '12025550123' },
  messenger: { ALLOW: '1234567890123456' },
  instagram: { ALLOW: '12345678901234567' },
  line: { ALLOW: 'U…', ACCESS_TOKEN: 'Channel Access Token' },
  viber: { BOT_TOKEN: 'Viber · Bot Token' },
  matrix: { ALLOW: '@user:example.org', SERVER: 'https://matrix.example.org' },
  zulip: { ALLOW: '123456', SERVER: 'https://zulip.example.org' },
  qq: { APP_ID: '123456789' },
  teams: { APP_ID: guidHint, ALLOW: guidHint },
};

function fieldHint(key: string, channel: Channel, saved: boolean) {
  if (saved) return tr('connect_saved');
  return channelExamples[channel.id]?.[key] ?? fieldExamples[key]
    ?? (key === 'ALLOW' ? channel.senderHint : '');
}

function fieldSection(key: string) {
  if (key === 'ALLOW' || key === 'ROOMS') return 'access';
  if (['SERVER', 'PORT', 'GRAPH_VERSION', 'AUDIENCE'].includes(key)) return 'connection';
  return 'identity';
}

function fieldInputMode(key: string, id: string) {
  if (key === 'SERVER' || key === 'AUDIENCE') return 'url';
  if (key === 'EMAIL') return 'email';
  if (['PORT', 'PHONE_ID', 'PAGE_ID', 'ACCOUNT_ID'].includes(key) || (key === 'APP_ID' && id === 'qq')) return 'numeric';
  // Sender lists also need a comma, including those made up of numeric IDs.
  return 'text';
}

function RemoveDialog({ name, onCancel, onRemove }: {
  name: string; onCancel: () => void; onRemove: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog ref={ref} className="settings-discard-dialog im-remove-dialog" role="alertdialog" aria-modal="true"
      aria-labelledby="im-remove-title" aria-describedby="im-remove-note" onCancel={onCancel}>
      <h2 id="im-remove-title">{tr('desktop_connect_remove', name)}</h2>
      <p id="im-remove-note">{tr('desktop_connect_remove_note')}</p>
      <footer>
        <button type="button" onClick={onCancel}>{tr('common_cancel')}</button>
        <button type="button" className="im-remove-confirm" onClick={onRemove}>{tr('desktop_connect_confirm')}</button>
      </footer>
    </dialog>
  );
}

type Action = Exclude<ImCommand['action'], 'list'>;

function Sessions({ row, disabled, onAction }: {
  row: ImState; disabled: boolean; onAction: (action: Action, key: string, generation: string) => void;
}) {
  const emptyHint = row.id !== 'fakechat' ? 'desktop_connect_empty_remote'
    : row.status === 'running' || row.status === 'deliveryError' ? 'desktop_connect_empty_open' : 'desktop_connect_empty_start';
  const sessions = useMemo(() => {
    if (!row.sessions.length) return [];
    const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' });
    return [...row.sessions].sort((a, b) => b.updated - a.updated).map(session => {
      const date = new Date(session.updated);
      return { session, time: Number.isFinite(date.getTime()) ? clock.format(date) : '' };
    });
  }, [row.sessions]);

  return (
    <section aria-labelledby="im-sessions-title" className="im-sessions">
      <h2 id="im-sessions-title">
        {tr('services_sessions')}
        {row.sessions.length > 0 && <span>{row.sessions.length}</span>}
      </h2>
      {row.sessions.length === 0 ? (
        <div className="im-empty">
          <svg viewBox="0 0 36 32" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M13.8 2C7 2 1.5 6.25 1.5 11.6c0 3.18 1.92 6 4.9 7.75-.15 1.55-.95 3.1-2.22 4.42 2.83-.18 5.37-1.3 7.08-2.83.82.14 1.67.2 2.54.2 6.83 0 12.3-4.27 12.3-9.54C26.1 6.25 20.63 2 13.8 2Z" />
            <path d="M30 13.4c2.8 1.56 4.5 3.98 4.5 6.78 0 2.73-1.67 5.17-4.33 6.72.18 1.28.87 2.6 1.89 3.6-2.48-.24-4.5-1.1-6.05-2.39-.78.13-1.57.19-2.38.19-3.9 0-7.1-1.31-9.12-3.62" />
          </svg>
          <strong>{tr('desktop_connect_empty')}</strong>
          <p>{tr(emptyHint)}</p>
        </div>
      ) : (
        <>
          <Card>
            {sessions.map(({ session, time }) => (
              <div className="im-row" key={session.key} role="group" aria-label={session.sender}>
                <div className="im-session">
                  <strong>{session.sender}</strong> · {session.room}
                  <p>
                    {session.paused && <span>{tr('desktop_connect_paused')} · </span>}
                    {session.count === 1 ? tr('desktop_connect_reply') : tr('desktop_connect_replies', session.count)}
                    {time && ' · ' + time}
                  </p>
                </div>
                <div className="im-actions">
                  <button type="button" disabled={disabled}
                    onClick={() => onAction(session.paused ? 'resume' : 'pause', session.key, session.generation)}>
                    {tr(session.paused ? 'desktop_scheduled_resume' : 'desktop_scheduled_pause')}
                  </button>
                  <button type="button" disabled={disabled} onClick={() => onAction('reset', session.key, session.generation)}>
                    {tr('desktop_connect_reset')}
                  </button>
                </div>
              </div>
            ))}
          </Card>
          <p className="im-session-note">{tr('desktop_connect_session_note')}</p>
        </>
      )}
    </section>
  );
}

type RunAction = (action: Action, options?: { key?: string; generation?: string; values?: Record<string, string> }) => void;

function ConnectionEditor({ row, channel, busy, disconnected, error, clearError, act, onClose, onBack }: {
  row: ImState; channel: Channel; busy: boolean; disconnected: boolean; error: boolean;
  clearError: () => void; act: RunAction; onClose: () => void; onBack: () => void;
}) {
  const [confirm, setConfirm] = useState<string>();
  const [discard, setDiscard] = useState<'back' | 'close'>();
  // Freeze the original fields while editing. Refreshes can replace the saved
  // configuration or start the worker in another window.
  const [edit, setEdit] = useState<{ base: ImState; draft: Record<string, string> }>();
  const base = edit?.base ?? row;
  const savedValue = (key: string) => base.values[key] ?? (key === 'PORT' ? '8787' : '');
  const value = (key: string) => edit?.draft[key] ?? savedValue(key);
  const dirty = !!edit;
  const active = row.status !== 'stopped' && row.status !== 'failed';
  const conflict = dirty && (base.revision !== row.revision || active);
  const port = (active ? row.values.PORT ?? '' : value('PORT')).trim();
  const hasPort = channel.fields.includes('PORT');
  const invalidPort = hasPort && !validImPort(port);
  const local = channel.id === 'fakechat';
  const canOpen = local && (row.status === 'running' || row.status === 'deliveryError') && !disconnected;
  const editing = dirty || (!active && !row.revision);
  const disabled = busy || disconnected;
  const webhook = channel.kind === 'hook';
  const address = invalidPort ? '' : `http://127.0.0.1:${port}/${webhook ? 'events' : ''}`;
  const serverChanged = channel.fields.includes('SERVER') && value('SERVER').trim() !== savedValue('SERVER');
  const invalidFields = channel.fields.filter(key => {
    const text = value(key).trim();
    if (!text && base.saved.includes(key) && !serverChanged) return false;
    return !validImValue(channel.id, key, text);
  });
  const canSave = editing && !disabled && !conflict && !invalidFields.length;
  const close = () => dirty ? setDiscard('close') : onClose();
  const back = () => dirty ? setDiscard('back') : onBack();
  const remove = <button type="button" className="im-remove" disabled={disabled} onClick={() => setConfirm(row.revision)}>
    <Icon name="trash" size={15} />{tr('settings_parity_remove')}
  </button>;
  const removal = confirm === row.revision && !active && !dirty &&
    <RemoveDialog name={channel.label} onCancel={() => setConfirm(undefined)}
      onRemove={() => { setConfirm(undefined); act('remove'); }} />;

  if (row.configError && !dirty) return (
    <ConnectionDialog title={channel.label} busy={busy} onClose={close}>
      <div className="im-editor">
        <div className="im-detail" role="alert">
          {tr(row.configError === 'damaged' ? 'desktop_connect_damaged' : 'desktop_connect_unreadable')}
        </div>
        {error && <p role="alert" className="im-error">{tr('desktop_connect_error')}</p>}
        <footer className="im-actions">
          {row.configError === 'damaged' && remove}
          <button type="button" disabled={busy} onClick={close}>{tr('common_close')}</button>
        </footer>
      </div>
      {removal}
    </ConnectionDialog>
  );

  function renderField(key: string) {
    const secret = secretField(key);
    const saved = base.saved.includes(key);
    const portField = key === 'PORT';
    const invalid = invalidFields.includes(key) && (portField || !!value(key) || edit?.draft[key] !== undefined);
    const example = fieldHint(key, channel, saved && !serverChanged);
    const sender = key === 'ALLOW' && channel.senderHint !== example ? channel.senderHint : undefined;
    const hint = portField && invalid ? tr('connect_port_range')
      : portField && local && row.status === 'failed' && !dirty ? tr('desktop_connect_port_failed')
      : saved && serverChanged && !value(key).trim() ? tr('connect_new_server')
      : key === 'ALLOW' && numericSenderChannels.has(channel.id) ? tr('connect_numeric_ids')
      : invalid ? tr('connect_invalid')
      : key === 'ALLOW' || key === 'ROOMS' ? tr('connect_separate') : '';
    return (
      <div className="im-row im-field" key={key}>
        <div className={portField ? 'im-port-label' : undefined}>
          <label htmlFor={`im-${key}`}>{tr(key === 'ALLOW' ? `connect_sender_${channel.id}` : `connect_${key.toLowerCase()}`)}</label>
          {hint && <p id={`im-hint-${key}`} className={invalid || portField ? 'im-error' : undefined} role={invalid ? 'alert' : undefined}>
            {sender && <bdi className="im-sender-hint">{sender}</bdi>}{hint}
          </p>}
        </div>
        <input id={`im-${key}`} type={secret ? 'password' : 'text'} name={key}
          inputMode={fieldInputMode(key, channel.id)} autoCapitalize="none" autoCorrect="off" dir="ltr"
          autoComplete={secret ? 'new-password' : 'off'} spellCheck={false}
          required={!saved || serverChanged} readOnly={active || busy}
          aria-invalid={invalid || undefined} aria-describedby={hint ? `im-hint-${key}` : undefined}
          placeholder={active && saved ? '••••••••' : example}
          value={value(key)}
          onChange={event => {
            const draft = { ...edit?.draft, [key]: event.target.value };
            setEdit(Object.keys(draft).some(k => draft[k] !== savedValue(k)) ? { base, draft } : undefined);
            clearError();
          }}
        />
      </div>
    );
  }

  const endpoint = hasPort && (!conflict || active) && <LocalAddress key={address} address={address} webhook={webhook} />;
  const fields = channel.fields.length < 4 ? (
    <Card>{channel.fields.map(renderField)}{endpoint}</Card>
  ) : ['access', 'identity', 'connection'].map(section => {
    const keys = channel.fields.filter(key => fieldSection(key) === section);
    if (!keys.length) return null;
    return (
      <section key={section} className="im-field-section" data-section={section} aria-labelledby={`im-section-${section}`}>
        <h3 id={`im-section-${section}`}>{tr(`connect_section_${section}`)}</h3>
        <Card>{keys.map(renderField)}{section === 'connection' && endpoint}</Card>
      </section>
    );
  });

  return (
    <ConnectionDialog title={channel.label} busy={busy} onClose={close} onBack={!row.revision ? back : undefined}>
      <form className="im-editor" autoComplete="off" aria-busy={busy} onSubmit={event => {
        event.preventDefault();
        if (canSave) act('save', { values: Object.fromEntries(channel.fields.map(k => [k, value(k)])) });
      }}>
        <div className="im-detail">
          <div className="im-channel">
            <ChannelIcon channel={channel} />
            <div>
              {row.revision && <Status row={row} disconnected={disconnected} />}
              <p>{channelDescription(channel.id)}</p>
            </div>
          </div>
          {fields}
          {row.revision && !conflict && <Sessions row={row} disabled={disabled || row.status === 'stopping'}
            onAction={(action, key, generation) => act(action, { key, generation })} />}
        </div>
        {conflict ? <p role="alert" className="im-error">{tr('desktop_connect_conflict')}</p>
          : error && <p role="alert" className="im-error">{tr('desktop_connect_error')}</p>}
        <footer className="im-actions">
          {editing ? (
            <>
              <button type="button" disabled={busy} onClick={close}>{tr('common_cancel')}</button>
              <button type="submit" className="im-primary" disabled={!canSave}>{tr('common_save')}</button>
            </>
          ) : active ? (
            <>
              <button type="button" disabled={disabled || row.status === 'stopping'} onClick={() => act('stop')}>
                {tr('desktop_stop')}
              </button>
              {canOpen && <button type="button" className="im-primary" disabled={busy} onClick={() => act('open')}>
                {tr('desktop_connect_open')}
              </button>}
            </>
          ) : (
            <>
              {remove}
              <button type="button" className="im-primary"
                disabled={disabled || (channel.id === 'imessage' && desktopHost()?.platform !== 'darwin')}
                onClick={() => act('start')}>
                <Icon name="play" size={12} />{tr('common_start')}
              </button>
            </>
          )}
        </footer>
      </form>
      {removal}
      {discard && <SettingsDiscardDialog switching={discard === 'back'} onKeepEditing={() => setDiscard(undefined)}
        onDiscard={discard === 'back' ? onBack : onClose} />}
    </ConnectionDialog>
  );
}

export function ImConnections() {
  const uid = useContext(AccountStateContext)?.user?.uid;
  // Tear down the previous editor immediately, before the next IPC refresh.
  return <AccountConnections key={uid ? 'user:' + uid : 'local'} />;
}

function AccountConnections() {
  useI18n();
  const t = useT();
  const [rows, setRows] = useState<ImState[]>([]);
  const [selected, select] = useState<string>();
  const [channelQuery, setChannelQuery] = useState('');
  const [error, setError] = useState(false);
  const [disconnected, setDisconnected] = useState(false);
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const pending = useRef(false);
  const [retry, setRetry] = useState(0);
  const since = useRef<Extract<ImCommand, { action: 'list' }>>({ action: 'list' });
  useLayoutEffect(() => {
    const known: Record<string, number> = {};
    for (const row of rows) if (row.version !== undefined) known[row.id] = row.version;
    since.current = { action: 'list', scope: rows[0]?.scope, known };
  }, [rows]);
  const api = desktopHost()?.imChannels;
  const row = rows.find(item => item.id === selected);
  const channel = selected && channelById.get(selected);
  useEffect(() => {
    if (!api) return;
    let active = true;
    let refreshing = false;
    async function refresh() {
      if (!api || document.hidden || pending.current || refreshing) return;
      refreshing = true;
      const n = ++generation.current;
      try {
        const data = await api(since.current);
        if (active && generation.current === n) {
          if (data.length) {
            const changed = new Map(data.map(item => [item.id, item]));
            setRows(old => old[0]?.scope !== data[0].scope ? data : old.map(item => changed.get(item.id) ?? item));
          }
          setDisconnected(false);
        }
      } catch {
        if (active && generation.current === n) setDisconnected(true);
      } finally {
        refreshing = false;
      }
    }
    let timer: ReturnType<typeof setInterval>;
    function resume() {
      clearInterval(timer);
      void refresh();
      timer = setInterval(refresh, 1200);
    }
    function visibilityChanged() {
      if (document.hidden) clearInterval(timer);
      else resume();
    }
    visibilityChanged();
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', visibilityChanged);
    return () => {
      active = false;
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', visibilityChanged);
      clearInterval(timer);
    };
  }, [api, retry]);

  const scope = rows[0]?.scope;
  useLayoutEffect(() => { select(undefined); setChannelQuery(''); setError(false); }, [scope]);

  const show = (id?: string) => {
    // Keep the picker search on Back, clear it on dismissal or save.
    if (!id) setChannelQuery('');
    setError(false);
    select(id);
  };

  const act: RunAction = async (action, options) => {
    if (!api || !row || pending.current || disconnected) return;
    pending.current = true;
    generation.current++;
    setBusy(true);
    setError(false);
    try {
      const data = await api({ id: row.id, revision: row.revision, scope: row.scope, runId: row.runId, action, ...options });
      setRows(data);
      if (action === 'save' || action === 'remove') show();
    } catch {
      setError(true);
      setRetry(value => value + 1);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  const { saved, available } = useMemo(() => {
    const saved: ImState[] = [], available: Channel[] = [];
    for (const item of rows) {
      if (item.revision) saved.push(item);
      else available.push(channelById.get(item.id)!);
    }
    return { saved, available };
  }, [rows]);
  const add = (
    <button type="button" className="im-primary im-add" disabled={disconnected} onClick={() => show('add')}>
      <Icon name="plus" size={16} stroke={1.9} />{tr('connect_add')}
    </button>
  );

  return (
    <section className="im-settings" style={{
      '--im-surface': t.surface, '--im-fill': t.surfaceHover, '--im-divider': t.border,
      '--im-choice-count': available.length,
      '--im-text': t.text, '--im-secondary': t.text2, '--im-muted': t.text3,
      '--im-accent': t.accent, '--im-focus': t.accentBg, '--im-danger': t.danger, '--im-warn': t.warn,
      colorScheme: t.dark ? 'dark' : 'light',
    } as CSSProperties}>
      <header className="settings-page-header im-page-header">
        <h1 className="settings-page-title">{tr('settings_group_connect')}</h1>
        {saved.length > 0 && (available.length ? add : <p>{tr('connect_all_added')}</p>)}
      </header>
      {!api || rows.length === 0 ? (
        <div className="im-empty im-welcome" role="status">
          <Icon name="plug" size={32} />
          <p>{tr(disconnected || !api ? 'desktop_connect_service' : 'desktop_shell_reading')}</p>
        </div>
      ) : saved.length === 0 ? (
        <div className="im-empty im-welcome">
          <Icon name="plug" size={32} />
          <strong>{tr('connect_none')}</strong>
          <p>{tr(disconnected ? 'desktop_connect_service' : 'desktop_connect_intro')}</p>
          {add}
        </div>
      ) : (
        <Card>
          {saved.map(item => {
            const c = channelById.get(item.id)!;
            return (
              <button key={c.id} type="button" data-channel={c.id} className="im-item" onClick={() => show(c.id)}>
                <ChannelIcon channel={c} />
                <div className="im-item-name">
                  <strong>{c.label}</strong>
                  {c.id === 'fakechat' && <p>{tr('desktop_connect_test')}</p>}
                </div>
                <Status row={item} disconnected={disconnected} />
                <Icon name="chevronR" size={16} stroke={1.9} />
              </button>
            );
          })}
        </Card>
      )}
      {selected === 'add' && <ChannelPicker available={available} query={channelQuery}
        onQuery={setChannelQuery} onSelect={show} onClose={() => show()} />}
      {channel && row && (
        <ConnectionEditor key={row.scope + row.id} row={row} channel={channel} busy={busy}
          disconnected={disconnected} error={error} clearError={() => setError(false)}
          act={act} onBack={() => show('add')} onClose={() => show()} />
      )}
    </section>
  );
}
