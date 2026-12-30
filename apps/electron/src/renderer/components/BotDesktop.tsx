import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { busy, phaseText, shortcut, type DesktopCommand, type DesktopView, type Target } from '../../shared/botDesktop';
import type { BotsApi } from '../../shared/bots';
import { translate, type DesktopLocale } from '../i18n/locale';
import { useI18n } from '../i18n/useI18n';
import { useT } from '../theme/ThemeContext';
import './BotDesktop.css';

const deviceStatusKeys: Record<Target['status'], string> = {
  ready: 'desktop_computer_device_ready', offline: 'desktop_computer_device_offline',
  disabled: 'desktop_computer_device_disabled', unsupported: 'desktop_computer_device_unsupported',
  connecting: 'desktop_computer_device_connecting', pairing: 'desktop_computer_device_pairing',
  unavailable: 'desktop_computer_device_unavailable',
};
const remoteStatusKeys: Record<Exclude<DesktopView['remote'], 'online'>, string> = {
  off: 'desktop_computer_remote_off', error: 'desktop_computer_remote_error', loading: 'desktop_computer_remote_loading',
};

export function DeviceRows({ view, edit, send, pending, locale }: {
  view: DesktopView; edit: boolean; send: (action: 'grant' | 'revoke' | 'stop', id: string, runId?: string) => void; pending: boolean; locale: DesktopLocale;
}) {
  const tr = (key: string, ...args: (string | number)[]) => translate(key, locale, ...args);
  return <>{view.targets.map(row => {
    if (!edit && !row.phase) return null;
    const allowed = row.allowed && (row.status === 'ready' || row.id === 'local');
    return <div className="bd-row" key={row.id}>
      <div className="bd-copy">
        <strong>{row.id === 'local' ? tr('desktop_computer_device_local') : row.name}</strong>
        {row.id !== 'local' && <small> · {row.id.slice(-8)}</small>}
        <div>{allowed ? tr('desktop_computer_device_allowed') : row.allowed ? tr('desktop_computer_device_pending') : tr('desktop_computer_device_not_allowed')}
          {' · '}{tr(deviceStatusKeys[row.status])} {row.code && <b>{row.code}</b>}
          {row.executor && <> · {row.executor}</>}
          {row.occupied && <> · {tr('desktop_computer_device_busy')}</>}
          {row.phase && <> · {row.observeOnly ? tr('desktop_computer_observe_only') : tr('desktop_computer_confirm_actions')} · {phaseText(row.phase, locale)}</>}
          {!!row.blocked && <> · {tr('desktop_computer_actions_blocked', row.blocked)}</>}
          {row.phase === 'unconfirmed' && <p>{tr('desktop_computer_retry_stop_hint')}</p>}
          {row.phase === 'interrupted' && <p>{tr('desktop_computer_interrupted_hint')}</p>}
          {row.status === 'unavailable' && row.phase !== 'interrupted' && row.phase !== 'stopping' && row.id !== 'local' && <p>{tr('desktop_computer_device_check')}</p>}
        </div>
      </div>
      {busy(row.phase) && row.runId && <button className="bd-stop" onClick={() => send('stop', row.id, row.runId)}>{row.phase === 'unconfirmed' ? tr('desktop_computer_retry_stop') : tr('desktop_computer_stop_task')}</button>}
      {edit && (row.allowed
        ? <button onClick={() => send('revoke', row.id)}>{tr('desktop_computer_revoke_device')}</button>
        : <button disabled={pending || busy(row.phase) || (row.status !== 'ready' && (row.status !== 'unavailable' || row.id === 'local'))} onClick={() => send('grant', row.id)}>
          {row.status === 'unavailable' ? tr('common_retry') : tr('desktop_computer_allow_device')}</button>)}
    </div>;
  })}</>;
}

