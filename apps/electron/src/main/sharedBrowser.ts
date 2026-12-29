import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { HeadlessPipe } from './headlessPipe.js';
import { viewport, type PanelCommand, type PanelState, type ElementNote } from '../shared/browserPanel.js';
// The same fixed, isolated-world operations used by the native extension.
// @ts-ignore Extension modules ship as plain JS.
import { pageAction } from '../../browser-extension/pageActions.js';
// @ts-ignore Extension modules ship as plain JS.
import { computerAction } from '../../browser-extension/computer.js';
// @ts-ignore Extension modules ship as plain JS.
import { keyDescription } from '../../browser-extension/policy.js';

type Data = Record<string, any>;
interface Tab {
  id: number;
  target: string;
  session: string;
  data: Data;
  cursor?: { x: number; y: number };
  blocked?: string;
}

// Runs in a fresh isolated world. Never collect form values, page text or URL secrets.
function identify(x: number, y: number) {
  const element = document.elementFromPoint(x, y);
  if (!element) return;
  const parts: string[] = [];
  for (let node: Element | null = element; node; node = node.parentElement) {
    const tag = CSS.escape(node.localName);
    if (node.id && document.querySelectorAll('#' + CSS.escape(node.id)).length === 1) {
      parts.unshift('#' + CSS.escape(node.id));
      break;
    }
    const name = node.getAttribute('name');
    const named = name && tag + '[name="' + CSS.escape(name) + '"]';
    if (named && document.querySelectorAll(named).length === 1) {
      parts.unshift(named);
      break;
    }
    let index = 1;
    for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) index++;
    parts.unshift(tag + ':nth-child(' + index + ')');
    if (parts.length > 64) return;
  }
  const selector = parts.join(' > ');
  if (selector.length > 2048 || document.querySelector(selector) !== element) return;
  const rect = element.getBoundingClientRect();
  return {
    selector,
    tag: element.localName,
    url: (location.origin + location.pathname).slice(0, 2048),
    x: rect.x,
    y: rect.y,
    width: rect.width,
    height: rect.height,
  };
}

export class SharedBrowser {
  readonly scope = 'panel:' + randomUUID();
  readonly pipe: HeadlessPipe;
  private tabs = new Map<number, Tab>();
  private active = 0;
  private sequence = randomInt(1, 1 << 30);
  private children = new Map<string, Tab>();
  private lease?: string;
  private pending?: { token: string; expires: number; url: string; document: string };
  private generation = 0;
  get epoch() {
    return this.generation;
  }
  private get manual() {
    return !!this.lease;
  }
  private activeAgent?: AbortController;
  private queue = Promise.resolve();
  private context?: string;

  constructor(
    chrome: string,
    private allowed: (url: string) => boolean,
  ) {
    this.pipe = new HeadlessPipe(chrome);
    this.pipe.onEvent = (method, event, session) => {
      const tab = this.children.get(session) ?? [...this.tabs.values()].find((t) => t.session === session);
      if (method === 'Target.detachedFromTarget') this.children.delete(event.sessionId);
      if (method === 'Target.targetDestroyed' || method === 'Target.targetCrashed') {
        for (const item of this.tabs.values())
          if (item.target === event.targetId) {
            this.tabs.delete(item.id);
            for (const [id, parent] of this.children) if (parent === item) this.children.delete(id);
            if (this.active === item.id) this.active = [...this.tabs.keys()].at(-1) ?? 0;
          }
      }
      if (method === 'Target.attachedToTarget' && event.targetInfo.type === 'iframe') {
        if (!tab) return this.close();
        const child = event.sessionId;
        this.children.set(child, tab);
        void this.protect(child)
          .then(() => this.pipe.send('Runtime.runIfWaitingForDebugger', {}, child))
          .catch(() => {
            if (this.children.has(child)) this.close();
          });
      }
      const send = (name: string, args: Data) => void this.pipe.send(name, args, session).catch(() => {});
      if (method === 'Fetch.requestPaused') {
        const { requestId, request } = event;
        if (tab && this.allowed(request.url)) send('Fetch.continueRequest', { requestId });
        else {
          if (tab) tab.blocked = 'Navigation blocked. Approve the destination in the address bar.';
          send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
        }
      }
      if (method === 'Page.javascriptDialogOpening') send('Page.handleJavaScriptDialog', { accept: false });
      if (method === 'Page.fileChooserOpened')
        send('DOM.setFileInputFiles', { files: [], backendNodeId: event.backendNodeId });
      if (method === 'Target.targetCreated' && event.targetInfo.type === 'page' && event.targetInfo.openerId)
        void this.pipe.send('Target.closeTarget', { targetId: event.targetInfo.targetId }).catch(() => {});
    };
  }

