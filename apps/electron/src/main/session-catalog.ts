import type { ProviderHistory, ReportQuery, UsageAccountKey } from '../../../../packages/usage/model.js';
import type { AccountLimitsReply, ProviderLimitsReply } from './provider-usage.js';
import type { ProjectSettingsCommand } from '../shared/projectSettings.js';
import type { ProviderAccountCredentialVersion } from './provider-accounts.js';
import type { HostProviderSettings, ProviderAccountCommand, ProviderAccountSnapshot } from '../shared/providerAccounts.js';
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { SessionRowDto } from '@lingxi/bridge-client';
import { validateClientEvent } from '@lingxi/bridge-client';
import { CancellableImageRequests } from '@lingxi/bridge-client/remote';
import { historyCursor, isHistoryImageReference, type SessionImagePayload, type SessionImageSize, type TranscriptHistoryCursor, type TranscriptHistoryPage } from '../shared/sessionHistory.js';
import { lstat, realpath } from 'node:fs/promises';
import { LRUCache } from 'lru-cache';
import { isSupportedImageMediaType } from '../shared/imageInput.js';

import { buildBridgeArguments, buildBridgeEnvironment } from './host-utils.js';
import { resolveServerBin } from './bridgeDiscovery.js';
import type { BridgeManagerOptions, WorkspaceLaunchSettings } from './bridgeTypes.js';
import { isSessionId } from './sessionIdentity.js';
import { observeMetadataDrain } from './sessionMetadataDrain.js';
import { sessionCatalogScope, type SessionCatalogScope, type SessionOpenSelection } from '../shared/sessionWorkspace.js';

const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_OUTPUT_BYTES = 28 * 1024 * 1024;
const MAX_SESSIONS = 200;
const DEFAULT_CACHE_TTL_MS = 15_000;
const MAX_CATALOG_CHILDREN = 2;
const MAX_QUEUED_CATALOG_OPERATIONS = 512;
const MAX_WORKER_HEADER_BYTES = 4_096;
const MAX_WORKER_REQUEST_BYTES = 64 * 1024;
const DEFAULT_WORKER_IDLE_MS = 30_000;
const CHILD_TERMINATION_RETRY_MS = 100;

export interface ProviderAccountConfiguration {
  profilesJson: string;
  providerRegion: 'international' | 'china_mainland';
}

export interface ProjectSessionCatalogOptions {
  appVersion?: string;
  providerAccountChannel?: 'development' | 'production';
  serverBin?: string;
  isPackaged?: boolean;
  resourcesPath?: string;
  timeoutMs?: number;
  /** Keep project metadata warm while session/runtime work is in flight. */
  cacheTtlMs?: number;
  /** Use the metadata-only worker; false retains the public oneshot CLI path. */
  catalogWorker?: boolean;
  /** Retire an unused metadata worker rather than keeping its pipes/resources open. */
  workerIdleMs?: number;
  /**
   * Read this configuration home instead of the default one. The catalog modes
   * of the bridge server take the home from `LINGXI_CONFIG_DIR` only (they
   * ignore `--session-config-home`), so this sets that variable for the child.
   */
  configHome?: string;
  spawnProcess?: typeof spawn;
}

export interface ProjectSessionCatalogResult {
  sessions: ProjectSessionCatalogRow[];
}

export interface ProductPaths {
  brandHome: string;
  workspaceRoot: string;
  appProjectsRoot: string;
  globalConfigPath?: string;
}

export interface ProjectSessionCatalogRow extends SessionRowDto {
  /** Private bridge-server catalog marker; never crosses into renderer state. */
  empty_session: boolean;
  /** Private launch hint reconstructed from the session transcript. */
  resume_model?: string;
  /** Authoritative source cwd; used only by the host when opening this UUID. */
  workspace_path?: string;
  resume_title?: string;
}

interface CatalogCacheEntry {
  result: ProjectSessionCatalogResult;
  expiresAt: number;
}

type CatalogChildKind = 'selection' | 'default';

/** A lease covers the child's lifetime, including a timed-out writer's drain. */
class CatalogChildAdmission {
  constructor(private readonly capacity = MAX_CATALOG_CHILDREN) {}
  private active = 0;
  private readonly waiting: Array<{ launch(): void; kind: CatalogChildKind }> = [];
  private readonly idle = new Map<() => void, () => void>();
  private readonly unreaped = new Set<() => void>();

  start<T>(start: (release: () => void) => T, waitMs = 15_000, kind: CatalogChildKind = 'default', signal?: AbortSignal): Promise<Awaited<T>> {
    return new Promise<Awaited<T>>((resolve, reject) => {
      signal?.throwIfAborted();
      const launch = () => {
        this.active++;
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          this.idle.delete(release);
          this.unreaped.delete(release);
          this.active--;
          this.drain();
        };
        try { resolve(start(release) as Awaited<T>); }
        catch (error) { release(); reject(error); }
      };
      if (this.active < this.capacity && this.waiting.length === 0) launch();
      else if (this.waiting.length >= MAX_QUEUED_CATALOG_OPERATIONS) reject(this.busyError());
      else {
        const cleanup = () => {
          clearTimeout(timeout);
          signal?.removeEventListener('abort', abort);
        };
        const admitted = { launch: () => { cleanup(); launch(); }, kind };
        const withdraw = (reason: unknown) => {
          const index = this.waiting.indexOf(admitted);
          if (index < 0) return;
          this.waiting.splice(index, 1);
          cleanup();
          reject(reason);
          this.drain();
        };
        const abort = () => withdraw(signal?.reason);
        const timeout = setTimeout(() => withdraw(this.busyError()), waitMs);
        signal?.addEventListener('abort', abort, { once: true });
        timeout.unref();
        this.waiting.push(admitted);
        this.drain();
      }
    });
  }

  busy(release: () => void): void { this.idle.delete(release); }

  notReaped(release: () => void): void { this.unreaped.add(release); }

  private busyError(): Error {
    return new Error(this.unreaped.size > 0
      ? 'session catalog is busy; a previous metadata child has not closed after termination was attempted'
      : 'session catalog is busy; try again shortly');
  }

  markIdle(release: () => void, retire: () => void): void {
    this.idle.set(release, retire);
    this.drain();
  }

  private drain(): void {
    while (this.waiting.length > 0 && this.active < this.capacity) {
      const selection = this.waiting.findIndex(entry => entry.kind === 'selection');
      this.waiting.splice(Math.max(0, selection), 1)[0]!.launch();
    }
    // A persistent reader must give up its process slot when another helper,
    // especially a durable metadata writer, is waiting to start.
    if (this.waiting.length > 0) {
      const idle = this.idle.entries().next().value;
      if (idle) { this.idle.delete(idle[0]); idle[1](); }
    }
  }
}

const catalogChildren = new CatalogChildAdmission();
// A timed-out writer can still own a settings file until its process closes.
const settingsChildren = new CatalogChildAdmission(1);
const reportingChildren = new CatalogChildAdmission(2);

/** Signalling is an attempt; only the ChildProcess close event returns its lease. */
class CatalogChildTermination {
  private requested = false;
  private exited = false;
  private closed = false;
  private retry?: ReturnType<typeof setTimeout>;

  constructor(private readonly child: ReturnType<typeof spawn>, private readonly release: () => void, private readonly admission = catalogChildren) {
    const stopRetries = () => { if (this.retry) clearTimeout(this.retry); this.retry = undefined; };
    child.once('exit', () => { this.exited = true; stopRetries(); });
    child.once('close', () => { this.closed = true; stopRetries(); });
  }

  error(): void {
    if (this.requested && !this.closed && !this.exited) this.admission.notReaped(this.release);
  }

  stop(): void {
    if (this.requested || this.closed || this.exited) return;
    this.requested = true;
    // EOF lets a private reader stop normally even if signal delivery fails.
    try { this.child.stdin?.end(); } catch { /* Signal attempts below remain bounded. */ }
    this.signal('SIGTERM');
    if (this.closed || this.exited) return;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      if (this.closed || this.exited) return;
      this.signal('SIGKILL');
      if (this.closed || this.exited) return;
      this.retry = setTimeout(() => {
        this.retry = undefined;
        if (!this.closed && !this.exited) this.admission.notReaped(this.release);
      }, CHILD_TERMINATION_RETRY_MS);
      this.retry.unref();
    }, CHILD_TERMINATION_RETRY_MS);
    this.retry.unref();
  }

  private signal(signal: NodeJS.Signals): void {
    if (this.closed || this.exited) return;
    try { if (!this.child.kill(signal)) this.error(); }
    catch { this.error(); }
  }
}

