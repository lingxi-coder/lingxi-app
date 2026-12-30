/**
 * The Remote Control side of the session hub: the `RemoteSessionGateway` that
 * `connection.ts` hands every request of an approved viewer to.
 *
 * It keeps three things straight:
 *
 * - which sessions a viewer may see (only those with Remote Control on, see
 *   `policy.ts`) and what state each is in;
 * - who is attached to which session, with one attachment per viewer and
 *   session (`sessionAttachment.ts`), and the one lease per session that keeps
 *   its runtime open while anyone is attached and for two minutes after;
 * - what each viewer's requests are allowed to do (`remoteCommands.ts`).
 *
 * A viewer that declared the `bots` feature also sees the Bots whose Remote
 * Control switch is on and their chats (`remoteBots.ts`); to any other viewer
 * those chats do not exist, and neither do the methods that reach them.
 *
 * Errors are `RemoteRpcError`s: `invalid_params` for a request that is
 * malformed or that the session refused, `unknown_session` and
 * `not_remote_enabled` for a session the viewer may not use, `not_pending`
 * and `forbidden` from the commands, `capacity` when too many sessions are
 * already open for viewers.
 */

import { basename } from 'node:path';

import {
  RemoteRpcError,
  validateFileOffer,
  type FileSink,
  type FileOffer,
  type Clock,
  type RemotePendingAction,
  type RemoteBotSummary,
  type RemoteSessionSummary,
  type SessionAttachParams,
  type SessionPreviewParams,
} from '@lingxi/bridge-client/remote';
import type {
  MediaConnectionRequestDto,
  MediaConnectionResponseDto,
  MediaControlRequestDto,
  MediaControlResponseDto,
} from '@lingxi/bridge-client';

import type { RemoteObservation, SessionRef } from '../bridgeTypes.js';
import { isSessionId } from '../sessionIdentity.js';
import { RemoteCapacityError } from '../sessionRuntimeManager.js';
import { describeError, type RemoteDiagnostics } from './diagnostics.js';
import type { RemoteSessionGateway, RemoteViewer, RemoteViewerChannel } from './gateway.js';
import type { RemotePolicy } from './policy.js';
import type { PushPresence } from './pushRequests.js';
import { RemoteBots, type RemoteBotDirectory, type RemoteBotFolderSource } from './remoteBots.js';
import type { RemoteCommands } from './remoteCommands.js';
import type { RemoteRuntime, RemoteRuntimes, RuntimeLease } from './remoteRuntime.js';
import { SessionAttachment } from './sessionAttachment.js';
import type { PromptFileReference, RemoteFileStore } from './fileStore.js';
import { parseImageRef } from './snapshot.js';
import { RemoteMediaRoutes } from './mediaRoutes.js';

/** A session stays open this long after its last viewer detached. */
export const LEASE_GRACE_MS = 2 * 60_000;
/** Changes to the session list are sent at most this often. */
export const LIST_DEBOUNCE_MS = 100;
/** Session titles are looked up again after this long. */
const TITLE_TTL_MS = 60_000;
const MAX_ATTACHMENTS_PER_VIEWER = 8;
const UNTITLED = 'Untitled session';

export interface SessionGatewayDeps {
  liveVoice?: Pick<import('../audio/accountCalls.js').AccountCalls, 'receive' | 'close'>;
  desktop?: { receive(viewer: RemoteViewer, params: unknown, channel: RemoteViewerChannel): unknown; close(viewer: RemoteViewer): void };
  runtimes: RemoteRuntimes;
  policy: Pick<RemotePolicy, 'enabledSessions' | 'find' | 'wasEnabled' | 'onChange' | 'botChat' | 'botReachable'>;
  /** The Bots, asked each time: they are made after the gateway, and only where Bots can run. */
  bots?: () => RemoteBotDirectory | null | undefined;
  /** The desktop's projects and the Bots' requests for folders, asked each time. */
  botFolders?: () => RemoteBotFolderSource | null | undefined;
  commands: RemoteCommands;
  files?: RemoteFileStore;
  /** A single persisted catalog row supplies both fields. */
  sessionInfo(ref: SessionRef): Promise<{ title?: string; activity_json?: string | null } | undefined>;
  activityPage?(ref: SessionRef, after: number): Promise<import('../../shared/inbox.js').AssistantActivityPage>;
  activityPreview?(ref: SessionRef, through: number): Promise<import('../../shared/inbox.js').AssistantActivityPreview>;
  previewOf?(ref: SessionRef): Promise<SessionPreviewParams | undefined>;
  /** The model a session that is not open will use. */
  modelOf?(ref: SessionRef): string | undefined;
  clock: Clock;
  diagnostics: RemoteDiagnostics;
}

interface SessionLease {
  refs: number;
  opening?: Promise<RuntimeLease>;
  lease?: RuntimeLease;
  timer?: unknown;
}

interface Attached {
  attachment: SessionAttachment;
  lease: SessionLease;
  runtime: RemoteRuntime;
  mediaRouteId?: string;
  stopMediaListeners: Array<() => void>;
}

interface ViewerState {
  viewer: RemoteViewer;
  channel: RemoteViewerChannel;
  attached: Map<string, Attached>;
  /** A pending attach reserves capacity and is invalidated by detach/replacement. */
  attaching: Map<string, symbol>;
  watching: boolean;
  lastList?: string;
  /** `bots.watch` was called. */
  watchingBots: boolean;
  lastBots?: string;
  closed: boolean;
  files: Map<string, { offer: FileOffer; sink: FileSink }>;
  downloads: Map<string, { session: string; controller: AbortController; done: Promise<unknown> }>;
  mediaRouteId?: string;
  mediaCleanup: Map<string, Promise<void>>;
}

type Json = Record<string, unknown>;

function unknownMethod(method: string): RemoteRpcError {
  return new RemoteRpcError('invalid_params', `unknown method ${method.slice(0, 64)}`);
}

export class SessionGateway implements RemoteSessionGateway, PushPresence {
  private readonly mediaRoutes = new RemoteMediaRoutes();
  private readonly viewers = new Map<string, ViewerState>();
  private readonly leases = new Map<string, SessionLease>();
  private readonly titles = new Map<string, { ref: SessionRef; title: string; at: number }>();
  private readonly watchers = new Set<() => void>();
  private readonly viewerListeners = new Set<() => void>();
  private readonly fileOperations = new Map<string, Promise<unknown>>();
  /** The runtimes that are open now, for the Bots' status. */
  private readonly open = new Map<string, RemoteRuntime>();
  private readonly bots: RemoteBots;
  private listTimer: unknown;
  private botsTimer: unknown;
  private publishingBots = false;
  private botsDirty = false;
  private disposed = false;

