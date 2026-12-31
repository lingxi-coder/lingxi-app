/**
 * {@link BridgeClient} — the Node-side WebSocket client that drives the
 * bridge-server (`apps/bridge-server`) over the wire protocol in
 * `./protocol.ts`.
 *
 * Connection lifecycle (mirrors `bridge/src/mcp_endpoint.rs` +
 * `apps/bridge-server/src/server.rs`):
 *
 *   1. {@link BridgeClient.connect} opens `ws://127.0.0.1:<port>/mcp` with the
 *      `mcp` subprotocol and the lockfile `authToken` in the
 *      `X-LingXi-Ide-Authorization` header. The endpoint rejects a
 *      missing/mismatched token with HTTP 401 BEFORE the upgrade completes — so
 *      the token IS the auth (there is no separate post-handshake auth frame).
 *   2. It sends a `Frame::Request { method: "hello", params: ClientHello }` and
 *      awaits the matching `Frame::Response` carrying a {@link ServerHello}. A
 *      MAJOR-version mismatch in EITHER the bridge-envelope or the
 *      client-protocol version refuses the connection (the server replies with
 *      a `BridgeWireError` and bars subsequent commands), so the client
 *      verifies compatibility before proceeding.
 *   3. Subsequent commands ride as `Frame::Request { params: ClientCommand }`.
 *      Inbound `Frame::Event` / `Frame::PermissionRequest` / `Frame::ComputerAccessRequest`
 *      are surfaced through {@link BridgeClient.events} (an `AsyncIterable`) and via the
 *      `'event'` / `'permission'` / `'computerAccess'` listener callbacks.
 */

import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { parseTurnFileState, validTurnFileKeys, type TurnFileKey, type TurnFileState } from './turnFiles.js';
import WebSocket from 'ws';

import {
  BRIDGE_PROTOCOL_VERSION,
  CLIENT_PROTOCOL_VERSION,
  MAX_BRIDGE_FRAME_BYTES,
  validateMediaServiceRequest,
  type AudioCapabilitySnapshotDto,
  type BridgeTraceContext,
  type ClientCommand,
  type ClientEvent,
  type MediaConnectionRequestDto,
  type MediaControlRequestDto,
  type MediaContentDto,
  type MediaDeviceRequestEnvelopeDto,
  type MediaErrorDto,
  type MediaOperationDto,
  type MediaOperationIdDto,
  type MediaResultDto,
  type MediaServiceActionDto,
  type MediaServiceResponseDto,
  type MediaSessionModeDto,
  type ComputerAccessRequestDto,
  type ComputerAccessResponseDto,
  type Frame,
  type DesktopStatus,
  type ImageRefDto,
  type PermissionRequest,
  type PermissionResponseDto,
  type ServerHello,
  type SessionModeDto,
  type PrivatePageServeDto,
  type VisualizationMountDto,
  type VisualizationRefDto,
  type VisualizationRequest,
  type VisualizationRevisionDto,
  type VisualizationServeDto,
  type VisualizationStateWriteDto,
  type VisualizationThemeDto,
} from './protocol.js';
import {
  validateClientEvent,
  validatePermissionScope,
  validateRuntimeSnapshot,
  validateServerHello,
  validatePrivatePageServe,
  validateVisualizationList,
  validateVisualizationMount,
  validateVisualizationServe,
  validateVisualizationStateWrite,
} from './validation.js';
import {
  discoverLatestLockfile,
  discoverLatestLockfileAsync,
  readLockfile,
  readLockfileAsync,
  type Lockfile,
} from './lockfile.js';
import { versionCompatible } from './version.js';
import { isSessionUsageContext, type SessionUsageContext, type SessionUsageRevision } from './sessionUsage.js';
import {
  validateSessionWorkspaceState,
  validateSetWorkingDirectoryResult,
  type SessionWorkspaceState,
  type SetWorkingDirectoryRequest,
  type SetWorkingDirectoryResult,
} from './workspace.js';

/** Literal WS subprotocol the endpoint echoes back on a successful upgrade. */
const WS_SUBPROTOCOL = 'mcp';
/** Auth header the endpoint validates against the lockfile `authToken`. */
const AUTH_HEADER_NAME = 'X-LingXi-Ide-Authorization';

class BridgeRequestTimeout extends Error {}

/** Keep the workspace lease until the retiring socket's writers drain. */
export class TurnFileUnconfirmedError extends Error {}

/** A metadata receipt is private to the socket that captured it. */
export interface SessionMetadataOwner {
  apply(action: 'rename' | 'touch' | 'verify', title?: string): Promise<void>;
  release(): Promise<void>;
}

/** The old socket closed before the server confirmed a metadata operation. */
export class SessionMetadataUnconfirmedError extends Error {
  constructor(cause?: unknown) {
    super('The metadata result is unconfirmed after the connection closed or changed.', { cause });
    this.name = 'SessionMetadataUnconfirmedError';
  }
}

/** An inbound event was rejected before delivery to any consumer. */
export class BridgeEventValidationError extends Error {
  constructor(readonly eventType: string | undefined, cause: unknown) {
    super(`bridge: invalid inbound client event (${cause instanceof Error ? cause.message : String(cause)})`, { cause });
    this.name = 'BridgeEventValidationError';
  }
}

function mediaServiceError(error: MediaErrorDto): Error {
  const result = new Error(`${error.kind}: ${error.message}`);
  result.name = `MediaServiceError:${error.kind}`;
  return result;
}

function validateMediaSessionModes(modes: MediaSessionModeDto[]): MediaSessionModeDto[] {
  if (modes.length > 3 || new Set(modes).size !== modes.length
    || modes.some((mode) => mode !== 'audio' && mode !== 'video' && mode !== 'audio_video')) {
    throw new Error('invalid native media session mode inventory');
  }
  return [...modes];
}

/** Options for constructing a {@link BridgeClient}. */
export interface BridgeClientOptions {
  /**
   * Path to a specific `<port>.lock` discovery file. If omitted, the newest
   * lockfile in `lockfileDir` (or `~/.lingxi/bridge`) is auto-discovered.
   */
  lockfilePath?: string;
  /** Directory to scan for lockfiles when `lockfilePath` is omitted. */
  lockfileDir?: string;
  /** Override the discovered host (defaults to `127.0.0.1`). */
  host?: string;
  /** Human-readable client identifier sent in the {@link ClientHello}. */
  clientName?: string;
  /** Initial device capabilities; omitted until the device service is known. */
  audioCapabilities?: AudioCapabilitySnapshotDto;
  /** Exact modes exposed by the native duplex MediaDeviceSession adapter. */
  mediaSessionModes?: MediaSessionModeDto[];
  /** Handshake timeout in milliseconds (default 10_000). */
  handshakeTimeoutMs?: number;
}

