import { randomUUID } from 'node:crypto';
import { busy, DESKTOP_PROTOCOL as version, DESKTOP_STATE, phases, type DesktopCommand, type DesktopView, type Target } from '../../shared/botDesktop.js';
import type { RemoteViewer, RemoteViewerChannel } from '../remoteControl/gateway.js';
import { DesktopRun, validTask, type DesktopRuntime, type DesktopSurface } from './desktopRun.js';
import type { Directory } from './desktopDirectory.js';

export interface Link {
  readonly state: { phase: string; pairingCode?: string };
  start(): void;
  stop(): void;
  subscribe(fn: (state: Link['state']) => void): () => void;
  onNotification(fn: (method: string, payload: unknown) => void): () => void;
  desktopRequest(params: unknown): Promise<unknown>;
}
export interface Owner { bot: string; name: string; runtime: DesktopRuntime; shared: boolean }
export interface Dependencies {
  surface: DesktopSurface;
  foreground(remote?: boolean): Owner | undefined;
  botName(id: string): string;
  local(fresh?: boolean): Target['status'];
  account(): string | undefined;
  watchDirectory(uid: string, publish: (rows: Target[] | undefined) => void): Directory;
  connect(uid: string, id: string, name: string): Link | Promise<Link>;
  consent(bot: string, target: Target, signal: AbortSignal, botId: string): Promise<boolean>;
  now(): number;
  diagnostic?(stage: string, turn: number): void;
}
interface Grant {
  bot: string; row: Target; link?: Link; seq: number; revision: number; source?: DesktopRuntime;
  detach?: () => void; heartbeat?: ReturnType<typeof setTimeout>; stopping?: boolean;
  stopDeadline?: ReturnType<typeof setTimeout>;
  repairingSeq?: number;
}
interface Receiver {
  owner: Owner; last: number; seq: number; revision: number; run?: DesktopRun;
  channel: RemoteViewerChannel; occupied?: boolean; previous?: string; expiry?: ReturnType<typeof setTimeout>;
}
interface HistoryEntry { bot: string; row: Target; close?: () => void }
interface Watcher { bot: string; directory: boolean; emit(view: DesktopView): void; last?: DesktopView }
const key = (bot: string, id: string) => JSON.stringify([bot, id]);
const local = 'local';
const ttl = 12000;
const stopConfirmationMs = 20000;
// Once cancellation has begun, permission to act is already withdrawn.
// Keep the original link available for the stop receipt and manual retries.
const supervised = (run?: DesktopRun) => busy(run?.phase) && run?.phase !== 'stopping' && run?.phase !== 'unconfirmed';
const newLocal = (status: Target['status']): Target => ({ id: local, name: '', allowed: false, status });

function equalView(a: DesktopView | undefined, b: DesktopView) {
  return a?.remote === b.remote && a.targets.length === b.targets.length &&
    a.targets.every((row, i) => {
      const other = b.targets[i]!;
      return row.id === other.id && row.name === other.name && row.allowed === other.allowed && row.status === other.status
        && row.runId === other.runId && row.phase === other.phase && row.blocked === other.blocked && row.occupied === other.occupied
        && row.observeOnly === other.observeOnly && row.executor === other.executor && row.code === other.code;
    });
}

export class DesktopControl {
  private uid?: string;
  private epoch = 0;
  private policyGeneration = 0;
  private revision = 0;
  private pendingGrants = new Map<string, { bot: string; id: string; controller: AbortController }>();
  private directory = new Map<string, Target>();
  private stream?: Directory;
  private streamGeneration = 0;
  private directoryStatus: DesktopView['remote'] = 'off';
  private watchers = new Set<Watcher>();
  private queued = false;
  private grants = new Map<string, Grant>();
  private history = new Map<string, HistoryEntry>();
  private retired = new WeakSet<RemoteViewer>();
  private receivers = new Map<RemoteViewer, Receiver>();
  private active?: { bot: string; retainResult: boolean; runId: string; run: DesktopRun; valid: () => boolean };
  private localHistory = new Map<string, Pick<Target, 'phase' | 'observeOnly' | 'blocked'>>();
  constructor(private deps: Dependencies) { }

