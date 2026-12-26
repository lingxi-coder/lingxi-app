import { CancellationTombstones, createInvocationRef, type InvocationRef } from './upstream/dyadInvocation.js';
/**
 * App-owned runtime. Adapted from Dyad's transport-neutral AppRuntimeService:
 * serialized operations, per-invocation output ownership, cancellation before
 * queue admission, and cleanup on failed readiness. Pinokio's shell steps
 * supply cwd/env/venv and independently-lived services. See REFERENCES.md.
 */
import type { Readable } from 'node:stream';
import { spawn, type ChildProcess } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { join, dirname, delimiter } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import type { DesktopLocalApp, DesktopAppManifest, LocalAppLogEvent, LocalAppLog, LocalAppPhase, LocalAppStep, LocalAppProcess } from '../../shared/localApps.js';
import { CoreLocalAppStore } from './coreStore.js';
import { guardedProcessArguments } from './processGuardian.js';
import { LocalAppStore, PREPARATION_DATA_DIRECTORY, PREPARATION_MARKER, atomicJson, containedFile } from './store.js';
import type { LocalAppMcpLifecycle } from './mcp.js';

interface Invocation {
  appId: string; id: string; operationId: string; revision: number; releaseDigest?: string; controller: AbortController; phase: LocalAppPhase; mcpToken: string;
  children: Set<ChildProcess>; services: Map<string, { port: number; url: string }>;
  manifest: DesktopAppManifest;
  readiness: Map<string, { needle: string; matched: boolean; stdout: string; stderr: string }>;
  workspace: string; preparationDataPath?: string; error?: string; retired?: Invocation[];
}
interface SharedStart { controller: AbortController; operation: Promise<void>; waiters: number; intent: string }
export interface RuntimeOptions { onRunStarted?: (appId: string, runId: string) => void; onLog?: (event: LocalAppLogEvent) => void; onRunEnded?: (appId: string, runId: string, reason: string) => Promise<void> | void; mcp?: LocalAppMcpLifecycle; nodeExecutable?: string; bunExecutable?: string; shell?: string; environment?: NodeJS.ProcessEnv }

export function orderedProcesses(processes: LocalAppProcess[]): LocalAppProcess[] {
  const remaining = [...processes], sorted: LocalAppProcess[] = [];
  while (remaining.length) {
    const next = remaining.findIndex(spec => (spec.dependsOn ?? []).every(dep => sorted.some(p => p.name === dep)));
    if (next < 0) throw new Error('Unknown or cyclic application process dependency');
    sorted.push(remaining.splice(next, 1)[0]!);
  }
  return sorted;
}

export function shellQuote(value: string): string { return `'${value.replaceAll("'", "'\\''")}'`; }
export function appEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'TMP', 'TEMP', 'TZ', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) {
    if (source[key] !== undefined) env[key] = source[key];
  }
  return env;
}
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer(); server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') { server.close(); reject(new Error('No local port')); return; }
      server.close(error => error ? reject(error) : resolve(address.port));
    });
  });
}
const stoppingChildren = new WeakMap<ChildProcess, Promise<void>>();
function stopTree(child: ChildProcess): Promise<void> {
  let pending = stoppingChildren.get(child);
  if (!pending) {
    pending = terminateTree(child).catch(error => { stoppingChildren.delete(child); throw error; });
    stoppingChildren.set(child, pending);
  }
  return pending;
}
async function terminateTree(child: ChildProcess): Promise<void> {
  if (!child.pid) return;
  const pid = child.pid;
  if (process.platform === 'win32') {
    await new Promise<void>(resolve => {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.once('close', () => resolve()); killer.once('error', () => resolve());
    });
    return;
  }
  const signal = (s: NodeJS.Signals | 0): boolean => { try { process.kill(-pid, s); return true; } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH' || (code === 'EPERM' && (child.exitCode !== null || child.signalCode !== null))) return false;
    // On macOS an exiting group can briefly be owned by init before libuv
    // delivers the root's exit event. EPERM from a probe means it still exists;
    // keep polling. An actual TERM/KILL denial remains a cleanup failure.
    if (code === 'EPERM' && s === 0) return true;
    throw error;
  } };
  if (!signal('SIGTERM')) return;
  for (let n = 0; n < 30; n++) { if (!signal(0)) return; await delay(50); }
  signal('SIGKILL');
  for (let n = 0; n < 30; n++) { if (!signal(0)) return; await delay(50); }
  throw new Error(`Application process group ${pid} did not stop`);
}

const LOG_BATCH_BYTES = 64 * 1024;
const LOG_MAX_WRITES = 8;
const LOG_HIGH_WATER = LOG_BATCH_BYTES * LOG_MAX_WRITES;
const LOG_LOW_WATER = LOG_HIGH_WATER / 2;