interface CatalogWorkerQuery {
  cwd: string;
  workspaceEnvironment?: true;
  sessionId?: string;
  scope?: SessionCatalogScope;
  transcriptPath?: string;
  historyBefore?: TranscriptHistoryCursor;
  historyLimit?: number;
  historyLatest?: true;
  historyImage?: { reference: string; size: SessionImageSize };
  activityAfter?: number;
  activityPreview?: number;
}

/** One request at a time bounds worker IO; catalog callers retain their own deduplication. */
class CatalogWorker {
  private nextId = 0;
  private current?: { id: number; limit: number; resolve(output: string): void; reject(error: Error): void; timeout: ReturnType<typeof setTimeout> };
  private readonly header = Buffer.alloc(MAX_WORKER_HEADER_BYTES);
  private headerBytes = 0;
  private response?: { body: Buffer; bytes: number; kind: 'output' | 'error' };
  private stderr = Buffer.alloc(0);
  private idleTimer?: ReturnType<typeof setTimeout>;
  private alive = true;
  private retiring = false;
  private readonly termination: CatalogChildTermination;

  constructor(
    private readonly child: ReturnType<typeof spawn>,
    readonly cwd: string,
    private readonly release: () => void,
    private readonly timeoutMs: number,
    private readonly idleMs: number,
  ) {
    this.termination = new CatalogChildTermination(child, release);
    child.stdout!.on('data', (chunk: Buffer | string) => this.receive(typeof chunk === 'string' ? Buffer.from(chunk) : chunk));
    child.stderr!.on('data', (chunk: Buffer | string) => {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      this.stderr = Buffer.concat([this.stderr, bytes.subarray(Math.max(0, bytes.length - 16 * 1024))]).subarray(-16 * 1024);
    });
    child.stdin!.on('error', () => this.fail(new Error('session catalog worker input failed')));
    child.on('error', (error) => {
      this.termination.error();
      this.fail(new Error(`session catalog failed to start: ${error.message}`));
    });
    child.once('close', (code, signal) => {
      this.alive = false;
      let firstCodepoint = 0;
      while (firstCodepoint < Math.min(3, this.stderr.length) && (this.stderr[firstCodepoint] & 0xc0) === 0x80) firstCodepoint++;
      const diagnostic = this.stderr.toString('utf8', firstCodepoint).trim();
      this.fail(new Error(`session catalog failed (code=${code ?? 'null'}, signal=${signal ?? 'null'}): ${diagnostic || 'worker closed'}`));
      this.release();
    });
  }

  get available(): boolean { return this.alive && !this.retiring; }

  request(query: CatalogWorkerQuery): Promise<string> {
    if (!this.available || this.current) return Promise.reject(new Error('session catalog worker is unavailable'));
    if (this.idleTimer) clearTimeout(this.idleTimer);
    catalogChildren.busy(this.release);
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => this.fail(new Error('session catalog timed out')), this.timeoutMs);
      timeout.unref();
      this.current = { id, limit: query.historyImage ? MAX_IMAGE_OUTPUT_BYTES : MAX_OUTPUT_BYTES, resolve, reject, timeout };
      const frame = `${JSON.stringify({ version: 2, id, ...query })}\n`;
      if (Buffer.byteLength(frame, 'utf8') > MAX_WORKER_REQUEST_BYTES) { this.fail(new Error('session catalog request is too large')); return; }
      try { this.child.stdin!.write(frame); }
      catch { this.fail(new Error('session catalog worker input failed')); }
    });
  }

  retire(): void {
    this.retiring = true;
    if (!this.current) this.stop();
  }

  cancel(reason = new Error('thumbnail request cancelled')): void { if (this.current) this.fail(reason); }

  private stop(): void {
    this.retiring = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    catalogChildren.busy(this.release);
    if (this.alive) this.termination.stop();
  }

  private fail(error: Error): void {
    const current = this.current;
    this.current = undefined;
    this.headerBytes = 0;
    this.response = undefined;
    if (current) { clearTimeout(current.timeout); current.reject(error); }
    this.stop();
  }

  private receive(chunk: Buffer): void {
    if (!this.available && !this.current) return;
    let start = 0;
    while (start < chunk.length) {
      if (!this.response) {
        const newline = chunk.indexOf(10, start);
        const end = newline < 0 ? chunk.length : newline;
        const length = end - start;
        if (this.headerBytes + length > MAX_WORKER_HEADER_BYTES) {
          this.fail(new Error('session catalog worker header is too large')); return;
        }
        chunk.copy(this.header, this.headerBytes, start, end);
        this.headerBytes += length;
        if (newline < 0) return;
        let value: { version?: unknown; id?: unknown; bytes?: unknown; kind?: unknown };
        try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(this.header.subarray(0, this.headerBytes))); }
        catch { this.fail(new Error('session catalog returned invalid worker JSON')); return; }
        this.headerBytes = 0;
        if (!this.current || !value || typeof value !== 'object' || Array.isArray(value)
          || Object.keys(value).some(key => !['version', 'id', 'bytes', 'kind'].includes(key))
          || value.version !== 2 || !Number.isSafeInteger(value.id) || value.id !== this.current.id
          || typeof value.bytes !== 'number' || !Number.isSafeInteger(value.bytes) || value.bytes < 1
          || value.bytes > this.current.limit || (value.kind !== 'output' && value.kind !== 'error')) {
          this.fail(new Error('session catalog returned an invalid worker response')); return;
        }
        // The bounded length is known before allocation. A single destination
        // also bounds bookkeeping when the pipe fragments the body byte by byte.
        this.response = { body: Buffer.allocUnsafe(value.bytes), bytes: 0, kind: value.kind };
        start = newline + 1;
        continue;
      }
      const response = this.response;
      const length = Math.min(response.body.length - response.bytes, chunk.length - start);
      chunk.copy(response.body, response.bytes, start, start + length);
      response.bytes += length;
      start += length;
      if (response.bytes < response.body.length || start === chunk.length) return;
      if (chunk[start] !== 10) { this.fail(new Error('session catalog returned an invalid worker frame')); return; }
      start++;
      this.response = undefined;
      let output: string;
      try { output = new TextDecoder('utf-8', { fatal: true }).decode(response.body); }
      catch { this.fail(new Error('session catalog returned invalid worker UTF-8')); return; }
      const current = this.current!;
      this.current = undefined;
      clearTimeout(current.timeout);
      if (response.kind === 'error') {
        let error: unknown;
        try { error = JSON.parse(output); } catch { /* Checked below. */ }
        if (typeof error !== 'string') {
          current.reject(new Error('session catalog returned an invalid worker error'));
          this.retiring = true;
        } else current.reject(new Error(error));
      } else current.resolve(output);
      if (this.retiring) this.stop();
      else {
        this.idleTimer = setTimeout(() => this.retire(), this.idleMs);
        this.idleTimer.unref();
        catalogChildren.markIdle(this.release, () => this.retire());
      }
    }
  }
}

interface CatalogWorkerLane {
  worker?: CatalogWorker;
  key?: string;
  pending?: Promise<CatalogWorker>;
  tail: Promise<void>;
  queued: number;
}

interface SessionImageRuntime {
  projectPath: string;
  sessionId: string;
  getWorkspaceState(): Promise<{ transcript_path?: string | null }>;
}

function boundedOutput(value: string): string {
  if (Buffer.byteLength(value, 'utf8') > MAX_OUTPUT_BYTES) throw new Error('session catalog output is too large');
  return value;
}

function sessionRow(value: unknown): ProjectSessionCatalogRow | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const messageCount = row['message_count'];
  const resumeModel = row['resume_model'];
  const workspace = row['workspace_path'];
  const resumeTitle = row['resume_title'];
  const activity = row['activity_json'];
  const userTitle = row['user_title'];
  if (
    !isSessionId(row['uuid'])
    || typeof row['title'] !== 'string'
    || typeof row['modified_rfc3339'] !== 'string'
    || typeof messageCount !== 'number'
    || !Number.isSafeInteger(messageCount)
    || (row['mode'] !== 'chat' && row['mode'] !== 'code')
    || typeof row['path'] !== 'string'
    || typeof row['empty_session'] !== 'boolean'
    || (resumeTitle !== undefined && (typeof resumeTitle !== 'string' || resumeTitle.includes('\0')))
    || (activity !== undefined && activity !== null && (typeof activity !== 'string' || activity.length > 16_384 || activity.includes('\0')))
    || (userTitle !== undefined && userTitle !== null && (typeof userTitle !== 'string' || userTitle.length > 4096 || userTitle.includes('\0')))
    || (workspace !== undefined && (typeof workspace !== 'string' || !isAbsolute(workspace)
      || workspace.length > 32_768 || workspace.includes('\0')))
    || (resumeModel !== undefined && (
      typeof resumeModel !== 'string'
      || resumeModel.length === 0
      || resumeModel.length > 256
      || resumeModel.includes('\0')
    ))
  ) return null;
  return {
    uuid: row['uuid'],
    title: row['title'],
    modified_rfc3339: row['modified_rfc3339'],
    message_count: messageCount,
    mode: row['mode'],
    path: row['path'],
    empty_session: row['empty_session'],
    ...(typeof resumeModel === 'string' ? { resume_model: resumeModel } : {}),
    ...(typeof workspace === 'string' ? { workspace_path: workspace } : {}),
    ...(typeof resumeTitle === 'string' ? { resume_title: resumeTitle } : {}),
    ...(typeof activity === 'string' ? { activity_json: activity } : {}),
    ...(typeof userTitle === 'string' ? { user_title: userTitle } : {}),
  };
}