/** Typed listener surface for a {@link BridgeClient}. */
export interface BridgeClientEvents {
  /** Never journal or forward this private snapshot to a remote chat. */
  desktopStatus: (update: DesktopStatus | undefined) => void;
  /** A Next prompt was consumed by the current turn and will never start its own. */
  promptIncorporated: (turnId: number) => void;
  event: (event: ClientEvent) => void;
  permission: (request: PermissionRequest) => void;
  computerAccess: (request: ComputerAccessRequestDto) => void;
  /** Host-private route negotiation event; never part of the general event stream. */
  mediaConnectionRequest: (request: MediaConnectionRequestDto) => void;
  /** Host-private native lease callback; never part of the general event stream. */
  mediaDeviceRequest: (request: MediaDeviceRequestEnvelopeDto) => void;
  /** Host-private playback barrier; never part of the general event stream. */
  mediaControlRequest: (request: MediaControlRequestDto) => void;
  close: (code: number, reason: string) => void;
  error: (err: Error) => void;
}

interface QueueWaiter {
  owner: symbol;
  resolve: (result: IteratorResult<ClientEvent>) => void;
  reject: (err: Error) => void;
}

interface PendingMediaServiceRequest {
  socket: WebSocket | null;
  resolve: (response: MediaServiceResponseDto) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * A Node-side client for one bridge-server connection.
 *
 * Construct, then `await connect()`. After a successful connect, drive turns
 * with {@link sendPrompt} and consume the live feed via
 * `for await (const ev of client.events()) { … }` or the `'event'` listener.
 */
/** What an outbound frame is FOR, for the size error's message. */
function frameMethod(frame: Frame): string {
  const payload = (frame as { payload?: { method?: unknown } }).payload;
  return typeof payload?.method === 'string' ? payload.method : frame.type;
}

/**
 * The error an outbound frame too large for the engine's reader must produce
 * HERE, or `null` when it fits.
 *
 * Sending it anyway is not a rejected command: the engine's WebSocket read
 * yields `Err(Capacity(MessageTooLong))`, `run_frame_pump` breaks, and
 * `BridgeConnection::close_connection` aborts the active turn and drains every
 * broker — every session on the connection dies because one payload was
 * oversized. Refusing it here costs the one command instead.
 *
 * This is a backstop, not the place a caller should discover its limits: a
 * payload bound derived from {@link MAX_BRIDGE_FRAME_BYTES} (see
 * `apps/electron/src/shared/audioResponse.ts`) lets the caller answer with a
 * real, typed failure long before a frame gets here.
 */
export function frameSizeError(serialized: string, method: string): Error | null {
  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (bytes <= MAX_BRIDGE_FRAME_BYTES) return null;
  return new Error(
    `bridge frame for "${method}" is too large to send: ${bytes} bytes, `
    + `over the engine's ${MAX_BRIDGE_FRAME_BYTES}-byte read limit`,
  );
}

export class BridgeClient extends EventEmitter {
  private readonly opts: BridgeClientOptions;
  private ws: WebSocket | null = null;
  private desktopSocket?: WebSocket | null;
  private withdrawalSocket?: WebSocket;
  private readonly nextPromptRequests = new Map<number, number>();
  private lockfile: Lockfile | null = null;
  private serverHello: ServerHello | null = null;

  /** Monotonic correlation id for outbound `Frame::Request`s. */
  private nextRequestId = 1;
  private connectionGeneration = 0;

  /** Buffered inbound events + parked async-iterator waiters. */
  private eventQueue: ClientEvent[] = [];
  private readonly eventWaiters: QueueWaiter[] = [];
  private eventStreams = new Set<symbol>();
  private streamClosed = false;
  private streamGeneration = 0;

  /** Pending `Frame::Response` correlators keyed by request id. */
  private readonly pendingResponses = new Map<
    number,
    { socket: WebSocket | null; resolve: (result: unknown) => void; reject: (err: Error) => void }
  >();

  /** Correlates private app-scoped MediaService command/response events. */
  private readonly pendingMediaService = new Map<string, PendingMediaServiceRequest>();

  constructor(opts: BridgeClientOptions = {}) {
    super();
    this.opts = opts;
  }

  // ── Typed event emitter overrides ──────────────────────────────────────────

  override on<E extends keyof BridgeClientEvents>(event: E, listener: BridgeClientEvents[E]): this {
    return super.on(event, listener as (...args: unknown[]) => void);
  }

  override once<E extends keyof BridgeClientEvents>(
    event: E,
    listener: BridgeClientEvents[E],
  ): this {
    return super.once(event, listener as (...args: unknown[]) => void);
  }

  /** Execute one typed operation against the bridge connection's bound session owner. */
  async executeMedia(
    operation: MediaOperationDto,
    limits: { timeout_budget_ms?: number; max_payload_bytes?: number } = {},
  ): Promise<{ operation_id: MediaOperationIdDto; incarnation: string; result: MediaResultDto }> {
    const action: MediaServiceActionDto = { type: 'execute', operation, ...limits };
    const budget = limits.timeout_budget_ms ?? (operation.type === 'wait' ? operation.timeout_ms : 30_000);
    const timeoutMs = Math.min(budget + 5_000, 3_605_000);
    const response = await this.requestMediaService(action, timeoutMs);
    const result = response.result;
    if (result?.type !== 'operation') throw new Error('bridge media service returned the wrong result type');
    return { operation_id: result.operation_id, incarnation: result.incarnation, result: result.result };
  }

  /** Read a host-owned media asset after the bound session owner is checked. */
  async readMedia(mediaRef: string): Promise<MediaContentDto> {
    const response = await this.requestMediaService({ type: 'read_media', media_ref: mediaRef }, 30_000);
    const result = response.result;
    if (result?.type !== 'content') throw new Error('bridge media service returned the wrong result type');
    return result.content;
  }

  /** Cancel one owner-checked media operation. */
  async cancelMedia(operationId: MediaOperationIdDto, incarnation: string): Promise<void> {
    const response = await this.requestMediaService({ type: 'cancel', operation_id: operationId, incarnation }, 30_000);
    if (response.result?.type !== 'cancelled') throw new Error('bridge media service did not confirm cancellation');
  }

  /** Update product-owned audio settings on the authenticated host connection. */
  async updateMediaAudioSettings(configurationJson: string): Promise<void> {
    const response = await this.requestMediaService({ type: 'update_audio_settings', configuration_json: configurationJson }, 30_000);
    if (response.result?.type !== 'settings_updated') throw new Error('bridge media host did not confirm audio settings');
  }

  /** Register one approved Remote Control route for this authenticated session owner. */
  async registerMediaConnection(
    connectionId: string,
    label: string,
    supportedModes: readonly MediaSessionModeDto[],
    sourceKinds: readonly ('microphone' | 'camera' | 'screen')[],
  ): Promise<void> {
    const response = await this.requestMediaService({
      type: 'register_connection',
      connection_id: connectionId,
      label,
      supported_modes: [...supportedModes],
      source_kinds: [...sourceKinds],
    }, 30_000);
    if (response.result?.type !== 'connection_updated') throw new Error('bridge media connector did not confirm route registration');
  }

