import { BrowserWindow, ipcMain, screen, type IpcMainEvent } from 'electron';
import {
  CH_VOICE_OVERLAY_ACTION, CH_VOICE_OVERLAY_UPDATE, isVoiceOverlayAction, parseVoiceOverlayView,
  type VoiceOverlayAction, type VoiceOverlayView,
} from '../shared/voiceOverlay.js';
import { CH_VOICE_OVERLAY_LEVEL, CH_VOICE_OVERLAY_PRESS, CH_VOICE_OVERLAY_VIEW } from '../shared/voiceOverlayPage.js';

const WIDTH = 460;
const HEIGHT = 108;
/** Lets the page play its exit, and lets a Retry (stop, then start) keep the same window. */
const EXIT_MS = 240;
/** A renderer that does not confirm Stop by then loses the microphone anyway. */
const STOP_CONFIRM_MS = 3_000;
/** Covers the minimize and restore animations of macOS. */
const WINDOW_SETTLE_MS = 700;

export interface VoiceOverlayOptions {
  preload: string;
  load(window: BrowserWindow): Promise<void>;
  /** Only the app's main windows may open the overlay. */
  isOwner(window: BrowserWindow): boolean;
  /** Stops all native audio at once, whatever the renderer does. */
  releaseAudio(): void;
}

/**
 * The voice conversation of a main window, shown above every app at the top of
 * the screen. While it is visible the user can see that the microphone is in
 * use, so the conversation may outlive the main window being hidden, minimized
 * or covered; without it those still stop audio.
 */
export class VoiceOverlay {
  private window: BrowserWindow | undefined;
  private owner: BrowserWindow | undefined;
  private view: VoiceOverlayView | null = null;
  private ready = false;
  private exitTimer: NodeJS.Timeout | undefined;
  private stopTimer: NodeJS.Timeout | undefined;
  private readonly watched = new WeakSet<BrowserWindow>();
  private readonly unthrottled = new WeakSet<BrowserWindow>();

  constructor(private readonly options: VoiceOverlayOptions) {
    ipcMain.on(CH_VOICE_OVERLAY_UPDATE, this.onUpdate);
    ipcMain.on(CH_VOICE_OVERLAY_PRESS, this.onPress);
    screen.on('display-metrics-changed', this.place);
    screen.on('display-removed', this.place);
  }

  /** On screen, above whatever app the user is in. Also between the stop and the start of a Retry. */
  visible(): boolean {
    return this.window?.isVisible() === true;
  }

  /** Whether this window's conversation is on screen, and so may go on while the window itself is hidden. */
  covers(window: BrowserWindow): boolean {
    return this.owner === window && this.visible();
  }

  level(value: number): void {
    if (this.ready && this.view) this.window?.webContents.send(CH_VOICE_OVERLAY_LEVEL, value);
  }

  /** Ends the conversation as its Close button does. */
  stop(): void {
    if (this.view) this.act('close');
  }

  dispose(): void {
    ipcMain.off(CH_VOICE_OVERLAY_UPDATE, this.onUpdate);
    ipcMain.off(CH_VOICE_OVERLAY_PRESS, this.onPress);
    screen.off('display-metrics-changed', this.place);
    screen.off('display-removed', this.place);
    this.close();
  }

  private readonly onUpdate = (event: IpcMainEvent, value: unknown): void => {
    const sender = BrowserWindow.fromWebContents(event.sender);
    if (!sender || event.senderFrame !== event.sender.mainFrame || !this.options.isOwner(sender)) return;
    if (value === null) {
      if (this.owner === sender) this.finish();
      return;
    }
    // One microphone, one overlay: a second window cannot take it over.
    if (this.view && this.owner !== sender) return;
    const view = parseVoiceOverlayView(value);
    clearTimeout(this.exitTimer);
    if (this.owner !== sender) {
      this.close();
      this.adopt(sender);
    }
    this.view = view;
    if (this.window) this.send();
    else {
      const loading = this.open();
      const openingWindow = this.window;
      void loading.catch(() => {
        if (this.window === openingWindow && this.owner === sender) this.lost();
      });
    }
  };

  private readonly onPress = (event: IpcMainEvent, action: unknown): void => {
    if (event.sender !== this.window?.webContents || !this.view || !isVoiceOverlayAction(action)) return;
    this.act(action);
  };

