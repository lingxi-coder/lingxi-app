import { busy, type DesktopCommand, type DesktopView, type Target } from '../../shared/botDesktop.js';
import type { RemoteViewer } from '../remoteControl/gateway.js';
import { DesktopRun, validTask, type DesktopRuntime, type DesktopSurface } from './desktopRun.js';

export interface Link {
  readonly state: { phase: string; pairingCode?: string };
  start(): void;
  stop(): void;
  subscribe(fn: (state: Link['state']) => void): () => void;
  desktopRequest(params: unknown): Promise<unknown>;
}
export interface Owner { bot: string; name: string; runtime: DesktopRuntime; shared: boolean }
export interface Dependencies {
  surface: DesktopSurface;
  foreground(): Owner | undefined;
  botName(id: string): string;
  local(): Target['status'];
  account(): string | undefined;
  discover(uid: string): Promise<Target[]>;
  connect(uid: string, id: string, name: string): Link;
  consent(bot: string, target: Target, signal: AbortSignal): Promise<boolean>;
  now(): number;
}
interface Grant { bot: string; row: Target; link?: Link; pending?: boolean; seq: number; revision: number; source?: DesktopRuntime }
interface Receiver { owner: Owner; last: number; seq: number; run?: DesktopRun }
const key = (bot: string, id: string) => JSON.stringify([bot, id]);
const local = 'local';
const ttl = 12000;
const newLocal = (status: Target['status']): Target => ({ id: local, name: '', allowed: false, status });

export class DesktopControl {
  private uid?: string;
  private epoch = 0;
  private pendingGrants = new Map<string, AbortController>();
  private directory: Target[] = [];
  private grants = new Map<string, Grant>();
  private unconfirmed = new Map<string, { bot: string; row: Target }>();
  private retired = new WeakSet<RemoteViewer>();
  private receivers = new Map<RemoteViewer, Receiver>();
  private active?: { bot: string; run: DesktopRun; valid: () => boolean };
  private localHistory = new Map<string, Pick<Target, 'phase' | 'observeOnly' | 'blocked'>>();
  private failed = false;
  constructor(private deps: Dependencies) {}

  shutdown() {
    this.remoteStopped();
    for (const grant of [...this.grants.values()]) this.drop(grant);
    this.localHistory.clear();
  }

  remoteStopped() {
    this.epoch++;
    this.uid = undefined;
    for (const controller of this.pendingGrants.values()) controller.abort();
    this.pendingGrants.clear();
    for (const grant of [...this.grants.values()]) if (grant.row.id !== local) this.drop(grant);
    for (const viewer of this.receivers.keys()) this.close(viewer);
    this.directory = [];
    this.unconfirmed.clear();
    this.failed = false;
  }

  // Run synchronously on navigation. Switching away and back between
  // heartbeat ticks must not preserve the old session's authority.
  foregroundChanged() {
    this.active?.run.stop();
    for (const viewer of this.receivers.keys()) this.close(viewer);
    for (const grant of [...this.grants.values()]) if (grant.source) this.drop(grant, true);
  }

  revalidate() {
    this.syncAccount();
    for (const [viewer, rec] of this.receivers) {
      const elapsed = this.deps.now() - rec.last;
      if (elapsed < 0 || elapsed >= ttl || !this.current(rec.owner, true)) this.close(viewer);
    }
    if (this.active && !this.active.valid()) this.active.run.stop();
  }