  constructor(private readonly deps: SessionGatewayDeps) {
    this.bots = new RemoteBots({
      directory: () => deps.bots?.(),
      folders: () => deps.botFolders?.(),
      runtimes: () => this.open.values(),
      summary: (ref, title) => this.summary(ref, title || UNTITLED),
      clock: deps.clock,
      diagnostics: deps.diagnostics,
    });
    this.watchers.add(deps.policy.onChange(() => this.policyChanged()));
    this.watchers.add(deps.runtimes.onRuntimeCreated((runtime) => this.watchRuntime(runtime)));
  }

  // ───────────────────────────────────────────────────────────────────────────
  // RemoteSessionGateway
  // ───────────────────────────────────────────────────────────────────────────

  async handle(viewer: RemoteViewer, method: string, rawParams: unknown, channel: RemoteViewerChannel, signal?: AbortSignal): Promise<unknown> {
    if (this.disposed) throw new RemoteRpcError('internal', 'remote sessions are not available');
    if (viewer.desktopOnly) {
      if (method !== 'bot.desktop' || !this.deps.desktop) throw new RemoteRpcError('forbidden', 'Desktop assistance only');
      return this.deps.desktop.receive(viewer, rawParams, channel);
    }
    const state = this.stateOf(viewer, channel);
    const params = rawParams === undefined ? {} : rawParams;
    switch (method) {
      case 'bot.voice': {
        const relay = this.deps.liveVoice;
        if (!relay || !viewer.directAudio || !viewer.account_uid || !viewer.bot_aware || !params ||
            typeof params !== 'object' || Object.keys(params).length !== 2) throw new RemoteRpcError('forbidden', 'Bot voice unavailable');
        const session = this.sessionIdOf(params);
        const command = (params as Json).command;
        const identity = {uid:viewer.account_uid,device:viewer.device_id,connection:viewer.conn_id,
          label:viewer.device_name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,'').slice(0,80),session};
        // Device teardown can finish after session.detach. Only the original
        // connection and ticket may acknowledge closure. No new route or input.
        if ((command as Json | null)?.action === 'end') {
          try { return await relay.receive({...identity,current:()=>false,publish:()=>{}},command); }
          catch { throw new RemoteRpcError('forbidden','Bot voice unavailable'); }
        }
        const runtime = this.attachedRuntime(state, params);
        const attachment = state.attached.get(session);
        const current = () => !this.disposed && !state.closed && this.viewers.get(viewer.conn_id) === state &&
          state.attached.get(session) === attachment && !!attachment?.attachment.foreground && !attachment.attachment.isClosed &&
          !!this.deps.policy.botChat(session)?.reachable && this.actionRuntime(state, params) === runtime;
        try {
          return await relay.receive({...identity,current,publish:packet=>channel.notify('bot.voice.event',packet)},command);
        } catch { throw new RemoteRpcError('forbidden','Bot voice unavailable'); }
      }
      case 'decision.settings':
        return this.deps.commands.decisionSettings(viewer, params, () => {
          if (this.disposed || state.closed) throw new RemoteRpcError('not_approved', 'The Desktop connection was closed.');
        });
      case 'provider.accounts':
        return this.deps.commands.providerAccounts(viewer, params);
      case 'sessions.list':
        return { sessions: await this.summaries() };
      case 'sessions.watch': {
        state.watching = true;
        const sessions = await this.summaries();
        state.lastList = JSON.stringify(sessions);
        return { sessions };
      }
      case 'bots.list':
        this.requireBotAware(viewer, method);
        return { bots: await this.bots.list() };
      case 'bots.watch': {
        this.requireBotAware(viewer, method);
        state.watchingBots = true;
        const bots = await this.bots.list();
        state.lastBots = JSON.stringify(bots);
        return { bots };
      }
      case 'bot.threads.list':
        this.requireBotAware(viewer, method);
        return this.bots.threads(params);
      case 'bot.thread.create':
        this.requireBotAware(viewer, method);
        return this.bots.create(viewer, params);
      case 'bot.routines.list':
      case 'bot.routine.set_workspace':
        this.requireBotAware(viewer, method);
        return this.bots.routines(params, method === 'bot.routine.set_workspace', (workspace) =>
          !signal?.aborted && !state.closed && !this.disposed && this.deps.policy.botReachable(workspace));
      case 'bot.workspaces.list':
        this.requireBotAware(viewer, method);
        return this.bots.workspaces(params);
      case 'bot.workspace.add':
        this.requireBotAware(viewer, method);
        return this.bots.addWorkspace(params);
      case 'bot.workspace.set_mode':
        this.requireBotAware(viewer, method);
        return this.bots.setWorkspaceMode(params);
      case 'bot.workspace.remove':
        this.requireBotAware(viewer, method);
        return this.bots.removeWorkspace(params);
      case 'bot.workspace.request.decide':
        this.requireBotAware(viewer, method);
        return this.bots.decideWorkspaceRequest(params);
      case 'session.attach':
        return this.attach(state, params);
      case 'session.detach':
        this.detach(state, this.sessionIdOf(params));
        return {};
      case 'session.presence':
        this.presence(state, params);
        return undefined;
      case 'media.playback_receipt':
        this.mediaRoutes.recordPlaybackReceipt(viewer, params);
        return undefined;
      case 'session.history': {
        const runtime = this.attachedRuntime(state, params);
        const attachment = state.attached.get(runtime.sessionId);
        const page = await this.deps.commands.history(runtime, params);
        if (this.disposed || state.closed || state.attached.get(runtime.sessionId) !== attachment
          || this.attachedRuntime(state, params) !== runtime) throw new RemoteRpcError('not_approved', 'session attachment changed');
        return page;
      }
      case 'session.activity':
      case 'session.activityPreview': {
        const runtime = this.attachedRuntime(state, params);
        const attachment = state.attached.get(runtime.sessionId);
        const preview = method === 'session.activityPreview';
        const cursor = (params as Json)?.[preview ? 'through' : 'after'];
        if (typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor < (preview ? 1 : 0))
          throw new RemoteRpcError('invalid_params', 'invalid activity cursor');
        const read = preview ? this.deps.activityPreview : this.deps.activityPage;
        if (!read) throw new RemoteRpcError('invalid_params', 'activity positions unavailable');
        const ref = this.requireEnabled(viewer, runtime.sessionId);
        const result = await read(ref, cursor);
        if (this.disposed || state.closed || state.attached.get(runtime.sessionId) !== attachment
          || this.attachedRuntime(state, params) !== runtime) throw new RemoteRpcError('not_approved', 'session attachment changed');
        return result;
      }
      case 'image.get': {
        const runtime = this.imageRuntime(viewer, params);
        const epoch = runtime?.remoteView().epoch;
        const result = await this.deps.commands.imageGet(runtime, params, signal, state);
        if (this.disposed || state.closed || this.imageRuntime(viewer, params) !== runtime || runtime?.remoteView().epoch !== epoch)
          throw new RemoteRpcError('not_approved', 'session authorization changed');
        return result;
      }
      case 'file.offer':
      case 'file.commit':
      case 'file.cancel':
      case 'file.list':
      case 'file.download': {
        // Offer/commit/cancel for one transfer are serialized across asynchronous disk work.
        // Download is independent: waiting for bulk ACKs must not block cancellation.
        const runtime = this.attachedRuntime(state, params);
        const attachment = state.attached.get(runtime.sessionId)!;
        const operation = () => this.fileRequest(state, method, params, attachment);
        if (method === 'file.download' || method === 'file.list') return operation();
        return this.queueFile(state, String((params as Json)?.['transfer_id']), operation);
      }
      case 'prompt.send': {
        const runtime = this.actionRuntime(state, params);
        const attachment = state.attached.get(runtime.sessionId);
        const authorizeOwner = () => {
          if (state.closed || this.disposed || state.attached.get(runtime.sessionId) !== attachment) throw new RemoteRpcError('not_approved', 'prompt attachment changed');
          if (this.actionRuntime(state, params) !== runtime) throw new RemoteRpcError('not_approved', 'prompt runtime changed');
        };
        const refs = (params as Json)?.['file_refs'];
        if (refs === undefined) return this.deps.commands.promptSend(runtime, viewer, params, undefined, authorizeOwner);
        if (!Array.isArray(refs) || refs.length > 4 || refs.some(ref => typeof ref !== 'string')
          || typeof (params as Json)['text'] !== 'string' || /^\s*\//u.test((params as Json)['text'] as string)) {
          throw new RemoteRpcError('invalid_params', 'invalid file attachments');
        }
        const store = this.deps.files;
        if (!store) throw new RemoteRpcError('invalid_params', 'files unavailable');
        const owner = this.fileOwner(viewer);
        const workspace = runtime.engineWorkspacePath ?? runtime.projectPath;
        const authorizeFileOwner = () => {
          authorizeOwner();
          if ((runtime.engineWorkspacePath ?? runtime.projectPath) !== workspace) throw new RemoteRpcError('not_approved', 'file workspace changed');
        };
        const authorize = () => {
          authorizeFileOwner();
          if (refs.length > 0 && runtime.turnActive) throw new RemoteRpcError('invalid_params', 'files cannot be sent while a turn is running');
        };
        const references: PromptFileReference[] = [];
        try {
          return await this.deps.commands.promptSend(runtime, viewer, params, { authorize, authorizeOwner: authorizeFileOwner, resolve: async input => {
            authorize();
            for (const id of refs) {
              references.push(await store.promptReference(owner, runtime.sessionId, id, workspace, authorize));
              authorize();
            }
            authorize();
            return { ...input, text: [input['text'], ...references.map(ref => ref.text)].join('\n\n') };
          } });
        } catch (error) {
          await Promise.allSettled(references.map(ref => ref.discard()));
          throw error;
        }
      }
      case 'turn.cancel':
        return this.deps.commands.turnCancel(this.actionRuntime(state, params), params);
      case 'permission.respond':
        return this.deps.commands.permissionRespond(this.actionRuntime(state, params), params);
      case 'question.answer':
        return this.deps.commands.questionAnswer(this.actionRuntime(state, params), params);
      case 'question.cancel':
        return this.deps.commands.questionCancel(this.actionRuntime(state, params), params);
      case 'controls.set_model':
        return this.deps.commands.setModel(this.actionRuntime(state, params), viewer, params);
      case 'controls.set_reasoning':
        return this.deps.commands.setReasoning(this.actionRuntime(state, params), viewer, params);
      case 'controls.set_permission_mode':
        return this.deps.commands.setPermissionMode(this.actionRuntime(state, params), viewer, params);
      case 'models.list':
        return this.deps.commands.modelsList(this.modelsRuntime(state, params));
      default:
        throw unknownMethod(method);
    }
  }

  /** A method only a viewer that understands Bots may call is, to any other, no method at all. */
  private requireBotAware(viewer: RemoteViewer, method: string): void {
    if (viewer.bot_aware !== true) throw unknownMethod(method);
  }

  private fileOwner(viewer: RemoteViewer): string {
    if (!viewer.account_uid) throw new RemoteRpcError('not_approved', 'missing account scope');
    return `${viewer.account_uid}\0${viewer.device_id}`;
  }

  private queueFile<T>(state: ViewerState, id: string, operation: () => Promise<T>): Promise<T> {
    const key = `${state.viewer.conn_id}/${id}`;
    const next = (this.fileOperations.get(key) ?? Promise.resolve()).catch(() => undefined).then(operation);
    this.fileOperations.set(key, next);
    void next.finally(() => { if (this.fileOperations.get(key) === next) this.fileOperations.delete(key); }).catch(() => undefined);
    return next;
  }

  private async fileRequest(state: ViewerState, method: string, raw: unknown, attachment: Attached): Promise<unknown> {
    const params = raw as Json;
    const runtime = this.attachedRuntime(state, params);
    const session = runtime.sessionId;
    const store = this.deps.files;
    if (!store) throw new RemoteRpcError('invalid_params', 'files unavailable');
    const owner = this.fileOwner(state.viewer);
    const authorize = (): void => {
      if (state.closed || this.disposed) throw new Error('viewer closed');
      if (state.attached.get(session) !== attachment) throw new Error('file attachment changed');
      if (method === 'file.offer' || method === 'file.commit') this.actionRuntime(state, { session_id: session });
      else this.attachedRuntime(state, { session_id: session });
    };
    authorize();
    if (method === 'file.list') {
      const after = params['after'], limit = params['limit'];
      if (after !== undefined && (typeof after !== 'string' || !/^[0-9a-f]{32}$/.test(after))
        || limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 256)) {
        throw new RemoteRpcError('invalid_params', 'invalid file page');
      }
      const listed = after !== undefined || limit !== undefined
        ? await store.listPage(owner, session, after, limit ?? 64)
        : { files: await store.list(owner, session) };
      authorize();
      return listed;
    }
    const files = state.channel.files;
    if (!files) throw new RemoteRpcError('invalid_params', 'files require an open WebRTC connection');
    const authorizeTransfer = (): void => {
      authorize();
      if (state.channel.files !== files) throw new Error('file authorization ended');
    };
    const id = params?.['transfer_id'];
    if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) throw new RemoteRpcError('invalid_params', 'invalid transfer id');
    try {
      if (method === 'file.offer') {
        const offer = validateFileOffer(params);
        const previous = state.files.get(id);
        if (previous) {
          if (JSON.stringify(previous.offer) !== JSON.stringify(offer)) throw new Error('transfer metadata changed');
          return { offset: previous.sink.offset };
        }
        if (state.files.size >= 4) throw new Error('too many transfers');
        const sink = await store.accept(owner, offer, authorizeTransfer);
        try { authorizeTransfer(); files.receive(id, sink); } catch (error) { await sink.close(); throw error; }
        state.files.set(id, { offer, sink });
        return { offset: sink.offset };
      }
      const active = state.files.get(id);
      if (active && active.offer.session_id !== session) throw new Error('wrong session');
      if (method === 'file.commit') {
        try {
          const receipt = active ? await files.commit(id) : await store.receipt(owner, session, id);
          authorizeTransfer();
          return receipt;
        }
        finally { state.files.delete(id); }
      }
      if (method === 'file.cancel') {
        const download = state.downloads.get(id);
        if (download) {
          if (download.session !== session) throw new Error('wrong session');
          download.controller.abort();
          await download.done.catch(() => undefined);
        }
        await files.cancel(id);
        state.files.delete(id);
        return {};
      }
      if (method === 'file.download') {
        const offset = params['offset'];
        if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) throw new Error('invalid offset');
        if (state.downloads.has(id) || state.downloads.size >= 4) throw new Error('file sender busy');
        const controller = new AbortController();
        const done = (async () => {
          const { offer, source, close } = await store.source(owner, session, id);
          try {
            authorizeTransfer();
            const read = async (at: number, size: number) => {
              authorizeTransfer();
              const bytes = await source.read(at, size);
              authorizeTransfer();
              return bytes;
            };
            return await files.send(offer, { size: source.size, read, readWindow: read, authorizeFrame: authorizeTransfer }, {
              offer: async () => ({ offset }), commit: async () => { authorizeTransfer(); return offer; }, cancel: async () => undefined,
            }, undefined, controller.signal);
          } finally { await close(); }
        })();
        state.downloads.set(id, { session, controller, done });
        try { return await done; } finally { state.downloads.delete(id); }
      }
      throw new Error('unknown file method');
    } catch (error) { throw new RemoteRpcError('invalid_params', describeError(error)); }
  }

  viewerClosed(viewer: RemoteViewer): void {
    if (viewer.desktopOnly) return this.deps.desktop?.close(viewer);
    const state = this.viewers.get(viewer.conn_id);
    if (state === undefined) return;
    state.closed = true;
    this.deps.liveVoice?.close(viewer.conn_id);
    this.deps.commands.clearImageTransfers(state);
    state.attaching.clear();
    for (const download of state.downloads.values()) download.controller.abort();
    this.viewers.delete(viewer.conn_id);
    for (const sessionId of [...state.attached.keys()]) this.dropAttachment(state, sessionId, true);
    if (state.mediaRouteId !== undefined) void this.mediaRoutes.unregisterViewer(state.mediaRouteId);
    this.viewersChanged();
  }

  /** Stop watching, close every attachment and give up the leases. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const stop of this.watchers) stop();
    this.watchers.clear();
    this.deps.clock.clearTimeout(this.listTimer);
    this.deps.clock.clearTimeout(this.botsTimer);
    this.open.clear();
    for (const state of [...this.viewers.values()]) {
      state.closed = true;
      this.deps.commands.clearImageTransfers(state);
      state.attaching.clear();
      for (const download of state.downloads.values()) download.controller.abort();
      for (const sessionId of [...state.attached.keys()]) this.dropAttachment(state, sessionId, true);
      if (state.mediaRouteId !== undefined) void this.mediaRoutes.unregisterViewer(state.mediaRouteId);
    }
    this.viewers.clear();
    for (const entry of [...this.leases.values()]) this.releaseNow(entry);
    this.leases.clear();
  }

  private stateOf(viewer: RemoteViewer, channel: RemoteViewerChannel): ViewerState {
    let state = this.viewers.get(viewer.conn_id);
    if (state === undefined) {
      state = { viewer, channel, attached: new Map(), attaching: new Map(), watching: false, watchingBots: false, closed: false, files: new Map(), downloads: new Map(), mediaCleanup: new Map() };
      this.viewers.set(viewer.conn_id, state);
    }
    return state;
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Which session
  // ───────────────────────────────────────────────────────────────────────────

  private sessionIdOf(params: unknown): string {
    const sessionId = (params as Json | null)?.['session_id'];
    if (!isSessionId(sessionId)) throw new RemoteRpcError('invalid_params', 'invalid session_id');
    return sessionId;
  }

  /**
   * The reference of a session this viewer may use, if there is one: a session
   * with Remote Control on, or a chat of a Bot whose switch is on, which only a
   * viewer that understands Bots may use.
   */
  private reachable(viewer: RemoteViewer, sessionId: string): SessionRef | undefined {
    const ref = this.deps.policy.find(sessionId);
    if (ref !== undefined) return ref;
    if (viewer.bot_aware !== true) return undefined;
    const chat = this.deps.policy.botChat(sessionId);
    return chat?.reachable === true ? chat.ref : undefined;
  }

  /** The reference of a session the viewer may use, or the error that says why not. */
  private requireEnabled(viewer: RemoteViewer, sessionId: string): SessionRef {
    const ref = this.reachable(viewer, sessionId);
    if (ref !== undefined) return ref;
    if (this.deps.policy.botChat(sessionId) !== undefined) {
      // To a viewer that does not understand Bots, a Bot's chat is a session that is not there.
      throw viewer.bot_aware === true
        ? new RemoteRpcError('not_remote_enabled', 'Remote Control is off for this Bot')
        : new RemoteRpcError('unknown_session', 'no such session');
    }
    throw this.deps.runtimes.get(sessionId) !== undefined || this.deps.policy.wasEnabled(sessionId)
      ? new RemoteRpcError('not_remote_enabled', 'Remote Control is off for this session')
      : new RemoteRpcError('unknown_session', 'no such session');
  }

  /** The runtime of a session this viewer is attached to. */
  private attachedRuntime(state: ViewerState, params: unknown): RemoteRuntime {
    const sessionId = this.sessionIdOf(params);
    const ref = this.requireEnabled(state.viewer, sessionId);
    const attached = state.attached.get(sessionId);
    const runtime = attached === undefined ? undefined : this.deps.runtimes.get(sessionId);
    if (attached === undefined || runtime === undefined || attached.runtime !== runtime || runtime.projectPath !== ref.projectPath) {
      throw new RemoteRpcError('invalid_params', 'attach to the session first');
    }
    return runtime;
  }

  private actionRuntime(state: ViewerState, params: unknown): RemoteRuntime {
    const runtime = this.attachedRuntime(state, params);
    if (!runtime.remoteActionReady) throw new RemoteRpcError('invalid_params', 'The session is still loading.');
    return runtime;
  }

  /** The runtime a reference points into, if its session may be used. */
  private imageRuntime(viewer: RemoteViewer, params: unknown): RemoteRuntime | undefined {
    const ref = (params as Json | null)?.['ref'];
    const parsed = typeof ref === 'string' ? parseImageRef(ref) : undefined;
    if (parsed === undefined) throw new RemoteRpcError('invalid_params', 'invalid ref');
    this.requireEnabled(viewer, parsed.sessionId);
    return this.deps.runtimes.get(parsed.sessionId);
  }

  private modelsRuntime(state: ViewerState, params: unknown): RemoteRuntime {
    const sessionId = (params as Json | null)?.['session_id'];
    if (sessionId !== undefined) {
      const id = this.sessionIdOf(params);
      this.requireEnabled(state.viewer, id);
      const runtime = this.deps.runtimes.get(id);
      if (runtime === undefined) throw new RemoteRpcError('invalid_params', 'attach to the session first');
      return runtime;
    }
    for (const id of state.attached.keys()) {
      const runtime = this.deps.runtimes.get(id);
      if (runtime !== undefined) return runtime;
    }
    for (const ref of this.deps.policy.enabledSessions()) {
      const runtime = this.deps.runtimes.get(ref.sessionId);
      if (runtime?.connectionState.status === 'connected') return runtime;
    }
    throw new RemoteRpcError('unknown_session', 'no session is open to list models for');
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Attaching
  // ───────────────────────────────────────────────────────────────────────────

  private async attach(state: ViewerState, rawParams: unknown): Promise<unknown> {
    const sessionId = this.sessionIdOf(rawParams);
    const resume = this.resumeOf(rawParams);
    const ref = this.requireEnabled(state.viewer, sessionId);
    const reserved = new Set([...state.attached.keys(), ...state.attaching.keys()]);
    if (!reserved.has(sessionId) && reserved.size >= MAX_ATTACHMENTS_PER_VIEWER) {
      throw new RemoteRpcError('capacity', 'this device is attached to too many sessions');
    }
    const attempt = Symbol();
    state.attaching.set(sessionId, attempt);
    let awaitingRuntime = true;
    const existing = this.deps.runtimes.get(sessionId);
    if ((rawParams as SessionAttachParams).preview === true && !resume
      && !existing?.remoteActionReady) {
      void this.deps.previewOf?.(ref).then(page => {
        if (page?.session_id === sessionId && awaitingRuntime && !this.disposed && !state.closed
          && state.attaching.get(sessionId) === attempt && this.reachable(state.viewer, sessionId)?.projectPath === ref.projectPath)
          state.channel.notify('session.preview', page);
      }).catch(() => undefined);
    }
    try {
      const { entry, runtime } = await this.acquire(ref);
      awaitingRuntime = false;
      // Detach, an unshare, or a newer attach may have superseded this request
      // while the runtime opened. A re-enabled session must not revive it.
      if (state.closed || this.disposed || this.reachable(state.viewer, sessionId) === undefined
        || state.attaching.get(sessionId) !== attempt) {
        this.release(entry);
        if (state.closed || this.disposed) throw new RemoteRpcError('internal', 'the connection closed');
        if (this.reachable(state.viewer, sessionId) === undefined) throw this.requireEnabledError(state.viewer, sessionId);
        throw new RemoteRpcError('invalid_params', 'the session attachment was cancelled');
      }
      // Attaching again replaces the attachment; the session stays leased throughout.
      const previous = state.attached.get(sessionId);
      const preserveMediaRoute = previous?.runtime === runtime && previous.mediaRouteId !== undefined;
      this.dropAttachment(state, sessionId, true, preserveMediaRoute);
      let mediaRouteId = preserveMediaRoute ? previous?.mediaRouteId : undefined;
      if (state.viewer.media_capabilities !== undefined && mediaRouteId === undefined) {
        mediaRouteId = await this.registerMediaRoute(state, sessionId, runtime);
      }
      if (state.closed || this.disposed || this.reachable(state.viewer, sessionId) === undefined
        || state.attaching.get(sessionId) !== attempt) {
        if (mediaRouteId !== undefined && !preserveMediaRoute) {
          this.removeMediaRoute(state, sessionId, runtime, mediaRouteId);
        }
        this.release(entry);
        if (state.closed || this.disposed) throw new RemoteRpcError('internal', 'the connection closed');
        if (this.reachable(state.viewer, sessionId) === undefined) throw this.requireEnabledError(state.viewer, sessionId);
        throw new RemoteRpcError('invalid_params', 'the session attachment was cancelled');
      }
      const attachment: SessionAttachment = new SessionAttachment({
        runtime,
        channel: state.channel,
        clock: this.deps.clock,
        botAware: state.viewer.bot_aware === true,
        onEnded: () => this.dropEnded(state, sessionId, attachment),
      });
      const attached: Attached = {
        attachment,
        lease: entry,
        runtime,
        ...(mediaRouteId === undefined ? {} : { mediaRouteId }),
        stopMediaListeners: [],
      };
      state.attached.set(sessionId, attached);
      if (mediaRouteId !== undefined) this.subscribeMediaRuntime(state, sessionId, attached, mediaRouteId);
      let result;
      try {
        result = attachment.attach(resume);
      } catch (error) {
        this.dropAttachment(state, sessionId, true);
        throw new RemoteRpcError('internal', `could not attach (${describeError(error)})`);
      }
      this.viewersChanged();
      return result;
    } finally {
      if (state.attaching.get(sessionId) === attempt) state.attaching.delete(sessionId);
    }
  }

  private async registerMediaRoute(
    state: ViewerState,
    sessionId: string,
    runtime: RemoteRuntime,
  ): Promise<string | undefined> {
    const capabilities = state.viewer.media_capabilities;
    if (capabilities === undefined) return undefined;
    let routeId: string | undefined;
    try {
      routeId = state.mediaRouteId ?? await this.mediaRoutes.registerViewer(state.viewer, state.channel);
      state.mediaRouteId = routeId;
      await state.mediaCleanup.get(sessionId);
      const label = state.viewer.device_name.replace(/[\u0000-\u001f\u007f]/gu, '').slice(0, 256) || 'Remote viewer';
      await runtime.registerMediaConnection(routeId, label, capabilities.modes, capabilities.source_kinds);
      this.mediaRoutes.allowSession(routeId, sessionId);
      return routeId;
    } catch (error) {
      if (routeId !== undefined) {
        this.mediaRoutes.disallowSession(routeId, sessionId);
        await runtime.unregisterMediaConnection(routeId).catch((cleanupError: unknown) => {
          this.deps.diagnostics('info', `remote media route rollback failed (${describeError(cleanupError)})`);
        });
      }
      this.deps.diagnostics('info', `remote media route registration was unavailable (${describeError(error)})`);
      return undefined;
    }
  }

  private subscribeMediaRuntime(state: ViewerState, sessionId: string, attached: Attached, routeId: string): void {
    attached.stopMediaListeners.push(attached.runtime.onMediaConnectionRequest((request) => {
      if (state.closed || state.attached.get(sessionId) !== attached || request.connection_id !== routeId) return;
      void this.mediaRoutes.handleConnectionRequest(request)
        .catch(() => ({
          request_id: request.request_id,
          connection_id: request.connection_id,
          media_session_ref: request.media_session_ref,
          error: { kind: 'native_failure', message: 'media negotiation failed' },
        } satisfies MediaConnectionResponseDto))
        .then((response) => attached.runtime.respondToMediaConnection(response))
        .catch((error: unknown) => this.deps.diagnostics('info', `media offer response could not be delivered (${describeError(error)})`));
    }));
    attached.stopMediaListeners.push(attached.runtime.onMediaControlRequest((request) => {
      if (state.closed || state.attached.get(sessionId) !== attached || request.connection_id !== routeId) return;
      void this.mediaRoutes.handleControlEvent(request)
        .catch(() => ({
          request_id: request.request_id,
          connection_id: request.connection_id,
          media_session_ref: request.media_session_ref,
          generation: request.generation,
          error: { kind: 'native_failure', message: 'media control failed' },
        } satisfies MediaControlResponseDto))
        .then((response) => attached.runtime.respondToMediaControl(response))
        .catch((error: unknown) => this.deps.diagnostics('info', `media control response could not be delivered (${describeError(error)})`));
    }));
  }

  private requireEnabledError(viewer: RemoteViewer, sessionId: string): RemoteRpcError {
    try {
      this.requireEnabled(viewer, sessionId);
    } catch (error) {
      if (error instanceof RemoteRpcError) return error;
    }
    return new RemoteRpcError('not_remote_enabled', 'Remote Control is off for this session');
  }

  private resumeOf(params: unknown): SessionAttachParams['resume'] {
    const resume = (params as Json | null)?.['resume'];
    if (resume === undefined) return undefined;
    if (typeof resume !== 'object' || resume === null || Array.isArray(resume)) throw new RemoteRpcError('invalid_params', 'invalid resume');
    const { epoch, after_seq } = resume as Json;
    if (typeof epoch !== 'string' || epoch.length === 0 || epoch.length > 64
      || typeof after_seq !== 'number' || !Number.isSafeInteger(after_seq) || after_seq < 0) {
      throw new RemoteRpcError('invalid_params', 'invalid resume');
    }
    return { epoch, after_seq };
  }

  private detach(state: ViewerState, sessionId: string): void {
    state.attaching.delete(sessionId);
    this.dropAttachment(state, sessionId, true);
    this.viewersChanged();
  }

  private presence(state: ViewerState, params: unknown): void {
    const sessionId = (params as Json | null)?.['session_id'];
    const foreground = (params as Json | null)?.['foreground'];
    if (typeof sessionId !== 'string' || typeof foreground !== 'boolean') return;
    state.attached.get(sessionId)?.attachment.setPresence(foreground);
  }

  /** Remove a viewer's attachment, close it, and give back its share of the session lease. */
  private dropAttachment(state: ViewerState, sessionId: string, release: boolean, preserveMediaRoute = false): void {
    const attached = state.attached.get(sessionId);
    if (attached === undefined) return;
    state.attached.delete(sessionId);
    this.deps.liveVoice?.close(state.viewer.conn_id,sessionId);
    this.releaseAttachmentFiles(state, sessionId);
    for (const stop of attached.stopMediaListeners) stop();
    attached.attachment.close();
    if (!preserveMediaRoute && attached.mediaRouteId !== undefined) {
      this.removeMediaRoute(state, sessionId, attached.runtime, attached.mediaRouteId);
    }
    if (release) this.release(attached.lease);
  }

  private removeMediaRoute(state: ViewerState, sessionId: string, runtime: RemoteRuntime, routeId: string): void {
    this.mediaRoutes.disallowSession(routeId, sessionId);
    const cleanup = runtime.unregisterMediaConnection(routeId).catch((error: unknown) => {
      this.deps.diagnostics('info', `remote media route cleanup failed (${describeError(error)})`);
    });
    state.mediaCleanup.set(sessionId, cleanup);
    void cleanup.finally(() => {
      if (state.mediaCleanup.get(sessionId) === cleanup) state.mediaCleanup.delete(sessionId);
    });
  }

  /** The attachment's runtime was disposed; the viewer has been told. */
  private dropEnded(state: ViewerState, sessionId: string, attachment: SessionAttachment): void {
    const attached = state.attached.get(sessionId);
    if (attached?.attachment !== attachment) return;
    state.attached.delete(sessionId);
    this.deps.liveVoice?.close(state.viewer.conn_id,sessionId);
    this.releaseAttachmentFiles(state, sessionId);
    for (const stop of attached.stopMediaListeners) stop();
    if (attached.mediaRouteId !== undefined) {
      this.removeMediaRoute(state, sessionId, attached.runtime, attached.mediaRouteId);
    }
    this.release(attached.lease);
    this.viewersChanged();
  }

  private releaseAttachmentFiles(state: ViewerState, sessionId: string): void {
    for (const download of state.downloads.values()) if (download.session === sessionId) download.controller.abort();
    const files = state.channel.files;
    for (const [id, entry] of state.files) {
      if (entry.offer.session_id !== sessionId) continue;
      state.files.delete(id);
      // Keep cleanup in the transfer's lane: a new offer must not reuse its
      // receiver until old writes/verification and handle release have settled.
      void this.queueFile(state, id, async () => {
        if (files) await files.detach(id);
        else await entry.sink.close();
      }).catch(error => this.deps.diagnostics('warn', `could not release a remote file (${describeError(error)})`));
    }
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Leases
  // ───────────────────────────────────────────────────────────────────────────

  /** Take a share of the session's lease, opening the session first if it is asleep. */
  private async acquire(ref: SessionRef): Promise<{ entry: SessionLease; runtime: RemoteRuntime }> {
    let entry = this.leases.get(ref.sessionId);
    if (entry === undefined) {
      entry = { refs: 0 };
      this.leases.set(ref.sessionId, entry);
    }
    entry.refs += 1;
    this.deps.clock.clearTimeout(entry.timer);
    entry.timer = undefined;
    try {
      entry.opening ??= this.deps.runtimes.openForRemote(ref).then((lease) => { entry.lease = lease; return lease; });
      const lease = await entry.opening;
      if (!lease.runtime.remoteActionReady) {
        // A cached lease keeps the owner alive across a restart. Join the
        // manager's current open so its lifecycle completes before we attach.
        const refreshed = await this.deps.runtimes.openForRemote(ref);
        try {
          if (refreshed.runtime !== lease.runtime) throw new Error('the session owner changed');
        } finally { refreshed.release(); }
      }
      return { entry, runtime: lease.runtime };
    } catch (error) {
      if (entry.lease !== undefined) this.release(entry);
      else {
        entry.opening = undefined;
        entry.refs -= 1;
        if (entry.refs <= 0 && this.leases.get(ref.sessionId) === entry) this.leases.delete(ref.sessionId);
      }
      if (error instanceof RemoteCapacityError) throw new RemoteRpcError('capacity', 'too many sessions are open for remote devices');
      this.deps.diagnostics('warn', `could not open session ${ref.sessionId} for a remote device (${describeError(error)})`);
      throw new RemoteRpcError('internal', 'the session could not be opened');
    }
  }

  /** Give back a share; the session is released two minutes after the last one. */
  private release(entry: SessionLease): void {
    entry.refs -= 1;
    if (entry.refs > 0) return;
    if (this.disposed) { this.releaseNow(entry); return; }
    this.deps.clock.clearTimeout(entry.timer);
    entry.timer = this.deps.clock.setTimeout(() => {
      entry.timer = undefined;
      if (entry.refs <= 0) this.releaseNow(entry);
    }, LEASE_GRACE_MS);
  }

  private releaseNow(entry: SessionLease): void {
    this.deps.clock.clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.refs = 0;
    const lease = entry.lease;
    entry.lease = undefined;
    entry.opening = undefined;
    for (const [sessionId, other] of this.leases) if (other === entry) this.leases.delete(sessionId);
    try { lease?.release(); } catch (error) {
      this.deps.diagnostics('warn', `could not release a session lease (${describeError(error)})`);
    }
  }

  // ───────────────────────────────────────────────────────────────────────────
  // The session list
  // ───────────────────────────────────────────────────────────────────────────

  private async summaries(): Promise<RemoteSessionSummary[]> {
    const entries = await Promise.all(this.deps.policy.enabledSessions().map(async ref => ({
      ref, row: await this.deps.sessionInfo(ref).catch(() => undefined),
    })));
    // A withdrawal or reassignment can happen during title I/O. Take one new
    // snapshot after the entire batch, then publish synchronously against it.
    const enabled = new Map(this.deps.policy.enabledSessions().map(ref => [ref.sessionId, ref]));
    const sameOwner = (a: SessionRef, b: SessionRef) => a.projectPath === b.projectPath
      && a.projectId === b.projectId && a.mode === b.mode;
    const now = this.deps.clock.now();
    return entries.flatMap(({ ref, row }) => {
      const current = enabled.get(ref.sessionId);
      if (!current || !sameOwner(ref, current)) return [];
      const previous = this.titles.get(ref.sessionId);
      const cached = previous && sameOwner(previous.ref, current) ? previous : undefined;
      let title = cached?.title ?? UNTITLED;
      if (!cached || now - cached.at >= TITLE_TTL_MS) {
        title = row?.title || title;
        this.titles.set(ref.sessionId, { ref: current, title, at: now });
      }
      return [{ ...this.summary(current, title), ...(row?.activity_json ? { activityJson: row.activity_json } : {}) }];
    });
  }

  private summary(ref: SessionRef, title: string): RemoteSessionSummary {
    const runtime = this.deps.runtimes.get(ref.sessionId);
    const viewers = [...this.viewers.values()].filter((state) => state.attached.has(ref.sessionId)).length;
    const summary: RemoteSessionSummary = {
      session_id: ref.sessionId,
      title,
      project_label: basename(ref.projectPath),
      status: 'dormant',
      viewers,
    };
    if (runtime === undefined || runtime.connectionState.status !== 'connected') {
      const model = runtime?.remoteModel ?? this.deps.modelOf?.(ref);
      if (model !== undefined) summary.model = model;
      return summary;
    }
    const pending = runtime.remotePending();
    const action: RemotePendingAction | undefined = pending.permissions.length > 0 ? 'permission'
      : pending.questions.length > 0 ? 'question'
        : pending.computer_access.length > 0 ? 'computer_access' : undefined;
    if (action !== undefined) {
      summary.status = 'requires_action';
      summary.pending_action = action;
    } else {
      summary.status = runtime.turnActive ? 'running' : 'idle';
    }
    const model = runtime.remoteModel;
    if (model !== undefined) summary.model = model;
    return summary;
  }

  private policyChanged(): void {
    // A session switched off, or a Bot: its viewers are told and let go at once.
    for (const state of this.viewers.values()) {
      for (const sessionId of state.attaching.keys()) {
        if (this.reachable(state.viewer, sessionId) === undefined) state.attaching.delete(sessionId);
      }
      for (const [sessionId, attached] of [...state.attached]) {
        if (this.reachable(state.viewer, sessionId) !== undefined) continue;
        state.attached.delete(sessionId);
        this.releaseAttachmentFiles(state, sessionId);
        attached.attachment.close('remote_disabled');
        this.releaseNow(attached.lease);
      }
    }
    this.viewersChanged();
    // A Bot's switch, name or existence changed, or the whole of Remote Control did.
    this.scheduleBots();
  }

  private watchRuntime(runtime: RemoteRuntime): void {
    this.open.set(runtime.sessionId, runtime);
    const stop = runtime.observeRemote((observation) => {
      this.runtimeChanged(runtime, observation);
      if (observation.type === 'disposed') {
        stop();
        this.watchers.delete(stop);
        if (this.open.get(runtime.sessionId) === runtime) this.open.delete(runtime.sessionId);
      }
    });
    this.watchers.add(stop);
  }

  private runtimeChanged(runtime: RemoteRuntime, observation: RemoteObservation): void {
    switch (observation.type) {
      case 'event': {
        const type = observation.envelope.event.type;
        if (type === 'turn_started' || type === 'turn_ended' || type === 'model_changed'
          || type === 'session_started' || type === 'session_resumed' || type === 'session_ended') {
          this.scheduleList();
          this.scheduleBotsFor(runtime);
        }
        return;
      }
      case 'pending':
      case 'state':
      case 'action_readiness':
        this.scheduleList();
        this.scheduleBotsFor(runtime);
        return;
      case 'disposed':
        // The runtime is gone whatever the lease says; the next attach opens it again.
        for (const [sessionId, entry] of this.leases) {
          if (sessionId === runtime.sessionId && entry.lease?.runtime === runtime) this.releaseNow(entry);
        }
        this.scheduleList();
        this.scheduleBotsFor(runtime);
        return;
      default:
        return;
    }
  }

  private viewersChanged(): void {
    this.scheduleList();
    for (const listener of [...this.viewerListeners]) {
      try { listener(); } catch { /* One listener cannot break the others. */ }
    }
  }

  private scheduleList(): void {
    if (this.listTimer !== undefined || this.disposed) return;
    if (![...this.viewers.values()].some((state) => state.watching)) return;
    this.listTimer = this.deps.clock.setTimeout(() => {
      this.listTimer = undefined;
      void this.publishList();
    }, LIST_DEBOUNCE_MS);
  }

  private async publishList(): Promise<void> {
    const watching = [...this.viewers.values()].filter((state) => state.watching && !state.closed);
    if (watching.length === 0) return;
    let sessions: RemoteSessionSummary[];
    try {
      sessions = await this.summaries();
    } catch (error) {
      this.deps.diagnostics('warn', `could not build the session list (${describeError(error)})`);
      return;
    }
    const serialized = JSON.stringify(sessions);
    for (const state of watching) {
      if (state.closed || state.lastList === serialized) continue;
      state.lastList = serialized;
      state.channel.notify('sessions.changed', { sessions });
    }
  }

  /** A change in the chats of a Bot is a change to the Bot's status. */
  private scheduleBotsFor(runtime: RemoteRuntime): void {
    if (this.bots.concerns(runtime)) this.scheduleBots();
  }

  private scheduleBots(): void {
    if (this.botsTimer !== undefined || this.disposed) return;
    if (![...this.viewers.values()].some((state) => state.watchingBots)) return;
    if (this.publishingBots) { this.botsDirty = true; return; }
    this.botsTimer = this.deps.clock.setTimeout(() => {
      this.botsTimer = undefined;
      this.publishingBots = true;
      void this.publishBots().finally(() => {
        this.publishingBots = false;
        if (this.botsDirty) { this.botsDirty = false; this.scheduleBots(); }
      });
    }, LIST_DEBOUNCE_MS);
  }

  private async publishBots(): Promise<void> {
    const watching = [...this.viewers.values()].filter((state) => state.watchingBots && !state.closed);
    if (watching.length === 0) return;
    let bots: RemoteBotSummary[];
    try {
      bots = await this.bots.list();
    } catch (error) {
      this.deps.diagnostics('warn', `could not build the Bot list (${describeError(error)})`);
      return;
    }
    const serialized = JSON.stringify(bots);
    for (const state of watching) {
      if (state.closed || state.lastBots === serialized) continue;
      state.lastBots = serialized;
      state.channel.notify('bots.changed', { bots });
    }
  }

  // ───────────────────────────────────────────────────────────────────────────
  // PushPresence
  // ───────────────────────────────────────────────────────────────────────────

  isEnabled(sessionId: string): boolean {
    // A push cannot tell the account's devices apart by what they understand, so a Bot's chat counts.
    return this.deps.policy.find(sessionId) !== undefined || this.deps.policy.botChat(sessionId)?.reachable === true;
  }

  foregroundViewers(sessionId: string): number {
    return [...this.viewers.values()].filter((state) => state.attached.get(sessionId)?.attachment.foreground === true).length;
  }

  attachedInstallationIds(sessionId: string): string[] {
    const ids = new Set<string>();
    for (const state of this.viewers.values()) {
      const id = state.viewer.push_installation_id;
      if (id !== undefined && state.attached.has(sessionId)) ids.add(id);
    }
    return [...ids];
  }

  /** How many viewers are attached to this session, or to any session. */
  attachedViewers(sessionId?: string): number {
    return [...this.viewers.values()].filter((state) => (sessionId === undefined ? state.attached.size > 0 : state.attached.has(sessionId))).length;
  }

  /** Be told whenever viewers attach, detach or leave (for the desktop's per-session indicator). */
  onViewersChanged(listener: () => void): () => void {
    this.viewerListeners.add(listener);
    return () => { this.viewerListeners.delete(listener); };
  }
}