function parseCatalog(output: string, maxSessions?: number): ProjectSessionCatalogResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(boundedOutput(output));
  } catch {
    throw new Error('session catalog returned invalid JSON');
  }
  return parseCatalogValue(parsed, maxSessions);
}

function parseCatalogValue(parsed: unknown, maxSessions?: number): ProjectSessionCatalogResult {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('session catalog returned an invalid payload');
  const input = parsed as Record<string, unknown>;
  if (input['version'] !== 1 || !Array.isArray(input['sessions'])) throw new Error('session catalog returned an unsupported payload');
  const sessions: ProjectSessionCatalogRow[] = [];
  for (const value of input['sessions']) {
    const row = sessionRow(value);
    if (!row) throw new Error('session catalog contains an invalid session row');
    sessions.push(row);
    if (maxSessions !== undefined && sessions.length >= maxSessions) break;
  }
  return { sessions };
}

function sharePending<T>(pending: Map<string, Promise<T>>, key: string, start: () => Promise<T>) {
  const existing = pending.get(key);
  if (existing) return existing;
  const task = start().finally(() => { if (pending.get(key) === task) pending.delete(key); });
  pending.set(key, task);
  return task;
}

type ImageQuery = CatalogWorkerQuery & { historyImage: { reference: string; size: SessionImageSize } };
interface ImageEntry {
  query: ImageQuery;
  abort?: AbortSignal;
  resolve(image: SessionImagePayload): void;
  reject(reason: unknown): void;
}

function checkedImage(image: SessionImagePayload) {
  if (!isSupportedImageMediaType(image.mediaType) || typeof image.base64 !== 'string' || !image.base64.length) {
    throw new Error('Invalid history image response');
  }
  return image;
}

/** Reads persisted sessions without assembling an engine or touching credentials. */
export class ProjectSessionCatalog {
  private readonly invalidated = new Set<() => void>();
  private readonly cache = new Map<string, CatalogCacheEntry>();
  private readonly pending = new Map<string, Promise<ProjectSessionCatalogResult>>();
  private readonly pendingSessions = new Map<string, Promise<ProjectSessionCatalogResult>>();
  private readonly pendingOpen = new Map<string, Promise<{ session?: ProjectSessionCatalogRow; preview?: Promise<TranscriptHistoryPage | undefined> }>>();
  // Share only in-flight reads. Completed pages belong to the renderer's
  // cursor slot and must never be replayed from a process-wide cache.
  private readonly pendingHistory = new CancellableImageRequests<TranscriptHistoryPage>({
    get: () => undefined, set() {}, clear() {},
  });
  private readonly imageStats = new Map<string, Promise<import('node:fs').Stats>>();
  private readonly imageBatches = new Map<string, ImageEntry[]>();
  private readonly resolvingHistoryRoots = new Map<string, Promise<string>>();
  private readonly speculativeLane: CatalogWorkerLane = { tail: Promise.resolve(), queued: 0 };
  private providerListTail: Promise<void> = Promise.resolve();
  private queuedProviderList?: { key: string; output: Promise<string> };
  private nativeProductPaths?: Promise<ProductPaths>;
  private generation = 0;
  private readonly foregroundLane: CatalogWorkerLane = { tail: Promise.resolve(), queued: 0 };
  private readonly overlappingCatalogLane: CatalogWorkerLane = { tail: Promise.resolve(), queued: 0 };
  private readonly historyLane: CatalogWorkerLane = { tail: Promise.resolve(), queued: 0 };
  private readonly imageLane: CatalogWorkerLane = { tail: Promise.resolve(), queued: 0 };
  private readonly imageRevisions = new LRUCache<string, {
    dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number; revision: number;
  }>({ max: 128 });
  private nextImageRevision = 0;
  private readonly imageSources = new WeakMap<SessionImageRuntime, ReturnType<SessionImageRuntime['getWorkspaceState']>>();
  private readonly images = new CancellableImageRequests<SessionImagePayload>(new LRUCache<string, SessionImagePayload>({
    max: 128,
    maxSize: 64 * 1024 * 1024,
    sizeCalculation: image => image.base64.length * 2,
    ttl: 10 * 60_000,
  }));
  private foregroundKind: 'directory' | 'session' = 'directory';
  private catalogQueued = 0;
  private disposed = false;
  private readonly durableWrites = new Set<Promise<void>>();
  private metadataAdmissionClosed = false;
  private metadataWrites = 0;
  private readonly metadataDrainWaiters = new Set<() => void>();
  private shutdown?: Promise<void>;

  constructor(private readonly options: ProjectSessionCatalogOptions = {}) {}

  onInvalidated(callback: () => void): () => void {
    this.invalidated.add(callback);
    return () => { this.invalidated.delete(callback); };
  }

  async readActivity(projectPath: string, sessionId: string, transcriptPath: string, after: number): Promise<import('../shared/inbox.js').AssistantActivityPage> {
    if (!isSessionId(sessionId) || !isAbsolute(transcriptPath) || transcriptPath.includes('\0')
      || basename(transcriptPath).toLowerCase() !== `${sessionId.toLowerCase()}.jsonl`
      || !Number.isSafeInteger(after) || after < 0) throw new Error('Invalid activity source.');
    const output = await this.runWorker({ cwd: realpathSync.native(projectPath), sessionId: sessionId.toLowerCase(), transcriptPath, activityAfter: after }, this.historyLane);
    const page = JSON.parse(output) as import('../shared/inbox.js').AssistantActivityPage;
    if (!page || !Array.isArray(page.items) || page.items.length > 50 || typeof page.hasMore !== 'boolean'
      || !Number.isSafeInteger(page.cursor) || page.cursor < after
      || !Number.isSafeInteger(page.baselineCursor) || page.baselineCursor < 0 || page.baselineCursor > page.cursor) throw new Error('Invalid activity page.');
    let previous = after;
    for (const item of page.items) {
      if (!Number.isSafeInteger(item.cursor) || item.cursor <= previous || item.cursor > page.cursor
        || !Array.isArray(item.resultUuids) || item.resultUuids.length > 16
        || item.resultUuids.some(id => !isSessionId(id)) || !Number.isFinite(item.at)
        || typeof item.kind !== 'string') throw new Error('Invalid activity entry.');
      previous = item.cursor;
    }
    if (page.hasMore && page.items.length === 0) throw new Error('Activity cursor did not advance.');
    return page;
  }

  async readActivityPreview(projectPath: string, sessionId: string, transcriptPath: string, through: number): Promise<import('../shared/inbox.js').AssistantActivityPreview> {
    if (!isSessionId(sessionId) || !isAbsolute(transcriptPath) || transcriptPath.includes('\0')
      || basename(transcriptPath).toLowerCase() !== `${sessionId.toLowerCase()}.jsonl`
      || !Number.isSafeInteger(through) || through < 1) throw new Error('Invalid activity source.');
    const output = await this.runWorker({ cwd: realpathSync.native(projectPath), sessionId: sessionId.toLowerCase(), transcriptPath, activityPreview: through }, this.historyLane);
    const rows = JSON.parse(output) as { uuid: string; at: number; blocks: (string | number[])[] }[];
    if (!Array.isArray(rows) || rows.length > 16) throw new Error('Invalid activity preview');
    let units = 0, blocks = 0;
    const messages = rows.map(row => {
      if (!isSessionId(row?.uuid) || !Number.isSafeInteger(row.at) || !Array.isArray(row.blocks)
        || !row.blocks.length || (blocks += row.blocks.length) > 16) throw new Error('Invalid activity preview');
      return { role: 'assistant' as const, transcript_uuid: row.uuid, sent_at_ms: row.at, blocks: row.blocks.map(text => {
        if ((typeof text !== 'string' && !Array.isArray(text)) || !text.length
          || (units += text.length) > 32_768) throw new Error('Invalid activity preview');
        if (typeof text === 'string') return { type: 'text' as const, text };
        if (text.some(unit => !Number.isInteger(unit) || unit < 0 || unit > 0xffff)) throw new Error('Invalid activity preview');
        return { type: 'text' as const, text: String.fromCharCode(...text) };
      }) };
    });
    return { available: messages.length > 0, messages };
  }

