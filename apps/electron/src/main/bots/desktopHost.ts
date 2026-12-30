import { desktopReview } from './desktopReview.js';
import { app, BrowserWindow, dialog, globalShortcut, net, powerMonitor, screen } from 'electron';
import { RtdbClient } from '@lingxi/bridge-client/remote';
import { watchDirectory } from './desktopDirectory.js';
import { displayText } from '../../../../web/src/remote/text.js';
import { nativeLocale, nativeTr } from '../../shared/nativeLocale.js';
import { phaseText, shortcut } from '../../shared/botDesktop.js';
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
    const html = `<!doctype html><html lang="${nativeLocale()}"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-stop'">
      <style>
        :root { color-scheme: light dark; }
        body {
          background: light-dark(#f8f8fa, #2c2c2e); color: light-dark(#1d1d1f, #f5f5f7);
          display: flex; align-items: center; justify-content: space-between; gap: 8px; height: 100vh;
          margin: 0; padding: 0 12px; font: 500 13px/1.35 -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
          user-select: none; -webkit-app-region: drag;
        }
        span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        button {
          flex: none; display: flex; align-items: center; gap: 7px; min-height: 32px; padding: 0 10px;
          border: 0; border-radius: 8px; background: light-dark(#ffe4e2, #532b2b); color: light-dark(#a11212, #ffaea7);
          font: inherit; font-weight: 600; cursor: pointer; -webkit-app-region: no-drag;
        }
        kbd { font: 500 12px/1.35 system-ui, sans-serif; }
        button:hover { background: light-dark(#ffd3cf, #653433); }
        button:focus-visible { outline: none; background: #ba1a1a; color: white; }
        button:active { background: #881212; color: white; }
        @media (prefers-contrast: more) {
          button { box-shadow: inset 0 0 0 1px currentColor; }
        }
        @media (forced-colors: active) {
          button:focus-visible { outline: 2px solid Highlight; }
        }
      </style>
      <span role="status">LingXi</span><button aria-keyshortcuts="Meta+Shift+.">${zh ? '停止' : 'Stop'} <kbd>${shortcut}</kbd></button>
      <script nonce="stop">document.querySelector("button").onclick=()=>window.close()</script>`;
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    win.showInactive();
    return { close, update(phase) {
      if (!win.isDestroyed()) void win.webContents.executeJavaScript(
        'document.querySelector("span").textContent=' + JSON.stringify('LingXi · ' + phaseText(phase, nativeLocale()))).catch(stop);
    } };
  } catch (e) { close(); throw e; }
};

export function desktopHost(options: Pick<Dependencies, 'foreground' | 'botName' | 'local' | 'account' | 'diagnostic'> & {
  shutdownSignal: AbortSignal;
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
    ...options, now: () => performance.now(),
    watchDirectory: (uid, publish) => watchDirectory(database(uid),uid,options.hostId,publish),
    async connect(uid, hostId, name) {
      const { createDesktopLink } = await import('./desktopLink.js');
      return createDesktopLink(uid, hostId, database(uid), 'LingXi Bot · ' + displayText(name, 40), app.getVersion());
    },
    consent(bot, target, signal, botId) {
      const here = target.id === 'local';
      const name = here ? (chinese() ? '本机' : 'This Mac') : target.name + ' · ' + target.id;
      return confirm(options.parentWindow(), displayText(bot) + ' · ' + botId.slice(-8) + ' → ' + name, chinese()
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
  const revoke = () => control.shutdown();
  const resume = () => control.revalidate();
  powerMonitor.on('resume', resume);
  powerMonitor.on('unlock-screen', resume);
  powerMonitor.on('lock-screen', revoke);
  powerMonitor.on('suspend', revoke);
  options.shutdownSignal.addEventListener('abort', () => {
    powerMonitor.removeListener('resume', resume);
    powerMonitor.removeListener('unlock-screen', resume);
    powerMonitor.removeListener('lock-screen', revoke);
    powerMonitor.removeListener('suspend', revoke);
    control.shutdown();
  }, { once: true });
  return control;
}