  private syncAccount() {
    const uid = this.deps.account();
    if (uid !== this.uid) { this.remoteStopped(); this.uid = uid; }
    return uid;
  }
  private drop(grant: Grant, reportStop = false) {
    const k = key(grant.bot, grant.row.id);
    this.grants.delete(k);
    const link = grant.link;
    grant.link = undefined;
    if (link && busy(grant.row.phase)) {
      // Remove authorization immediately. Losing the connection or receiving
      // only a 'stopping' acknowledgement does not confirm termination.
      const row: Target = { ...grant.row, allowed:false, status:'unavailable', phase:'failed', code:undefined };
      if (reportStop) this.unconfirmed.set(k, { bot:grant.bot, row });
      void link.desktopRequest({ version:2, action:'stop', seq:grant.seq }).then(reply => {
        const result = reply as { version: number; seq: number; phase: string };
        if (result.version === 2 && result.seq === grant.seq && ['stopped','ended'].includes(result.phase)
            && this.unconfirmed.get(k)?.row === row) this.unconfirmed.delete(k);
      }).catch(() => {}).finally(() => link.stop());
    } else link?.stop();
    if (grant.row.id === local) {
      for (const [viewer, rec] of this.receivers) if (rec.owner.bot === grant.bot) this.close(viewer);
      if (this.active?.bot === grant.bot) this.active.run.stop();
    }
  }
  close(viewer: RemoteViewer) {
    this.retired.add(viewer);
    const receiver = this.receivers.get(viewer);
    this.receivers.delete(viewer);
    if (receiver?.run && busy(receiver.run.phase)) receiver.run.stop();
  }
  private current(owner: Owner, remote: boolean) {
    try {
      const now = this.deps.foreground();
      return now?.runtime === owner.runtime && now.bot === owner.bot && (!remote || now.shared)
        && this.deps.local() === 'ready' && this.grants.has(key(owner.bot, local));
    } catch { return false; }
  }
  private launch(owner: Owner, task: string, observeOnly: boolean, viewer?: RemoteViewer) {
    if (this.active || !validTask(task) || !this.current(owner, !!viewer) || owner.runtime.hasActiveWork)
      throw new Error('Desktop unavailable or busy');
    const valid = () => {
      if (!this.current(owner, !!viewer)) return false;
      if (!viewer) return true;
      const elapsed = this.deps.now() - (this.receivers.get(viewer)?.last ?? -Infinity);
      return elapsed >= 0 && elapsed < ttl && !!viewer.account_uid && viewer.account_uid === this.deps.account();
    };
    const run = new DesktopRun(owner.runtime, this.deps.surface, () => {
      if (this.active?.run === run) {
        this.localHistory.set(owner.bot, { phase: run.phase, observeOnly, blocked: run.blocked });
        this.active = undefined;
      }
    }, observeOnly);
    this.active = { bot: owner.bot, run, valid };
    void run.start(task, viewer?.device_name ?? owner.name, owner.name, valid, !!viewer);
    return run;
  }

  // Only the dedicated paired channel can enter here. Bind it to one foreground chat.
  receive(viewer: RemoteViewer, raw: unknown) {
    const p = raw as { version: number; observeOnly?: boolean; action: string; task?: string; seq: number };
    if (this.retired.has(viewer) || !viewer.desktopOnly || !viewer.account_uid || viewer.account_uid !== this.deps.account()
      || !p || p.version !== 2 || !Number.isSafeInteger(p.seq) || p.seq < 0) throw new Error('Invalid link');
    let rec = this.receivers.get(viewer);
    if (!rec) {
      const owner = this.deps.foreground();
      if (!owner || !this.current(owner, true) || p.action !== 'poll' || p.seq !== 0) throw new Error('No shared desktop');
      rec = { owner, seq: 0, last: this.deps.now() };
      this.receivers.set(viewer, rec);
    }
    if (this.deps.now() < rec.last || this.deps.now() - rec.last >= ttl || !this.current(rec.owner, true)) {
      this.close(viewer);
      throw new Error('Desktop expired');
    }
    if (p.action === 'start' && p.seq === rec.seq + 1 && typeof p.observeOnly === 'boolean' && validTask(p.task)) {
      rec.run = this.launch(rec.owner, p.task, p.observeOnly, viewer);
      rec.seq = p.seq;
    } else if (p.action === 'stop' && p.seq === rec.seq) {
      rec.run?.stop();
    } else if (p.action !== 'poll' || p.seq !== rec.seq) throw new Error('Wrong desktop request');
    rec.last = this.deps.now();
    return { version: 2, executor: rec.owner.name, phase: rec.run?.phase, seq: rec.seq,
      occupied: !busy(rec.run?.phase) && (!!this.active || rec.owner.runtime.hasActiveWork),
      observeOnly: rec.run?.observeOnly, blocked: rec.run?.blocked ?? 0 };
  }