  async captureMetadataSource(projectPath: string, sessionId: string, transcriptPath: string, sessionMode: 'chat' | 'code'): Promise<string> {
    if (!isSessionId(sessionId) || !isAbsolute(transcriptPath) || transcriptPath.includes('\0')) throw new Error('Invalid metadata source.');
    const result = await this.metadataRequest(projectPath, { action: 'capture', sessionId, transcriptPath, sessionMode });
    if (typeof result.receipt !== 'string' || !result.receipt || result.receipt.length > 128_000) throw new Error('Invalid metadata source receipt.');
    return result.receipt;
  }

  async mutateMetadataSource(projectPath: string, receipt: string, action: 'rename' | 'touch' | 'verify', title?: string): Promise<void> {
    const result = await this.metadataRequest(projectPath, { action, receipt, ...(title === undefined ? {} : { title }) });
    if (result.ok !== true) throw new Error('Invalid session metadata result.');
    if (action === 'rename' || action === 'touch') this.invalidate(projectPath);
  }

  /** Only the Bot service supplies these roots. No client command can choose a skill directory. */
  async botSkillCatalog(projectPath: string, folders: string[]): Promise<string> {
    if (!this.options.configHome) throw new Error('Missing Bot configuration home');
    return boundedOutput(await this.runOutput(realpathSync.native(projectPath), ['--bot-skills-json', ...folders]));
  }

  /** Only the main process creates the private staging directory for a selected plugin prompt. */
  async botSkillImports(request?: import('./bots/skillImports.js').ImportRequest): Promise<string> {
    if (typeof request === 'object') {
      return boundedOutput(await this.runOutput(realpathSync.native(request.directory), ['--bot-skill-export', ...request.keys]));
    }
    return boundedOutput(await this.runOutput(realpathSync.native(homedir()),
      ['--bot-skill-imports-json', ...(request ? ['--' + request] : [])]));
  }

  async projectSettings(projectPath: string, command: ProjectSettingsCommand, marketplaceSeedSignal?: AbortSignal) {
    const read = command.type === 'refresh_listings' || ('command' in command
      && /^(get_|preview_operation$|validate_document$)/.test(command.command.action));
    const mode = marketplaceSeedSignal ? '--default-marketplace-seed' : '--project-settings-command';
    const output = await this.runOutput(realpathSync.native(projectPath), [mode], JSON.stringify(command),
      read && !marketplaceSeedSignal ? 'default' : 'durable-write',
      this.options.timeoutMs ?? (read ? 15_000 : 300_000), settingsChildren, marketplaceSeedSignal);
    const events: unknown = JSON.parse(boundedOutput(output));
    if (!Array.isArray(events)) throw new Error('Invalid project settings response');
    return events.map(validateClientEvent);
  }

  private async metadataRequest(projectPath: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const args = ['--session-metadata-json', ...(this.options.configHome ? ['--session-config-home', this.options.configHome] : [])];
    const output = await this.runOutput(realpathSync.native(projectPath), args, `${JSON.stringify(input)}\n`,
      input.action === 'rename' || input.action === 'touch' ? 'metadata-write' : 'default');
    const result: unknown = JSON.parse(boundedOutput(output));
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Invalid session metadata response.');
    return result as Record<string, unknown>;
  }

  async providerSettings(patch?: Record<string, unknown>, expected?: Record<string, unknown>): Promise<HostProviderSettings> {
    const output = await this.runOutput(realpathSync.native(homedir()), ['--provider-settings-command'], JSON.stringify({ patch, expected }));
    const result: unknown = JSON.parse(boundedOutput(output));
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Invalid provider settings response.');
    const value = result as Partial<HostProviderSettings>;
    if (!value.raw || typeof value.raw !== 'object' || Array.isArray(value.raw) || !value.effective || typeof value.effective !== 'object' || Array.isArray(value.effective) || !Array.isArray(value.locked) || value.locked.some(key => !['providers', 'routing', 'providerRegion'].includes(key))) throw new Error('Invalid provider settings response.');
    return value as HostProviderSettings;
  }

  async providerUsage(query: ReportQuery): Promise<ProviderHistory> {
    const output = await this.runOutput(homedir(), ['--provider-usage'], JSON.stringify(query), 'default', 70_000, reportingChildren);
    return JSON.parse(boundedOutput(output));
  }

  async providerLimits(grant: { accessToken: string; organizationId?: string; fedramp: boolean }): Promise<ProviderLimitsReply> {
    const output = await this.runOutput(homedir(), ['--provider-limits'], JSON.stringify(grant), 'default', 20_000, reportingChildren);
    const reply: ProviderLimitsReply = JSON.parse(boundedOutput(output));
    if (!reply || typeof reply !== 'object' || ('status' in reply && reply.status !== 'unauthorized')) throw new Error('Invalid quota response.');
    return reply;
  }

  private engineUsageArgs(command: string): string[] {
    return this.options.isPackaged ? [command, '--packaged-credential-stdin-only'] : [command];
  }

  async engineUsageDirectory(): Promise<ProviderAccountSnapshot> {
    const output = await this.runOutput(homedir(), this.engineUsageArgs('--engine-usage-directory'), undefined, 'default', 20_000, reportingChildren);
    return JSON.parse(boundedOutput(output));
  }

  async engineAccountLimits(key: UsageAccountKey): Promise<AccountLimitsReply> {
    const input = { accountId: key.id, identityGeneration: key.generation, storeScope: key.scope };
    // An expiring token can rotate before the first query and again after an explicit rejection.
    const output = await this.runOutput(homedir(), this.engineUsageArgs('--engine-account-limits'), JSON.stringify(input), 'default', 60_000, reportingChildren);
    return JSON.parse(boundedOutput(output));
  }

  /** Headless host account management uses the same canonical Rust registry. */
  async providerAccountCommand(request: ProviderAccountCommand, credential?: string, credentialPresence?: string[]): Promise<ProviderAccountSnapshot> {
    const { action, expectedRevision, accountId, displayName, providerId, accountIds, enabled, authKind, executionBindingId, allowSubscriptionToMetered } = request;
    if (credential !== undefined && action !== 'test') throw new Error('Account metadata commands do not accept credentials.');
    if (credentialPresence !== undefined && action !== 'list') throw new Error('Credential presence is only available for account listing.');
    // Rust's tagged action enum rejects irrelevant fields; retain the exact
    // narrow command shape at this boundary.
    const command = action === 'list' ? { action, expectedRevision }
      : action === 'add' ? { action, expectedRevision, accountId, providerId, displayName, authKind, executionBindingId }
      : action === 'set_policy' ? { action, expectedRevision, providerId, allowSubscriptionToMetered }
      : action === 'update' ? { action, expectedRevision, accountId, displayName }
      : action === 'reorder' ? { action, expectedRevision, providerId, accountIds }
      : action === 'set_additional_openai_models' ? { action, expectedRevision, accountId, enabled }
      : action === 'enable' ? { action: 'set_enabled', expectedRevision, accountId, enabled }
      : { action, expectedRevision, accountId };
    const cwd = realpathSync.native(homedir());
    const input = JSON.stringify({ ...(credentialPresence ? { credential_presence: credentialPresence } : {}), ...(this.options.appVersion !== undefined ? { app_version: this.options.appVersion } : {}), request_json: JSON.stringify(command), metadata_only: true, backend: 'desktop-broker', credential_channel: this.options.providerAccountChannel ?? 'development', ...(credential ? { credential } : {}) });
    const plainList = action === 'list' && expectedRevision === 0 && credentialPresence === undefined;
    const output = await this.runOutput(cwd, ['--provider-account-command'], input, plainList ? 'provider-list' : 'default');
    const result = JSON.parse(boundedOutput(output));
    if (result.error) throw new Error('Provider account operation failed.');
    const snapshot = typeof result.snapshot_json === 'string' ? JSON.parse(result.snapshot_json) : result;
    if (!snapshot || typeof snapshot.storeScope !== 'string' || !Number.isSafeInteger(snapshot.configRevision)
      || !Array.isArray(snapshot.accounts) || !Array.isArray(snapshot.health)) throw new Error('Invalid provider account snapshot.');
    return snapshot as ProviderAccountSnapshot;
  }