  // Each out-of-process iframe has its own CDP session. Install the same
  // document policy recursively before allowing a newly attached frame to run.
  private async protect(session: string) {
    await this.pipe.send('Page.enable', {}, session);
    await this.pipe.send('Page.setInterceptFileChooserDialog', { enabled: true }, session);
    await this.pipe.send('Fetch.enable', { patterns: [{ resourceType: 'Document' }] }, session);
    await this.pipe.send(
      'Target.setAutoAttach',
      { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: 'iframe' }, { exclude: true }] },
      session,
    );
  }

  serialize<T>(work: () => Promise<T>) {
    const next = this.queue.then(work);
    this.queue = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  interruptAgent() {
    this.generation++;
    this.lease = randomUUID();
    this.pending = undefined;
    this.activeAgent?.abort(new Error('User has taken control of this browser'));
  }

  close() {
    this.interruptAgent();
    this.pipe.close();
  }

  requireAgent(epoch = this.epoch) {
    if (this.manual || epoch !== this.epoch) throw new Error('User has taken control of this browser. Wait for handback.');
    if (this.pipe.closed) throw new Error('Browser closed');
  }

  async agent<T>(work: (signal: AbortSignal) => Promise<T>, caller?: AbortSignal, epoch = this.epoch) {
    this.requireAgent(epoch);
    return this.serialize(async () => {
      this.requireAgent(epoch);
      const controller = new AbortController();
      this.activeAgent = controller;
      const signal = caller ? AbortSignal.any([caller, controller.signal]) : controller.signal;
      try {
        signal.throwIfAborted();
        const result = await work(signal);
        signal.throwIfAborted();
        return result;
      } finally {
        this.activeAgent = undefined;
      }
    });
  }

  private async frameKey(tab: Tab) {
    const [page, metrics] = await Promise.all([this.current(tab), this.pipe.send('Page.getLayoutMetrics', {}, tab.session)]);
    const { pageX, pageY, offsetX, offsetY, scale, clientWidth, clientHeight } = metrics.cssVisualViewport;
    const key = createHash('sha256')
      .update(
        JSON.stringify([
          this.scope,
          this.lease,
          tab.id,
          page.frameId,
          page.loader,
          page.url,
          pageX,
          pageY,
          offsetX,
          offsetY,
          scale,
          clientWidth,
          clientHeight,
        ]),
      )
      .digest('hex');
    return { ...page, key };
  }

  async approvalSource(tabId: unknown) {
    return (await this.frameKey(this.tab(tabId === undefined ? this.active : Number(tabId)))).key;
  }

  async challenge(url: string, origin: string) {
    const token = randomUUID();
    this.pending = { url, token, expires: Date.now() + 120000, document: (await this.frameKey(this.tab())).key };
    return { origin, token };
  }

  async confirm(url: string, token: string) {
    const pending = this.pending;
    this.pending = undefined;
    if (
      !pending ||
      pending.url !== url ||
      pending.token !== token ||
      pending.expires <= Date.now() ||
      pending.document !== (await this.frameKey(this.tab())).key
    )
      throw new Error('Site approval expired or page changed');
  }

  private async create(check: () => void = () => {}) {
    check();
    if (this.tabs.size >= 8) throw new Error('Close a tab first');
    if (!this.context) {
      const { browserContextId } = await this.pipe.send('Target.createBrowserContext', { disposeOnDetach: true });
      try {
        check();
        await this.pipe.send('Browser.setDownloadBehavior', { browserContextId, behavior: 'deny' });
        await this.pipe.send('Target.setDiscoverTargets', { discover: true });
        this.context = browserContextId;
      } catch (error) {
        await this.pipe.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
        throw error;
      }
    }
    check();
    const { targetId } = await this.pipe.send('Target.createTarget', { browserContextId: this.context, url: 'about:blank' });
    try {
      check();
      const { sessionId } = await this.pipe.send('Target.attachToTarget', { targetId, flatten: true });
      const tab: Tab = { id: ++this.sequence, target: targetId, session: sessionId, data: {} };
      await this.protect(sessionId);
      await this.pipe.send(
        'Emulation.setDeviceMetricsOverride',
        { ...viewport, deviceScaleFactor: 1, mobile: false },
        sessionId,
      );

      check();
      this.tabs.set(tab.id, tab);
      this.active = tab.id;
      return { tabId: tab.id, url: 'about:blank' };
    } catch (error) {
      await this.pipe.send('Target.closeTarget', { targetId }).catch(() => {});
      throw error;
    }
  }

  private tab(id = this.active) {
    const tab = this.tabs.get(id);
    if (!tab) throw new Error('Unknown session tab');
    return tab;
  }

  private async current(tab: Tab) {
    const {
      frameTree: { frame },
    } = await this.pipe.send('Page.getFrameTree', {}, tab.session);
    return { url: frame.url as string, loader: frame.loaderId as string, frameId: frame.id as string };
  }

  private async list() {
    return Promise.all(
      [...this.tabs.values()].map(async (tab) => {
        const { url } = await this.current(tab);
        return { id: tab.id, url: this.allowed(url) ? url : 'about:blank', title: '' };
      }),
    );
  }

  async dispatch(input: Data, signal?: AbortSignal, current: () => void = () => {}, expectedFrame?: string): Promise<Data> {
    const check = () => {
      signal?.throwIfAborted();
      current();
    };
    check();
    const action = input.action;
    if (action === 'tabs') {
      // Runtime uses the first tab for navigation with no explicit tabId.
      const tabs = await this.list();
      return { tabs: tabs.sort((a, b) => Number(b.id === this.active) - Number(a.id === this.active)) };
    }
    if (action === 'tabs_create_mcp' || action === 'navigate' || action === 'tabs_close_mcp') this.pending = undefined;
    if (action === 'tabs_create_mcp') return this.create(check);
    const tab = this.tab(input.tabId);
    const send = async (method: string, params?: Data) => {
      check();
      return this.pipe.send(method, params, tab.session);
    };
    const before = await this.frameKey(tab);
    check();
    if (expectedFrame && before.key !== expectedFrame) throw new Error('Page changed, refresh the preview');
    if (action === 'inspect') return { id: tab.id, url: before.url };
    if (action === 'tabs_close_mcp') {
      if (
        input.expectedOrigin &&
        input.expectedOrigin !== (before.url === 'about:blank' ? before.url : new URL(before.url).origin)
      )
        throw new Error('Tab changed before close');
      await send('Target.closeTarget', { targetId: tab.target });
      this.tabs.delete(tab.id);
      if (this.active === tab.id) this.active = [...this.tabs.keys()].at(-1) ?? 0;
      if (!this.active) await this.create(check);
      return { tabId: tab.id };
    }
    this.active = tab.id;
    if (action === 'navigate') {
      tab.data = {};
      tab.cursor = undefined;
      tab.blocked = undefined;
      let loader: string | undefined;
      let destination: string;
      if (input.url === 'back' || input.url === 'forward') {
        const { entries, currentIndex } = await send('Page.getNavigationHistory');
        const entry = entries[currentIndex + (input.url === 'back' ? -1 : 1)];
        if (!entry || !this.allowed(entry.url)) throw new Error('No approved history entry');
        destination = entry.url;
        await send('Page.navigateToHistoryEntry', { entryId: entry.id });
      } else {
        if (!this.allowed(input.url)) throw new Error('Site not approved');
        destination = new URL(input.url).href;
        const result = await send('Page.navigate', { url: input.url });
        loader = result.loaderId;
        if (result.errorText) throw new Error(tab.blocked || result.errorText);
      }
      for (let i = 0; i < 60; i++) {
        signal?.throwIfAborted();
        const now = await this.current(tab);
        if (
          this.allowed(now.url) &&
          (loader ? now.loader === loader : now.url === destination || now.loader !== before.loader)
        )
          return { tabId: tab.id, url: now.url };
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(tab.blocked || 'Navigation did not commit');
    }
    const verify = async () => {
      signal?.throwIfAborted();
      const now = await this.current(tab);
      if (
        now.loader !== before.loader ||
        now.url !== before.url ||
        !this.allowed(now.url) ||
        new URL(now.url).origin !== input.expectedOrigin
      )
        throw new Error('Page changed, refresh the preview');
    };
    await verify();
    const sendCommand = async (method: string, params?: Data) => {
      await verify();
      if (expectedFrame && method.startsWith('Input.') && (await this.frameKey(tab)).key !== expectedFrame)
        throw new Error('Viewport changed, wait for a fresh frame');
      if (method === 'Input.dispatchMouseEvent' && params) tab.cursor = { x: params.x, y: params.y };
      return send(method, params);
    };
    const page = () => pageAction(input, tab.data, sendCommand, verify);
    const getViewport = async () => {
      const { cssVisualViewport: v } = await send('Page.getLayoutMetrics');
      return {
        width: v.clientWidth,
        height: v.clientHeight,
        offsetX: v.offsetX,
        offsetY: v.offsetY,
        pageX: v.pageX,
        pageY: v.pageY,
        scale: v.scale,
      };
    };
    if (action === 'computer' && input.operation === 'wait') {
      if (
        typeof input.duration !== 'number' ||
        !Number.isFinite(input.duration) ||
        input.duration < 0 ||
        input.duration > 10
      )
        throw new Error('Wait duration must be between 0 and 10 seconds');
      await delay(input.duration * 1000, undefined, { signal });
      return { ok: true };
    }
    let result;
    if (['read_page', 'find', 'form_input', 'get_page_text'].includes(action)) result = await page();
    else {
      const operation = { click: 'left_click', screenshot: 'screenshot', key: 'key', type: 'type' }[String(action)];
      if (!operation && action !== 'computer') throw new Error('Unsupported headless browser action');
      const command = operation
        ? { action: 'computer', operation, coordinate: [input.x, input.y], text: input.key ?? input.text }
        : input;
      if (
        !expectedFrame &&
        command.coordinate &&
        ['left_click', 'right_click', 'double_click', 'triple_click', 'left_click_drag', 'hover', 'scroll'].includes(
          command.operation,
        ) &&
        tab.data.lastFrame !== before.key
      )
        throw new Error('Take a fresh screenshot before using coordinates');
      result = await computerAction({ ...command, tabId: tab.id }, tab.data, {
        verify,
        sendCommand,
        page,
        keyDescription,
        viewport: getViewport,
        sameViewport: (a: Data, b: Data) => Object.keys(a).every((k) => a[k] === b[k]),
        release: (method: string, params: Data) => this.pipe.send(method, params, tab.session),
      });
      if (command.operation === 'screenshot' || command.operation === 'zoom') {
        if ((await this.frameKey(tab)).key !== before.key) throw new Error('Page changed during capture');
        tab.data.lastFrame = before.key;
      }
    }
    await verify();
    return result;
  }

  async panel(
    cmd: PanelCommand,
    navigate: (url: string, token?: string) => Promise<PanelState['approval']>,
    guard: () => void = () => {},
  ): Promise<PanelState> {
    guard();
    if ((cmd.action === 'open' || cmd.action === 'frame') && !this.active) await this.create(guard);
    if (cmd.action === 'take' && !this.manual) this.interruptAgent();
    if (cmd.action === 'release') {
      if (!this.lease || cmd.lease !== this.lease) throw new Error('Control changed');
      if (cmd.noteDocument && (await this.frameKey(this.tab())).key !== cmd.noteDocument)
        throw new Error('Page changed, pick again');
      guard();
      this.lease = undefined;
      this.pending = undefined;
      for (const tab of this.tabs.values()) tab.data = {};
    }
    let note: ElementNote | undefined;
    let approval: PanelState['approval'];
    if (['new', 'select', 'remove'].includes(cmd.action)) this.pending = undefined;
    if (cmd.action === 'new') await this.create(guard);
    if (cmd.action === 'select') this.active = this.tab(cmd.tabId).id;
    if (cmd.action === 'remove') await this.dispatch({ action: 'tabs_close_mcp', tabId: cmd.tabId }, undefined, guard);
    if (cmd.action === 'navigate') approval = await navigate(cmd.url, cmd.approvalToken);
    const tab = this.tab();
    const before = await this.frameKey(tab);
    guard();
    const document = before.key;
    if ('document' in cmd) {
      if (!this.manual || cmd.document !== document || !this.allowed(before.url))
        throw new Error('Take control of the current page first');
      const expectedOrigin = new URL(before.url).origin;
      if (cmd.action === 'pick') {
        const { x, y } = cmd;
        if (![x, y].every(Number.isFinite)) throw new Error('Invalid position');
        const world = await this.pipe.send(
          'Page.createIsolatedWorld',
          { frameId: before.frameId, worldName: 'LingXi annotation' },
          tab.session,
        );
        if ((await this.frameKey(tab)).key !== document) throw new Error('Page changed');
        guard();
        const { result } = await this.pipe.send(
          'Runtime.callFunctionOn',
          {
            executionContextId: world.executionContextId,
            functionDeclaration: identify.toString(),
            arguments: [{ value: x }, { value: y }],
            returnByValue: true,
          },
          tab.session,
        );
        note = result?.value;
        if (!note?.selector) throw new Error('Choose another element');
      } else {
        tab.data.lastViewport = undefined;
        const command =
          'x' in cmd
            ? {
                operation: cmd.action === 'click' ? 'left_click' : cmd.action === 'move' ? 'hover' : 'scroll',
                coordinate: [cmd.x, cmd.y],
                scroll_direction: (cmd.delta ?? 0) < 0 ? 'up' : 'down',
                scroll_amount: Math.min(10, Math.max(1, Math.round(Math.abs(cmd.delta ?? 0) / 100))),
              }
            : { operation: cmd.action, text: cmd.text };
        await this.dispatch({ action: 'computer', expectedOrigin, ...command }, undefined, guard, document);
      }
    }
    const state: PanelState = {
      manual: this.manual,
      lease: this.lease,
      tabId: this.active,
      tabs: await this.list(),
      approval,
      note,
      blocked: tab.blocked,
    };
    if ((cmd.action === 'frame' || cmd.action === 'take' || note) && this.allowed(before.url)) {
      const { data } = await this.pipe.send(
        'Page.captureScreenshot',
        { format: 'jpeg', quality: 78, captureBeyondViewport: false },
        tab.session,
      );
      const after = await this.frameKey(tab);
      if (document !== after.key || !this.allowed(after.url)) {
        if (note) throw new Error('Page changed');
        return state;
      }
      Object.assign(state, { jpeg: data, document, cursor: tab.cursor });
    }
    return state;
  }
}