export class LocalAppRuntime {
  private readonly blockedStarts = new Map<string, number>();
  private readonly preparing = new Map<string, Invocation>();
  private readonly invocations = new Map<string, Invocation>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly output = new Map<string, LocalAppLog[]>();
  private readonly logBatches = new Map<Invocation, { text: string; bytes: number; timer: ReturnType<typeof setTimeout> }>();
  private readonly logStreams = new Set<Readable>();
  private logBytes = 0;
  private logsPaused = false;
  private readonly logWrites = new Set<Promise<void>>();
  private readonly sequence = new Map<string, number>();
  private readonly deleting = new Set<string>();
  private disposed = false;
  private readonly starts = new Map<string, Promise<void>>();
  private readonly sharedStarts = new Map<string, SharedStart>();
  private readonly waitingStarts = new Map<string, Set<AbortController>>();
  private readonly requests = new Map<string, Set<InvocationRef>>();
  private readonly cancellations = new CancellationTombstones(1000);
  constructor(readonly store: LocalAppStore, private readonly changed: () => void, private readonly options: RuntimeOptions = {}) {}
  status(row: DesktopLocalApp): DesktopLocalApp {
    const invocation = this.invocations.get(row.id);
    const run = this.preparing.get(row.id) ?? invocation;
    return { ...row, phase: run?.phase ?? 'stopped', runningRevision: invocation?.phase === 'running' ? invocation.revision : undefined, runId: run?.id, error: run?.error,
      ...(this.options.mcp ? { mcp: this.options.mcp.status(row.id, run?.id) } : {}) };
  }
  hasRunning(): boolean { return [...this.invocations.values()].some(run => ['running', 'installing', 'building', 'starting'].includes(run.phase)); }
  logs(id: string, after?: number): LocalAppLog[] {
    const lines = this.output.get(id) ?? [];
    if (after === undefined || after < (lines[0]?.sequence ?? 1) - 1) return [...lines];
    return lines.filter(line => line.sequence > after);
  }
  service(id: string, name: string): { port: number; url: string } | undefined { return this.invocations.get(id)?.services.get(name); }
  workspace(id: string): string | undefined { return this.invocations.get(id)?.workspace; }
  revision(id: string): number | undefined { return this.invocations.get(id)?.revision; }
  invocationId(id: string): string | undefined { return this.invocations.get(id)?.id; }
  owner(id: string): { appId: string; runId: string; revision: number; releaseDigest: string } | undefined {
    const run = this.invocations.get(id);
    return run?.phase === 'running' && run.releaseDigest ? { appId: id, runId: run.id, revision: run.revision, releaseDigest: run.releaseDigest } : undefined;
  }
  phase(id: string): LocalAppPhase { return this.invocations.get(id)?.phase ?? 'stopped'; }
  manifest(id: string): DesktopAppManifest | undefined { return this.invocations.get(id)?.manifest; }
  private log(id: string, run: Invocation, process: string, text: string, stream: LocalAppLog['stream'] = 'host'): void {
    if (this.invocations.get(id) !== run && this.preparing.get(id) !== run) return;
    const readiness = run.readiness.get(process);
    if (readiness && !readiness.matched && stream !== 'host') {
      const combined = readiness[stream] + text;
      readiness.matched = combined.includes(readiness.needle);
      readiness[stream] = readiness.needle.length > 1 ? combined.slice(-(readiness.needle.length - 1)) : '';
    }
    const sequence = (this.sequence.get(id) ?? 0) + 1; this.sequence.set(id, sequence);
    const lines = this.output.get(id) ?? [];
    lines.push({ sequence, time: Date.now(), runId: run.id, process, stream, text: text.slice(-8192) });
    if (lines.length > 500) lines.splice(0, lines.length - 500);
    this.output.set(id, lines);
    this.options.onLog?.({ appId: id, runId: run.id, sequence });
    if (this.store instanceof CoreLocalAppStore && run.id !== run.operationId) {
      // Readiness and UI delivery above remain synchronous. Persist consecutive
      // records together, without changing their byte order or mixing runs.
      const serialized = JSON.stringify(lines.at(-1));
      const bytes = Buffer.byteLength(serialized);
      // Ordinary child streams stop at the high water mark. Reserve headroom
      // for host messages and process errors, which cannot be paused.
      if (this.logBytes + bytes > 2 * LOG_HIGH_WATER) {
        run.error = 'Could not persist application log: output backlog limit reached';
        this.changed();
        return;
      }
      let batch = this.logBatches.get(run);
      if (!batch) {
        batch = { text: '', bytes: 0, timer: setTimeout(() => this.flushLog(run), 25) };
        this.logBatches.set(run, batch);
      }
      batch.text += serialized;
      batch.bytes += bytes;
      this.logBytes += bytes;
      if (batch.bytes >= LOG_BATCH_BYTES) this.flushLog(run);
      this.updateLogPressure();
    }
  }
  private flushLog(run: Invocation): void {
    const batch = this.logBatches.get(run);
    if (!batch || !(this.store instanceof CoreLocalAppStore) || this.logWrites.size >= LOG_MAX_WRITES) return;
    clearTimeout(batch.timer);
    this.logBatches.delete(run);
    const write = this.store.appendLog(run.appId, run.id, batch.text).catch(error => {
      run.error = `Could not persist application log: ${String(error)}`;
      this.changed();
    }).finally(() => {
      this.logWrites.delete(write);
      this.logBytes -= batch.bytes;
      if (this.logsPaused) {
        for (const waiting of this.logBatches.keys()) {
          if (this.logWrites.size >= LOG_MAX_WRITES) break;
          this.flushLog(waiting);
        }
      }
      this.updateLogPressure();
    });
    this.logWrites.add(write);
    this.updateLogPressure();
  }
  private updateLogPressure(): void {
    if (!this.logsPaused && (this.logBytes >= LOG_HIGH_WATER || this.logWrites.size >= LOG_MAX_WRITES)) {
      this.logsPaused = true;
      for (const stream of this.logStreams) stream.pause();
    } else if (this.logsPaused && this.logBytes <= LOG_LOW_WATER && this.logWrites.size <= LOG_MAX_WRITES / 2) {
      this.logsPaused = false;
      for (const stream of this.logStreams) stream.resume();
    }
  }
  private captureLog(stream: Readable, consume: (data: string) => void): void {
    this.logStreams.add(stream);
    stream.setEncoding('utf8').on('data', consume);
    stream.once('close', () => this.logStreams.delete(stream));
    if (this.logsPaused) stream.pause();
  }
  async exclusive<T>(id: string, operation: () => Promise<T>): Promise<T> {
    if (this.disposed || this.deleting.has(id)) throw new Error('Application service is stopping or application is being deleted');
    const before = this.queues.get(id) ?? Promise.resolve();
    const pending = before.catch(() => undefined).then(operation);
    this.queues.set(id, pending);
    try { return await pending; }
    finally { if (this.queues.get(id) === pending) this.queues.delete(id); }
  }
  private async waitForStart(operation: Promise<void>, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (!signal) { await operation.catch(() => undefined); return; }
    let abort!: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
    try { await Promise.race([operation.catch(() => undefined), cancelled]); signal.throwIfAborted(); }
    finally { signal.removeEventListener('abort', abort); }
  }
  private async sharedStart(id: string, intent: string, signal: AbortSignal | undefined, start: (signal: AbortSignal) => Promise<void>): Promise<void> {
    signal?.throwIfAborted();
    if (this.disposed || this.deleting.has(id)) throw new Error('Application service is stopping or application is being deleted');
    let shared = this.sharedStarts.get(id);
    // Different requested versions, replacements and resumes must each run
    // their own checks. An abandoned start must also finish its cleanup first.
    if (shared && (shared.controller.signal.aborted || shared.intent !== intent)) {
      const controller = new AbortController();
      const waiting = this.waitingStarts.get(id) ?? new Set<AbortController>();
      waiting.add(controller); this.waitingStarts.set(id, waiting);
      const waitingSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      try {
        await this.waitForStart(shared.operation, waitingSignal);
        waitingSignal.throwIfAborted();
        return this.sharedStart(id, intent, signal, start);
      } finally {
        waiting.delete(controller); if (!waiting.size) this.waitingStarts.delete(id);
      }
    }
    if (!shared) {
      const controller = new AbortController();
      shared = { controller, operation: start(controller.signal), waiters: 0, intent };
      this.sharedStarts.set(id, shared);
      const current = shared;
      void current.operation.then(() => {
        if (this.sharedStarts.get(id) === current) this.sharedStarts.delete(id);
      }, () => {
        if (this.sharedStarts.get(id) === current) this.sharedStarts.delete(id);
      });
    }
    const current = shared;
    current.waiters++;
    let joined = true;
    let abandoned = false;
    const leave = () => {
      if (!joined) return;
      joined = false;
      current.waiters--;
      if (!current.waiters) current.controller.abort();
    };
    let abort!: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      abort = () => {
        leave();
        const fail = () => reject(signal?.reason ?? new Error('Application operation cancelled'));
        // The final caller waits for cancellation cleanup or an activation
        // that has already crossed its commit boundary.
        if (!current.waiters) { abandoned = true; void current.operation.then(fail, fail); } else fail();
      };
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    });
    // A committed operation may finish after its final caller cancels. Return
    // that success so its host can record the run and reconcile the cancelled
    // opening; before commit, the aborted operation still rejects normally.
    try { await Promise.race([current.operation, cancelled]); if (!abandoned) signal?.throwIfAborted(); }
    finally { signal?.removeEventListener('abort', abort); leave(); }
  }
  async start(id: string, repair = false, signal?: AbortSignal, replace = false, revision?: number, expectedCurrentRevision?: number): Promise<void> {
    if (this.blockedStarts.has(id)) throw new Error('Application is stopping or its permissions are being revoked');
    if (repair) return this.startOnce(id, repair, signal, replace, revision, expectedCurrentRevision);
    const intent = JSON.stringify(['start', replace, revision ?? null, expectedCurrentRevision ?? null]);
    return this.sharedStart(id, intent, signal, ownedSignal => this.startOnce(id, repair, ownedSignal, replace, revision, expectedCurrentRevision));
  }
  private async startOnce(id: string, repair = false, signal?: AbortSignal, replace = false, revision?: number, expectedCurrentRevision?: number): Promise<void> {
    signal?.throwIfAborted();
    if (!repair && this.starts.has(id)) {
      await this.waitForStart(this.starts.get(id)!, signal);
      return this.startOnce(id, repair, signal, replace, revision, expectedCurrentRevision);
    }
    // Cancellation is owned by the invocation, not the currently selected UI.
    const existing = this.invocations.get(id);
    if (existing && ['installing', 'building', 'starting', 'running'].includes(existing.phase) && !repair && !replace
      && (revision === undefined || existing.revision === revision)) {
      if (expectedCurrentRevision !== undefined) {
        await this.exclusive(id, async () => {
          signal?.throwIfAborted();
          const row = await this.store.get(id);
          signal?.throwIfAborted();
          if (row.currentRevision !== expectedCurrentRevision) throw new Error('The current version changed; refresh before switching versions');
        });
      } else await this.queues.get(id);
      signal?.throwIfAborted();
      return;
    }
    const ref = createInvocationRef("local-app", id, { next: () => randomUUID() });
    const requests = this.requests.get(id) ?? new Set<InvocationRef>();
    requests.add(ref); this.requests.set(id, requests);
    const cancel = () => {
      this.cancellations.add(ref);
      const run = this.preparing.get(id) ?? this.invocations.get(id);
      if (run?.operationId === ref.operationId) run.controller.abort();
    };
    signal?.addEventListener('abort', cancel, { once: true });
    const operation = this.exclusive(id, async () => {
      if (this.blockedStarts.has(id)) throw new Error('Application is stopping or its permissions are being revoked');
      if (this.preparing.has(id)) throw new Error('An application update is still stopping; retry Stop before starting it');
      if (this.invocations.get(id)?.phase === 'stopping') throw new Error('The previous application is still stopping; retry Stop');
      if (this.cancellations.has(ref)) throw new Error("Application operation cancelled");
      const previous = this.invocations.get(id);
      if (this.cancellations.has(ref)) throw new Error("Application operation cancelled");
      const row = revision !== undefined && this.store instanceof CoreLocalAppStore ? await this.store.getRevision(id, revision) : await this.store.get(id);
      if (expectedCurrentRevision !== undefined && row.currentRevision !== expectedCurrentRevision) throw new Error('The current version changed; refresh before switching versions');
      if (this.cancellations.has(ref)) throw new Error("Application operation cancelled");
      if (this.store instanceof CoreLocalAppStore) await this.store.assertTarget(row);
      const missing = (row.manifest.capabilities ?? []).filter(c => c !== 'agent' && !row.grants.includes(c));
      if (missing.length) throw new Error(`Application permission required: ${missing.join(', ')}`);
      const run: Invocation = { appId: id, id: ref.operationId, operationId: ref.operationId, revision: row.revision, releaseDigest: row.releaseDigest, controller: new AbortController(), mcpToken: randomBytes(32).toString('hex'), phase: 'starting', children: new Set(), services: new Map(), workspace: '', manifest: row.manifest, readiness: new Map() };
      if (previous?.phase === 'running') this.preparing.set(id, run); else this.invocations.set(id, run);
      this.changed();
      try {
        run.workspace = await (this.store instanceof CoreLocalAppStore ? this.store.prepareWorkspace(row, repair) : this.store.prepareWorkspace(row));
        if (this.store instanceof CoreLocalAppStore) { run.id = this.store.run(id)!.runId; run.preparationDataPath = this.store.preparationDataPath(id); }
        const marker = join(run.workspace, PREPARATION_MARKER);
        let prepared = false;
        try { prepared = JSON.parse(await fs.readFile(marker, 'utf8')).revision === row.revision; } catch { /* first install */ }
        if (repair || !prepared) {
          for (const [phase, steps] of [['installing', row.manifest.install ?? []], ['building', row.manifest.build ?? []]] as const) {
            run.phase = phase; await this.syncRun(id, run); this.changed();
            for (const step of steps) {
              run.controller.signal.throwIfAborted();
              this.log(id, run, phase, step.command);
              const child = await this.launch(id, run, step, phase, {}, phase === 'installing');
              await this.waitExit(child, run.controller.signal);
            }
          }
          run.controller.signal.throwIfAborted();
          await atomicJson(marker, { revision: row.revision });
        }
        run.phase = 'starting'; this.changed();
        for (const spec of orderedProcesses(row.manifest.processes ?? [])) {
          run.controller.signal.throwIfAborted();
          const port = await freePort();
          run.services.set(spec.name, { port, url: `http://127.0.0.1:${port}` });
          const serviceEnv: NodeJS.ProcessEnv = { PORT: String(port), HOST: '127.0.0.1' };
          for (const [name, service] of run.services) {
            const key = name.toUpperCase().replace(/[-.]/g, '_');
            serviceEnv[`LOCAL_APP_${key}_URL`] = service.url;
            serviceEnv[`LOCAL_APP_${key}_PORT`] = String(service.port);
          }
          if (spec.ready?.output) run.readiness.set(spec.name, { needle: spec.ready.output, matched: false, stdout: '', stderr: '' });
          const child = await this.launch(id, run, spec, spec.name, serviceEnv, false);
          child.once('exit', (code, signal) => {
            if ((this.invocations.get(id) !== run && this.preparing.get(id) !== run) || run.controller.signal.aborted) return;
            run.error = `${spec.name} exited (${code ?? signal})`; run.phase = 'failed';
            this.log(id, run, spec.name, run.error, 'stderr'); run.controller.abort(); this.changed();
            void Promise.resolve(this.options.onRunEnded?.(id, run.id, 'failed')).then(() => this.killChildren(run)).then(() => this.syncRun(id, run)).catch(error => this.log(id, run, 'host', String(error)));
          });
          await this.waitReady(id, run, spec, child, port);
        }
        if (row.manifest.entry.type === 'static' && !(await fs.stat(await containedFile(run.workspace, row.manifest.entry.path))).isFile()) throw new Error('The application entry is not a file');
        await this.prepareMcp(id, run);
        run.controller.signal.throwIfAborted();
        run.phase = 'running';
        await this.syncRun(id, run);
        // Commit the version while the previous run still serves. The commit
        // is a transaction boundary: an abandoned waiter cannot undo it.
        signal?.removeEventListener('abort', cancel);
        run.controller.signal.throwIfAborted();
        if (this.store instanceof CoreLocalAppStore) await this.store.activate(id, run.revision);
        this.preparing.delete(id); this.invocations.set(id, run);
        if (!run.controller.signal.aborted) this.options.onRunStarted?.(id, run.id);
        this.options.mcp?.activate(id, run.id);
        if (previous && previous !== run && previous.phase === 'running') {
          run.retired = [previous];
          try { await this.stopInvocation(id, previous); run.retired = []; }
          catch (error) {
            run.error = `Previous application cleanup needs retry: ${String(error)}`;
            this.log(id, run, 'host', run.error, 'stderr');
          }
        }
        this.log(id, run, 'host', 'Application is ready'); this.changed();
      } catch (error) {
        const failure = run.error;
        const canceled = run.controller.signal.aborted && !failure;
        run.controller.abort();
        run.phase = 'stopping';
        await this.killChildren(run);
        run.phase = canceled ? 'stopped' : 'failed';
        run.error = canceled ? undefined : failure ?? String(error instanceof Error ? error.message : error);
        if (run.error) this.log(id, run, 'host', run.error, 'stderr');
        await this.syncRun(id, run);
        this.preparing.delete(id);
        await this.options.onRunEnded?.(id, run.id, canceled ? 'stopped' : 'failed');
        this.changed();
        throw failure ? new Error(failure, { cause: error }) : error;
      }
    });
    this.starts.set(id, operation);
    try { await operation; } finally {
      if (this.starts.get(id) === operation) this.starts.delete(id);
      signal?.removeEventListener('abort', cancel);
      requests.delete(ref); if (!requests.size) this.requests.delete(id);
    }
  }
  /** Resume services for an expressly retained background Agent invocation. */
  async resume(id: string, revision: number, invocationId: string, signal?: AbortSignal): Promise<void> {
    if (this.blockedStarts.has(id)) throw new Error('Application is stopping or its permissions are being revoked');
    const intent = JSON.stringify(['resume', revision, invocationId]);
    await this.sharedStart(id, intent, signal, ownedSignal => this.resumeOnce(id, revision, invocationId, ownedSignal));
    if (this.revision(id) !== revision || this.invocationId(id) !== invocationId) throw new Error('Application invocation changed before resume');
  }
  private async resumeOnce(id: string, revision: number, invocationId: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.starts.has(id)) await this.waitForStart(this.starts.get(id)!, signal);
    const run = this.invocations.get(id);
    if (!run || run.revision !== revision || run.id !== invocationId) throw new Error('Application invocation changed before resume');
    if (run.phase === 'running') return;
    const ref = createInvocationRef('local-app', id, { next: () => randomUUID() });
    const requests = this.requests.get(id) ?? new Set<InvocationRef>(); requests.add(ref); this.requests.set(id, requests);
    const cancel = () => { this.cancellations.add(ref); if (this.invocations.get(id) === run) run.controller.abort(); };
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    const operation = this.exclusive(id, async () => {
      if (this.cancellations.has(ref)) throw new Error('Application operation cancelled');
      const row = this.store instanceof CoreLocalAppStore ? await this.store.getRevision(id, revision) : await this.store.get(id);
      if (this.cancellations.has(ref)) throw new Error('Application operation cancelled');
      if (this.invocations.get(id) !== run || row.revision !== revision || run.phase !== 'stopped') throw new Error('Application invocation changed before resume');
      const missing = (run.manifest.capabilities ?? []).filter(capability => !row.grants.includes(capability));
      if (missing.length) throw new Error(`Application permission required: ${missing.join(', ')}`);
      run.controller = new AbortController(); run.mcpToken = randomBytes(32).toString('hex'); run.error = undefined; run.readiness.clear();
      try {
        await this.startServices(id, run, () => signal?.removeEventListener('abort', cancel));
        await this.syncRun(id, run);
      }
      catch (error) {
        const failure = run.error, canceled = run.controller.signal.aborted && !failure;
        run.controller.abort(); await this.killChildren(run);
        run.phase = canceled ? 'stopped' : 'failed'; run.error = canceled ? undefined : failure ?? String(error instanceof Error ? error.message : error);
        if (run.error) this.log(id, run, 'host', run.error, 'stderr');
        this.changed(); throw failure ? new Error(failure, { cause: error }) : error;
      }
    });
    this.starts.set(id, operation);
    try { await operation; }
    finally {
      if (this.starts.get(id) === operation) this.starts.delete(id);
      signal?.removeEventListener('abort', cancel);
      requests.delete(ref); if (!requests.size) this.requests.delete(id);
    }
  }
  private async startServices(id: string, run: Invocation, commit: () => void): Promise<void> {
    run.phase = 'starting'; this.changed();
    const controller = run.controller;
    for (const spec of orderedProcesses(run.manifest.processes ?? [])) {
      controller.signal.throwIfAborted();
      const port = await freePort();
      run.services.set(spec.name, { port, url: `http://127.0.0.1:${port}` });
      const serviceEnv: NodeJS.ProcessEnv = { PORT: String(port), HOST: '127.0.0.1' };
      for (const [name, service] of run.services) { const key = name.toUpperCase().replace(/[-.]/g, '_'); serviceEnv[`LOCAL_APP_${key}_URL`] = service.url; serviceEnv[`LOCAL_APP_${key}_PORT`] = String(service.port); }
      if (spec.ready?.output) run.readiness.set(spec.name, { needle: spec.ready.output, matched: false, stdout: '', stderr: '' });
      const child = await this.launch(id, run, spec, spec.name, serviceEnv, false);
      child.once('exit', (code, signal) => {
        if (this.invocations.get(id) !== run || run.controller !== controller || controller.signal.aborted) return;
        run.error = `${spec.name} exited (${code ?? signal})`; run.phase = 'failed';
        this.log(id, run, spec.name, run.error, 'stderr'); controller.abort(); this.changed();
        void Promise.resolve(this.options.onRunEnded?.(id, run.id, 'failed')).then(() => this.killChildren(run)).then(() => this.syncRun(id, run)).catch(error => this.log(id, run, 'host', String(error)));
      });
      await this.waitReady(id, run, spec, child, port);
    }
    if (run.manifest.entry.type === 'static' && !(await fs.stat(await containedFile(run.workspace, run.manifest.entry.path))).isFile()) throw new Error('The application entry is not a file');
    await this.prepareMcp(id, run);
    controller.signal.throwIfAborted();
    // Once the retained invocation is running, caller cancellation must not
    // abort its controller; the host reconciles any abandoned opening instead.
    commit();
    run.phase = 'running'; this.options.mcp?.activate(id, run.id); this.log(id, run, 'host', 'Application is ready'); this.changed();
  }
  private async prepareMcp(id: string, run: Invocation): Promise<void> {
    if (!Object.keys(run.manifest.mcpServers ?? {}).length) return;
    if (!this.options.mcp) throw new Error('This host does not support app-owned MCP servers');
    await this.options.mcp.prepare({ appId: id, runId: run.id, revision: run.revision, releaseDigest: run.releaseDigest ?? String(run.revision),
      manifest: run.manifest, signal: run.controller.signal, token: run.mcpToken,
      service: name => run.services.get(name)?.url,
      spawn: (name, spec) => this.launch(id, run, spec, `mcp:${name}`, {}, false, true),
      stop: child => stopTree(child), log: message => this.log(id, run, 'mcp', message),
    });
  }
  private async launch(id: string, run: Invocation, step: LocalAppStep, name: string, extra: NodeJS.ProcessEnv, createEnvironment: boolean, mcp = false): Promise<ChildProcess> {
    const cwd = await containedFile(run.workspace, step.cwd ?? '.');
    const preparing = name === 'installing' || name === 'building';
    const dataDirectory = preparing ? run.preparationDataPath ?? join(run.workspace, PREPARATION_DATA_DIRECTORY) : this.store.dataPath(id);
    if (preparing) await fs.mkdir(dataDirectory, { recursive: true, mode: 0o700 });
    const env: NodeJS.ProcessEnv = { ...appEnvironment(this.options.environment), ...step.env, ...extra, LOCAL_APP_DATA_DIR: dataDirectory, LOCAL_APP_ID: id, LOCAL_APP_RUN_ID: run.id, LOCAL_APP_BASE_PATH: '/' };
    if (!preparing && Object.keys(run.manifest.mcpServers ?? {}).length) env.LOCAL_APP_MCP_TOKEN = run.mcpToken;
    // Build scripts get a disposable preparation location, never the live data alias.
    // Finder/Dock launches have a minimal PATH. Reuse the same installed tools
    // Bash provisions, and fall back to the already packaged Node/Bun runtimes.
    const home = env.HOME ?? env.USERPROFILE;
    const paths = [env.PATH ?? '', ...(home ? ['.local/bin', '.local/share/mise/shims', '.volta/bin', '.bun/bin', '.cargo/bin'].map(p => join(home, p)) : [])];
    if (process.platform !== 'win32') paths.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin');
    if (this.options.nodeExecutable || this.options.bunExecutable) {
      const bin = join(this.store.directory(id), 'runtime-bin');
      await fs.mkdir(bin, { recursive: true, mode: 0o700 });
      for (const [name, executable] of [['node', this.options.nodeExecutable], ['bun', this.options.bunExecutable]] as const) {
        if (!executable) continue;
        await fs.writeFile(join(bin, name), `#!/bin/sh\n${name === 'node' ? 'ELECTRON_RUN_AS_NODE=1 ' : ''}exec ${shellQuote(executable)} "$@"\n`, { mode: 0o700 });
      }
      paths.push(bin);
    }
    env.PATH = paths.filter(Boolean).join(delimiter);
    const command = step.command;
    if (step.venv) {
      const venv = join(run.workspace, step.venv);
      const executable = join(venv, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
      if (createEnvironment) {
        try { await fs.access(executable); }
        catch {
          const prepare = step.python ? `uv venv --python ${shellQuote(step.python)} ${shellQuote(venv)}` : `python3 -m venv ${shellQuote(venv)}`;
          const child = this.spawn(id, run, name, prepare, cwd, env);
          await this.waitExit(child, run.controller.signal);
        }
      }
      await fs.access(executable);
      env.PATH = `${dirname(executable)}${process.platform === 'win32' ? ';' : ':'}${env.PATH ?? ''}`;
      Object.assign(env, { VIRTUAL_ENV: venv, PYTHONNOUSERSITE: '1' });
    }
    return this.spawn(id, run, name, command, cwd, env, mcp);
  }
  private spawn(id: string, run: Invocation, name: string, command: string, cwd: string, env: NodeJS.ProcessEnv, mcp = false): ChildProcess {
    run.controller.signal.throwIfAborted();
    const shell = this.options.shell ?? (process.platform === 'win32' ? 'bash.exe' : '/bin/bash');
    const guarded = process.platform !== 'win32';
    const child = spawn(shell, guarded ? guardedProcessArguments(command) : ['-c', command], { cwd, env, stdio: guarded ? [mcp ? 'pipe' : 'ignore', 'pipe', 'pipe', 'pipe'] : [mcp ? 'pipe' : 'ignore', 'pipe', 'pipe'], detached: guarded, windowsHide: true });
    run.children.add(child);
    // Drain descendants as soon as the root closes, then discard its pid.
    // Keeping exited roots until a later restart risks signaling a recycled pid.
    child.once('close', () => {
      void stopTree(child).then(() => run.children.delete(child)).catch(error => this.log(id, run, name, String(error), 'stderr'));
    });
    if (!mcp && child.stdout) this.captureLog(child.stdout, data => this.log(id, run, name, data, 'stdout'));
    if (child.stderr) this.captureLog(child.stderr, data => this.log(id, run, name, data, 'stderr'));
    child.on('error', error => this.log(id, run, name, error.message, 'stderr'));
    return child;
  }
  private waitExit(child: ChildProcess, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const clean = () => { signal.removeEventListener('abort', abort); child.removeListener('error', error); child.removeListener('close', close); };
      const error = (err: Error) => { clean(); reject(err); };
      const close = (code: number | null) => { clean(); code === 0 ? resolve() : reject(new Error(`Command exited with code ${code}`)); };
      const abort = () => { clean(); reject(new Error('Application operation cancelled')); };
      child.once('error', error); child.once('close', close); signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort(); else if (child.exitCode !== null) close(child.exitCode);
    });
  }
  private async waitReady(id: string, run: Invocation, spec: LocalAppProcess, child: ChildProcess, port: number): Promise<void> {
    const deadline = Date.now() + (spec.ready?.timeoutMs ?? 120000);
    while (Date.now() < deadline) {
      run.controller.signal.throwIfAborted();
      if (child.exitCode !== null || child.signalCode !== null || !child.pid) throw new Error(`${spec.name} exited before it was ready`);
      if (spec.ready?.output) {
        if (run.readiness.get(spec.name)?.matched) return;
      } else {
        try {
          const response = await fetch(`http://127.0.0.1:${port}${spec.ready?.path ?? '/'}`, { signal: AbortSignal.any([run.controller.signal, AbortSignal.timeout(1000)]), redirect: 'error' });
          await response.body?.cancel();
          if (response.ok) return;
        } catch { /* A refused connection during startup is expected. */ }
      }
      await delay(100, undefined, { signal: run.controller.signal });
    }
    throw new Error(`${spec.name} did not become ready; see its logs`);
  }
  private async syncRun(id: string, run: Invocation): Promise<void> {
    // The core handles requests in pipe order. Send the log before the phase transition.
    while (this.logBatches.has(run)) {
      this.flushLog(run);
      if (this.logBatches.has(run)) await Promise.race(this.logWrites);
    }
    if (this.store instanceof CoreLocalAppStore) await this.store.updateRun(id, run.id, run.phase, [...run.services].map(([name, value]) => ({ name, port: value.port })), run.error);
  }
  private async killChildren(run: Invocation): Promise<void> {
    const results = await Promise.allSettled([this.options.mcp?.stop(run.appId, run.id), ...[...run.children].map(stopTree)]);
    const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason);
    if (errors.length) throw new AggregateError(errors, 'Application process/MCP cleanup needs retry');
    run.children.clear(); run.services.clear();
  }
  private async stopInvocation(id: string, run: Invocation): Promise<void> {
    run.controller.abort();
    const errors: unknown[] = [], pending: Invocation[] = [];
    for (const retired of run.retired ?? []) {
      try { await this.stopInvocation(id, retired); } catch (error) { errors.push(error); pending.push(retired); }
    }
    run.retired = pending;
    run.phase = 'stopping'; this.changed();
    // Always attempt process cleanup even if closing a broker connection fails.
    try { await this.options.onRunEnded?.(id, run.id, 'stopped'); } catch (error) { errors.push(error); }
    try { await this.killChildren(run); } catch (error) { errors.push(error); }
    run.phase = errors.length ? 'stopping' : 'stopped';
    run.error = errors.length ? errors.map(String).join('; ') : undefined;
    try { await this.syncRun(id, run); } catch (error) { errors.push(error); }
    this.changed();
    if (errors.length) throw new AggregateError(errors, 'Application cleanup needs retry');
  }
  private async stopCurrent(id: string, includePreparing = true): Promise<void> {
    const errors: unknown[] = [];
    const preparing = includePreparing ? this.preparing.get(id) : undefined;
    if (preparing) {
      try { await this.stopInvocation(id, preparing); this.preparing.delete(id); } catch (error) { errors.push(error); }
    }
    const run = this.invocations.get(id);
    if (run && run !== preparing) { try { await this.stopInvocation(id, run); } catch (error) { errors.push(error); } }
    if (errors.length) throw new AggregateError(errors, 'Application cleanup needs retry');
  }
  /** Synchronously close startup admission while a native stop/revoke/remove transaction drains. */
  suspendStarts(id: string): () => void {
    this.blockedStarts.set(id, (this.blockedStarts.get(id) ?? 0) + 1);
    this.interrupt(id);
    let released = false;
    return () => {
      if (released) return; released = true;
      const remaining = (this.blockedStarts.get(id) ?? 1) - 1;
      if (remaining) this.blockedStarts.set(id, remaining); else this.blockedStarts.delete(id);
    };
  }
  private interrupt(id: string): void {
    // Abort before waiting for the queue: Stop must interrupt an in-progress install/readiness wait.
    this.sharedStarts.get(id)?.controller.abort();
    for (const waiter of this.waitingStarts.get(id) ?? []) waiter.abort(new Error('Application operation cancelled'));
    for (const ref of this.requests.get(id) ?? []) this.cancellations.add(ref);
    this.preparing.get(id)?.controller.abort();
    this.invocations.get(id)?.controller.abort();
  }
  async stop(id: string): Promise<void> {
    this.interrupt(id);
    await this.exclusive(id, () => this.stopCurrent(id));
  }
  async execute(id: string, command: string): Promise<{ output: string }> {
    const run = this.invocations.get(id);
    if (!run || run.phase !== 'running') throw new Error('Application is not running');
    const name = `command-${randomUUID()}`;
    const child = await this.launch(id, run, { command }, name, {}, false);
    await this.waitExit(child, run.controller.signal);
    return { output: this.logs(id).filter(l => l.runId === run.id && l.process === name).map(l => l.text).join('') };
  }
  async remove(id: string): Promise<void> {
    this.sharedStarts.get(id)?.controller.abort();
    for (const waiter of this.waitingStarts.get(id) ?? []) waiter.abort(new Error('Application operation cancelled'));
    for (const ref of this.requests.get(id) ?? []) this.cancellations.add(ref);
    this.preparing.get(id)?.controller.abort();
    this.invocations.get(id)?.controller.abort();
    const removal = this.exclusive(id, async () => { await this.stopCurrent(id); await this.store.remove(id); this.invocations.delete(id); this.output.delete(id); this.changed(); });
    this.deleting.add(id);
    try { await removal; } finally { this.deleting.delete(id); }
  }
  async dispose(): Promise<void> {
    this.disposed = true;
    for (const shared of this.sharedStarts.values()) shared.controller.abort();
    for (const waiting of this.waitingStarts.values()) for (const waiter of waiting) waiter.abort(new Error('Application operation cancelled'));
    for (const requests of this.requests.values()) for (const ref of requests) this.cancellations.add(ref);
    for (const run of this.preparing.values()) run.controller.abort();
    for (const run of this.invocations.values()) run.controller.abort();
    await Promise.allSettled([...this.queues.values()]);
    await Promise.all([...this.invocations.keys()].map(id => this.stopCurrent(id)));
    while (this.logBatches.size || this.logWrites.size) {
      for (const run of this.logBatches.keys()) this.flushLog(run);
      await Promise.all(this.logWrites);
    }
  }
}