  private readProviderList(key: string, read: () => Promise<string>): Promise<string> {
    if (this.queuedProviderList?.key === key) return this.queuedProviderList.output;
    if (this.queuedProviderList) return read(); // A different configuration has its own authority.
    // Audio, the renderer and runtime recovery all need the same metadata. Keep
    // one helper slot available for session work. Only requests received before
    // dispatch share bytes, so a later caller always observes a fresh native read.
    const output = this.providerListTail.then(() => {
      this.queuedProviderList = undefined;
      return read();
    });
    this.queuedProviderList = { key, output };
    this.providerListTail = output.then(() => undefined, () => undefined);
    return output;
  }

  /** Private authority commit: never exposed as an account-management command. */
  async publishProviderAccountCredentialVersion(version: ProviderAccountCredentialVersion): Promise<void> {
    if (!/^[a-f0-9-]{36}$/.test(version.accountId) || !Number.isSafeInteger(version.identityGeneration) || version.identityGeneration < 1
      || !Number.isSafeInteger(version.credentialRevision) || version.credentialRevision < 1) throw new Error('Invalid credential version.');
    const output = await this.runOutput(realpathSync.native(homedir()), ['--provider-account-command'], JSON.stringify({
      metadata_only: true, backend: 'desktop-broker', credential_channel: this.options.providerAccountChannel ?? 'development',
      request_json: '', publish_credential_version: { accountId: version.accountId, identityGeneration: version.identityGeneration, credentialRevision: version.credentialRevision },
    }));
    const result = JSON.parse(boundedOutput(output));
    if (!result || result.published !== true) throw new Error('Credential version could not be committed.');
  }

  /** Product directory discovery must work even if workspace settings are broken. */
  async productPaths(): Promise<ProductPaths> {
    if (!this.nativeProductPaths) {
      const operation = this.discoverProductPaths().catch(error => {
        if (this.nativeProductPaths === operation) this.nativeProductPaths = undefined;
        throw error;
      });
      this.nativeProductPaths = operation;
    }
    return { ...await this.nativeProductPaths };
  }