  /** Remove one route from this authenticated session owner after revocation or detach. */
  async unregisterMediaConnection(connectionId: string): Promise<void> {
    const response = await this.requestMediaService({ type: 'unregister_connection', connection_id: connectionId }, 30_000);
    if (response.result?.type !== 'connection_updated') throw new Error('bridge media connector did not confirm route removal');
  }

  private requestMediaService(action: MediaServiceActionDto, timeoutMs: number): Promise<MediaServiceResponseDto> {
    const request = validateMediaServiceRequest({ request_id: randomUUID(), action });
    return new Promise<MediaServiceResponseDto>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingMediaService.delete(request.request_id);
        reject(new Error('bridge media service request timed out'));
      }, timeoutMs);
      this.pendingMediaService.set(request.request_id, { socket: this.ws, resolve, reject, timer });
      try {
        this.sendCommand({ type: 'media_service_request', request });
      } catch (error) {
        clearTimeout(timer);
        this.pendingMediaService.delete(request.request_id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private acceptMediaServiceResponse(response: MediaServiceResponseDto): void {
    const pending = this.pendingMediaService.get(response.request_id);
    if (!pending || pending.socket !== this.ws) return;
    this.pendingMediaService.delete(response.request_id);
    clearTimeout(pending.timer);
    if (response.error) pending.reject(mediaServiceError(response.error));
    else pending.resolve(response);
  }

  override emit<E extends keyof BridgeClientEvents>(
    event: E,
    ...args: Parameters<BridgeClientEvents[E]>
  ): boolean {
    return super.emit(event, ...args);
  }

  // ── Lockfile discovery ──────────────────────────────────────────────────────

  /**
   * Resolve the lockfile this client will connect through — either the explicit
   * `lockfilePath`, or the newest lockfile under `lockfileDir`/`~/.lingxi/bridge`.
   * Throws if none is found.
   */
  resolveLockfile(): Lockfile {
    if (this.opts.lockfilePath) {
      return readLockfile(this.opts.lockfilePath);
    }
    const found = discoverLatestLockfile(this.opts.lockfileDir);
    if (!found) {
      const where = this.opts.lockfileDir ?? '~/.lingxi/bridge';
      throw new Error(`no bridge lockfile found under ${where}`);
    }
    return found;
  }

  async resolveLockfileAsync(): Promise<Lockfile> {
    if (this.opts.lockfilePath) return readLockfileAsync(this.opts.lockfilePath);
    const found = await discoverLatestLockfileAsync(this.opts.lockfileDir);
    if (!found) {
      const where = this.opts.lockfileDir ?? '~/.lingxi/bridge';
      throw new Error(`no bridge lockfile found under ${where}`);
    }
    return found;
  }

  /** The discovered/parsed lockfile (available after {@link connect}). */
  get discoveredLockfile(): Lockfile | null {
    return this.lockfile;
  }

  /** The verified {@link ServerHello} (available after {@link connect}). */
  get hello(): ServerHello | null {
    return this.serverHello;
  }

  // ── Connect + handshake ─────────────────────────────────────────────────────

  /**
   * Open the WebSocket, present the lockfile auth token, exchange hellos, and
   * verify version compatibility. Resolves once the {@link ServerHello} is
   * accepted; rejects on auth failure, transport error, or version mismatch.
   */
  async connect(capturedLockfile?: Lockfile): Promise<ServerHello> {
    const generation = ++this.connectionGeneration;
    // This capture belongs only to this connection attempt. Later connects
    // discover afresh rather than reusing an earlier token or process identity.
    const captured = capturedLockfile && structuredClone(capturedLockfile);
    try {
      return await this.connectInternal(generation, captured);
    } catch (error) {
      if (generation !== this.connectionGeneration) throw error;
      this.closeStream();
      // A rejected hello must not leave an incompatible open connection.
      if (this.ws?.readyState === WebSocket.OPEN) this.ws.close();
      throw error;
    }
  }

  private async connectInternal(generation: number, capturedLockfile?: Lockfile): Promise<ServerHello> {
    if (capturedLockfile && this.opts.lockfilePath && capturedLockfile.path !== this.opts.lockfilePath) {
      throw new Error('Captured bridge lockfile belongs to a different connection endpoint.');
    }
    const lockfile = capturedLockfile ?? await this.resolveLockfileAsync();
    if (generation !== this.connectionGeneration) throw new Error('Bridge connection was replaced while discovering its endpoint.');
    this.lockfile = lockfile;

    const host = this.opts.host ?? '127.0.0.1';
    const url = `ws://${host}:${lockfile.port}/mcp`;

    const ws = new WebSocket(url, [WS_SUBPROTOCOL], {
      headers: { [AUTH_HEADER_NAME]: lockfile.body.authToken },
      maxPayload: MAX_BRIDGE_FRAME_BYTES,
    });
    // Discovery can finish before the old peer closes. End its feed now,
    // but let the actual socket close settle its in-flight writes.
    if (this.ws) {
      this.closeStream();
      this.ws.close();
    }
    this.serverHello = null;
    if (this.streamClosed) {
      // Old iterators keep their closed feed and any remaining backlog. The
      // replacement gets independent ownership, including after an old socket
      // closes while asynchronous discovery is pending.
      ++this.streamGeneration;
      this.eventQueue = [];
      this.eventStreams = new Set();
      this.streamClosed = false;
    }
    this.desktopSocket = undefined;
    this.withdrawalSocket = undefined;
    this.nextPromptRequests.clear();
    this.ws = ws;

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.off('open', onOpen);
        reject(new Error('bridge connect timed out'));
        // Closing a CONNECTING WebSocket emits an asynchronous error.
        // Keep the one-shot listener installed to consume it.
        ws.close();
      }, 10_000);
      timer.unref?.();
      const onOpen = () => {
        clearTimeout(timer);
        ws.off('error', onError);
        resolve();
      };
      const onError = (err: Error) => {
        clearTimeout(timer);
        ws.off('open', onOpen);
        // close() may already have invalidated this attempt's generation.
        // No steady-state close handler exists until the socket opens.
        if (this.ws === ws) this.closeStream();
        reject(new Error(`bridge connect failed: ${err.message}`));
      };
      ws.once('open', onOpen);
      ws.once('error', onError);
    });

    if (generation !== this.connectionGeneration) {
      ws.close();
      throw new Error('Bridge connection was replaced while opening.');
    }

    // Wire the steady-state message/close/error handlers now that we are open.
    ws.on('message', (data: WebSocket.RawData) => this.onMessage(data, ws));
    ws.on('close', (code: number, reason: Buffer) => this.onClose(code, reason.toString(), ws));
    ws.on('error', (err: Error) => { if (this.ws === ws) this.emit('error', err); });

    try {
      const hello = await this.handshake();
      if (generation !== this.connectionGeneration) {
        throw new Error('Bridge connection was replaced during handshake.');
      }
      this.serverHello = hello;
      return hello;
    } catch (error) {
      // Retire the socket whose handshake failed, even if another connection
      // has replaced it. Never close that replacement from this continuation.
      ws.close();
      throw error;
    }
  }

  /** Send the {@link ClientHello} and verify the {@link ServerHello} reply. */
  private async handshake(): Promise<ServerHello> {
    const clientHello = {
      protocol_version: BRIDGE_PROTOCOL_VERSION,
      client_name: this.opts.clientName ?? 'lingxi-bridge-client/0.1.0',
      capabilities: {
        supports_streaming: true,
        supports_tools: true,
        supports_skills: true,
        supports_commands: true,
        client_protocol_version: CLIENT_PROTOCOL_VERSION,
        ...(this.opts.audioCapabilities === undefined ? {} : { audio: this.opts.audioCapabilities }),
        ...(this.opts.mediaSessionModes === undefined
          ? {}
          : { media_session_modes: validateMediaSessionModes(this.opts.mediaSessionModes) }),
      },
    };

    const result = await this.request('hello', clientHello, this.opts.handshakeTimeoutMs ?? 10_000);
    let hello: ServerHello;
    try {
      hello = validateServerHello(result);
    } catch (error) {
      throw new Error(`bridge handshake: malformed ServerHello (${error instanceof Error ? error.message : String(error)})`);
    }

    if (!versionCompatible(BRIDGE_PROTOCOL_VERSION, hello.protocol_version)) {
      throw new Error(
        `bridge handshake: incompatible bridge protocol version (client ${BRIDGE_PROTOCOL_VERSION}, server ${hello.protocol_version})`,
      );
    }
    const serverClientProto = hello.capabilities?.client_protocol_version ?? '';
    if (!versionCompatible(CLIENT_PROTOCOL_VERSION, serverClientProto)) {
      throw new Error(
        `bridge handshake: incompatible client-protocol version (client ${CLIENT_PROTOCOL_VERSION}, server ${serverClientProto})`,
      );
    }
    return hello;
  }

  // ── Outbound frames ─────────────────────────────────────────────────────────

  /**
   * Send a `Frame::Request` and await the matching `Frame::Response`. The server
   * matches `hello` and product scope/snapshot requests specially;
   * other methods decode `params` as a {@link ClientCommand}.
   */
  private request(
    method: string,
    params: unknown,
    timeoutMs: number | null = 30_000,
    accept?: (result: unknown) => void,
    signal?: AbortSignal,
    traceContext?: BridgeTraceContext,
  ): Promise<unknown> {
    const id = this.nextRequestId++;
    const frame: Frame = { type: 'request', payload: { id, method, params, ...this.traceFields(traceContext) } };

    return new Promise<unknown>((resolve, reject) => {
      const aborted = () => {
        this.pendingResponses.delete(id);
        cleanup();
        reject(new Error(`bridge request "${method}" was aborted`));
      };
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', aborted);
      };
      const timer = timeoutMs === null ? undefined : setTimeout(() => {
        this.pendingResponses.delete(id);
        cleanup();
        reject(new BridgeRequestTimeout(`bridge request "${method}" (id=${id}) timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      if (signal?.aborted) { aborted(); return; }
      signal?.addEventListener('abort', aborted, { once: true });

      this.pendingResponses.set(id, {
        socket: this.ws,
        resolve: (r) => {
          cleanup();
          try {
            // Apply authoritative snapshots inside the response boundary,
            // before later live frames can overtake a Promise continuation.
            accept?.(r);
            resolve(r);
          } catch (error) {
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        },
        reject: (e) => {
          cleanup();
          reject(e);
        },
      });

      try {
        this.sendFrame(frame);
      } catch (err) {
        cleanup();
        this.pendingResponses.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** Read the authenticated product runtime roster as one correlated response. */
  requestRuntimeSnapshot(accept?: (events: readonly ClientEvent[]) => void): Promise<ClientEvent[]> {
    let events: ClientEvent[] = [];
    return this.request('desktop_runtime_snapshot', { type: 'list_session_agents' }, 30_000, (result) => {
      events = validateRuntimeSnapshot(result);
      accept?.(events);
    }).then(() => events);
  }

  /** Move the owned session after the engine validates permissions and trust. */
  async setWorkingDirectory(request: SetWorkingDirectoryRequest): Promise<SetWorkingDirectoryResult> {
    return validateSetWorkingDirectoryResult(await this.request('set_cwd', request));
  }

  async addWorkingDirectory(path: string): Promise<SessionWorkspaceState> {
    return validateSessionWorkspaceState(await this.request('add_directory', { path }));
  }

  async getWorkspaceState(): Promise<SessionWorkspaceState> {
    return validateSessionWorkspaceState(await this.request('workspace_state', {}));
  }

  async getSessionUsageContext(revision: SessionUsageRevision): Promise<SessionUsageContext> {
    const value = await this.request('session_usage_context', revision);
    if (!isSessionUsageContext(value)) throw new Error('Invalid session context report');
    return value;
  }

  /** A branch is a durable write. Do not replay it on reconnect or on a local timer. */
  async branchSession(sessionId: string, messageUuid: string, mode: SessionModeDto) {
    const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
    if (!uuid.test(sessionId) || !uuid.test(messageUuid) || (mode !== 'chat' && mode !== 'code')) {
      throw new Error('Invalid branch source.');
    }
    const socket = this.ws;
    const source = { session_id: sessionId.toLowerCase(), message_uuid: messageUuid.toLowerCase(), mode };
    const value = await this.request('session_branch', source, null);
    const result = value as Record<string, unknown> | null;
    if (!socket || socket !== this.ws || socket.readyState !== WebSocket.OPEN
      || !result || result.source_session_id !== source.session_id || result.message_uuid !== source.message_uuid
      || result.mode !== mode || typeof result.session_id !== 'string' || !uuid.test(result.session_id)
      || result.session_id.toLowerCase() === source.session_id || typeof result.transcript_path !== 'string'
      || !isAbsolute(result.transcript_path) || result.transcript_path.includes('\0')) {
      throw new Error('Invalid session branch response.');
    }
    return { sessionId: result.session_id.toLowerCase(), transcriptPath: result.transcript_path };
  }

  /** Bind metadata work to this socket, never to a later reconnection. */
  async captureSessionMetadataOwner(source: { sessionId: string; transcriptPath: string; sessionMode: 'chat' | 'code' }):
    Promise<SessionMetadataOwner> {
    const socket = this.ws;
    if (!socket || socket.readyState !== WebSocket.OPEN) throw new Error('Session metadata requires a connected owner.');
    // The client knows the token even if the capture response is lost. The
    // server reserves it before starting I/O, so release can cancel a still
    // pending capture without leaving a late result in the connection quota.
    const receipt = randomUUID();
    let releaseRequested = false, released = false;
    let pendingRelease: Promise<void> | undefined;
    const connected = () => this.ws === socket && socket.readyState === WebSocket.OPEN;
    const validResult = (result: unknown) => result && typeof result === 'object' && !Array.isArray(result)
      && (result as { ok?: unknown }).ok === true;
    const owner: SessionMetadataOwner = {
      apply: async (action, title) => {
        if (releaseRequested) throw new Error('The session metadata owner was released.');
        if (!connected()) throw new Error('The session metadata connection changed.');
        // A local deadline cannot prove that the server's durable append has
        // drained. Keep the owning runtime leased until the actual response or
        // this socket closes, including after the renderer leaves the dialog.
        try {
          const result = await this.request('session_metadata', { action, receipt, ...(title === undefined ? {} : { title }) }, null);
          if (!connected()) throw new SessionMetadataUnconfirmedError();
          if (!validResult(result)) throw new Error('Invalid session metadata response.');
        } catch (error) {
          if (!connected() && !(error instanceof SessionMetadataUnconfirmedError)) throw new SessionMetadataUnconfirmedError(error);
          throw error;
        }
      },
      release: () => {
        releaseRequested = true;
        if (released) return Promise.resolve();
        if (pendingRelease) return pendingRelease;
        // A replaced or closed connection discards its own server receipts.
        if (!connected()) { released = true; return Promise.resolve(); }
        const pending = this.request('session_metadata', { action: 'release', receipt }, 5_000).then(result => {
          if (!connected()) { released = true; return; }
          if (!validResult(result)) throw new Error('Invalid session metadata release response.');
          released = true;
        }).catch(error => {
          if (!connected()) { released = true; return; }
          throw error;
        }).finally(() => { if (pendingRelease === pending) pendingRelease = undefined; });
        pendingRelease = pending;
        return pending;
      },
    };
    try {
      const captured = await this.request('session_metadata', { action: 'capture', ...source, receipt });
      if (!connected()) throw new Error('The metadata capture connection changed.');
      if (!captured || typeof captured !== 'object' || Array.isArray(captured)
        || (captured as { receipt?: unknown }).receipt !== receipt) {
        throw new Error('Invalid session metadata capture response.');
      }
      return owner;
    } catch (error) {
      // No result is exposed to the caller on failure, so reclaim the known
      // token here. The first request is sent synchronously before rejecting.
      void (async () => {
        for (let attempt = 0; attempt < 3; attempt++) {
          try { await owner.release(); return; } catch { /* retry on this socket */ }
        }
      })();
      throw error;
    }
  }

  async turnFileStates(sessionId: string, entries: TurnFileKey[]): Promise<TurnFileState[]> {
    if (!validTurnFileKeys(entries)) throw new Error('Invalid snapshot keys');
    const socket = this.ws;
    if (!socket || socket.readyState !== WebSocket.OPEN) throw new Error('Turn files require a connected owner');
    const result = await this.request('desktop_turn_files', {
      session_id: sessionId, entries: entries.map(({ snapshot, ids }) => ({ snapshot, ids })),
    });
    if (socket !== this.ws || !Array.isArray(result) || result.length !== entries.length) throw new Error('Invalid snapshot batch');
    return result.map(parseTurnFileState);
  }

  /** A lost mutation response is reconciled by a read on the same FIFO.
   * Never send a second write. If both deadlines expire, retire the socket
   * so the host can obtain a reconnect/drain proof instead of guessing. */
  async turnFiles(sessionId: string, snapshot: string, ids: string[], action: 'state' | 'undo' | 'redo',
    onSlow?: () => void): Promise<TurnFileState> {
    if (!validTurnFileKeys([{ snapshot, ids }])) throw new Error('Invalid snapshot keys');
    const socket = this.ws;
    if (!socket || socket.readyState !== WebSocket.OPEN) throw new Error('Turn files require a connected owner');
    const current = () => socket === this.ws && socket.readyState === WebSocket.OPEN;
    const key = { session_id: sessionId, snapshot, ids };
    const mutation = action !== 'state';
    const params = mutation ? { ...key, operation_id: randomUUID(), action } : { ...key, action };
    let response: unknown;
    try {
      response = await this.request('desktop_turn_files', params, 30_000);
    } catch (error) {
      if (!mutation) throw error;
      if (!current()) throw new TurnFileUnconfirmedError('Turn file owner disconnected', { cause: error });
      if (!(error instanceof BridgeRequestTimeout)) throw error;
      try { onSlow?.(); } catch { /* Diagnostics must not release the writer. */ }
      try {
        if (!current()) throw new Error('Turn file owner changed');
        response = await this.request('desktop_turn_files', { ...params, action: 'state' }, 30_000);
      } catch (cause) {
        // A synchronous failure to send the probe is not a drain proof either.
        if (current()) socket.terminate();
        throw new TurnFileUnconfirmedError('Turn file receipt unavailable', { cause });
      }
    }
    if (!current()) throw new Error('Turn file owner changed');
    return parseTurnFileState(response);
  }

  async restoreWorkspaceControls(snapshot: string): Promise<void> {
    if (typeof snapshot !== 'string' || snapshot.length === 0 || snapshot.length > 16_384) throw new Error('invalid runtime controls snapshot');
    const result = await this.request('restore_workspace_controls', { snapshot });
    if (!result || typeof result !== 'object' || (result as { status?: unknown }).status !== 'ok') throw new Error('invalid runtime controls restore response');
  }

  /** Read a committed recent display baseline; never performs a session resume. */
  captureTranscriptCheckpoint(sessionId: string): Promise<Extract<ClientEvent, { type: 'session_resumed' }>> {
    return this.readTranscriptDisplay('desktop_transcript_checkpoint', sessionId, { session_id: sessionId });
  }

  /** Read the selected cold resume's display excerpt without completing the resume. */
  async captureColdResumePreview(sessionId: string, transcriptPath: string, expectedMode: 'chat' | 'code',
    signal: AbortSignal): Promise<Extract<ClientEvent, { type: 'session_resumed' }>> {
    const event = await this.readTranscriptDisplay('desktop_cold_resume_preview', sessionId,
      { session_id: sessionId, transcript_path: transcriptPath, expected_mode: expectedMode }, signal);
    if (event.mode !== expectedMode) throw new Error('Invalid transcript preview mode.');
    return event;
  }

  private async readTranscriptDisplay(method: 'desktop_transcript_checkpoint' | 'desktop_cold_resume_preview', sessionId: string,
    params: { session_id: string; transcript_path?: string; expected_mode?: 'chat' | 'code' },
    signal?: AbortSignal): Promise<Extract<ClientEvent, { type: 'session_resumed' }>> {
    const socket = this.ws;
    if (!socket || socket.readyState !== WebSocket.OPEN) throw new Error('Transcript checkpoints require a connected owner.');
    const result = await this.request(method, params, 30_000, undefined, signal);
    if (this.ws !== socket || socket.readyState !== WebSocket.OPEN) throw new Error('The transcript checkpoint connection changed.');
    const event = validateClientEvent(result);
    if (event.type !== 'session_resumed' || event.session_id !== sessionId) throw new Error('Invalid transcript checkpoint owner.');
    if (event.messages.some(message => !message || typeof message !== 'object'
      || typeof message.role !== 'string' || !Array.isArray(message.blocks)
      || message.blocks.some(block => !block || typeof block !== 'object' || typeof block.type !== 'string'))) {
      throw new Error('Invalid transcript checkpoint messages.');
    }
    return event;
  }

  async resumeSessionFromTranscript(sessionId: string, transcriptPath: string, expectedMode: 'chat' | 'code',
    signal?: AbortSignal, pageDisplay = false): Promise<{ historyBefore?: string; historyOverview?: Extract<ClientEvent, { type: 'session_resumed' }>['messages'] } | void> {
    // The Desktop resume owner pauses its deadline for live tool interactions.
    // Its signal replaces the fixed request deadline only for that owner.
    const result = await this.request('resume_selected_session', {
      session_id: sessionId, transcript_path: transcriptPath, expected_mode: expectedMode,
      ...(pageDisplay ? { page_display: true } : {}),
    },
      signal ? null : 30_000, undefined, signal);
    if (!result || typeof result !== 'object' || (result as { status?: unknown }).status !== 'ok') {
      throw new Error('invalid selected session resume response');
    }
    const { history_before: before, history_overview: overview } = result as { history_before?: unknown; history_overview?: unknown };
    if (before == null && overview === undefined) return;
    if (!pageDisplay || (before != null && (typeof before !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/iu.test(before)))) {
      throw new Error('invalid selected session resume history cursor');
    }
    const historyOverview = overview === undefined ? undefined
      : validateClientEvent({ type: 'session_resumed', session_id: sessionId, mode: expectedMode, messages: overview });
    if (historyOverview && historyOverview.type !== 'session_resumed') throw new Error('invalid selected session overview');
    return { historyBefore: before ?? undefined, historyOverview: historyOverview?.messages };
  }

  /** Read immutable SDK ownership while this permission ask is still pending. */
  async requestPermissionScope(requestId: number): Promise<{
    request_id: number; background_owned: boolean;
  } | null> {
    if (!Number.isSafeInteger(requestId) || requestId < 0) throw new Error('invalid permission request id');
    return validatePermissionScope(
      await this.request('permission_request_scope', { request_id: requestId }), requestId,
    );
  }

  /** Fire-and-forget a {@link ClientCommand} as a `Frame::Request` (no reply awaited). */
  sendCommand(command: ClientCommand, traceContext?: BridgeTraceContext): void {
    const id = this.nextRequestId++;
    this.sendFrame({ type: 'request', payload: { id, method: command.type, params: command, ...this.traceFields(traceContext) } });
  }

  private traceFields(traceContext?: BridgeTraceContext) {
    // Bound and validate metadata independently of command content. Invalid
    // observability input never prevents the user's command from running.
    const validContext = traceContext && /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/.test(traceContext.traceparent)
      && !/^00-0{32}-/.test(traceContext.traceparent) && !/-0{16}-/.test(traceContext.traceparent)
      && (traceContext.tracestate === undefined || (traceContext.tracestate.length <= 512 && !/[\r\n]/.test(traceContext.tracestate)))
      ? traceContext : undefined;
    return validContext ? { trace_context: { traceparent: validContext.traceparent,
        ...(validContext.tracestate ? { tracestate: validContext.tracestate } : {}) } } : {};
  }

  /** Only send a task after this socket has demonstrated support for both
   * private status events and an ordered stop receipt. No task data in this request. */
  async ensureDesktopSupport(): Promise<void> {
    const socket = this.ws;
    if (this.desktopSocket === socket) return;
    const info = await this.request('desktop_assistance', { action: 'capabilities' }, 3000) as
      { events?: boolean; ordered_stop?: boolean } | null;
    if (this.ws !== socket || info?.events !== true || info.ordered_stop !== true)
      throw new Error('Desktop supervision unavailable');
    this.desktopSocket = socket;
  }

  /** Private Desktop host controls. Never fall back to send_prompt on an older server. */
  startDesktopTurn(sessionId: string, turnId: number, text: string, observeOnly: boolean, admitted: () => void, trace?: BridgeTraceContext): Promise<void> {
    if (this.desktopSocket !== this.ws) throw new Error('Desktop supervision unavailable');
    return this.request('desktop_assistance', {
      action: 'start', session_id: sessionId, turn_id: turnId, text, observe_only: observeOnly, events: true,
    }, 8000, result => {
      const ack = result as { accepted?: number; events?: boolean } | null;
      if (ack?.accepted !== turnId || ack.events !== true) throw new Error('Desktop turn not admitted');
      admitted();
    }, undefined, trace).then(() => undefined);
  }

  async renewDesktop(turnId: number): Promise<void> {
    const ack = await this.request('desktop_assistance', { action:'renew', turn_id:turnId }, 3000);
    if ((ack as {renewed?:number})?.renewed !== turnId) throw new Error('Desktop lease expired');
  }

  async stopDesktop(turnId: number): Promise<boolean> {
    const ack = await this.request('desktop_assistance', { action:'stop', turn_id:turnId }, 3000) as {turn_id?:number; inactive?:boolean};
    if (ack?.turn_id !== turnId || typeof ack.inactive !== 'boolean') throw new Error('Desktop stop unconfirmed');
    return ack.inactive;
  }

  async decideDesktop(turnId: number, id: number, allow: boolean): Promise<void> {
    const result = await this.request('desktop_assistance', { action: 'decide', turn_id: turnId, id, allow }, 5000);
    if ((result as { decided?: unknown })?.decided !== id) throw new Error('Desktop action expired');
  }

  /** Revoke reporting in this authenticated private host without interrupting its turn. */
  async disableTelemetry(): Promise<void> {
    await this.request('telemetry_disable', {});
  }

  private sendFrame(frame: Frame): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('bridge client not connected');
    }
    const serialized = JSON.stringify(frame);
    // Last line of defence, deliberately BEFORE the socket: see
    // `frameSizeError` for why an oversize frame costs the whole connection.
    const oversize = frameSizeError(serialized, frameMethod(frame));
    if (oversize) throw oversize;
    if (frameMethod(frame) === 'realtime_audio_input' && this.ws.bufferedAmount + Buffer.byteLength(serialized) > 512 * 1024) {
      throw new Error('Realtime audio input queue is full; restart the audio session');
    }
    this.ws.send(serialized);
  }

  // ── High-level command helpers ──────────────────────────────────────────────

  /** Submit a user prompt to drive a turn ({@link ClientCommand} `send_prompt`). */
  sendPrompt(
    text: string,
    opts: { images?: ImageRefDto[]; turnId?: number; visualizationContext?: VisualizationRefDto; traceContext?: BridgeTraceContext;
      queuePriority?: 'now' | 'next' | 'later' } = {},
  ): void {
    const command: ClientCommand = {
      type: 'send_prompt',
      text,
      images: opts.images ?? [],
    };
    if (opts.turnId !== undefined) {
      command.turn_id = opts.turnId;
    }
    if (opts.visualizationContext !== undefined) {
      command.visualization_context = opts.visualizationContext;
    }
    // Desktop-only scheduling metadata accompanies a tracked text command.
    // Keep the default wire form for other clients and structured prompts.
    if (opts.turnId && !command.images.length && !opts.visualizationContext &&
        (opts.queuePriority === 'now' || opts.queuePriority === 'next' || opts.queuePriority === 'later')) {
      const id = this.nextRequestId++;
      this.sendFrame({ type: 'request', payload: { id, method: command.type,
        params: { ...command, queue_priority: opts.queuePriority }, ...this.traceFields(opts.traceContext) } });
      if (opts.queuePriority === 'next') this.nextPromptRequests.set(opts.turnId, id);
    } else {
      this.sendCommand(command, opts.traceContext);
    }
  }

  // ── Inline visualization host (correlated `visualization` requests) ─────────

  private visualization(params: VisualizationRequest, timeoutMs = 15_000): Promise<unknown> {
    return this.request('visualization', params, timeoutMs);
  }

  /** Authorize a mount; `null` means the reference is unavailable here. */
  async visualizationMount(
    sessionId: string,
    reference: VisualizationRefDto,
    theme: VisualizationThemeDto,
    locale: string,
    expanded: boolean,
  ): Promise<VisualizationMountDto | null> {
    return validateVisualizationMount(await this.visualization({
      op: 'mount',
      session_id: sessionId,
      id: reference.id,
      revision: reference.revision,
      theme,
      locale,
      expanded,
    }));
  }

  /** Answer one request of the visualization origin (shell, asset or document). */
  async visualizationServe(path: string): Promise<VisualizationServeDto> {
    return validateVisualizationServe(await this.visualization({ op: 'serve', path }));
  }

  async visualizationSource(sessionId: string, reference: VisualizationRefDto): Promise<{ title: string; html: string } | null> {
    return this.publicationSource(await this.visualization({ op: 'read_source', session_id: sessionId, id: reference.id, revision: reference.revision }));
  }

  /** Compare-and-swap a state write from a live mount. */
  async visualizationWriteState(
    token: string,
    generation: number,
    baseVersion: number,
    modelContent: string,
    privateContent: string,
  ): Promise<VisualizationStateWriteDto> {
    return validateVisualizationStateWrite(await this.visualization({
      op: 'write_state',
      token,
      generation,
      base_version: baseVersion,
      model_content: modelContent,
      private_content: privateContent,
    }));
  }

  /** Retire a mount. */
  async visualizationUnmount(token: string): Promise<void> {
    await this.visualization({ op: 'unmount', token });
  }

  /** Retire every mount of a conversation. */
  async visualizationUnmountSession(sessionId: string): Promise<void> {
    await this.visualization({ op: 'unmount_session', session_id: sessionId });
  }

  /** Stored revisions of a conversation. */
  async visualizationList(sessionId: string): Promise<VisualizationRevisionDto[]> {
    return validateVisualizationList(await this.visualization({ op: 'list', session_id: sessionId }));
  }

  /** Serve one private page on this computer. There is no public URL. */
  async privatePageServe(id: string, revision: number): Promise<PrivatePageServeDto> {
    return validatePrivatePageServe(await this.request('private_page', { op: 'serve', id, revision }));
  }

  async privatePageSource(id: string, revision: number): Promise<{ title: string; html: string } | null> {
    return this.publicationSource(await this.request('private_page', { op: 'read_source', id, revision }));
  }

  private publicationSource(reply: unknown): { title: string; html: string } | null {
    if (reply === null) return null;
    const source = reply as { title?: unknown; html?: unknown };
    if (!source || typeof source.title !== 'string' || typeof source.html !== 'string' || source.html.length > 2 * 1024 * 1024) {
      throw new Error('Invalid page source');
    }
    return { title: source.title, html: source.html };
  }

  /** Third-party notices bundled with the visualization runtime. */
  async visualizationNotices(): Promise<string> {
    const notices = await this.visualization({ op: 'notices' });
    if (typeof notices !== 'string') throw new Error('invalid visualization notices');
    return notices;
  }

  /** True only if the prompt was still queued and was removed before it started. */
  async withdrawQueuedPrompt(turnId: number): Promise<boolean> {
    if (!Number.isSafeInteger(turnId) || turnId <= 0) throw new Error('invalid queued turn id');
    const socket = this.ws;
    if (!socket) throw new Error('Prompt withdrawal requires a connection');
    if (this.withdrawalSocket !== socket) {
      const supported = await this.request('withdraw_queued_prompt', { action: 'capabilities' }, 3000);
      if (supported !== true || this.ws !== socket) throw new Error('Prompt withdrawal unavailable');
      this.withdrawalSocket = socket;
    }
    // The server may have already removed the prompt. Keep the correlation
    // until the receipt arrives or onClose retires this socket's requests.
    const removed = await this.request('withdraw_queued_prompt', { turn_id: turnId }, null);
    if (typeof removed !== 'boolean') throw new Error('invalid queued prompt withdrawal response');
    if (removed && socket === this.ws) this.nextPromptRequests.delete(turnId);
    return removed;
  }

  /** Cancel the in-flight turn (optionally a specific `turnId`). */
  cancel(turnId?: number): void {
    const command: ClientCommand = { type: 'cancel' };
    if (turnId !== undefined) {
      command.turn_id = turnId;
    }
    this.sendCommand(command);
  }

  /** Approve a parked permission request, correlated by `request_id`. */
  approvePermission(
    requestId: number,
    response: PermissionResponseDto = { type: 'allow_once' },
  ): void {
    this.sendCommand({ type: 'approve_permission', request_id: requestId, response });
  }

  /** Deny a parked permission request, correlated by `request_id`. */
  denyPermission(requestId: number): void {
    this.sendCommand({ type: 'deny_permission', request_id: requestId });
  }

  /** Approve a parked `computer` tool `request_access` request, correlated by `request_id`. */
  approveComputerAccess(requestId: number, response: ComputerAccessResponseDto): void {
    this.sendCommand({ type: 'approve_computer_access', request_id: requestId, response });
  }

  /** Deny a parked `computer` tool `request_access` request, correlated by `request_id`. */
  denyComputerAccess(requestId: number): void {
    this.sendCommand({ type: 'deny_computer_access', request_id: requestId });
  }

  /** Answer a parked interactive questionnaire, correlated by `request_id`. */
  answerAskUserQuestion(requestId: number, answers: Record<string, string>): void {
    this.sendCommand({ type: 'answer_ask_user_question', request_id: requestId, answers });
  }

  /** Cancel a parked interactive questionnaire, correlated by `request_id`. */
  cancelAskUserQuestion(requestId: number): void {
    this.sendCommand({ type: 'cancel_ask_user_question', request_id: requestId });
  }

  // ── Inbound frames ──────────────────────────────────────────────────────────

  private onMessage(data: WebSocket.RawData, socket = this.ws): void {
    if (socket !== this.ws) return;
    let frame: Frame;
    try {
      frame = JSON.parse(data.toString()) as Frame;
    } catch (err) {
      this.emit('error', new Error(`bridge: undecodable inbound frame: ${String(err)}`));
      return;
    }

    switch (frame.type) {
      case 'event': {
        let event: ClientEvent;
        try {
          event = validateClientEvent(frame.payload);
        } catch (error) {
          const eventType = frame.payload?.type;
          this.emit('error', new BridgeEventValidationError(
            typeof eventType === 'string' ? eventType : undefined, error,
          ));
          break;
        }
        try {
          if (event.type === 'media_service_response') {
            this.acceptMediaServiceResponse(event.response);
            break;
          }
          if (event.type === 'media_connection_request') {
            this.emit('mediaConnectionRequest', event.request);
            break;
          }
          if (event.type === 'media_device_request') {
            this.emit('mediaDeviceRequest', event.request);
            break;
          }
          if (event.type === 'media_control_request') {
            this.emit('mediaControlRequest', event.request);
            break;
          }
          if (event.type === 'turn_started' && event.turn_id !== undefined) this.nextPromptRequests.delete(event.turn_id);
          if (event.type === 'session_ended') this.nextPromptRequests.clear();
          this.pushEvent(event);
          this.emit('event', event);
        } catch (error) {
          this.emit('error', new Error(`bridge: inbound client event handler failed (${error instanceof Error ? error.message : String(error)})`, { cause: error }));
        }
        break;
      }
      case 'desktop_status': {
        const update = frame.payload;
        const valid = Number.isSafeInteger(update?.turn_id) && update.turn_id > 0
          && (update.ended === true || (update.ended === undefined
            && Number.isSafeInteger(update.blocked) && update.blocked >= 0
            && (update.review === null || (Number.isSafeInteger(update.review?.id) && update.review.id > 0
              && typeof update.review.action === 'string' && /^[a-z_]{1,48}$/.test(update.review.action)
              && typeof update.review.input === 'string' && update.review.input.length <= 768))));
        this.emit('desktopStatus', valid ? update : undefined);
        break;
      }
      case 'permission_request':
        this.emit('permission', frame.payload);
        break;
      case 'computer_access_request':
        this.emit('computerAccess', frame.payload);
        break;
      case 'response': {
        const { id, result, error } = frame.payload;
        const incorporated = (result as { incorporated_turn_id?: unknown } | null)?.incorporated_turn_id;
        if (!error && typeof incorporated === 'number' && Number.isSafeInteger(id)
            && this.nextPromptRequests.get(incorporated) === id) {
          this.nextPromptRequests.delete(incorporated);
          this.emit('promptIncorporated', incorporated);
          break;
        }
        const pending = this.pendingResponses.get(id);
        if (!pending || pending.socket !== socket) {
          break;
        }
        this.pendingResponses.delete(id);
        if (error) {
          pending.reject(new Error(`bridge response error ${error.code}: ${error.message}`));
        } else {
          pending.resolve(result ?? null);
        }
        break;
      }
      // `Frame::Request` is a server-direction violation when received inbound;
      // the server never sends one. Ignore (matches the Rust read loop).
      default:
        break;
    }
  }

  private onClose(code: number, reason: string, socket = this.ws): void {
    if (this.ws === socket) this.nextPromptRequests.clear();
    if (this.desktopSocket === socket) this.desktopSocket = undefined;
    if (this.withdrawalSocket === socket) this.withdrawalSocket = undefined;
    for (const [id, pending] of this.pendingResponses) {
      if (pending.socket !== socket) continue;
      this.pendingResponses.delete(id);
      pending.reject(new Error(`bridge connection closed (code=${code})`));
    }
    for (const [id, pending] of this.pendingMediaService) {
      if (pending.socket !== socket) continue;
      this.pendingMediaService.delete(id);
      clearTimeout(pending.timer);
      pending.reject(new Error('bridge connection closed before media service response'));
    }
    // A delayed close from a previous connection cannot close the replacement's
    // stream or reject its requests and media commands.
    if (socket !== this.ws) return;
    this.closeStream();
    this.emit('close', code, reason);
  }

  // ── Async event stream ──────────────────────────────────────────────────────

  private pushEvent(event: ClientEvent): void {
    // EventEmitter consumers do not request a second, retained copy of every
    // event. Buffer only while an async stream is explicitly subscribed.
    if (this.streamClosed || this.eventStreams.size === 0) return;
    const waiter = this.eventWaiters.shift();
    if (waiter) {
      waiter.resolve({ value: event, done: false });
    } else {
      this.eventQueue.push(event);
    }
  }

  private closeStream(): void {
    this.streamClosed = true;
    for (const waiter of this.eventWaiters) {
      waiter.resolve({ value: undefined, done: true });
    }
    this.eventWaiters.length = 0;
  }

  /**
   * The live inbound {@link ClientEvent} feed as an `AsyncIterable`. Iteration
   * ends when the connection closes. Buffered events are delivered in order;
   * one stream is shared across all consumers (an event goes to whoever is
   * waiting first). Calling this method subscribes immediately; call it before
   * connect/send to retain events arriving before the first `next()`. Events
   * preceding the subscription are not replayed. Returning the last iterator
   * releases its buffered events and disables buffering.
   */
  events(): AsyncIterableIterator<ClientEvent> {
    const self = this;
    const owner = Symbol('bridge event stream');
    const generation = this.streamGeneration;
    const queue = this.eventQueue;
    const streams = this.eventStreams;
    let returned = false;
    streams.add(owner);
    const unsubscribe = () => {
      returned = true;
      streams.delete(owner);
      for (let index = self.eventWaiters.length - 1; index >= 0; index -= 1) {
        if (self.eventWaiters[index].owner === owner) {
          const [waiter] = self.eventWaiters.splice(index, 1);
          waiter.resolve({ value: undefined, done: true });
        }
      }
      if (streams.size === 0) queue.length = 0;
    };
    const iterator: AsyncIterableIterator<ClientEvent> = {
      next(): Promise<IteratorResult<ClientEvent>> {
        if (returned) return Promise.resolve({ value: undefined, done: true });
        const buffered = queue.shift();
        if (buffered !== undefined) {
          return Promise.resolve({ value: buffered, done: false });
        }
        if (generation !== self.streamGeneration || self.streamClosed) {
          unsubscribe();
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise<IteratorResult<ClientEvent>>((resolve, reject) => {
          self.eventWaiters.push({ owner, resolve, reject });
        });
      },
      return(): Promise<IteratorResult<ClientEvent>> {
        unsubscribe();
        return Promise.resolve({ value: undefined, done: true });
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
    return iterator;
  }

  // ── Teardown ────────────────────────────────────────────────────────────────

  /** Close the WebSocket connection. */
  close(): void {
    ++this.connectionGeneration;
    // A socket closed before open has no steady-state close listener yet.
    if (!this.ws || this.ws.readyState === WebSocket.CONNECTING) this.closeStream();
    this.ws?.close();
  }
}
