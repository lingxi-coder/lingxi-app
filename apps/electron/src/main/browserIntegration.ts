import { isSessionId } from './sessionIdentity.js';
import { SharedBrowser } from './sharedBrowser.js';
import { executable } from './headlessPipe.js';
import type { PanelCommand, PanelState } from '../shared/browserPanel.js';
import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import type { BrowserFrame, ComputerDevicePolicy, ComputerPermission, ComputerSettingsSnapshot } from '../shared/computerSettings.js';
import { browserCatalog, browserDefinition, browserSettingsPath, type BrowserId } from '../shared/browserCatalog.js';

// Browser identity is validated here; retain the installed native relay's framing protocol.
export const BROWSER_PROTOCOL = 'lingxi-browser/1';
export const BROWSER_EXTENSION_ID = 'nciganheacfkdbpdfdnjnjdkcabfbkmg';
const NATIVE_HOST = 'com.lingxi.browser';
const MAX_BODY = 16 * 1024 * 1024;
const DIAGNOSTICS = new Set(['read_console_messages', 'read_network_requests', 'resize_window']);
const TAB_ACTIONS = new Set(['tabs_close_mcp', 'read_page', 'get_page_text', 'find', 'form_input', 'computer', ...DIAGNOSTICS]);
const ACTIONS = new Set(['status', 'navigate', 'tabs', 'tabs_create_mcp', ...TAB_ACTIONS, 'screenshot', 'click', 'type', 'key', 'history', 'download', 'site_tools', 'cdp']);
type RecordValue = Record<string, unknown>;
type BrowserStatus = ComputerSettingsSnapshot['browserStatus'];
interface BrowserAudience { active(): boolean; send(frame: BrowserFrame | null): void }
interface BrowserOptions {
  audience?(session: string): BrowserAudience | undefined;
  policy(): ComputerDevicePolicy;
  descriptorPath: string;
  nativeHostPath: string;
  bridgeExecutable: string;
  extensionDirectory: string;
  onChanged?(): void;
  /** Hermetic tests never install browser configuration in the real profile. */
  nativeManifestPath?: string;
  nativeMessagingRoot?: string;
}
interface PendingCommand { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout; revision: string; sessionId?: string }
interface Approval { fingerprint: string; sessionId: string; revision: string; origin: string; scope: string; expires: number }
function object(value: unknown): RecordValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid browser request');
  return value as RecordValue;
}
export function browserOrigin(value: unknown): string {
  if (typeof value !== 'string' || value.length > 8192) throw new Error('A valid HTTP or HTTPS URL is required');
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Only HTTP and HTTPS sites are supported');
  return url.origin;
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a],[b]) => a.localeCompare(b)).map(([key,item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  return JSON.stringify(value);
}
export function browserPermission(policy: ComputerDevicePolicy, origin: string, scope: string): ComputerPermission {
  if (!policy.enabled) return 'deny';
  if (scope === 'history') return policy.browser.history;
  const site = policy.browser.sites.find(site => site.origin === origin);
  return scope === 'downloads' ? site?.downloads ?? policy.browser.defaultDownloads : site?.browsing ?? policy.browser.defaultBrowsing;
}
function shellQuote(value: string): string { return `'${value.replaceAll("'", "'\\''")}'`; }
function writePrivate(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  renameSync(temp, path);
}

/** Selected browser's extension transport; policy and credentials stay in Electron main. */
export class BrowserIntegration {
  private server?: Server;
  private readonly token = randomBytes(32).toString('hex');
  private nativeToken = randomBytes(32).toString('hex');
  private peerId?: string;
  private endpoint?: string;
  private lastHeartbeat = 0;
  private lastError?: string;
  private poll?: { response: ServerResponse; timer: NodeJS.Timeout };
  private readonly queue: RecordValue[] = [];
  private readonly pending = new Map<string, PendingCommand>();
  private readonly approvals = new Map<string, Approval>();
  private readonly grants = new Map<string, Set<string>>();
  private readonly sessionOperations = new Map<string, Promise<unknown>>();
  private readonly activeOperations = new Map<string, AbortController>();
  private readonly operationControllers = new Set<AbortController>();
  private heartbeatTimer?: NodeJS.Timeout;
  private expiryTimer?: NodeJS.Timeout;
  private announced?: BrowserStatus;
  private nativeEnabled: boolean;
  private browserId: BrowserId | null;
  constructor(private readonly options: BrowserOptions) {
    this.browserId = options.policy().browser.selectedBrowser;
    this.nativeEnabled = !!this.manifestPath && existsSync(this.manifestPath);
  }

  private manifestFor(id: BrowserId | null): string | undefined {
    const browser = browserDefinition(id);
    if (!browser?.profileDirectory) return undefined;
    return this.options.nativeManifestPath ?? join(this.options.nativeMessagingRoot ?? join(homedir(), 'Library/Application Support'), browser.profileDirectory, 'NativeMessagingHosts', `${NATIVE_HOST}.json`);
  }
  private get manifestPath(): string | undefined { return this.manifestFor(this.browserId); }
  private nativePaths(id: BrowserId | null): { host: string; descriptor: string } {
    // Keep the original Chrome path for existing installations. Every other
    // adapter gets a distinct descriptor so an old host cannot read a new token.
    const suffix = id && id !== 'chrome' ? `.${id}` : '';
    return { host: `${this.options.nativeHostPath}${suffix}`, descriptor: `${this.options.descriptorPath}.native${suffix}` };
  }
  private disconnect(): void {
    clearTimeout(this.expiryTimer);
    this.nativeEnabled = false;
    this.nativeToken = randomBytes(32).toString('hex');
    this.lastHeartbeat = 0;
    this.peerId = undefined;
    this.queue.length = 0;
    if (this.poll) { const poll = this.poll; this.poll = undefined; clearTimeout(poll.timer); this.reply(poll.response,{ type:'disconnect' }); }
  }
  private unregister(id: BrowserId | null): void {
    const manifest = this.manifestFor(id);
    if (!manifest) return;
    const { host, descriptor } = this.nativePaths(id);
    for (const path of [manifest,host,descriptor]) {
      try { unlinkSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
  }
  status(): BrowserStatus {
    const elapsed = Date.now() - this.lastHeartbeat;
    const installed = !!this.manifestPath && existsSync(this.manifestPath);
    return { browserId: this.browserId, connected: this.nativeEnabled && installed && this.lastHeartbeat > 0 && elapsed >= 0 && elapsed < 35_000, installed, extensionDirectory: this.options.extensionDirectory, ...(this.lastError ? { error: this.lastError } : {}) };
  }
  private announceStatus(): void {
    const next = this.status();
    if (this.announced && next.browserId === this.announced.browserId &&
        next.installed === this.announced.installed && next.connected === this.announced.connected &&
        next.error === this.announced.error) return;
    this.announced = next;
    this.options.onChanged?.();
  }
  private heartbeat(): void {
    const wasConnected = this.status().connected;
    this.lastHeartbeat = Date.now();
    if (!wasConnected) this.lastError = undefined;
    clearTimeout(this.expiryTimer);
    this.expiryTimer = setTimeout(() => this.announceStatus(), 35_000);
    this.expiryTimer.unref();
    this.announceStatus();
  }
  async start(): Promise<{ url: string; token: string }> {
    if (this.endpoint) return { url: this.endpoint, token: this.token };
    const server = createServer((request,response) => { void this.handle(request,response).catch(error => this.reply(response, { error: error instanceof Error ? error.message : 'Browser request failed' }, 400)); });
    this.server = server;
    await new Promise<void>((resolve,reject) => { server.once('error',reject); server.listen(0,'127.0.0.1',() => { server.off('error',reject); resolve(); }); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Browser host did not open a loopback port');
    this.endpoint = `http://127.0.0.1:${address.port}`;
    writePrivate(this.options.descriptorPath, { url: this.endpoint, token: this.token });
    if (this.nativeEnabled) writePrivate(this.nativePaths(this.browserId).descriptor, { url: this.endpoint, token: this.nativeToken });
    this.announced = this.status();
    // Only probe registration drift here. Policy changes have a separate watcher.
    this.heartbeatTimer = setInterval(() => this.announceStatus(), 15_000);
    this.heartbeatTimer.unref();
    return { url: this.endpoint, token: this.token };
  }
  async retry(): Promise<BrowserStatus> {
    try {
      if (!this.browserId || !this.status().installed) throw new Error(`Choose a browser and set up its extension in ${browserSettingsPath}.`);
      await this.dispatch({ action:'ping' },this.options.policy().revision); this.lastError = undefined;
    }
    catch (error) { this.lastError = error instanceof Error ? error.message : 'Browser extension is not connected'; }
    this.announceStatus(); return this.status();
  }
  async install(assertCurrent: () => void = () => {}): Promise<BrowserStatus> {
    assertCurrent();
    const revision = this.options.policy().revision;
    const selectedId = this.browserId;
    const browser = browserDefinition(selectedId);
    const manifest = this.manifestPath;
    if (!browser?.profileDirectory || !manifest) throw new Error(`Choose a supported browser in ${browserSettingsPath}.`);
    if (process.platform !== 'darwin' && !this.options.nativeManifestPath && !this.options.nativeMessagingRoot) throw new Error('Browser native-host setup is currently supported on macOS');
    await this.start();
    assertCurrent();
    if (this.options.policy().revision !== revision || this.browserId !== selectedId) throw new Error('Browser settings changed. Set up the selected browser again.');
    if (!existsSync(this.options.bridgeExecutable) || !existsSync(join(this.options.extensionDirectory,'manifest.json'))) throw new Error('Browser integration resources are missing from this Desktop installation');
    const { host, descriptor } = this.nativePaths(selectedId);
    writePrivate(descriptor,{ url:this.endpoint,token:this.nativeToken });
    mkdirSync(dirname(host), { recursive: true, mode: 0o700 });
    const script = `#!/bin/sh\nexec ${shellQuote(this.options.bridgeExecutable)} --browser-native-host ${shellQuote(descriptor)} "$@"\n`;
    writeFileSync(host,script,{ mode:0o700 }); chmodSync(host,0o700);
    writePrivate(manifest,{ name:NATIVE_HOST, description:'LingXi browser integration', path:host, type:'stdio', allowed_origins:[`chrome-extension://${BROWSER_EXTENSION_ID}/`] });
    this.nativeEnabled = true;
    this.lastError = this.status().connected ? undefined : `Load or reload the LingXi Browser extension in ${browser.name} (${browser.extensionsPage}) to connect.`;
    this.announceStatus(); return this.status();
  }
  async remove(): Promise<BrowserStatus> {
    this.policyChanged();
    this.disconnect();
    this.unregister(this.browserId);
    this.lastError = undefined; this.announceStatus(); return this.status();
  }
  private readonly previews = new Map<string, () => void>();

  private preview(audience: BrowserAudience, sessionId: string, action: string, tabId: unknown, expectedOrigin: string, revision: string) {
    const browser = this.browserId;
    if (!browser) return;
    const expires = Date.now() + 10_000;
    let timer: NodeJS.Timeout | undefined;
    const stop = () => {
      clearTimeout(timer);
      this.previews.delete(sessionId);
      try { audience.send(null); } catch { /* A closed renderer must not interrupt revocation. */ }
    };
    this.previews.set(sessionId, stop);
    const current = () => this.previews.get(sessionId) === stop;
    const authorized = () => {
      const policy = this.options.policy();
      return policy.revision === revision && Date.now() < expires && audience.active()
        && this.permitted(policy, sessionId, expectedOrigin, 'browsing');
    };
    const tick = async () => {
      if (!current()) return;
      try {
        if (!authorized()) return stop();
        const result = object(await this.dispatch({ action:'preview', sessionId, tabId, expectedOrigin }, revision));
        if (!current()) return;
        const jpeg = result.jpeg;
        if (!authorized()
          || typeof jpeg !== 'string' || jpeg.length > 131072 || !/^\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(jpeg)) return stop();
        const { x, y } = result;
        const cursor = typeof x === 'number' && typeof y === 'number' && x >= 0 && y >= 0 && x <= 1 && y <= 1
          ? { x, y } : undefined;
        audience.send({ browser, action, jpeg, ...(cursor && { cursor }) });
        timer = setTimeout(tick, 450);
      } catch { if (current()) stop(); }
    };
    void tick();
  }

  // Only a descriptor issued at process launch may enter its own shared
  // browser. The legacy descriptor and child-agent identities stay extension-only.
  private readonly runtimes = new Map<string, { owner: string; panelOnly: boolean; dispose(): void; signal: AbortSignal }>();
  openRuntime(owner: string) {
    if (!this.endpoint) throw new Error('Browser service unavailable');
    const path = join(dirname(this.options.descriptorPath), 'runtime-' + randomUUID() + '.json');
    const token = randomBytes(32).toString('hex');
    const controller = new AbortController();
    writePrivate(path, { url: this.endpoint, token });
    const dispose = () => {
      if (!this.runtimes.delete(token)) return;
      controller.abort();
      try { unlinkSync(path); } catch { /* An expired file cannot authenticate. */ }
    };
    this.runtimes.set(token,{owner,dispose,signal:controller.signal,panelOnly:this.panels.has(owner)});
    return { path, dispose };
  }

  private readonly panels = new Map<string, SharedBrowser>();

  dropPanel(owner: string) {
    const panel = this.panels.get(owner);
    if (!panel) return;
    this.panels.delete(owner);
    this.grants.delete(panel.scope);
    for (const [key,approval] of this.approvals) if (approval.sessionId === panel.scope) this.approvals.delete(key);
    panel.close();
  }

  async panel(owner: string, cmd: PanelCommand, current: () => void): Promise<PanelState | null> {
    current();
    if (cmd.action === 'close') { this.dropPanel(owner); return null; }
    const policy = this.options.policy();
    if (!policy.enabled) throw new Error('Computer use is turned off');
    if (cmd.action === 'open') {
      for (const [id,session] of this.panels) if (session.pipe.closed) this.dropPanel(id);
    }
    if (cmd.action === 'open' && !this.panels.has(owner)) {
      if (this.panels.size >= 4) throw new Error('Close another browser session first');
      const panel: SharedBrowser = new SharedBrowser(executable(policy.browser.selectedBrowser), (url): boolean => {
        try {
          return this.panels.get(owner) === panel && this.options.policy().revision === policy.revision
            && this.permitted(policy,panel.scope,browserOrigin(url),'browsing');
        } catch { return false; }
      });
      this.panels.set(owner,panel);
      // Do not redirect a late shared-browser command into a personal extension.
      for (const runtime of this.runtimes.values()) if (runtime.owner === owner) runtime.panelOnly = true;
      panel.pipe.onClose = () => {
        if (this.panels.get(owner) === panel) this.dropPanel(owner);
      };
    }
    const panel = this.panels.get(owner);
    if (!panel) throw new Error('Reopen the browser panel');
    if (cmd.action === 'take') {
      panel.interruptAgent();
      for (const [key,approval] of this.approvals) if (approval.sessionId === panel.scope) this.approvals.delete(key);
    }
    const epoch = panel.epoch;
    const guard = () => {
      current();
      if (this.panels.get(owner) !== panel || panel.pipe.closed || this.options.policy().revision !== policy.revision)
        throw new Error('Browser session changed');
      if (cmd.action !== 'frame' && cmd.action !== 'open' && panel.epoch !== epoch)
        throw new Error('Browser control changed');
    };
    return panel.serialize(async () => {
      guard();
      const state = await panel.panel(cmd, async (url,approved) => {
        guard();
        if (url !== 'back' && url !== 'forward') {
          const origin = browserOrigin(url);
          if (browserPermission(policy,origin,'browsing') === 'deny') throw new Error('Site blocked by browser policy');
          if (approved) await panel.confirm(url,approved);
          if (!this.permitted(policy,panel.scope,origin,'browsing')) {
            if (!approved) return panel.challenge(url, origin);
            guard();
            const grants = this.grants.get(panel.scope) ?? new Set<string>();
            grants.add('browsing:'+origin);
            this.grants.set(panel.scope,grants);
          }
        }
        await panel.dispatch({ action:'navigate',url }, undefined, guard);
      },guard);
      guard();
      return state;
    });
  }

  private accessGeneration = 0;
  policyChanged(): void {
    this.accessGeneration++;
    for (const owner of this.panels.keys()) this.dropPanel(owner);
    for (const stop of this.previews.values()) stop();
    this.approvals.clear(); this.grants.clear();
    for (const controller of this.operationControllers) controller.abort();
    for (const command of this.pending.values()) { clearTimeout(command.timer); command.reject(new Error('Browser permissions changed; request access again')); }
    this.pending.clear(); this.queue.length = 0;
    let revision: string;
    try {
      const policy = this.options.policy();
      revision = policy.revision;
      const selected = policy.browser.selectedBrowser;
      if (selected !== this.browserId) {
        const previous = this.browserId;
        this.disconnect();
        this.browserId = selected;
        this.lastError = undefined;
        try { this.unregister(previous); }
        catch { this.lastError = 'The previous browser registration could not be removed. Its connection has been revoked.'; }
      }
    } catch { revision = `unavailable-${randomUUID()}`; }
    this.announced = this.status();
    this.enqueue({ type:'revoke', revision });
  }
  async close(): Promise<void> {
    for (const runtime of this.runtimes.values()) runtime.dispose();
    this.policyChanged();
    this.nativeEnabled = false; this.lastHeartbeat = 0; this.peerId = undefined;
    clearInterval(this.heartbeatTimer);
    clearTimeout(this.expiryTimer);
    if (this.poll) { clearTimeout(this.poll.timer); this.reply(this.poll.response,{ type:'disconnect' }); this.poll = undefined; }
    const server = this.server; this.server = undefined; this.endpoint = undefined;
    server?.closeAllConnections();
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    for (const path of [this.options.descriptorPath,...browserCatalog.map(browser => this.nativePaths(browser.id).descriptor)]) try { unlinkSync(path); } catch { /* Already removed. */ }
  }
  private reply(response: ServerResponse, value: unknown, status = 200): void {
    if (response.writableEnded || response.destroyed) return;
    const bytes = Buffer.from(JSON.stringify(value));
    response.writeHead(status,{ 'Content-Type':'application/json', 'Content-Length':bytes.length, 'Cache-Control':'no-store', 'Connection':'close' }); response.end(bytes);
  }
  private async readBody(request: IncomingMessage): Promise<RecordValue> {
    const chunks: Buffer[] = []; let size = 0;
    for await (const part of request) { size += part.length; if (size > MAX_BODY) throw new Error('Browser message is too large'); chunks.push(Buffer.from(part)); }
    return object(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  }
  private async handle(request: IncomingMessage,response: ServerResponse): Promise<void> {
    const supplied = request.headers.authorization?.replace(/^Bearer /,'') ?? '';
    const runtime = request.url === '/agent' ? this.runtimes.get(supplied) : undefined;
    const expected = request.url?.startsWith('/extension/') ? this.nativeToken : runtime ? supplied : this.token;
    if (request.headers.origin !== undefined || !/^[a-f0-9]{64}$/.test(supplied) || supplied.length !== expected.length || !timingSafeEqual(Buffer.from(supplied),Buffer.from(expected))) { this.reply(response,{ error:'Unauthorized browser transport' },403); return; }
    if (request.url?.startsWith('/extension/') && (!this.nativeEnabled || !this.manifestPath || !existsSync(this.manifestPath))) { this.reply(response,{ error:'Browser connection was removed' },403); return; }
    if (request.url === '/extension/poll' && request.method === 'GET') {
      if (!this.peerId || request.headers['x-lingxi-browser-peer'] !== this.peerId) { this.reply(response,{ error:'Browser profile is not paired' },403); return; }
      if (this.poll) { clearTimeout(this.poll.timer); this.reply(this.poll.response,{ type:'ping' }); }
      const next = this.queue.shift();
      if (next) { this.reply(response,next); return; }
      const timer = setTimeout(() => { if (this.poll?.response === response) this.poll = undefined; this.reply(response,{ type:'ping' }); },20_000);
      this.poll = { response,timer };
      response.once('close',() => { clearTimeout(timer); if (this.poll?.response === response) this.poll = undefined; }); return;
    }
    if (request.url === '/extension/message' && request.method === 'POST') {
      const message = await this.readBody(request);
      if (message.protocol !== BROWSER_PROTOCOL || message.extensionId !== BROWSER_EXTENSION_ID || message.browserId === undefined) throw new Error(`Reload the current LingXi Browser extension from ${browserSettingsPath}.`);
      if (message.browserId !== this.browserId) throw new Error(`This extension is not running in the selected browser. Check ${browserSettingsPath}.`);
      if (typeof message.peerId !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(message.peerId)) throw new Error('Invalid browser profile identity');
      if (message.peerId !== this.peerId && message.type !== 'hello') throw new Error('Browser handshake is required');
      if (this.peerId && message.peerId !== this.peerId && this.status().connected) throw new Error('Another browser profile is already connected');
      // A new extension instance may belong to a different browser profile.
      // No approval or conversation grant can cross that identity boundary.
      if (this.peerId && this.peerId !== message.peerId) this.policyChanged();
      this.peerId = message.peerId;
      this.heartbeat();
      if (message.type === 'hello') this.enqueue({ type:'revoke',revision:this.options.policy().revision });
      if (typeof message.id === 'string') {
        const pending = this.pending.get(message.id);
        if (pending) {
          this.pending.delete(message.id); clearTimeout(pending.timer);
          try {
            if (pending.revision !== this.options.policy().revision) pending.reject(new Error('Browser permissions changed'));
            else if (typeof message.error === 'string') pending.reject(new Error(message.error));
            else pending.resolve(message.result);
          } catch { pending.reject(new Error('Browser permission settings are unavailable')); }
        }
      }
      this.reply(response,{ ok:true }); return;
    }
    if (request.url === '/agent' && request.method === 'POST') {
      const input = await this.readBody(request);
      if (typeof input.sessionId !== 'string' || !/^[A-Za-z0-9_.:-]{1,192}$/.test(input.sessionId)) throw new Error('Invalid browser session identity');
      const sessionId = input.sessionId;
      const [owner,kind,instance,...rest] = sessionId.split(':');
      const panel = this.panels.get(owner);
      if (runtime?.signal.aborted || (runtime?.panelOnly && runtime.owner !== owner) || (panel && (runtime?.owner !== owner || kind !== 'sess' || !isSessionId(instance) || rest.length))) {
        this.reply(response,{error:'Browser session identity mismatch'},403);
        return;
      }
      if (!panel && runtime?.panelOnly) {
        if (input.action === 'status') this.reply(response,{result:{connected:false,guidance:'Reopen the shared browser.'}});
        else this.reply(response,{error:'Shared browser closed. Reopen the panel.'},409);
        return;
      }
      if (panel && input.action !== 'status') panel.requireAgent();
      const epoch = panel?.epoch;
      const access = this.accessGeneration;
      const controller = new AbortController();
      this.operationControllers.add(controller);
      const previous = this.sessionOperations.get(input.sessionId) ?? Promise.resolve();
      const operation = previous.catch(() => undefined).then(async () => {
        if (controller.signal.aborted) throw new Error('Browser operation was cancelled');
        this.activeOperations.set(sessionId,controller);
        try {
          if (access !== this.accessGeneration || panel !== this.panels.get(owner)) throw new Error('Browser session changed');
          const signal = runtime ? AbortSignal.any([controller.signal,runtime.signal]) : controller.signal;
          const run = (guard = signal) => this.execute(input,guard,panel);
          return await (panel && input.action !== 'status' ? panel.agent(run,signal,epoch) : run());
        }
        finally { if (this.activeOperations.get(sessionId) === controller) this.activeOperations.delete(sessionId); }
      });
      this.sessionOperations.set(input.sessionId,operation);
      response.once('close',() => {
        if (response.writableEnded) return;
        controller.abort();
        if (!panel && this.activeOperations.get(sessionId) === controller) this.cancelSession(sessionId);
      });
      try { this.reply(response,await operation); } finally { this.operationControllers.delete(controller); if (this.sessionOperations.get(input.sessionId) === operation) this.sessionOperations.delete(input.sessionId); }
      return;
    }
    this.reply(response,{ error:'Unknown browser transport operation' },404);
  }
  private enqueue(command: RecordValue): void {
    if (this.poll) { const poll = this.poll; this.poll = undefined; clearTimeout(poll.timer); this.reply(poll.response,command); }
    else this.queue.push(command);
  }
  private dispatch(payload: RecordValue, revision: string, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) return Promise.reject(new Error('Browser operation was cancelled'));
    if (!this.status().connected && payload.action !== 'ping') return Promise.reject(new Error(`LingXi Browser extension is not connected. Choose a browser and set up or reconnect its extension in ${browserSettingsPath}.`));
    if (this.pending.size >= 64) return Promise.reject(new Error('Too many browser operations are pending'));
    const id = randomUUID();
    return new Promise((resolve,reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const index = this.queue.findIndex(item => item.id === id); if (index >= 0) this.queue.splice(index,1);
        // Timing out the HTTP result does not stop a command already delivered
        // to Chrome. Invalidate its generation before another call can run.
        if (payload.action !== 'preview' && typeof payload.sessionId === 'string') this.cancelSession(payload.sessionId);
        reject(new Error('Browser extension did not respond'));
      },payload.action === 'ping' || payload.action === 'preview' ? 3000 : 30_000);
      this.pending.set(id,{ resolve,reject,timer,revision,sessionId:typeof payload.sessionId === 'string' ? payload.sessionId : undefined }); this.enqueue({ type:'command',id,revision,payload });
    });
  }
  private async execute(envelope: RecordValue, signal: AbortSignal, panel?: SharedBrowser): Promise<unknown> {
    const check = () => { if (signal.aborted) throw new Error('Browser operation was cancelled'); };
    check();
    const { approvalNonce,approved,...input } = envelope;
    const action = input.action;
    if (typeof action !== 'string' || !ACTIONS.has(action)) throw new Error('Unknown browser action');
    if (canonical(input).length > 262_144) throw new Error('Browser action is too large');
    const sessionId = panel?.scope ?? input.sessionId as string;
    const dispatch = (payload: RecordValue, revision: string, abort?: AbortSignal) =>
      panel ? panel.dispatch(payload,abort) : this.dispatch(payload,revision,abort);
    const policy = this.options.policy();
    if (action === 'status') {
      const connected = panel ? !panel.pipe.closed : this.status().connected;
      const browser = browserDefinition(this.browserId);
      return { result: { connected, enabled: policy.enabled, browser: browser ? { id: browser.id, name: browser.name } : null,
        supportedBrowsers: browserCatalog.filter(browser => browser.profileDirectory).map(({ id, name }) => ({ id, name })), settingsPath: browserSettingsPath,
        guidance: panel ? 'Shared headless browser. Use tabs to find the existing page. Wait while the user has control.' : !policy.enabled ? `Computer use is turned off. Enable it in ${browserSettingsPath}.`
          : !browser ? `Choose a supported browser and set up its extension in ${browserSettingsPath}. Report browser validation as untested until connected.`
          : !connected ? `The LingXi Browser extension for ${browser.name} is not connected. Set up or reconnect it in ${browserSettingsPath}. Continue available build checks and report browser validation as untested.`
          : `${browser.name} is connected. Site permissions still apply; Desktop Local App windows require separate validation.` } };
    }
    if (!policy.enabled) throw new Error('Computer use is turned off');
    if (panel && (DIAGNOSTICS.has(action) || ['cdp','history','download','site_tools'].includes(action)))
      throw new Error('Unsupported headless browser action');
    this.previews.get(sessionId)?.();
    const historyNavigation = action === 'navigate' && (input.url === 'back' || input.url === 'forward');
    if ((historyNavigation || TAB_ACTIONS.has(action)) && (!Number.isSafeInteger(input.tabId) || Number(input.tabId) < 0)) {
      throw new Error('This browser action requires a session tab ID');
    }
    if (action === 'navigate' && input.force === true) throw new Error('Forced navigation cannot discard unsaved changes in this browser');
    if (action === 'site_tools' && !policy.browser.siteTools) throw new Error('Site tools are disabled in Browser settings');
    if ((action === 'cdp' || DIAGNOSTICS.has(action)) && !policy.browser.fullCdp) throw new Error('Full CDP access is disabled in Browser settings');
    // An empty tab has no site to approve. Only the worker can create and
    // recognize these session-owned tabs, and it never accepts a URL here.
    if (action === 'tabs_create_mcp') {
      const result = await dispatch({ action,sessionId },policy.revision,signal);
      check();
      return { result };
    }
    if (action === 'tabs') {
      const result = object(await dispatch({ action:'tabs',sessionId },policy.revision,signal));
      check();
      const tabs = Array.isArray(result.tabs) ? result.tabs.flatMap(tab => {
        try {
          const entry = object(tab);
          if (entry.url === 'about:blank') return [{ id:entry.id,url:'about:blank',title:'' }];
          return this.permitted(policy,sessionId,browserOrigin(entry.url),'browsing') ? [entry] : [];
        } catch { return []; }
      }) : [];
      return { result:{ tabs } };
    }
    const scope = action === 'history' ? 'history' : action === 'download' ? 'downloads' : 'browsing';
    let origin: string;
    if (action === 'history') origin = '*';
    else if ((action === 'navigate' && !historyNavigation) || action === 'download') origin = browserOrigin(input.url);
    else {
      const inspected = object(await dispatch({ action:'inspect',sessionId,tabId:input.tabId },policy.revision,signal));
      check();
      if (action === 'tabs_close_mcp' && inspected.url === 'about:blank') {
        if (approvalNonce !== undefined) throw new Error('Browser approval no longer matches this tab');
        const result = await dispatch({ action,sessionId,tabId:input.tabId,expectedOrigin:'about:blank' },policy.revision,signal);
        check();
        return { result };
      }
      origin = browserOrigin(inspected.url);
    }
    check();
    const source = panel && (approvalNonce !== undefined || !this.permitted(policy,sessionId,origin,scope))
      ? await panel.approvalSource(input.tabId) : undefined;
    check();
    const fingerprint = createHash('sha256').update(canonical(source ? [input,source] : input)).digest('hex');
    if (approvalNonce !== undefined) {
      if (typeof approvalNonce !== 'string') throw new Error('Invalid browser approval');
      const approval = this.approvals.get(approvalNonce); this.approvals.delete(approvalNonce);
      if (!approval || approved !== true || approval.fingerprint !== fingerprint || approval.sessionId !== sessionId || approval.revision !== policy.revision || approval.origin !== origin || approval.scope !== scope || approval.expires < Date.now()) throw new Error('Browser approval expired or does not match this request');
      if (browserPermission(policy,origin,scope) === 'deny') throw new Error('Site blocked by browser policy');
      const grants = this.grants.get(sessionId) ?? new Set<string>(); grants.add(`${scope}:${origin}`); this.grants.set(sessionId,grants);
    }
    const permission = browserPermission(policy,origin,scope);
    if (permission === 'deny') throw new Error(`Browser ${scope} access is denied for ${origin}`);
    if (!this.permitted(policy,sessionId,origin,scope)) {
      for (const [key,value] of this.approvals) if (value.expires < Date.now()) this.approvals.delete(key);
      if (this.approvals.size >= 128) throw new Error('Too many browser approvals are pending');
      const nonce = randomBytes(24).toString('hex');
      this.approvals.set(nonce,{ fingerprint,sessionId,revision:policy.revision,origin,scope,expires:Date.now()+300_000 });
      return { approval:{ nonce,label:scope === 'history' ? 'Browser history' : `${scope === 'downloads' ? 'Downloads from' : 'Browsing'} ${origin}`,revision:policy.revision } };
    }
    if (this.options.policy().revision !== policy.revision) throw new Error('Browser permissions changed');
    const allowedOrigins = new Set(policy.browser.sites.filter(site => site.browsing === 'allow').map(site => site.origin));
    for (const grant of this.grants.get(sessionId) ?? []) if (grant.startsWith('browsing:')) allowedOrigins.add(grant.slice(9));
    if (scope === 'browsing') allowedOrigins.add(origin);
    let audience: BrowserAudience | undefined;
    if (!panel && scope === 'browsing' && action !== 'tabs_close_mcp') {
      try { audience = this.options.audience?.(sessionId); } catch { /* Preview is optional. */ }
    }
    const result = await dispatch({ ...input,expectedOrigin:origin,policy:{ revision:policy.revision,defaultBrowsing:policy.browser.defaultBrowsing,sites:policy.browser.sites,allowedOrigins:[...allowedOrigins],fullCdp:policy.browser.fullCdp,siteTools:policy.browser.siteTools } },policy.revision,signal);
    check();
    if (this.options.policy().revision !== policy.revision) throw new Error('Browser permissions changed');
    if (audience) {
      const tab = action === 'navigate' ? (result as RecordValue | null)?.tabId : input.tabId;
      const label = action === 'computer' && typeof input.operation === 'string' ? input.operation : action;
      // Back/forward can land on a different approved origin.
      const destination = historyNavigation ? (result as RecordValue | null)?.url : undefined;
      if (typeof destination === 'string') {
        try { this.preview(audience, sessionId, label, tab, browserOrigin(destination), policy.revision); }
        catch { /* Never turn a completed navigation into a retry for a bad preview URL. */ }
      } else if (!historyNavigation) this.preview(audience, sessionId, label, tab, origin, policy.revision);
    }
    return { result };
  }
  private permitted(policy: ComputerDevicePolicy,sessionId: string,origin: string,scope: string): boolean {
    const permission = browserPermission(policy,origin,scope);
    return permission === 'allow' || permission === 'ask' && (this.grants.get(sessionId)?.has(`${scope}:${origin}`) ?? false);
  }
  private cancelSession(sessionId: string): void {
    this.previews.get(sessionId)?.();
    for (const [id,command] of this.pending) if (command.sessionId === sessionId) { clearTimeout(command.timer); command.reject(new Error('Browser operation was cancelled')); this.pending.delete(id); }
    for (let index = this.queue.length-1; index >= 0; index--) if (object(this.queue[index]!.payload ?? {}).sessionId === sessionId) this.queue.splice(index,1);
    this.enqueue({ type:'cancel',sessionId });
  }
}