  private async discoverProductPaths(): Promise<ProductPaths> {
    const output = await this.runOutput(realpathSync.native(homedir()), ['--product-paths-json']);
    let value: unknown;
    try { value = JSON.parse(boundedOutput(output)); }
    catch { throw new Error('invalid product paths response'); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid product paths response');
    const input = value as Record<string, unknown>;
    if (input['version'] !== 2 || [input['brand_home'], input['workspace_root'], input['app_projects_root']].some(path =>
      typeof path !== 'string' || !isAbsolute(path) || path.includes('\0') || path.length > 32_768)
      || (input['global_config_path'] !== null && (typeof input['global_config_path'] !== 'string'
        || !isAbsolute(input['global_config_path']) || input['global_config_path'].includes('\0') || input['global_config_path'].length > 32_768))) {
      throw new Error('invalid product paths response');
    }
    return { brandHome: input['brand_home'] as string, workspaceRoot: input['workspace_root'] as string, appProjectsRoot: input['app_projects_root'] as string,
      ...(typeof input['global_config_path'] === 'string' ? { globalConfigPath: input['global_config_path'] } : {}) };
  }

  /** Read settings with the engine's merge rules before starting its process. */
  async workspaceSettings(projectPath: string): Promise<WorkspaceLaunchSettings> {
    const canonical = realpathSync.native(projectPath);
    const readOnce = () => this.runOutput(canonical, ['--cwd', canonical, '--workspace-environment-json'], undefined, 'selection');
    // A selected transcript usually leaves a reader idle in the target workspace.
    // Read current settings there, with the same process cwd as the one-shot CLI.
    const idle = [this.foregroundLane, this.overlappingCatalogLane].find(lane =>
      lane.queued === 0 && lane.worker?.available && lane.worker.cwd === canonical);
    const output = idle
      ? await this.runWorker({ cwd: canonical, workspaceEnvironment: true }, idle).catch(readOnce)
      : await readOnce();
    const input = JSON.parse(boundedOutput(output)) as { version?: unknown; environment?: unknown; config_home?: unknown; global_config_path?: unknown };
    if (input?.version !== 1 || !input.environment || typeof input.environment !== 'object' || Array.isArray(input.environment)) {
      throw new Error('invalid workspace environment response');
    }
    const entries = Object.entries(input.environment);
    if (entries.length > 4096 || entries.some(([key, value]) => !key || /[=\0]/.test(key)
      || typeof value !== 'string' || value.includes('\0'))) throw new Error('invalid workspace environment entry');
    if (typeof input.config_home !== 'string' || !isAbsolute(input.config_home) || input.config_home.includes('\0')
      || (input.global_config_path !== null && input.global_config_path !== undefined && (typeof input.global_config_path !== 'string'
        || !isAbsolute(input.global_config_path) || input.global_config_path.includes('\0')))) throw new Error('invalid workspace configuration owner');
    return { environment: Object.fromEntries(entries) as Record<string, string>, configHome: input.config_home,
      ...(typeof input.global_config_path === 'string' ? { globalConfigPath: input.global_config_path } : {}) };
  }

  async list(
    projectPath: string,
    scope: SessionCatalogScope = 'current',
    include: (session: ProjectSessionCatalogRow) => boolean = () => true,
    limitKey: (session: ProjectSessionCatalogRow) => string = (session) => session.mode,
  ): Promise<ProjectSessionCatalogResult> {
    const result = await this.load(projectPath, sessionCatalogScope(scope));
    const count = new Map<string, number>();
    return {
      // Exclude hidden/archived rows before applying a separate bound to each
      // space. A busy Code space must not hide older Chat history (or vice versa).
      sessions: result.sessions.filter((session) => {
        if (!include(session)) return false;
        if (scope !== 'current') return true;
        const key = limitKey(session), previous = count.get(key) ?? 0;
        count.set(key, previous + 1);
        return previous < MAX_SESSIONS;
      })
        .map((session) => ({ ...session })),
    };
  }

  /** Complete authenticated catalog for persistent space membership, before UI truncation. */
  async listComplete(projectPath: string, scope: SessionCatalogScope = 'current'): Promise<ProjectSessionCatalogResult> {
    const result = await this.load(projectPath, sessionCatalogScope(scope));
    return { sessions: result.sessions.map((session) => ({ ...session })) };
  }

  /**
   * Resolve one persisted session without applying the UI list limit.
   *
   * The catalog process already returns the complete persisted session set;
   * only `list()` is bounded for sidebar rendering. Keeping this lookup
   * separate prevents an old or pinned session from being mistaken for a
   * foreign session merely because it falls after the first 200 rows.
   */
  async find(projectPath: string, sessionId: string): Promise<ProjectSessionCatalogRow | undefined> {
    if (!isSessionId(sessionId)) throw new Error('invalid session id');
    sessionId = sessionId.toLowerCase();
    const canonical = realpathSync.native(projectPath);
    const cached = this.cache.get(`${canonical}\0current`);
    // Every session open waits on this lookup. Without a fresh catalog, ask
    // for this one row: the full catalog parses every transcript in the
    // Project, most of a second once one of them is tens of megabytes.
    const match = cached && cached.expiresAt > Date.now()
      ? cached.result.sessions.find((candidate) => candidate.uuid === sessionId) : undefined;
    if (match) return { ...match };
    const result = await this.loadSession(canonical, sessionId);
    const session = result.sessions.find((candidate) => candidate.uuid === sessionId);
    return session ? { ...session } : undefined;
  }

  /** A picker selection must retain its displayed scope and exact file. */
  async select(projectPath: string, sessionId: string, selection: SessionOpenSelection): Promise<ProjectSessionCatalogRow | undefined> {
    const query = this.selectionQuery(projectPath, sessionId, selection);
    const result = await this.loadSession(query.cwd, query.sessionId, query.scope, query.transcriptPath);
    return this.selectedRow(result, query);
  }

  /** Resolve the exact owner once, and read its visible tail independently of startup. */
  selectForOpen(projectPath: string, sessionId: string, selection: SessionOpenSelection): Promise<{
    session?: ProjectSessionCatalogRow;
    preview?: Promise<TranscriptHistoryPage | undefined>;
  }> {
    if (!selection.transcriptPath || this.options.catalogWorker === false) {
      return this.select(projectPath, sessionId, selection).then(session => ({ session }));
    }
    const query = this.selectionQuery(projectPath, sessionId, selection);
    const key = JSON.stringify(query);
    const existing = this.pendingOpen.get(key);
    if (existing) return existing;
    const generation = this.generation;
    const operation = this.loadSession(query.cwd, query.sessionId, query.scope, query.transcriptPath).then(result => {
      const session = this.selectedRow(result, query);
      if (!session || session.empty_session || generation !== this.generation) return { session };
      // Let startup claim the now-idle settings reader before a preview
      // worker can reclaim its process slot.
      const preview = nextTurn().then(() => generation === this.generation
        ? this.readLatestHistory(query.cwd, session.uuid, session.path, session.mode) : undefined);
      return { session, preview };
    });
    this.pendingOpen.set(key, operation);
    const cleanup = () => { if (this.pendingOpen.get(key) === operation) this.pendingOpen.delete(key); };
    void operation.then(result => result.preview).then(cleanup, cleanup);
    return operation;
  }

  /** The display tail of a source the caller has already selected and validated. */
  async readLatestHistory(projectPath: string, sessionId: string, transcriptPath: string,
    mode: 'chat' | 'code'): Promise<TranscriptHistoryPage | undefined> {
    if (this.options.catalogWorker === false) return undefined;
    const generation = this.generation;
    try {
      this.validateSelection(sessionId, transcriptPath);
      const cwd = await this.historyRoot(projectPath);
      if (generation !== this.generation || this.disposed) return undefined;
      const output = await this.runWorker({ cwd, sessionId, transcriptPath, historyLatest: true }, this.historyLane);
      if (generation !== this.generation) return undefined;
      const page = JSON.parse(output) as Partial<TranscriptHistoryPage>;
      const event = validateClientEvent({ type: 'session_resumed', mode, session_id: sessionId, messages: page.messages });
      if (event.type !== 'session_resumed' || !event.messages.length || !event.messages.every(message =>
        message && typeof message.role === 'string' && Array.isArray(message.blocks)
          && message.blocks.every(block => block && typeof block.type === 'string'))) return undefined;
      return { messages: event.messages, before: page.before == null ? null : historyCursor(page.before) };
    } catch {
      return undefined;
    }
  }

  private validateSelection(sessionId: string, path?: string) {
    if (!isSessionId(sessionId)) throw new Error('invalid session id');
    const id = sessionId.toLowerCase();
    if (path !== undefined && (!isAbsolute(path) || path.includes('\0') || basename(path).toLowerCase() !== `${id}.jsonl`)) {
      throw new Error('invalid selected transcript path');
    }
    return id;
  }

  private historyRoot(projectPath: string) {
    return sharePending(this.resolvingHistoryRoots, projectPath, () => realpath(projectPath));
  }

  private selectionQuery(projectPath: string, sessionId: string, selection: SessionOpenSelection): CatalogWorkerQuery & { sessionId: string } {
    sessionId = this.validateSelection(sessionId, selection.transcriptPath);
    return { cwd: realpathSync.native(projectPath), sessionId, scope: sessionCatalogScope(selection.scope), transcriptPath: selection.transcriptPath };
  }

  private selectedRow(result: ProjectSessionCatalogResult, query: { sessionId: string; transcriptPath?: string }): ProjectSessionCatalogRow | undefined {
    const row = result.sessions.find((candidate) => candidate.uuid === query.sessionId);
    if (row && query.transcriptPath !== undefined && row.path !== query.transcriptPath) {
      throw new Error('This session selection has changed. Refresh the session list and try again.');
    }
    return row ? { ...row } : undefined;
  }

  async readHistory(projectPath: string, sessionId: string, transcriptPath: string, before: TranscriptHistoryCursor, limit?: number, speculative?: AbortSignal): Promise<TranscriptHistoryPage> {
    if (!isSessionId(sessionId) || !isAbsolute(transcriptPath) || transcriptPath.includes('\0')
      || basename(transcriptPath).toLowerCase() !== `${sessionId.toLowerCase()}.jsonl`) throw new Error('Invalid history source.');
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)) throw new Error('Invalid history limit');
    speculative?.throwIfAborted();
    const generation = this.generation;
    const historyBefore = historyCursor(before);
    const query = { sessionId: sessionId.toLowerCase(), transcriptPath, historyBefore,
      ...(limit === undefined ? {} : { historyLimit: limit }) };
    const key = JSON.stringify([generation, projectPath, query]);
    return this.pendingHistory.fetch(key, async signal => {
      const cwd = await this.historyRoot(projectPath);
      signal.throwIfAborted();
      if (generation !== this.generation || this.disposed) throw new Error('History source changed while resolving workspace');
      return this.loadHistory({ cwd, ...query }, speculative ? this.speculativeLane : this.historyLane, signal);
    }, speculative);
  }

  async readRuntimeImage(runtime: SessionImageRuntime, reference: string, size: SessionImageSize, signal?: AbortSignal): Promise<SessionImagePayload> {
    signal?.throwIfAborted();
    let state = this.imageSources.get(runtime);
    if (!state) {
      state = runtime.getWorkspaceState().finally(() => this.imageSources.delete(runtime));
      this.imageSources.set(runtime, state);
    }
    // Other thumbnails may still need the workspace lookup after this caller scrolls away.
    const workspace = await (signal ? new Promise<Awaited<typeof state>>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) {
        signal.removeEventListener('abort', abort);
        abort();
      }
      void state.then(resolve, reject).then(() => signal.removeEventListener('abort', abort));
    }) : state);
    if (!workspace?.transcript_path) throw new Error('History image source is unavailable');
    return this.readImage(runtime.projectPath, runtime.sessionId, workspace.transcript_path, reference, size, signal);
  }

  async readImage(projectPath: string, sessionId: string, transcriptPath: string, reference: string, size: SessionImageSize, signal?: AbortSignal): Promise<SessionImagePayload> {
    if (!isSessionId(sessionId) || !isAbsolute(transcriptPath) || transcriptPath.includes('\0')
      || basename(transcriptPath).toLowerCase() !== `${sessionId.toLowerCase()}.jsonl`
      || !isHistoryImageReference(reference) || (size !== 'thumbnail' && size !== 'original')) {
      throw new Error('Invalid history image request');
    }
    signal?.throwIfAborted();
    const generation = this.generation;
    const [source, cwd] = await Promise.all([
      sharePending(this.imageStats, transcriptPath, () => lstat(transcriptPath)), this.historyRoot(projectPath),
    ]);
    signal?.throwIfAborted();
    if (generation !== this.generation || this.disposed) throw new Error('History image source changed');
    if (!source.isFile() || source.nlink !== 1) throw new Error('History image source is unavailable');
    const query = { cwd, sessionId: sessionId.toLowerCase(), transcriptPath,
      historyImage: { reference, size } };
    // Located references name a physical row. A pure append cannot change it;
    // UUID-only references still follow the newest matching row.
    const [, , , , offset] = reference.split(':');
    const previous = offset === undefined ? undefined : this.imageRevisions.get(transcriptPath);
    const sameRevision = previous?.dev === source.dev && previous.ino === source.ino
      && (source.size > previous.size || (source.size === previous.size
        && source.mtimeMs === previous.mtimeMs && source.ctimeMs === previous.ctimeMs));
    const revision = sameRevision ? previous.revision : ++this.nextImageRevision;
    if (offset !== undefined) this.imageRevisions.set(transcriptPath, {
      dev: source.dev, ino: source.ino, size: source.size, mtimeMs: source.mtimeMs, ctimeMs: source.ctimeMs, revision,
    });
    const key = JSON.stringify([query, offset === undefined
      ? [source.dev, source.ino, source.mtimeMs, source.ctimeMs, source.size] : revision]);
    const batchKey = offset === undefined ? undefined : JSON.stringify([
      generation, cwd, query.sessionId, transcriptPath, revision, reference.split(':')[1], offset, reference.split(':')[5],
    ]);
    return this.images.fetch(key, loadSignal => {
      const abort = size === 'thumbnail' ? loadSignal : undefined;
      if (!batchKey) return this.singleImage(query, abort);
      return new Promise<SessionImagePayload>((resolve, reject) => {
        let batch = this.imageBatches.get(batchKey);
        if (!batch) {
          batch = [];
          this.imageBatches.set(batchKey, batch);
          const entries = batch;
          queueMicrotask(() => {
            if (this.imageBatches.get(batchKey) === entries) this.imageBatches.delete(batchKey);
            void this.flushImages(entries, generation);
          });
        }
        batch.push({ query, abort, resolve, reject });
        if (batch.length === 8) this.imageBatches.delete(batchKey);
      });
    }, signal);
  }

  private async singleImage(query: ImageQuery, signal?: AbortSignal) {
    return checkedImage(JSON.parse(await this.runWorker(query, this.imageLane, signal)));
  }

  private async flushImages(entries: ImageEntry[], generation: number) {
    const live = entries.filter(entry => {
      if (entry.abort?.aborted) { entry.reject(entry.abort.reason); return false; }
      return true;
    });
    if (live.length > 1 && generation === this.generation && !this.disposed) {
      const first = live[0]!.query;
      const historyImage = { ...first.historyImage, additional: live.slice(1).map(e => e.query.historyImage) };
      const controller = new AbortController();
      const cancel = () => { if (live.every(e => e.abort?.aborted)) controller.abort(); };
      for (const entry of live) entry.abort?.addEventListener('abort', cancel);
      try {
        const result = JSON.parse(await this.runWorker({ ...first, historyImage }, this.imageLane, controller.signal));
        if (Array.isArray(result) && result.length === live.length) {
          const images = result.map(checkedImage);
          live.forEach((entry, i) => entry.resolve(images[i]!));
          return;
        }
      } catch {
        // Old workers reject batches. Isolate malformed siblings and output overflow too.
      } finally {
        for (const entry of live) entry.abort?.removeEventListener('abort', cancel);
      }
    }
    for (const entry of live) {
      if (generation !== this.generation || this.disposed) entry.reject(new Error('History image source changed'));
      else this.singleImage(entry.query, entry.abort).then(entry.resolve, entry.reject);
    }
  }

  private async loadHistory(query: CatalogWorkerQuery & { sessionId: string; historyBefore: TranscriptHistoryCursor },
    lane: CatalogWorkerLane, signal: AbortSignal): Promise<TranscriptHistoryPage> {
    const output = await this.runWorker(query, lane, signal);
    const page = JSON.parse(output) as TranscriptHistoryPage;
    if (!page || typeof page !== 'object' || Array.isArray(page)
      || Object.keys(page).some(key => !['messages', 'before'].includes(key)) || !Array.isArray(page.messages)) throw new Error('Invalid history page');
    const sessionId = query.sessionId, before = query.historyBefore;
    const event = validateClientEvent({ type: 'session_resumed', mode: 'code', session_id: sessionId, messages: page.messages });
    if (event.type !== 'session_resumed') throw new Error('Invalid history page');
    const next = page.before == null ? null : historyCursor(page.before);
    // Compaction can persist the same UUID at multiple physical positions.
    // A bound cursor advances by byte offset in the same file, not by UUID.
    if (next && (next.offset == null || (before.offset != null
      && (next.offset >= before.offset || next.identity !== before.identity)))) throw new Error('History cursor did not advance');
    return { messages: event.messages, before: next };
  }

  /** Invalidate after a durable transcript/metadata mutation. */
  invalidate(projectPath?: string, options?: { preserveImages: true }): void {
    this.generation++;
    // An alias may refer to the mutated transcript, so all discovery scopes
    // expire together. Pending readers may finish, but cannot repopulate them.
    this.cache.clear();
    this.pending.clear();
    this.pendingSessions.clear();
    this.pendingOpen.clear();
    this.resolvingHistoryRoots.clear();
    this.imageStats.clear();
    // Retire after the current captured response; a mutation must never reuse
    // projections from before its durable revision/generation boundary.
    if (!options?.preserveImages) {
      this.images.clear();
      this.imageRevisions.clear();
    }
    const lanes = [this.foregroundLane, this.overlappingCatalogLane, this.historyLane, this.speculativeLane];
    if (!options?.preserveImages) lanes.push(this.imageLane);
    for (const lane of lanes) {
      lane.worker?.retire();
      lane.worker = undefined;
      lane.key = undefined;
    }
    void projectPath;
    for (const callback of this.invalidated) callback();
  }

  get hasActiveMetadata(): boolean { return this.metadataWrites > 0; }

  waitForMetadataIdle(): Promise<boolean> {
    return this.hasActiveMetadata ? observeMetadataDrain(this.metadataDrainWaiters) : Promise.resolve(true);
  }

  closeMetadataAdmission(): void { this.metadataAdmissionClosed = true; }

  private finishMetadataWrite(): void {
    if (--this.metadataWrites > 0) return;
    for (const resolve of this.metadataDrainWaiters) resolve();
    this.metadataDrainWaiters.clear();
  }

  dispose(): Promise<void> {
    if (this.shutdown) return this.shutdown;
    this.disposed = true;
    // A timed-out request can still have a detached writer committing data.
    // Close admission now and keep the host alive until these processes close.
    this.shutdown = Promise.all(this.durableWrites).then(() => undefined);
    this.invalidate();
    return this.shutdown;
  }

  private load(projectPath: string, scope: SessionCatalogScope): Promise<ProjectSessionCatalogResult> {
    const canonical = realpathSync.native(projectPath);
    const key = `${canonical}\0${scope}`;
    const generation = this.generation;
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.result);
    if (cached) this.cache.delete(key);
    const existing = this.pending.get(key);
    if (existing) return existing;
    const operation = this.run(canonical, undefined, scope)
      .then((result) => {
        if (this.generation === generation) this.cache.set(key, {
          result,
          expiresAt: Date.now() + (this.options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS),
        });
        return result;
      })
      .finally(() => {
        if (this.pending.get(key) === operation) this.pending.delete(key);
      });
    this.pending.set(key, operation);
    return operation;
  }

  private loadSession(canonical: string, sessionId: string, scope?: SessionCatalogScope, transcriptPath?: string): Promise<ProjectSessionCatalogResult> {
    const key = JSON.stringify([canonical, sessionId, scope, transcriptPath]);
    const existing = this.pendingSessions.get(key);
    if (existing) return existing;
    const operation = this.run(canonical, sessionId, scope, transcriptPath).finally(() => {
      if (this.pendingSessions.get(key) === operation) this.pendingSessions.delete(key);
    });
    this.pendingSessions.set(key, operation);
    return operation;
  }

  private run(canonical: string, sessionId?: string, scope?: SessionCatalogScope, transcriptPath?: string): Promise<ProjectSessionCatalogResult> {
    if (this.disposed) return Promise.reject(new Error('session catalog is disposed'));
    if (this.options.catalogWorker !== false) {
      return this.runCatalogWorker({ cwd: canonical, sessionId, scope, transcriptPath }).then(parseCatalog);
    }
    const args = buildBridgeArguments({
      workspace: canonical,
      bridgeDir: '',
      listSessionsJson: true,
      sessionScope: scope,
      ...(sessionId ? { sessionId } : {}),
      ...(transcriptPath ? { sessionTranscriptPath: transcriptPath } : {}),
      trusted: false,
    });
    return this.runOutput(canonical, args).then((output) => parseCatalog(output));
  }

  private runCatalogWorker(query: CatalogWorkerQuery): Promise<string> {
    // Reuse sequential reads. If directory discovery overlaps a selection,
    // give each its own FIFO under the shared child limit.
    const kind = query.sessionId ? 'session' : 'directory';
    if (this.foregroundLane.queued === 0 && this.overlappingCatalogLane.queued === 0) {
      const other = this.overlappingCatalogLane.worker;
      if (other?.available && other.cwd === query.cwd && this.foregroundLane.worker?.cwd !== query.cwd) {
        this.foregroundKind = kind === 'session' ? 'directory' : 'session';
      } else {
        this.foregroundKind = kind;
      }
    }
    return this.runWorker(query, this.foregroundKind === kind ? this.foregroundLane : this.overlappingCatalogLane);
  }

  private runWorker(query: CatalogWorkerQuery, lane: CatalogWorkerLane, signal?: AbortSignal): Promise<string> {
    if (this.disposed) return Promise.reject(new Error('session catalog is disposed'));
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.catalogQueued >= MAX_QUEUED_CATALOG_OPERATIONS) return Promise.reject(new Error('session catalog is busy; try again shortly'));
    this.catalogQueued++;
    lane.queued++;
    let removeQueuedAbort: (() => void) | undefined;
    const queuedAbort = signal && new Promise<never>((_resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      removeQueuedAbort = () => signal.removeEventListener('abort', abort);
    });
    const operation = lane.tail.then(async () => {
      removeQueuedAbort?.();
      signal?.throwIfAborted();
      if (this.disposed) throw new Error('session catalog is disposed');
      const candidate = this.getWorker(query.cwd, lane, query, signal);
      // Start a reused worker in this turn, before another lane can reclaim
      // its idle process slot while the request is waiting in a microtask.
      const worker = candidate instanceof CatalogWorker ? candidate : await candidate;
      const abort = () => worker.cancel(query.historyBefore ? new Error('history request aborted') : undefined);
      try {
        signal?.throwIfAborted();
        signal?.addEventListener('abort', abort, { once: true });
        return await worker.request(query);
      } catch (error) {
        worker.retire();
        if (lane.worker === worker) lane.worker = undefined;
        throw error;
      } finally {
        signal?.removeEventListener('abort', abort);
      }
    });
    lane.tail = operation.then(() => undefined, () => undefined);
    return (queuedAbort ? Promise.race([operation, queuedAbort]) : operation).finally(() => {
      removeQueuedAbort?.();
      this.catalogQueued--;
      lane.queued--;
    });
  }

  private getWorker(canonical: string, lane: CatalogWorkerLane, query: CatalogWorkerQuery, signal?: AbortSignal): CatalogWorker | Promise<CatalogWorker> {
    if (this.disposed) return Promise.reject(new Error('session catalog is disposed'));
    const bin = resolveServerBin({ serverBin: this.options.serverBin, isPackaged: this.options.isPackaged,
      resourcesPath: this.options.resourcesPath } as Omit<BridgeManagerOptions, 'launchConfig'>);
    // Older workers reject extra v2 request fields but ignore this capability.
    const env = { ...this.childEnvironment(), LINGXI_CATALOG_STRING_PREVIEWS: '1', LINGXI_DESKTOP_LAZY_DIFFS: '1' };
    const key = JSON.stringify([bin, Object.entries(env).sort(([left], [right]) => left.localeCompare(right))]);
    if (lane.worker?.available && lane.key === key) return lane.worker;
    if (lane.pending) return lane.pending;
    lane.worker?.retire();
    lane.worker = undefined;
    let generation = this.generation;
    const operation: Promise<CatalogWorker> = catalogChildren.start((release) => {
      if (this.disposed) { release(); throw new Error('session catalog is disposed'); }
      generation = this.generation;
      const child = (this.options.spawnProcess ?? spawn)(bin, ['--session-catalog-worker-json'], {
        cwd: canonical, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      });
      return new CatalogWorker(child, canonical, release, this.options.timeoutMs ?? 15_000, this.options.workerIdleMs ?? DEFAULT_WORKER_IDLE_MS);
    }, this.options.timeoutMs, (query.sessionId && !query.historyLatest && !query.historyBefore && !query.historyImage && query.activityAfter === undefined && query.activityPreview === undefined) || query.workspaceEnvironment
      ? 'selection' : 'default', signal).then((worker) => {
      if (generation !== this.generation) {
        worker.retire();
        if (lane.pending === operation) lane.pending = undefined;
        return this.getWorker(canonical, lane, query, signal);
      }
      lane.worker = worker;
      lane.key = key;
      return worker;
    }).finally(() => { if (lane.pending === operation) lane.pending = undefined; });
    lane.pending = operation;
    return operation;
  }

  private childEnvironment(): NodeJS.ProcessEnv {
    return { ...buildBridgeEnvironment(process.env), ...(this.options.configHome ? { LINGXI_CONFIG_DIR: this.options.configHome } : {}) };
  }

  private runOutput(
    canonical: string,
    args: string[],
    input?: string,
    kind: 'default' | 'durable-write' | 'metadata-write' | 'provider-list' | 'selection' = 'default',
    timeoutMs = this.options.timeoutMs ?? 15_000,
    admission = catalogChildren,
    marketplaceSeedSignal?: AbortSignal,
  ): Promise<string> {
    if (this.disposed) return Promise.reject(new Error('session catalog is disposed'));
    if (marketplaceSeedSignal?.aborted) return Promise.reject(marketplaceSeedSignal.reason);
    const bin = resolveServerBin({
      serverBin: this.options.serverBin,
      isPackaged: this.options.isPackaged,
      resourcesPath: this.options.resourcesPath,
    } as Omit<BridgeManagerOptions, 'launchConfig'>);
    const env = this.childEnvironment();
    const killOnTimeout = kind !== 'durable-write' && kind !== 'metadata-write';
    let metadataChildStarted = false;
    const launch = () => admission.start((release) => new Promise<string>((resolve, reject) => {
      if (this.disposed) { release(); reject(new Error('session catalog is disposed')); return; }
      if (marketplaceSeedSignal?.aborted) { release(); reject(marketplaceSeedSignal.reason); return; }
      let child: ReturnType<typeof spawn>;
      try {
        child = (this.options.spawnProcess ?? spawn)(bin, args, {
          cwd: canonical,
          env,
          stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
          windowsHide: true,
          detached: !killOnTimeout,
        });
      } catch (error) { release(); reject(error); return; }
      if (!killOnTimeout) {
        const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
        this.durableWrites.add(closed);
        void closed.then(() => this.durableWrites.delete(closed));
        if (kind === 'metadata-write') {
          metadataChildStarted = true;
          void closed.then(() => this.finishMetadataWrite());
        }
      }
      const termination = new CatalogChildTermination(child, release, admission);
      const cancelMarketplaceSeed = () => child.stdin?.end();
      const abandon = () => {
        if (marketplaceSeedSignal) cancelMarketplaceSeed();
        else if (killOnTimeout) termination.stop();
        else child.unref();
      };
      if (input !== undefined) {
        child.stdin?.on('error', () => { /* Process close carries the bounded failure. */ });
        if (marketplaceSeedSignal) {
          child.stdin?.write(`${input}\n`);
          marketplaceSeedSignal.addEventListener('abort', cancelMarketplaceSeed, { once: true });
        } else child.stdin?.end(input);
      }
      const stdout: Buffer[] = [];
      let stdoutBytes = 0;
      const stderr: Buffer[] = [];
      let stderrBytes = 0;
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        abandon();
        reject(new Error(killOnTimeout ? 'session catalog timed out' : 'The metadata result is unconfirmed; its writer is still completing.'));
      }, timeoutMs);
      timeout.unref();
      child.stdout!.on('data', (chunk: Buffer | string) => {
        if (settled) return;
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        stdoutBytes += bytes.length;
        if (stdoutBytes > MAX_OUTPUT_BYTES) {
          settled = true;
          clearTimeout(timeout);
          abandon();
          reject(new Error(killOnTimeout ? 'session catalog output is too large' : 'The metadata result is unconfirmed after oversized output.'));
          return;
        }
        stdout.push(bytes);
      });
      child.stderr!.on('data', (chunk: Buffer | string) => {
        if (settled) return;
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        // Keep the same diagnostic tail as before, bounded in raw bytes.
        const fragment = Buffer.from(bytes.subarray(Math.max(0, bytes.length - 16 * 1024)));
        stderr.push(fragment);
        stderrBytes += fragment.length;
        while (stderrBytes > 16 * 1024) {
          const first = stderr[0];
          const removed = Math.min(first.length, stderrBytes - 16 * 1024);
          if (removed === first.length) stderr.shift();
          else stderr[0] = first.subarray(removed);
          stderrBytes -= removed;
        }
      });
      child.on('error', (error) => {
        termination.error();
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (marketplaceSeedSignal || killOnTimeout) abandon();
        reject(new Error(`session catalog failed to start: ${error.message}`));
      });
      child.once('close', (code, signal) => {
        marketplaceSeedSignal?.removeEventListener('abort', cancelMarketplaceSeed);
        release();
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (code !== 0) {
          const diagnosticBytes = Buffer.concat(stderr, stderrBytes);
          let firstCodepoint = 0;
          // A bounded tail can begin inside a codepoint; omit only those
          // continuation bytes rather than manufacturing replacement text.
          while (firstCodepoint < Math.min(3, diagnosticBytes.length)
            && (diagnosticBytes[firstCodepoint] & 0xc0) === 0x80) firstCodepoint++;
          const diagnostic = diagnosticBytes.toString('utf8', firstCodepoint).trim();
          reject(new Error(`session catalog failed (code=${code ?? 'null'}, signal=${signal ?? 'null'}): ${diagnostic || 'unknown error'}`));
          return;
        }
        try {
          resolve(Buffer.concat(stdout, stdoutBytes).toString('utf8'));
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    }), this.options.timeoutMs, kind === 'selection' ? 'selection' : 'default');
    if (kind === 'metadata-write') {
      if (this.metadataAdmissionClosed) return Promise.reject(new Error('Session metadata is closing.'));
      // Include queue admission. Once spawned, only close can release this
      // writer, even if the request has already timed out and detached.
      this.metadataWrites++;
      return launch().finally(() => {
        if (!metadataChildStarted) this.finishMetadataWrite();
      });
    }
    return kind === 'provider-list' ? this.readProviderList(JSON.stringify([bin, canonical, env, input]), launch) : launch();
  }
}
