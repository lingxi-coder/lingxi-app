import { desktopReview } from './desktopReview.js';
import { app, BrowserWindow, dialog, globalShortcut, net, powerMonitor, screen } from 'electron';
import { hostsPath, isHostOnline, parseHostRecord, RtdbClient } from '@lingxi/bridge-client/remote';
import { DeviceKeys } from '../../../../web/src/remote/deviceKey.js';
import { ViewerConnection } from '../../../../web/src/remote/viewerConnection.js';
import { displayText } from '../../../../web/src/remote/text.js';
import { nativeLocale, nativeTr } from '../../shared/nativeLocale.js';
import { phaseText, shortcut, type Target } from '../../shared/botDesktop.js';
import { remoteControlConfig } from '../remoteControl/config.js';
import { DesktopControl, type Dependencies } from './desktopControl.js';
import type { DesktopSurface } from './desktopRun.js';

function chinese() { return nativeLocale().startsWith('zh'); }
async function confirm(parent: BrowserWindow | undefined, message: string, detail: string, signal?: AbortSignal) {
  // macOS ignores AbortSignal for unparented synchronous dialogs. Always use
  // a visible trusted window so Stop, disconnect and expiry dismiss the sheet.
  if (signal?.aborted || !parent || parent.isDestroyed() || !parent.isVisible() || parent.isMinimized()) return false;
  const result = await dialog.showMessageBox(parent, {
    type: 'warning', message, detail, signal, buttons: [nativeTr('common_cancel'), nativeTr('permission_allow')],
    defaultId: 0, cancelId: 0, noLink: true,
  });
  return result.response === 1 && !signal?.aborted && !parent.isDestroyed() && parent.isVisible() && !parent.isMinimized();
}

const show: DesktopSurface['show'] = async stop => {
  const accelerator = 'Command+Shift+.';
  if (!globalShortcut.register(accelerator, stop)) throw new Error('Stop shortcut unavailable');
  const zh = chinese();
  let panel: BrowserWindow | undefined;
  const close = () => {
    globalShortcut.unregister(accelerator);
    if (panel && !panel.isDestroyed()) panel.destroy();
  };
  try {
    const { x, y, width } = screen.getPrimaryDisplay().workArea;
    const win = panel = new BrowserWindow({
      show: false, width: 324, height: 54, x: x + width - 340, y: y + 12,
      frame: false, resizable: false, alwaysOnTop: true, skipTaskbar: true, minimizable: false,
      webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true },
    });
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    win.setAlwaysOnTop(true, 'floating');
    win.on('close', event => { event.preventDefault(); stop(); });
    win.webContents.on('render-process-gone', stop);
    win.on('unresponsive', stop);
    win.on('hide', stop);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    const html = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-stop'">
      <style>body{background:#202425;color:white;display:flex;align-items:center;justify-content:space-between;margin:10px 14px;font:14px system-ui;-webkit-app-region:drag}
      button{color:#ffd4ce;background:#63312f;border:0;border-radius:8px;padding:8px 12px;-webkit-app-region:no-drag}</style>
      <span role="status">LingXi</span><button>${zh ? '停止' : 'Stop'} ${shortcut}</button>
      <script nonce="stop">document.querySelector("button").onclick=()=>window.close()</script>`;
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    win.showInactive();
    return { close, update(phase) {
      if (!win.isDestroyed()) void win.webContents.executeJavaScript(
        'document.querySelector("span").textContent=' + JSON.stringify('LingXi · ' + phaseText(phase, zh))).catch(stop);
    } };
  } catch (e) { close(); throw e; }
};

export function desktopHost(options: Pick<Dependencies, 'foreground' | 'botName' | 'local' | 'account'> & {
  token(refresh?: boolean): Promise<string>;
  hostId(): string | undefined;
  parentWindow(): BrowserWindow | undefined;
  echo: DesktopSurface['echo'];
}) {
  const config = remoteControlConfig(process.env, app.isPackaged);
  const database = (uid: string) => new RtdbClient({
    databaseUrl: config.rtdbUrl, namespace: config.rtdbNamespace,
    async getIdToken(refresh) {
      if (uid !== options.account()) throw new Error('Account changed');
      const token = await options.token(refresh);
      if (uid !== options.account()) throw new Error('Account changed');
      return token;
    },
    fetch: (input, init) => net.fetch(input, init),
  });
  const control = new DesktopControl({
    ...options, now: Date.now,
    async discover(uid) {
      const records = await database(uid).get(hostsPath(uid));
      const rows: Target[] = [];
      for (const [id, raw] of Object.entries(records ?? {})) {
        const parsed = parseHostRecord(raw);
        if (!parsed.ok || !/^[A-Za-z0-9_-]{22}$/.test(id) || id === options.hostId()) continue;
        const host = parsed.value;
        rows.push({ id, name: displayText(host.name, 64) || id, allowed: false,
          status: host.platform !== 'darwin' ? 'unsupported' : isHostOnline(host, Date.now()) ? 'ready' : 'offline' });
      }
      return rows;
    },
    connect(uid, hostId, name) {
      return new ViewerConnection({ uid, hostId, rtdb: database(uid), keys: new DeviceKeys(), desktopOnly: true,
        forceTunnel: true, deviceName: 'LingXi Bot · ' + displayText(name, 40), appVersion: app.getVersion() });
    },
    consent(bot, target, signal) {
      const here = target.id === 'local';
      const name = here ? (chinese() ? '本机' : 'This Mac') : target.name + ' · ' + target.id;
      return confirm(options.parentWindow(), displayText(bot) + ' → ' + name, chinese()
        ? '仅本次运行有效。每个任务还需在执行机确认。' + (here ? '若已开启 Bot 远程控制，配对的桌面助手也能请求此 Bot 执行任务。' : '请在目标机核对配对码。')
        : 'Temporary access. Each task needs confirmation on the target.' + (here ? ' If Bot Remote Control is on, paired assistants can request tasks here.' : ' Compare pairing codes on both Macs.'), signal);
    },
    surface: { show, echo: options.echo,
      review(executor, action, input, signal) {
        const review = desktopReview(action, input, chinese());
        if (!review) return Promise.resolve(false);
        return confirm(options.parentWindow(), displayText(executor) + ' · ' + review.title, review.detail, signal);
      },
      confirm(source, executor, task, signal, observeOnly, remote) {
        const origin = remote ? (chinese() ? '远程请求 · ' : 'Remote request · ') + displayText(source)
          : (chinese() ? '本机' : 'This Mac');
        const mode = observeOnly ? (chinese() ? '仅观察' : 'Observe only') : (chinese() ? '逐步确认操作' : 'Confirm each action');
        return confirm(options.parentWindow(), origin + ' → ' + displayText(executor) + ' · ' + mode, (chinese()
          ? '允许执行这一次任务？画面可能发送给当前模型并保留在会话中。停止无法撤销已发生的操作。'
          : 'Allow one task? Screens may reach the model and chat history. Stopping cannot undo actions.') + '\n\n' + task, signal);
      }
    },
  });
  const timer = setInterval(() => {
    try { control.tick(); } catch { control.shutdown(); }
  }, 2000);
  timer.unref();
  const revoke = () => control.shutdown();
  powerMonitor.on('lock-screen', revoke);
  powerMonitor.on('suspend', revoke);
  app.once('will-quit', () => {
    clearInterval(timer);
    powerMonitor.removeListener('lock-screen', revoke);
    powerMonitor.removeListener('suspend', revoke);
    control.shutdown();
  });
  return control;
}
