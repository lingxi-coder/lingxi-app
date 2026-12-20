import { useEffect, useRef, useState } from 'react';
import { busy, phaseText, shortcut, type DesktopCommand, type DesktopView, type Target } from '../../shared/botDesktop';
import type { BotsApi } from '../../shared/bots';
import { currentLocale } from '../i18n/locale';
import { useT } from '../theme/ThemeContext';
import './BotDesktop.css';

export const devicesLabel = () => currentLocale().startsWith('zh') ? '可控设备' : 'Controlled devices';

export function DeviceRows({ view, edit, send, pending, zh }: {
  view: DesktopView; edit: boolean; send: (action: 'grant' | 'revoke' | 'stop', id: string, runId?: string) => void; pending: boolean; zh: boolean;
}) {
  const labels = zh
    ? { ready:'在线', offline:'离线', disabled:'电脑使用已关闭', unsupported:'暂不支持', connecting:'正在连接', pairing:'核对配对码', unavailable:'连接不可用' }
    : { ready:'Online', offline:'Offline', disabled:'Computer Use off', unsupported:'Unsupported', connecting:'Connecting', pairing:'Compare codes', unavailable:'Unavailable' };
  return <>{view.targets.map(row => {
    if (!edit && !row.phase) return null;
    const allowed = row.allowed && row.status === 'ready';
    return <div className="bd-row" key={row.id}>
      <div className="bd-copy">
        <strong>{row.id === 'local' ? (zh ? '本机' : 'This Mac') : row.name}</strong>
        {row.id !== 'local' && <small> · {row.id.slice(-8)}</small>}
        <div>{allowed || (row.id === 'local' && row.allowed) ? (zh ? '已授权' : 'Authorized') : row.allowed ? (zh ? '待目标机批准' : 'Pending approval') : (zh ? '未授权' : 'Not authorized')}
          {' · '}{labels[row.status]} {row.code && <b>{row.code}</b>}
          {row.executor && <> · {row.executor}</>}
          {row.occupied && <> · {zh ? '设备忙，请稍候' : 'Device busy'}</>}
          {row.phase && <> · {row.observeOnly ? (zh ? '仅观察' : 'Observe only') : (zh ? '逐步确认' : 'Confirm actions')} · {phaseText(row.phase, zh)}</>}
          {!!row.blocked && <> · {zh ? `已拦截 ${row.blocked} 次` : `${row.blocked} blocked`}</>}
          {row.phase === 'unconfirmed' && <p>{zh ? '请重试停止，并在执行机上确认。' : 'Retry stopping and check the executing Mac.'}</p>}
          {row.phase === 'interrupted' && <p>{zh ? '未确认停止，请在目标机检查并停止任务。' : 'Stop unconfirmed. Check and stop the task on the target.'}</p>}
          {row.status === 'unavailable' && row.phase !== 'interrupted' && row.phase !== 'stopping' && row.id !== 'local' && <p>{zh ? '检查目标机版本、共享开关和当前 Bot 对话。断线时请在目标机确认已停止。' : 'Check the version, sharing and active Bot chat on the target. Confirm it has stopped there.'}</p>}
        </div>
      </div>
      {busy(row.phase) && row.runId && <button className="bd-stop" onClick={() => send('stop', row.id, row.runId)}>{row.phase === 'unconfirmed' ? (zh ? '重试停止' : 'Retry stop') : (zh ? '停止' : 'Stop')}</button>}
      {edit && (row.allowed
        ? <button onClick={() => send('revoke', row.id)}>{zh ? '撤销' : 'Revoke'}</button>
        : <button disabled={pending || busy(row.phase) || (row.status !== 'ready' && (row.status !== 'unavailable' || row.id === 'local'))} onClick={() => send('grant', row.id)}>
          {row.status === 'unavailable' ? (zh ? '重连' : 'Retry') : (zh ? '授权' : 'Allow')}</button>)}
    </div>;
  })}</>;
}