export function BotDesktop({ bot, api, session, settings, devices, ready, fullAccess }: {
  bot: string; api: BotsApi; session?: string; devices?: () => void; settings?: () => void; ready?: boolean; fullAccess?: boolean;
}) {
  const { locale, tr } = useI18n();
  const edit = !session;
  const t = useT();
  const [open, setOpen] = useState(edit);
  const [view, setView] = useState<DesktopView>();
  const draft = useRef('');
  const [id, setId] = useState('');
  const [observeOnly, setObserveOnly] = useState(true);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const [watchAttempt, setWatchAttempt] = useState(0);
  const revision = useRef(-1);
  const version = useRef(0);
  const inFlight = useRef(false);
  function accept(data: DesktopView) {
    if (data.revision <= revision.current) return;
    revision.current = data.revision;
    setView(data);
    setId(old => data.targets.some(row => row.id === old && row.allowed && row.status === 'ready') ? old : '');
  }
  useEffect(() => {
    if (!id) { draft.current = ''; setObserveOnly(true); }
  }, [id]);
  useEffect(() => {
    let alive = true;
    let off: (() => void) | undefined;
    revision.current = -1;
    const refresh = () => {
      if (!alive || !api.desktop) return;
      off?.();
      off = undefined;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const receive = (data: DesktopView) => {
        if (!alive || data.revision < revision.current) return;
        setReadFailed(false);
        accept(data);
      };
      const failure = () => { if (alive) setReadFailed(true); };
      if (api.watchDesktop) off = api.watchDesktop(bot,edit,receive,failure);
      else void api.desktop({bot,action:edit ? 'discover' : 'list'}).then(receive,failure);
    };
    refresh();
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange',refresh);
    return () => {
      alive = false;
      off?.();
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange',refresh);
    };
  }, [api,bot,edit,watchAttempt]);
  async function execute(command: DesktopCommand) {
    if (!api.desktop) return;
    const v = ++version.current;
    inFlight.current = true;
    setPending(true);
    setFailed(false);
    try {
      const data = await api.desktop(command);
      if (v === version.current) {
        accept(data);
        if (command.action === 'start') { draft.current = ''; setObserveOnly(true); }
      }
    } catch { if (v === version.current) setFailed(true); }
    finally { if (v === version.current) { inFlight.current = false; setPending(false); } }
  }
  const send = (action: 'grant' | 'revoke' | 'stop', target: string, runId?: string) => {
    if (action !== 'stop') void execute({ action, bot, id: target });
    else if (runId) void execute({ action, bot, id: target, runId });
  };
  const choices = view?.targets.filter(row => row.allowed && row.status === 'ready') ?? [];
  const target = choices.find(row => row.id === id);
  const canSubmit = !!ready && !fullAccess && !readFailed && !pending && !!target && !target.occupied && !busy(target.phase);
  const submit = (task: string) => {
    if (session && canSubmit && !inFlight.current) void execute({ action:'start', id, bot, session, task: task.trim(), observeOnly });
  };
  const running = busy(target?.phase);
  const visible = view && !edit ? {
    ...view, targets:view.targets.filter(t => busy(t.phase) || t.phase === 'interrupted' || t.phase === 'failed' || (open && t.id === id))
      .sort((a,b) => Number(busy(b.phase)) - Number(busy(a.phase))),
  } : view;
  const label = (row: Target) => row.id === 'local' ? tr('desktop_computer_device_local') : row.name + ' · ' + row.id.slice(-8) + (row.executor ? ' / ' + row.executor : '');
  if (!api.desktop) return edit ? <p role="status" className="bots-muted">{tr('desktop_computer_bot_unavailable')}</p> : null;
  return <section className={'bot-desktop' + (edit ? ' bd-edit' : '')} style={{
    color: t.text, background: edit ? undefined : t.windowBg,
    '--bd-accent': t.accent, '--bd-tint': t.accentBg, '--bd-muted': t.text3, '--bd-danger': t.danger,
  } as CSSProperties}>
    {!edit && <div className="bd-row"><button aria-expanded={open} onClick={() => setOpen(!open)}>
      {tr('desktop_computer_title')} {open ? '−' : '+'}</button>
      {open && devices && <button onClick={devices}>{tr('desktop_computer_bot_devices')}</button>}
      {open && settings && <button onClick={settings}>{tr('desktop_computer_device_settings')}</button>}
    </div>}
    {open && edit && <>
      <div className="bd-row">
        <h3>{tr('desktop_computer_bot_devices')}</h3>
        <button disabled={pending || view?.remote === 'loading'} onClick={() => void execute({ action:'discover', bot })}>{tr('desktop_computer_refresh')}</button>
      </div>
      <p>{tr('desktop_computer_bot_grant')}</p>
      {view?.targets.some(row => row.id === 'local' && row.status === 'disabled') && <p role="status">{tr('desktop_computer_bot_disabled')}</p>}
    </>}
    {open && fullAccess && <p role="status">{tr('desktop_computer_bot_full_access')}</p>}
    <div aria-live="polite">{visible && <DeviceRows view={visible} edit={edit} send={send} pending={pending || readFailed || !!fullAccess} locale={locale} />}</div>
    {edit && <details className="bd-remote">
      <summary>{tr('desktop_computer_bot_remote')}{view && view.remote !== 'online' && <> · {tr(remoteStatusKeys[view.remote])}</>}</summary>
      <p>{tr('desktop_computer_bot_pair')}</p>
    </details>}
    {readFailed && <div role="alert">{tr('desktop_computer_status_failed')}
      <button onClick={() => setWatchAttempt(n=>n+1)}>{tr('common_retry')}</button></div>}
    {failed && <div role="alert">{tr('desktop_computer_request_failed')}</div>}
    {open && session && <>
      {!choices.length && view && !readFailed && <p>{tr('desktop_computer_bot_setup')}</p>}
      {!!choices.length && <>
        <div className="bd-row">
        <select aria-label={tr('desktop_computer_bot_devices')} value={target?.id ?? ''} disabled={pending} onChange={e => { setId(e.target.value); setObserveOnly(true); draft.current = ''; }}>
          <option value="">{tr('desktop_computer_choose_target')}</option>
          {choices.map(row => <option key={row.id} value={row.id}>{label(row)}{row.occupied && (' · ' + tr('desktop_computer_target_busy'))}</option>)}
        </select>
        {!running && <div className="bd-modes" role="group" aria-label={tr('desktop_computer_task_access')}>
          <button aria-pressed={observeOnly} disabled={pending} onClick={() => setObserveOnly(true)}>{tr('desktop_computer_observe_only')}</button>
          <button aria-pressed={!observeOnly} disabled={pending} onClick={() => setObserveOnly(false)}>{tr('desktop_computer_confirm_actions')}</button>
        </div>}</div>
        {!running && <TaskEntry key={id} draft={draft} disabled={pending || !target} ready={canSubmit} submit={submit} />}
      </>}
      {target && <p>{(running ? target.observeOnly : observeOnly)
        ? tr('desktop_computer_observe_hint')
        : tr('desktop_computer_confirm_hint')}
        {' '}{tr('desktop_computer_task_warning', shortcut)}</p>}
    </>}
  </section>;
}

// Keystrokes update only the composer. A collapsed panel retains its draft.
function TaskEntry({ draft, disabled, ready, submit }: {
  draft: { current: string }; disabled: boolean; ready: boolean; submit(task: string): void;
}) {
  const { tr } = useI18n();
  const [task, setTask] = useState(draft.current);
  const canSubmit = ready && !!task.trim();
  const send = () => { if (canSubmit) submit(task); };
  return <div className="bd-row">
    <input disabled={disabled} onKeyDown={e => {
      if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); e.stopPropagation(); send(); }
    }} maxLength={1200} value={task} onChange={e => { draft.current = e.target.value; setTask(draft.current); }} aria-label={tr('desktop_computer_desktop_task')}
      placeholder={tr('desktop_computer_task_example')} />
    <button className="bd-primary" disabled={!canSubmit} onClick={send}>{tr('desktop_computer_task_request')}</button>
  </div>;
}