  private act(action: VoiceOverlayAction): void {
    const owner = this.owner;
    if (!owner || owner.isDestroyed()) return;
    if (action === 'close') {
      clearTimeout(this.stopTimer);
      this.stopTimer = setTimeout(() => this.options.releaseAudio(), STOP_CONFIRM_MS);
    }
    owner.webContents.send(CH_VOICE_OVERLAY_ACTION, action);
  }

  private adopt(owner: BrowserWindow): void {
    this.owner = owner;
    // Chromium otherwise reports a covered or minimized page as hidden and
    // slows its timers, which ends the conversation the overlay is showing.
    owner.webContents.setBackgroundThrottling(false);
    this.unthrottled.add(owner);
    if (this.watched.has(owner)) return;
    this.watched.add(owner);
    const gone = () => {
      if (this.owner !== owner) return;
      this.close();
      this.options.releaseAudio();
    };
    owner.once('closed', gone);
    for (const back of ['show', 'restore', 'focus'] as const) owner.on(back as 'show', () => this.restoreThrottling(owner));
    owner.webContents.on('render-process-gone', gone);
    owner.webContents.on('did-start-navigation', details => {
      if (details.isMainFrame && !details.isSameDocument) gone();
    });
  }

  /**
   * Only while the window is on screen: when a hidden window is throttled
   * again, its page keeps the wrong `document.hidden` after it comes back,
   * and voice could not start there any more.
   */
  private restoreThrottling(owner: BrowserWindow): void {
    if (!this.unthrottled.has(owner) || owner.isDestroyed() || owner.isMinimized() || !owner.isVisible()) return;
    setTimeout(() => {
      if (this.owner === owner || owner.isDestroyed() || !this.unthrottled.has(owner)) return;
      if (!owner.isVisible() || owner.isMinimized()) return;
      this.unthrottled.delete(owner);
      owner.webContents.setBackgroundThrottling(true);
    }, WINDOW_SETTLE_MS);
  }

  private async open(): Promise<void> {
    const window = this.window = new BrowserWindow({
      show: false, width: WIDTH, height: HEIGHT, frame: false, transparent: true, hasShadow: false,
      resizable: false, minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true,
      // A click works at once and leaves the user's app active, with its keyboard focus.
      focusable: false, acceptFirstMouse: true, alwaysOnTop: true,
      ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
      webPreferences: { preload: this.options.preload, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true },
    });
    window.setAlwaysOnTop(true, 'status');
    // Without the skip, macOS removes the app's Dock icon while the overlay is up.
    window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', event => event.preventDefault());
    window.webContents.on('render-process-gone', () => { if (this.window === window) this.lost(); });
    window.once('closed', () => { if (this.window === window) this.lost(); });
    // Hiding the whole app (Command-H) takes the overlay along.
    window.on('hide', () => { if (this.window === window && !window.isVisible()) this.stop(); });
    this.place();
    await this.options.load(window);
    if (this.window !== window || window.isDestroyed()) return;
    this.ready = true;
    this.send();
    window.showInactive();
  }

  private send(): void {
    if (this.ready) this.window?.webContents.send(CH_VOICE_OVERLAY_VIEW, this.view);
  }

  /** Top centre of the screen the user is working on, right below its menu bar. */
  private readonly place = (): void => {
    if (!this.window || this.window.isDestroyed()) return;
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    this.window.setBounds({ x: Math.round(area.x + (area.width - WIDTH) / 2), y: area.y, width: WIDTH, height: HEIGHT });
  };

  private finish(): void {
    clearTimeout(this.stopTimer);
    if (!this.view) return;
    this.view = null;
    this.send();
    this.exitTimer = setTimeout(() => this.close(), EXIT_MS);
  }

  /** The overlay went away by itself: nothing shows the open microphone any more, so the conversation ends. */
  private lost(): void {
    const { owner, view } = this;
    this.close();
    if (!view) return;
    this.options.releaseAudio();
    if (owner && !owner.isDestroyed()) owner.webContents.send(CH_VOICE_OVERLAY_ACTION, 'close' satisfies VoiceOverlayAction);
  }

  private close(): void {
    clearTimeout(this.exitTimer);
    clearTimeout(this.stopTimer);
    const { window, owner } = this;
    this.window = this.owner = undefined;
    this.view = null;
    this.ready = false;
    if (owner) this.restoreThrottling(owner);
    if (window && !window.isDestroyed()) window.destroy();
  }
}