export function BotDesktop({ bot, api, session, settings, devices, ready }: {
  bot: string; api: BotsApi; session?: string; devices?: () => void; settings?: () => void; ready?: boolean;
}) {
  const zh = currentLocale().startsWith('zh');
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
    if (data.revision < revision.current) return;
    if (data.revision === revision.current) return;
    revision.current = data.revision;
    setView(data);
    setId(old => data.targets.some(row => row.id === old && row.allowed && row.status === 'ready') ? old : '');
  }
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
  const canSubmit = !!ready && !readFailed && !pending && !!target && !target.occupied && !busy(target.phase);
  const submit = (task: string) => {
    if (session && canSubmit && !inFlight.current) void execute({ action:'start', id, bot, session, task: task.trim(), observeOnly });
  };
  const running = busy(target?.phase);
  const visible = view && !edit ? {
    ...view, targets:view.targets.filter(t => busy(t.phase) || t.phase === 'interrupted' || t.phase === 'failed' || (open && t.id === id))
      .sort((a,b) => Number(busy(b.phase)) - Number(busy(a.phase))),
  } : view;
  const label = (row: Target) => row.id === 'local' ? (zh ? '本机' : 'This Mac') : row.name + ' · ' + row.id.slice(-8) + ' / ' + row.executor;
  if (!api.desktop) return null;
  return <section className={'bot-desktop' + (edit ? ' bd-edit' : '')} style={{ color: t.text, background: t.windowBg }}>
    {!edit && <div className="bd-row"><button aria-expanded={open} onClick={() => setOpen(!open)}>
      {zh ? '桌面协助' : 'Desktop assistance'} {open ? '−' : '+'}</button>
      {open && <button onClick={devices}>{devicesLabel()}</button>}
      {open && <button onClick={settings}>{zh ? '电脑使用设置' : 'Computer Use settings'}</button>}
    </div>}
    {open && edit && <>
      <p>{zh ? '选择此 Bot 可请求操作的电脑。授权即时生效，仅限本次运行。撤销会停止对应任务，已完成的操作无法撤回。' : 'Choose computers this Bot may request. Grants apply immediately for this run. Revoking stops the task without undoing past actions.'}</p>
      <p>{zh ? '连接另一台 Mac 时，请在两端开启远程控制。在目标机授权本机，启用目标 Bot 的远程控制并打开它的空闲对话，再核对配对码。' : 'Enable Remote Control on both Macs. On the target, allow This Mac, enable the target Bot’s remote switch and open its idle chat. Compare pairing codes.'}</p>
      <div className="bd-row"><span>{view?.remote === 'loading' ? (zh ? '正在同步设备' : 'Syncing devices') : view?.remote === 'off' ? (zh ? '远程控制未就绪' : 'Remote Control unavailable') : view?.remote === 'error' ? (zh ? '读取设备失败' : 'Discovery failed') : devicesLabel()}</span>
        <button disabled={pending || view?.remote === 'loading'} onClick={() => void execute({ action:'discover', bot })}>{zh ? '刷新' : 'Refresh'}</button></div>
    </>}
    <div aria-live="polite">{visible && <DeviceRows view={visible} edit={edit} send={send} pending={pending} zh={zh} />}</div>
    {readFailed && <div role="alert">{zh ? '设备状态暂时不可用。' : 'Device status unavailable.'}
      <button onClick={() => setWatchAttempt(n=>n+1)}>{zh ? '重试' : 'Retry'}</button></div>}
    {failed && <div role="alert">{zh ? '操作未确认，请检查会话、设备和授权。' : 'Request unconfirmed. Check the chat, device and grants.'}</div>}
    {open && session && <>
      {!choices.length && <p>{zh ? '请在 Bot 设置 → 可控设备中授权在线电脑。' : 'Allow an online computer in Bot settings → Controlled devices.'}</p>}
      {!!choices.length && <>
        <div className="bd-row">
        <select aria-label={devicesLabel()} value={target?.id ?? ''} disabled={pending} onChange={e => { setId(e.target.value); setObserveOnly(true); draft.current = ''; }}>
          <option value="">{zh ? '选择电脑' : 'Choose Mac'}</option>
          {choices.map(row => <option key={row.id} value={row.id}>{label(row)}{row.occupied && (zh ? ' · 忙碌' : ' · Busy')}</option>)}
        </select>
        {!running && <div className="bd-modes" role="group" aria-label={zh ? '授权范围' : 'Access'}>
          <button aria-pressed={observeOnly} disabled={pending} onClick={() => setObserveOnly(true)}>{zh ? '仅观察' : 'Observe only'}</button>
          <button aria-pressed={!observeOnly} disabled={pending} onClick={() => setObserveOnly(false)}>{zh ? '逐步确认操作' : 'Confirm actions'}</button>
        </div>}</div>
        {!running && <TaskEntry key={id} draft={draft} disabled={pending || !target} ready={canSubmit} zh={zh} submit={submit} />}
      </>}
      {target && <p>{(running ? target.observeOnly : observeOnly)
        ? (zh ? '仅观察会拦截输入、点击和启动应用。' : 'Observation blocks input, clicks and app launches. ')
        : (zh ? '每次操作需在目标机单独批准。' : 'Approve each action on the target. ')}
        {zh ? '画面可能进入模型和会话。请在目标机查看结果，停止键 ' : 'Screens may reach the model and chat. Review results on the target. Stop with '}{shortcut}</p>}
    </>}
  </section>;
}

// Keystrokes update only the composer. A collapsed panel retains its draft.
function TaskEntry({ draft, disabled, ready, zh, submit }: {
  draft: { current: string }; disabled: boolean; ready: boolean; zh: boolean; submit(task: string): void;
}) {
  const [task, setTask] = useState(draft.current);
  const canSubmit = ready && !!task.trim();
  const send = () => { if (canSubmit) submit(task); };
  return <div className="bd-row">
    <input disabled={disabled} onKeyDown={e => {
      if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); e.stopPropagation(); send(); }
    }} maxLength={1200} value={task} onChange={e => { draft.current = e.target.value; setTask(draft.current); }} aria-label={zh ? '桌面任务' : 'Desktop task'}
      placeholder={zh ? '例如，看看计算器显示什么' : 'What does Calculator show?'} />
    <button className="bd-primary" disabled={!canSubmit} onClick={send}>{zh ? '请求执行' : 'Request'}</button>
  </div>;
}