  private async send(grant: Grant, action: 'poll' | 'start' | 'stop', task?: string) {
    const link = grant.link!;
    const seq = grant.seq;
    const revision = ++grant.revision;
    grant.pending = true;
    try {
      const reply = await link.desktopRequest({ version: 2, action, seq, ...(task ? { task, observeOnly: grant.row.observeOnly } : {}) }) as Partial<Target> & { version: number; seq: number };
      if (grant.link !== link || grant.revision !== revision) return;
      if (reply.version !== 2 || reply.seq !== seq || typeof reply.occupied !== 'boolean'
        || !Number.isSafeInteger(reply.blocked) || reply.blocked! < 0
        || (seq > 0 && (reply.observeOnly !== grant.row.observeOnly || !reply.phase)) || typeof reply.executor !== 'string' || !reply.executor || reply.executor.length > 256
        || (reply.phase !== undefined && !['confirm','working','observing','acting','approval','stopping','ended','stopped','failed'].includes(reply.phase)))
        throw new Error('Invalid response');
      if (!busy(reply.phase)) grant.source = undefined;
      Object.assign(grant.row, { executor: reply.executor, occupied: reply.occupied, phase: reply.phase, blocked: reply.blocked, status: 'ready', code: undefined });
    } catch {
      if (grant.link === link && grant.revision === revision) this.lost(grant);
    } finally { if (grant.revision === revision) grant.pending = false; }
  }
  private lost(grant: Grant) {
    const link = grant.link;
    grant.link = undefined;
    grant.source = undefined;
    Object.assign(grant.row, { allowed: false, status: 'unavailable', code: undefined, phase: busy(grant.row.phase) ? 'failed' : undefined });
    link?.stop();
  }
  tick() {
    this.revalidate();
    for (const grant of this.grants.values()) {
      try { this.deps.botName(grant.bot); } catch { this.drop(grant); continue; }
      if (grant.source && grant.source !== this.deps.foreground()?.runtime) {
        this.drop(grant, true);
        continue;
      }
      if (grant.link?.state.phase === 'ready' && !grant.pending) void this.send(grant, 'poll');
    }
  }
  async execute(raw: unknown): Promise<DesktopView> {
    const c = raw as DesktopCommand;
    if (!c || typeof c !== 'object' || Array.isArray(c) || typeof c.bot !== 'string'
        || !c.bot || c.bot.length > 128 || !['grant','revoke','start','stop','list','discover'].includes(c.action)
        || (!['list','discover'].includes(c.action) && (!('id' in c) || typeof c.id !== 'string' || !c.id || c.id.length > 128)))
      throw new Error('Invalid desktop command');
    // Revocation must work even if the Bot record has since become unreadable.
    const name = c.action === 'stop' || c.action === 'revoke' ? '' : this.deps.botName(c.bot);
    const uid = this.syncAccount();
    const epoch = this.epoch;
    if (c.action === 'discover' && uid) {
      try {
        const rows = await this.deps.discover(uid);
        if (epoch !== this.epoch || uid !== this.deps.account()) throw new Error('Account changed');
        this.directory = rows;
        this.failed = false;
      } catch { if (this.epoch === epoch) { this.directory = []; this.failed = true; } }
    } else if ('id' in c) {
      const k = key(c.bot, c.id);
      const grant = this.grants.get(k);
      if (c.action === 'grant') {
        const row = c.id === local ? newLocal(this.deps.local()) : this.directory.find(t => t.id === c.id);
        if (!row || row.status !== 'ready' || grant?.row.allowed || (!uid && c.id !== local)) throw new Error('Unavailable');
        if (this.pendingGrants.has(k)) throw new Error('Approval already pending');
        const pending = new AbortController();
        this.pendingGrants.set(k, pending);
        try {
          if (!await this.deps.consent(name, row, pending.signal)) return this.view(c.bot);
          if (pending.signal.aborted || epoch !== this.epoch) throw new Error('Approval expired');
        } finally {
          if (this.pendingGrants.get(k) === pending) this.pendingGrants.delete(k);
        }
        if (this.deps.account() !== uid || this.grants.get(k) !== grant || this.deps.botName(c.bot) !== name)
          throw new Error('Authorization changed');
        if (c.id === local ? this.deps.local() !== 'ready'
            : !this.directory.some(t => t.id === row.id && t.name === row.name && t.status === 'ready'))
          throw new Error('Device status changed');
        const g: Grant = { bot: c.bot, row: { ...row, allowed: true }, seq: 0, revision: 0 };
        if (c.id !== local && uid) {
          const link = this.deps.connect(uid, row.id, name);
          g.row.status = 'connecting';
          g.link = link;
          link.subscribe(state => {
            if (g.link !== link) return;
            if (state.phase === 'awaiting_approval') Object.assign(g.row, { status: 'pairing', code: state.pairingCode });
            if (state.phase === 'ready') void this.send(g, 'poll');
            if (['failed','reconnecting','idle'].includes(state.phase)) this.lost(g);
          });
          link.start();
        }
        this.unconfirmed.delete(k);
        this.grants.set(k, g);
      } else if (c.action === 'revoke') {
        this.pendingGrants.get(k)?.abort();
        if (grant) this.drop(grant, true);
      } else if (grant && c.action === 'stop') {
        if (c.id === local && this.active?.bot === c.bot) this.active.run.stop();
        else if (grant.link && busy(grant.row.phase) && grant.row.phase !== 'stopping') {
          grant.row.phase = 'stopping';
          void this.send(grant, 'stop');
        }
      } else if (grant?.row.allowed && c.action === 'start') {
        const owner = this.deps.foreground();
        if (typeof c.observeOnly !== 'boolean' || !owner || owner.bot !== c.bot || owner.runtime.sessionId !== c.session || !validTask(c.task)) throw new Error('Wrong session');
        if (c.id === local) this.launch(owner, c.task, c.observeOnly);
        else {
          if (!grant.link || grant.row.status !== 'ready' || grant.row.occupied || busy(grant.row.phase)) throw new Error('Target unavailable');
          grant.source = owner.runtime;
          grant.row.observeOnly = c.observeOnly;
          grant.row.blocked = 0;
          grant.row.phase = 'confirm';
          grant.seq++;
          // Publish confirmation and the stop button without waiting for the network.
          void this.send(grant, 'start', c.task);
        }
      } else throw new Error('Not authorized');
    }
    return this.view(c.bot);
  }
  private view(bot: string): DesktopView {
    const here = newLocal(this.deps.local());
    here.allowed = this.grants.has(key(bot, local));
    here.occupied = !!this.active && this.active.bot !== bot;
    if (this.active?.bot === bot) {
      const { phase, observeOnly, blocked } = this.active.run;
      Object.assign(here, { phase, observeOnly, blocked });
    } else Object.assign(here, this.localHistory.get(bot));
    const rows = new Map(this.directory.map(row => [row.id, row]));
    for (const entry of this.unconfirmed.values()) if (entry.bot === bot) rows.set(entry.row.id, entry.row);
    for (const g of this.grants.values()) if (g.bot === bot && g.row.id !== local) rows.set(g.row.id, g.row);
    return { targets: [here, ...rows.values()], remote: !this.uid ? 'off' : this.failed ? 'error' : 'online' };
  }
}