  subscribe(bot: string, directory: boolean, emit: Watcher['emit']) {
    this.deps.botName(bot);
    this.deps.local(true);
    this.syncAccount();
    const watcher: Watcher = { bot, directory, emit };
    this.watchers.add(watcher);
    if (directory) this.openDirectory();
    try { this.deliver(watcher); }
    catch (error) { this.unwatch(watcher); throw error; }
    return () => this.unwatch(watcher);
  }
  private unwatch(watcher: Watcher) {
    if (this.watchers.delete(watcher) && watcher.directory && ![...this.watchers].some(w => w.directory)) this.closeDirectory();
  }
  private deliver(w: Watcher) {
    const view = this.view(w.bot, w.directory);
    if (equalView(w.last, view)) return;
    w.last = view;
    w.emit(view);
  }
  private changed = () => {
    ++this.revision;
    if (this.queued) return;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      for (const watcher of this.watchers) {
        try { this.deliver(watcher); } catch { this.unwatch(watcher); }
      }
      for (const [viewer, rec] of this.receivers) {
        try {
          const state = this.state(rec);
          if (state) rec.channel.notify(DESKTOP_STATE, state);
        } catch { this.close(viewer); }
      }
    });
  };
  private closeDirectory() {
    ++this.streamGeneration;
    this.stream?.close();
    this.stream = undefined;
    this.directory.clear();
    this.directoryStatus = this.uid ? 'online' : 'off';
  }
  private openDirectory(refresh = false) {
    // A delayed Refresh command must not recreate a listener after navigation.
    if (!this.uid || ![...this.watchers].some(w => w.directory)
      || (this.stream && (!refresh || this.directoryStatus === 'loading'))) return;
    this.closeDirectory();
    const generation = this.streamGeneration;
    const uid = this.uid;
    this.directoryStatus = 'loading';
    try {
      this.stream = this.deps.watchDirectory(uid, rows => {
        if (this.streamGeneration !== generation || uid !== this.deps.account()) return;
        this.directory = new Map((rows ?? []).map(row => [row.id, row]));
        this.directoryStatus = rows ? 'online' : 'error';
        for (const [k, { row }] of this.history) {
          if (row.phase !== 'stopping' && row.phase !== 'interrupted' && this.directory.get(row.id)?.status !== 'ready') this.history.delete(k);
        }
        this.changed();
      });
    } catch { this.directoryStatus = 'error'; }
    this.changed();
  }

  shutdown() {
    if (this.active) this.active.retainResult = false;
    this.remoteStopped();
    for (const grant of [...this.grants.values()]) this.drop(grant);
    this.localHistory.clear();
    this.changed();
  }
  remoteStopped() {
    ++this.epoch;
    this.uid = undefined;
    this.closeDirectory();
    for (const { controller } of this.pendingGrants.values()) controller.abort();
    this.pendingGrants.clear();
    for (const grant of [...this.grants.values()]) if (grant.row.id !== local) this.drop(grant);
    for (const viewer of this.receivers.keys()) this.close(viewer);
    for (const entry of this.history.values()) entry.close?.();
    this.history.clear();
    this.changed();
  }
  foregroundChanged() {
    this.active?.run.stop();
    for (const viewer of this.receivers.keys()) this.close(viewer);
    for (const grant of [...this.grants.values()]) if (grant.source) this.drop(grant, true);
    this.changed();
  }
  activityChanged() {
    for (const rec of this.receivers.values()) {
      const occupied = !busy(rec.run?.phase) && (!!this.active || rec.owner.runtime.hasActiveWork);
      if (rec.occupied !== occupied) { this.changed(); break; }
    }
  }
  removeBot(bot: string) {
    if (this.active?.bot === bot) this.active.retainResult = false;
    for (const [k, pending] of this.pendingGrants) if (pending.bot === bot) {
      this.pendingGrants.delete(k);
      pending.controller.abort();
    }
    for (const grant of this.grants.values()) if (grant.bot === bot) this.drop(grant);
    for (const [k, entry] of this.history) if (entry.bot === bot) {
      entry.close?.();
      this.history.delete(k);
    }
    this.localHistory.delete(bot);
    this.changed();
  }
  // A new device policy invalidates even a task still in native confirmation.
  // The old permission must not come back when Computer Use is turned on again.
  computerPolicyChanged() {
    ++this.policyGeneration;
    if (supervised(this.active?.run)) this.active?.run.stop();
    for (const [k, pending] of this.pendingGrants) {
      if (pending.id !== local) continue;
      this.pendingGrants.delete(k);
      pending.controller.abort();
    }
    if (this.deps.local(false) !== 'ready') {
      for (const grant of this.grants.values()) if (grant.row.id === local) this.drop(grant);
    }
    this.revalidate();
  }
  revalidate() {
    this.syncAccount();
    let checked: Owner | undefined;
    if (this.receivers.size) {
      try {
        const current = this.deps.foreground(true);
        if (current && this.current(current, true, current)) checked = current;
      } catch { /* retire all bindings below */ }
    }
    for (const [viewer, rec] of this.receivers) {
      const elapsed = this.deps.now() - rec.last;
      if ((supervised(rec.run) && (elapsed < 0 || elapsed >= ttl))
        || !checked || rec.owner.runtime !== checked.runtime || rec.owner.bot !== checked.bot) this.close(viewer);
    }
    if (this.active && !['stopping', 'unconfirmed'].includes(this.active.run.phase)) {
      try { if (!this.active.valid()) this.active.run.stop(); } catch { this.active?.run.stop(); }
    }
    const names = new Set<string>();
    for (const grant of this.grants.values()) {
      if (names.has(grant.bot)) continue;
      names.add(grant.bot);
      try { this.deps.botName(grant.bot); } catch { this.removeBot(grant.bot); }
    }
    this.changed();
  }
  private syncAccount() {
    const uid = this.deps.account();
    if (uid !== this.uid) {
      this.remoteStopped();
      this.uid = uid;
      if (uid) this.directoryStatus = 'online';
      if ([...this.watchers].some(w => w.directory)) this.openDirectory();
    }
    return uid;
  }
  private drop(grant: Grant, reportStop = false) {
    const k = key(grant.bot, grant.row.id);
    this.grants.delete(k);
    clearTimeout(grant.heartbeat);
    clearTimeout(grant.stopDeadline);
    grant.detach?.();
    const link = grant.link;
    grant.link = undefined;
    if (link && busy(grant.row.phase)) {
      if (reportStop) this.awaitRevokedStop(k, grant, link);
      else void link.desktopRequest({ version, action: 'stop', seq: grant.seq }).catch(() => {}).finally(() => link.stop());
    } else link?.stop();
    if (grant.row.id === local) {
      for (const [viewer, rec] of this.receivers) if (rec.owner.bot === grant.bot) this.close(viewer);
      if (this.active?.bot === grant.bot) this.active.run.stop();
    }
    this.changed();
  }
  // Authority is already gone. Retain only a bounded receipt listener for
  // this exact connection and sequence, never a grant or a renewal timer.
  private awaitRevokedStop(k: string, g: Grant, link: Link) {
    const row: Target = { ...g.row, allowed: false, runId: undefined, status: 'unavailable', phase: 'stopping', code: undefined };
    const entry: HistoryEntry = { bot: g.bot, row };
    this.history.set(k, entry);
    const finish = (confirmed: boolean) => {
      if (!entry.close) return;
      entry.close = undefined;
      clearTimeout(deadline);
      offState();
      offEvents();
      if (this.history.get(k) === entry) {
        if (confirmed) this.history.delete(k);
        else row.phase = 'interrupted';
        this.changed();
      }
      link.stop();
    };
    const accept = (raw: unknown) => {
      const data = raw as { version?: number; closed?: boolean; seq?: number; revision?: number; observeOnly?: boolean; phase?: string };
      if (data?.version !== version || data.closed) return finish(false);
      if (data.seq !== g.seq || data.observeOnly !== g.row.observeOnly || !Number.isSafeInteger(data.revision)
          || data.revision! <= g.revision) return;
      if (data.phase === 'stopped' || data.phase === 'ended' || data.phase === 'failed') finish(true);
      else if (data.phase === 'interrupted' || data.phase === 'unconfirmed') finish(false);
    };
    const deadline = setTimeout(() => finish(false), stopConfirmationMs);
    deadline.unref();
    const offState = link.subscribe(state => { if (state.phase !== 'ready') finish(false); });
    const offEvents = link.onNotification((method, data) => { if (method === DESKTOP_STATE) accept(data); });
    entry.close = () => finish(false);
    void link.desktopRequest({ version, action: 'stop', seq: g.seq }).then(accept, () => finish(false));
  }
  close(viewer: RemoteViewer) {
    this.retired.add(viewer);
    const rec = this.receivers.get(viewer);
    if (!rec) return;
    this.receivers.delete(viewer);
    clearTimeout(rec.expiry);
    rec.run?.stop();
    try { rec.channel.notify(DESKTOP_STATE, { version, closed: true }); }
    catch { /* transport is gone, the binding is already revoked */ }
  }
  private current(owner: Owner, remote: boolean, known?: Owner) {
    try {
      const now = known ?? this.deps.foreground(remote);
      return now?.runtime === owner.runtime && now.bot === owner.bot && (!remote || now.shared)
        && this.deps.local(true) === 'ready' && this.grants.has(key(owner.bot, local));
    } catch { return false; }
  }
  private launch(owner: Owner, task: string, observeOnly: boolean, viewer?: RemoteViewer) {
    const generation = this.policyGeneration;
    if (this.active || !validTask(task) || !this.current(owner, !!viewer) || owner.runtime.hasActiveWork)
      throw new Error('Desktop unavailable or busy');
    const valid = () => {
      // current() rereads policy synchronously and can itself trigger revocation.
      if (!this.current(owner, !!viewer) || generation !== this.policyGeneration) return false;
      if (!viewer) return true;
      const elapsed = this.deps.now() - (this.receivers.get(viewer)?.last ?? -Infinity);
      return elapsed >= 0 && elapsed < ttl && !!viewer.account_uid && viewer.account_uid === this.deps.account();
    };
    const run = new DesktopRun(owner.runtime, this.deps.surface, () => {
      if (this.active?.run === run) {
        if (this.active.retainResult) this.localHistory.set(owner.bot, { phase: run.phase, observeOnly, blocked: run.blocked });
        this.active = undefined;
        if (viewer) clearTimeout(this.receivers.get(viewer)?.expiry);
        this.changed();
      }
    }, observeOnly, this.changed, this.deps.diagnostic);
    this.localHistory.delete(owner.bot);
    this.active = { bot: owner.bot, retainResult: true, runId: randomUUID(), run, valid };
    this.changed();
    void run.start(task, viewer?.device_name ?? owner.name, owner.name, valid, !!viewer);
    return run;
  }

  // Exact viewer identity, task sequence and per-connection state revision.
  // No task text, screenshot, approval data or device directory on this stream.
  private state(rec: Receiver, force = false) {
    const state = {
      version, executor: rec.owner.name, phase: rec.run?.phase, seq: rec.seq,
      occupied: !busy(rec.run?.phase) && (!!this.active || rec.owner.runtime.hasActiveWork),
      observeOnly: rec.run?.observeOnly, blocked: rec.run?.blocked ?? 0
    };
    rec.occupied = state.occupied;
    const encoded = JSON.stringify(state);
    if (encoded !== rec.previous) { rec.previous = encoded; ++rec.revision; }
    else if (!force) return;
    return { ...state, revision: rec.revision };
  }
  private arm(viewer: RemoteViewer, rec: Receiver) {
    clearTimeout(rec.expiry);
    rec.last = this.deps.now();
    rec.expiry = setTimeout(() => {
      if (this.receivers.get(viewer) === rec && supervised(rec.run)) this.close(viewer);
    }, ttl);
    rec.expiry.unref();
  }
  receive(viewer: RemoteViewer, raw: unknown, channel: RemoteViewerChannel) {
    const p = raw as { version: number; action: string; seq: number; task?: string; observeOnly?: boolean };
    if (this.retired.has(viewer) || !viewer.desktopOnly || !viewer.account_uid || viewer.account_uid !== this.deps.account()
      || !p || p.version !== version || !Number.isSafeInteger(p.seq) || p.seq < 0) throw new Error('Invalid link');
    let rec = this.receivers.get(viewer);
    if (!rec) {
      const owner = this.deps.foreground(true);
      if (!owner || !this.current(owner, true, owner) || p.action !== 'subscribe' || p.seq !== 0 || !channel?.notify)
        throw new Error('No shared desktop');
      rec = { owner, channel, seq: 0, revision: 0, last: this.deps.now() };
      this.receivers.set(viewer, rec);
      return this.state(rec, true);
    }
    const elapsed = this.deps.now() - rec.last;
    if ((supervised(rec.run) && (elapsed < 0 || elapsed >= ttl)) || !this.current(rec.owner, true)) {
      this.close(viewer);
      throw new Error('Desktop expired');
    }
    if (p.action === 'start' && p.seq === rec.seq + 1 && typeof p.observeOnly === 'boolean' && validTask(p.task)) {
      if (this.active || rec.owner.runtime.hasActiveWork) throw new Error('Desktop occupied');
      rec.last = this.deps.now();
      rec.run = this.launch(rec.owner, p.task, p.observeOnly, viewer);
      rec.seq = p.seq;
      this.arm(viewer, rec);
    } else if (p.action === 'stop' && p.seq === rec.seq) {
      clearTimeout(rec.expiry);
      rec.run?.stop();
    } else if (p.action === 'heartbeat' && p.seq === rec.seq && rec.run) {
      if (supervised(rec.run)) this.arm(viewer, rec);
      return { version, seq: rec.seq, revision: rec.revision };
    } else if (p.action !== 'subscribe' || p.seq !== rec.seq) throw new Error('Wrong desktop request');
    return this.state(rec, true);
  }

  private apply(grant: Grant, raw: unknown) {
    const reply = raw as Partial<Target> & { version: number; seq: number; revision: number; closed?: boolean };
    if (reply.version !== version || reply.closed || !Number.isSafeInteger(reply.seq) || reply.seq < 0 || reply.seq > grant.seq
      || !Number.isSafeInteger(reply.revision) || reply.revision < 1) throw new Error('Invalid reply');
    if (reply.seq < grant.seq || reply.revision <= grant.revision) return;
    if (typeof reply.occupied !== 'boolean' || !Number.isSafeInteger(reply.blocked) || reply.blocked! < 0
      || (grant.seq > 0 ? reply.observeOnly !== grant.row.observeOnly || !reply.phase : reply.phase !== undefined)
      || typeof reply.executor !== 'string' || !validTask(reply.executor) || reply.executor.length > 256
      || (reply.phase !== undefined && !phases.includes(reply.phase))) throw new Error('Invalid state');
    grant.revision = reply.revision;
    if (grant.stopping && busy(reply.phase) && !['stopping', 'unconfirmed'].includes(reply.phase!)) return;
    if (reply.phase === 'stopping' || reply.phase === 'unconfirmed') {
      this.markStopping(grant, reply.phase);
    }
    if (reply.phase !== 'stopping') clearTimeout(grant.stopDeadline);
    if (!busy(reply.phase)) { grant.row.runId = undefined; grant.source = undefined; grant.stopping = false; clearTimeout(grant.heartbeat); }
    Object.assign(grant.row, { executor: reply.executor, occupied: reply.occupied, phase: reply.phase, blocked: reply.blocked, status: 'ready', code: undefined });
    this.changed();
  }
  private markStopping(grant: Grant, phase: 'stopping' | 'unconfirmed') {
    grant.stopping = true;
    clearTimeout(grant.heartbeat);
    if (phase === 'unconfirmed' || (grant.row.phase === 'stopping' && grant.stopDeadline)) return;
    clearTimeout(grant.stopDeadline);
    // No heartbeats after Stop. A missing terminal notification must not
    // leave the viewer claiming progress forever or imply success.
    grant.stopDeadline = setTimeout(() => {
      if (grant.stopping && grant.row.phase === 'stopping') {
        grant.row.phase = 'unconfirmed';
        this.changed();
      }
    }, stopConfirmationMs);
    grant.stopDeadline.unref();
  }
  private scheduleHeartbeat(grant: Grant) {
    clearTimeout(grant.heartbeat);
    if (!grant.link || !grant.source || grant.stopping) return;
    grant.heartbeat = setTimeout(() => {
      try {
        if (grant.source !== this.deps.foreground(false)?.runtime || this.deps.account() !== this.uid) {
          this.drop(grant, true);
          return;
        }
        void this.send(grant, 'heartbeat');
      } catch { this.drop(grant, true); }
    }, 3000);
    grant.heartbeat.unref();
  }
  private async send(grant: Grant, action: 'subscribe' | 'start' | 'stop' | 'heartbeat', task?: string, repairRevision?: number) {
    const link = grant.link!;
    const seq = grant.seq;
    let received = false;
    try {
      const reply = await link.desktopRequest({ version, action, seq, ...(task ? { task, observeOnly: grant.row.observeOnly } : {}) });
      received = true;
      if (grant.link !== link || grant.seq !== seq) return;
      if (action === 'heartbeat') {
        const ack = reply as { version: number; seq: number; revision: number };
        if (ack.version !== version || ack.seq !== seq || !Number.isSafeInteger(ack.revision) || ack.revision < 1)
          throw new Error('Bad heartbeat');
        // Repair at most one gap per active task without coupling the next
        // supervision deadline to a second network round trip.
        if (ack.revision > grant.revision && grant.source && !grant.stopping && grant.repairingSeq !== seq) {
          grant.repairingSeq = seq;
          void this.send(grant, 'subscribe', undefined, ack.revision).finally(() => {
            if (grant.repairingSeq === seq) grant.repairingSeq = undefined;
          });
        }
      } else this.apply(grant, reply);
      if ((action === 'start' || action === 'heartbeat') && grant.seq === seq) this.scheduleHeartbeat(grant);
    } catch {
      // A newer push can fill the gap before the repair times out.
      // Malformed replies and failed heartbeats still fail closed.
      if (!received && repairRevision !== undefined && grant.revision >= repairRevision) return;
      // A terminal push can win a race with a previous command's timeout.
      if (seq > 0 && !busy(grant.row.phase)) return;
      if (grant.link === link && grant.seq === seq && (!grant.stopping || action === 'stop')) this.lost(grant);
    }
  }
  private lost(grant: Grant) {
    const k = key(grant.bot, grant.row.id);
    if (this.grants.get(k) !== grant) return;
    const link = grant.link;
    grant.link = undefined;
    const row: Target = { ...grant.row, allowed: false, status: 'unavailable', code: undefined, runId: undefined, phase: busy(grant.row.phase) || grant.row.phase === 'interrupted' ? 'interrupted' : undefined };
    this.grants.delete(k);
    this.history.set(k, { bot: grant.bot, row });
    clearTimeout(grant.heartbeat);
    clearTimeout(grant.stopDeadline);
    grant.detach?.();
    link?.stop();
    this.changed();
  }

  private async grant(bot: string, name: string, id: string, uid: string | undefined) {
    const k = key(bot, id);
    const row = id === local ? newLocal(this.deps.local(true)) : this.directory.get(id);
    if (!row || row.status !== 'ready' || this.history.get(k)?.close || this.grants.has(k) || this.pendingGrants.has(k)) throw new Error('Unavailable');
    const pending = new AbortController();
    this.pendingGrants.set(k, { bot, id, controller: pending });
    const epoch = this.epoch;
    const valid = () => epoch === this.epoch && this.deps.account() === uid
      && this.deps.botName(bot) === name && (id === local ? this.deps.local(true) === 'ready'
        : !!uid && this.stream?.available(id) === true && this.directory.get(id)?.name === row.name)
      && !pending.signal.aborted && this.pendingGrants.get(k)?.controller === pending;
    try {
      if (!valid()) throw new Error('Device unavailable');
      if (!await this.deps.consent(name, row, pending.signal, bot)) return;
      if (!valid()) throw new Error('Approval expired');
      const g: Grant = { bot, row: { ...row, allowed: true }, seq: 0, revision: 0 };
      if (id !== local && uid) {
        const link = await this.deps.connect(uid, id, name);
        if (!valid()) { link.stop(); throw new Error('Device changed'); }
        g.row.status = 'connecting';
        g.link = link;
        const detachState = link.subscribe(state => {
          if (g.link !== link) return;
          if (state.phase === 'awaiting_approval') Object.assign(g.row, { status: 'pairing', code: state.pairingCode });
          if (state.phase === 'ready') void this.send(g, 'subscribe');
          if (['failed', 'reconnecting', 'idle'].includes(state.phase)) this.lost(g);
          this.changed();
        });
        const detachEvents = link.onNotification((method, payload) => {
          if (g.link !== link || method !== DESKTOP_STATE) return;
          try { this.apply(g, payload); } catch { this.lost(g); }
        });
        g.detach = () => { detachState(); detachEvents(); };
      }
      this.grants.set(k, g);
      this.history.delete(k);
      try { g.link?.start(); } catch (error) { this.lost(g); throw error; }
      this.changed();
    } finally { if (this.pendingGrants.get(k)?.controller === pending) this.pendingGrants.delete(k); }
  }
  async execute(raw: unknown): Promise<DesktopView> {
    const c = raw as DesktopCommand;
    if (!c || typeof c !== 'object' || Array.isArray(c) || typeof c.bot !== 'string'
      || !c.bot || c.bot.length > 128 || !['grant', 'revoke', 'start', 'stop', 'list', 'discover'].includes(c.action)
      || (!['list', 'discover'].includes(c.action) && (!('id' in c) || typeof c.id !== 'string' || !c.id || c.id.length > 128)))
      throw new Error('Invalid desktop command');
    const name = c.action === 'stop' || c.action === 'revoke' ? '' : this.deps.botName(c.bot);
    const uid = this.syncAccount();
    if (c.action === 'discover') {
      this.deps.local(true);
      this.openDirectory(true);
    }
    else if ('id' in c) {
      const k = key(c.bot, c.id);
      const grant = this.grants.get(k);
      if (c.action === 'grant') await this.grant(c.bot, name, c.id, uid);
      else if (c.action === 'revoke') {
        this.pendingGrants.get(k)?.controller.abort();
        if (grant) this.drop(grant, true);
      } else if (c.action === 'stop' && c.id === local && this.active?.bot === c.bot) {
        // A local stop remains available after revocation, even if the grant disappeared.
        if (this.active.runId !== c.runId) throw new Error('Desktop task changed');
        this.active.run.stop();
      } else if (grant && c.action === 'stop') {
        if (!grant.row.runId || grant.row.runId !== c.runId) throw new Error('Desktop task changed');
        if (grant.link && busy(grant.row.phase)) {
          this.markStopping(grant, 'stopping');
          grant.row.phase = 'stopping';
          this.changed();
          void this.send(grant, 'stop');
        }
      } else if (grant && c.action === 'start') {
        const owner = this.deps.foreground(false);
        if (typeof c.observeOnly !== 'boolean' || !owner || owner.bot !== c.bot || owner.runtime.sessionId !== c.session || !validTask(c.task))
          throw new Error('Wrong session');
        if (c.id === local) this.launch(owner, c.task, c.observeOnly);
        else {
          if (!grant.link || grant.row.status !== 'ready' || grant.row.occupied || busy(grant.row.phase)) throw new Error('Target unavailable');
          grant.source = owner.runtime;
          grant.row.runId = randomUUID();
          grant.row.observeOnly = c.observeOnly;
          grant.row.blocked = 0;
          grant.row.phase = 'confirm';
          ++grant.seq;
          this.changed();
          void this.send(grant, 'start', c.task);
        }
      } else throw new Error('Not authorized');
    }
    return this.view(c.bot, true);
  }
  private view(bot: string, directory: boolean): DesktopView {
    const here = newLocal(this.deps.local(false));
    here.allowed = this.grants.has(key(bot, local));
    here.occupied = !!this.active && this.active.bot !== bot;
    if (this.active?.bot === bot) {
      const { phase, observeOnly, blocked } = this.active.run;
      Object.assign(here, { runId: this.active.runId, phase, observeOnly, blocked });
    } else Object.assign(here, this.localHistory.get(bot));
    const rows = directory ? new Map(this.directory) : new Map<string, Target>();
    for (const { bot: owner, row } of this.history.values()) {
      if (owner !== bot || (!directory && row.phase !== 'interrupted' && row.phase !== 'stopping')) continue;
      const current = this.directory.get(row.id);
      rows.set(row.id, { ...row, name: current?.name ?? row.name,
        status: !directory || current?.status === 'ready' ? row.status : current?.status ?? 'offline' });
    }
    for (const g of this.grants.values()) if (g.bot === bot && g.row.id !== local) rows.set(g.row.id, { ...g.row });
    return { targets: [here, ...rows.values()], remote: this.directoryStatus, revision: this.revision };
  }
}
