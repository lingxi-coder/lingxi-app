import { useEffect, useRef, useState, type CSSProperties } from 'react';
import {
  channels,
  secretField,
  type ImState,
  type ImCommand,
  type ImStatus,
} from '../../../../shared/imChannels';
import { desktopHost } from '../../../bridge/bridgeConnection';
import { currentLocale } from '../../../i18n/locale';
import { useT } from '../../../theme/ThemeContext';

const fieldLabels: Record<string, string> = {
  ALLOW: '允许的发信人 ID',
  PORT: '本机端口',
  SERVER: '服务器地址',
  ROOMS: '房间 ID',
  USER: '机器人用户 ID',
  EMAIL: '机器人邮箱',
  GRAPH_VERSION: 'Graph API 版本',
  DESTINATION: '官方账号 ID',
};
const ids: Record<string, string> = {
  telegram: 'user_id',
  weixin: 'from_user_id',
  discord: 'User ID',
  imessage: '+手机号 / Email',
  slack: 'Member ID',
  wecom: 'userid',
  dingtalk: 'senderId',
  lark: 'open_id',
  feishu: 'open_id',
  matrix: '@user:server',
  instagram: 'IGSID',
  messenger: 'PSID',
  whatsapp: 'messages.from',
  line: 'userId',
  viber: 'sender.id',
  zulip: 'sender_id',
};
export function ImConnections() {
  const t = useT();
  const zh = currentLocale().startsWith('zh');
  const pickText = (chinese: string, english: string) => (zh ? chinese : english);
  const labels: Record<ImStatus, string> = zh
    ? {
        stopped: '已停止',
        starting: '启动中',
        stopping: '停止中',
        running: '进程运行中',
        connected: '已连接',
        listening: '监听中',
        retrying: '重新连接中',
        failed: '进程异常退出',
        deliveryError: '处理或回复失败',
      }
    : {
        stopped: 'Stopped',
        starting: 'Starting',
        stopping: 'Stopping',
        running: 'Running',
        connected: 'Connected',
        listening: 'Listening',
        retrying: 'Reconnecting',
        failed: 'Unexpected exit',
        deliveryError: 'Turn or reply failed',
      };
  const [rows, setRows] = useState<ImState[]>([]);
  const [selected, select] = useState('fakechat');
  const [error, setError] = useState(false);
  const [disconnected, setDisconnected] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const generation = useRef(0);
  const api = desktopHost()?.imChannels;
  const row = rows.find((r) => r.id === selected);
  const channel = channels.find((c) => c.id === selected)!;
  const [draft, setDraft] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!api) return;
    let active = true;
    async function refresh() {
      if (!api || busy) return;
      const n = ++generation.current;
      try {
        const data = await api({ action: 'list' });
        if (active && generation.current === n) {
          setRows(data);
          setDisconnected(false);
        }
      } catch {
        if (active && generation.current === n) setDisconnected(true);
      }
    }
    void refresh();
    window.addEventListener('focus', refresh);
    const timer = setInterval(refresh, 1200);
    return () => {
      active = false;
      window.removeEventListener('focus', refresh);
      clearInterval(timer);
    };
  }, [api, busy]);
  useEffect(() => {
    setDraft({});
    setConfirm(false);
    setError(false);
  }, [selected, row?.revision, row?.scope]);
  async function act(action: Exclude<ImCommand['action'], 'list'>, key?: string) {
    if (!api || !row || busy) return;
    generation.current++;
    setBusy(true);
    setError(false);
    try {
      const values = Object.fromEntries(
        channel.fields.map((k) => [k, draft[k] ?? row.values[k] ?? (k === 'PORT' ? '8787' : '')]),
      );
      setRows(
        await api({
          id: selected,
          revision: row.revision,
          scope: row.scope,
          action,
          key,
          values: action === 'save' ? values : undefined,
        }),
      );
      setConfirm(false);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  if (!api || !row)
    return (
      <p role="status">
        {error || disconnected || !api
          ? pickText('桌面连接服务不可用', 'Desktop service unavailable')
          : pickText('读取配置中…', 'Loading…')}
      </p>
    );
  const active = !['stopped', 'failed'].includes(row.status);
  const local = selected === 'fakechat';
  const canOpen = local && row.status === 'running' && !disconnected;
  const statusLabel = (status: ImStatus, isLocal: boolean) => {
    if (disconnected) return pickText('状态不可用', 'Status unavailable');
    if (isLocal && status === 'failed')
      return pickText('无法监听，请检查端口或重新启动', 'Unavailable. Check the port or restart.');
    if (isLocal && status === 'retrying') return pickText('正在重新检查端口', 'Rechecking port');
    return labels[status];
  };
  const dirty = Object.keys(draft).length > 0;
  const problem = ['failed', 'deliveryError', 'retrying'].includes(row.status);
  const input: CSSProperties = {
    background: t.surfaceHover,
    color: t.text,
    padding: '9px 11px',
    border: 0,
    borderRadius: 7,
    font: 'inherit',
    width: '100%',
    minWidth: 0,
    boxSizing: 'border-box',
  };
  const flex: CSSProperties = { display: 'flex', alignItems: 'center', gap: 9, flexWrap: 'wrap' };
  const button: CSSProperties = { ...input, width: 'auto', cursor: 'pointer', fontWeight: 500 };
  const primary = { ...button, background: t.accent, color: '#fff' };
  return (
    <section style={{ display: 'grid', gap: 16, fontSize: 13, color: t.text, lineHeight: 1.5 }}>
      <style>
        {
          '.im-settings :is(button,input,select):focus-visible{outline:none;filter:brightness(0.88)} .im-settings button:disabled{opacity:.5;cursor:default!important}'
        }
      </style>
      <div className="im-settings" style={{ display: 'grid', gap: 14 }}>
        <div style={flex}>
          <select
            aria-label={pickText('渠道', 'Channel')}
            style={{ ...input, flex: 1 }}
            value={selected}
            disabled={busy}
            onChange={(e) => {
              select(e.target.value);
              setDraft({});
              setConfirm(false);
            }}
          >
            {channels.map((c) => {
              const item = rows.find((r) => r.id === c.id);
              return (
                <option key={c.id} value={c.id}>
                  {c.label} ·{' '}
                  {item?.revision
                    ? statusLabel(item.status, c.id === 'fakechat')
                    : pickText('未配置', 'Not configured')}
                </option>
              );
            })}
          </select>
          <strong
            role="status"
            style={{ fontWeight: 500, color: problem ? t.danger : active ? t.ok : t.text3 }}
          >
            {statusLabel(row.status, local)}
          </strong>
        </div>
        <div style={{ color: t.text2 }}>
          {selected === 'fakechat'
            ? pickText(
                '本机模拟回声，不调用模型或外部账号。启动后点击「打开本地聊天」。',
                'Local echo only. Start Fakechat and choose Open local chat. No model or external account.',
              )
            : pickText(
                '只接收白名单内的文字消息。消息会发送至当前模型，回复发回原会话。多个 ID 用英文逗号分隔。',
                'Only listed senders can use the selected model. Replies return to the original chat. Separate IDs with commas.',
              )}
          {['matrix', 'slack'].includes(selected) &&
            pickText(' 共享空间内的回复对其他成员可见。', ' Shared room replies are public to members.')}
          {selected === 'imessage' &&
            pickText(
              ' 仅限 macOS，需要信息 App、完全磁盘访问和自动化授权。',
              ' Requires Messages, Full Disk Access and Automation on macOS.',
            )}
          {selected === 'weixin' &&
            pickText(' 使用已绑定的 iLink 机器人，仅支持私聊。', ' Requires a bound iLink bot. DMs only.')}
          {channel.kind === 'hook' &&
            pickText(' 平台回调需通过 HTTPS 转发到下方地址。', ' Forward HTTPS callbacks to the address below.')}
        </div>
        <form
          autoComplete="off"
          onSubmit={(e) => {
            e.preventDefault();
            void act('save');
          }}
          style={{ display: 'grid', gap: 12 }}
        >
          {channel.fields.map((k) => (
            <label key={selected + k} style={{ display: 'grid', gap: 5, color: t.text2 }}>
              {(zh && fieldLabels[k]) || k.split('_').join(' ')}
              <input
                style={input}
                type={secretField(k) ? 'password' : 'text'}
                name={k}
                autoComplete={secretField(k) ? 'new-password' : 'off'}
                spellCheck={false}
                required={!row.saved.includes(k)}
                readOnly={active || busy}
                placeholder={
                  row.saved.includes(k)
                    ? pickText('已加密保存，留空保留', 'Saved securely. Leave blank to keep')
                    : k === 'ALLOW'
                      ? ids[selected]
                      : k === 'SERVER'
                        ? 'https://…'
                        : k === 'GRAPH_VERSION'
                          ? 'vXX.X'
                          : ''
                }
                value={draft[k] ?? row.values[k] ?? (k === 'PORT' ? '8787' : '')}
                onChange={(e) => setDraft({ ...draft, [k]: e.target.value })}
              />
            </label>
          ))}
          {channel.fields.includes('PORT') && (
            <code style={{ userSelect: 'text', color: t.text2 }}>
              http://127.0.0.1:{draft.PORT ?? row.values.PORT ?? '8787'}/
              {channel.kind === 'hook' ? 'events' : ''}
            </code>
          )}
          <div style={flex}>
            {(!active || local) && (
              <button
                style={dirty || !row.revision ? primary : button}
                disabled={busy || active || disconnected || (!dirty && !!row.revision)}
              >
                {pickText('保存配置', 'Save')}
              </button>
            )}
            {local ? (
              <>
                <button
                  type="button"
                  style={!active && row.revision && !dirty ? primary : button}
                  disabled={busy || disconnected || active || !row.revision || dirty}
                  onClick={() => void act('start')}
                >
                  {pickText('启动', 'Start')}
                </button>
                <button
                  type="button"
                  style={button}
                  disabled={busy || disconnected || !active || row.status === 'stopping'}
                  onClick={() => void act('stop')}
                >
                  {pickText('停止', 'Stop')}
                </button>
                <button
                  type="button"
                  style={canOpen ? primary : button}
                  disabled={busy || !canOpen}
                  onClick={() => void act('open')}
                >
                  {pickText('打开本地聊天', 'Open local chat')}
                </button>
              </>
            ) : (
              <button
                style={active ? button : primary}
                type="button"
                disabled={busy || row.status === 'stopping' || (!active && (!row.revision || dirty))}
                onClick={() => void act(active ? 'stop' : 'start')}
              >
                {active ? pickText('停止', 'Stop') : pickText('启动', 'Start')}
              </button>
            )}
            {!active && row.revision && (
              <button
                type="button"
                style={{ ...button, marginLeft: 'auto', color: t.danger }}
                disabled={busy}
                onClick={() => (confirm ? void act('remove') : setConfirm(true))}
              >
                {confirm ? pickText('确认移除配置', 'Confirm removal') : pickText('移除', 'Remove')}
              </button>
            )}
            {confirm && (
              <button type="button" style={button} onClick={() => setConfirm(false)}>
                {pickText('取消', 'Cancel')}
              </button>
            )}
          </div>
        </form>
        {error && (
          <div role="alert" style={{ color: t.danger }}>
            {pickText(
              '操作失败，请检查必填项、端口、安全存储和渠道状态。',
              'Action failed. Check required fields, port, secure storage and channel status.',
            )}
          </div>
        )}
        <div style={{ borderTop: '1px solid ' + t.border, paddingTop: 15 }}>
          <strong>
            {pickText('当前会话', 'Active sessions')} · {row.sessions.length}
          </strong>
          <p style={{ color: t.text3, margin: '6px 0' }}>
            {pickText(
              '重启后保留会话和暂停状态。重置会解除绑定，下次消息会新建会话，历史记录仍保留。',
              'Bindings and pauses survive restarts. Reset starts a new conversation on the next message and keeps prior transcripts.',
            )}
          </p>
          {[...row.sessions]
            .sort((a, b) => b.updated - a.updated)
            .map((s) => (
              <div key={s.key} style={{ ...flex, padding: '10px 0' }}>
                <div style={{ flex: 1, minWidth: 120, overflowWrap: 'anywhere' }}>
                  {s.sender} · {s.room}
                  <div style={{ color: t.text3 }}>
                    {s.count} {pickText('次回复', 'replies')} · {new Date(s.updated).toLocaleTimeString()}
                  </div>
                </div>
                <button
                  style={button}
                  disabled={busy}
                  onClick={() => void act(s.paused ? 'resume' : 'pause', s.key)}
                >
                  {s.paused ? pickText('恢复', 'Resume') : pickText('暂停', 'Pause')}
                </button>
                <button style={button} disabled={busy} onClick={() => void act('reset', s.key)}>
                  {pickText('重置', 'Reset')}
                </button>
              </div>
            ))}
        </div>
      </div>
    </section>
  );
}
