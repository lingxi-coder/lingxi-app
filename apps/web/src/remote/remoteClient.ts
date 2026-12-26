import { uploadFile, downloadFile } from './fileTransfer';
import { LRUCache } from 'lru-cache';
import { validateFileOffer, type FileReceipt, type FileProgress } from '@lingxi/bridge-client/remote';
import type {
  AskUserQuestionRequestDto,
  ConversationControlsDto,
  ImageRefDto,
  MessageDto,
  PermissionModeId,
  PermissionResponseDto,
  ReasoningSelectionDto,
  SessionModeDto,
} from '@lingxi/bridge-client';
import {
  CancellableImageRequests,
  RemoteRpcError,
  randomId,
  systemClock,
  type BotThreadCreateResult,
  type BotWorkspacesResult,
  type Clock,
  type ImageGetParams,
  type ModelsListResult,
  type RemoteBotSummary,
  type RemoteBotWorkspaceMode,
  type RemoteCursor,
  type RemotePending,
  type RemoteSeqRecord,
  type RemoteSessionSummary,
  type RemoteTurnState,
  type SessionPreviewParams,
  type SessionSnapshotParams,
} from '@lingxi/bridge-client/remote';
import { emptyTranscript, TranscriptBuilder, type Transcript } from './sessionModel';
import { displayText } from './text';
import type { ViewerConnection } from './viewerConnection';
import { isPermissionModeId, isSupportedImageMediaType, MAX_IMAGE_ATTACHMENTS, slashCommandEchoesRequest } from './reuse';

// ─────────────────────────────────────────────────────────────────────────────
// Session state
// ─────────────────────────────────────────────────────────────────────────────

export type SessionStatus =
  /** Attaching, or waiting for the snapshot. */
  | 'loading'
  | 'live'
  /** The connection is down; what is shown is what was last received. */
  | 'offline'
  /** The desktop refused the attach; `error` says why. */
  | 'error'
  /** The session is no longer shared. */
  | 'closed';

/** A prompt this browser sent that its own record has not come back for yet. */
export interface OutgoingPrompt {
  id: string;
  text: string;
  images: readonly ImageRefDto[];
  files?: readonly string[];
  status: 'sending' | 'failed';
  turnId?: number;
  error?: string;
}

export interface SessionState {
  sessionId: string;
  sessionMode?: SessionModeDto;
  status: SessionStatus;
  error?: { code: string; message: string };
  transcript: Transcript;
  pending: RemotePending;
  turn: RemoteTurnState;
  controls?: ConversationControlsDto;
  outgoing: readonly OutgoingPrompt[];
  /** Whether messages older than the ones loaded can be fetched. */
  hasOlder: boolean;
  loadingOlder: boolean;
  /** Set when an answer lost the race to another device: shown quietly, then cleared by the next change. */
  answeredElsewhere: boolean;
}

const NO_PENDING: RemotePending = { permissions: [], questions: [], computer_access: [] };
const HISTORY_PAGE = 50;
const ATTACH_TIMEOUT_MS = 60_000;
/** After `session.reset` the desktop sends a new snapshot by itself; if none comes, ask for one. */
const RESET_SNAPSHOT_WAIT_MS = 3000;
/** Live events kept while a snapshot is still being assembled. */
const MAX_BUFFERED_EVENTS = 5000;
const MAX_MODE_WAIT_UPDATES = 128;
const MAX_MODE_WAIT_BYTES = 4 * 1024 * 1024;
/** How long a request that the link dropped under waits for the link to come back, before it is given up. */
const RECONNECT_WAIT_MS = 30_000;

export const isTeamApproval = (sessionId: string): boolean => sessionId.length === 46
  && /^team-approval:[A-Za-z0-9_-]{32}$/u.test(sessionId);
const validMode = (mode: unknown): mode is SessionModeDto => mode === 'chat' || mode === 'code';
const approvalPendingOnly = (pending: RemotePending): boolean => pending.questions.length === 0 && pending.computer_access.length === 0;

/** Configuration slash commands have no prompt record to reconcile with. */
function promptExpectsEcho(text: string): boolean {
  const trimmed = text.trim();
  return !/^\/[^\s/]+(?:\s|$)/u.test(trimmed) || slashCommandEchoesRequest(trimmed);
}

type SnapshotAssembly = { epoch: string; mode?: SessionModeDto; first: number; messages: MessageDto[]; records: RemoteSeqRecord[] };
type SnapshotEnd = Extract<SessionSnapshotParams, { phase: 'end' }>;

function recordMode(record: RemoteSeqRecord, sessionId: string): SessionModeDto | undefined | null {
  if (record.record.type !== 'event') return undefined;
  const event = record.record.event;
  if ((event.type !== 'session_started' && event.type !== 'session_resumed') || event.session_id !== sessionId) return undefined;
  return validMode(event.mode) ? event.mode : null;
}

function combineModes(known: SessionModeDto | undefined, incoming: unknown): SessionModeDto | undefined | null {
  if (incoming === undefined) return known;
  if (!validMode(incoming) || (known !== undefined && known !== incoming)) return null;
  return incoming;
}

function initialState(sessionId: string): SessionState {
  return {
    sessionId,
    status: 'loading',
    transcript: emptyTranscript(),
    pending: NO_PENDING,
    turn: { running: false },
    outgoing: [],
    hasOlder: false,
    loadingOlder: false,
    answeredElsewhere: false,
  };
}

/** The permission modes the picker may offer: available ones, never `bypassPermissions`. */
export function selectablePermissionModes(controls: ConversationControlsDto | undefined): PermissionModeId[] {
  return (controls?.permission.options ?? []).filter((option) => option.available && option.mode !== 'bypassPermissions').map((option) => option.mode);
}

/** How a question's answers are sent: the label for a single choice, labels joined by ", " for several. */
export function questionAnswers(
  request: AskUserQuestionRequestDto,
  chosen: ReadonlyMap<string, readonly string[]>,
  other: ReadonlyMap<string, string>,
): Record<string, string> {
  const entries: Array<[string, string]> = [];
  for (const question of request.questions) {
    const text = other.get(question.question)?.trim();
    if (!question.multi_select) {
      const label = text ? text : chosen.get(question.question)?.[0];
      if (label) entries.push([question.question, label]);
      continue;
    }
    const labels = [...(chosen.get(question.question) ?? []), ...(text ? [text] : [])];
    if (labels.length > 0) entries.push([question.question, labels.join(', ')]);
  }
  return Object.fromEntries(entries);
}

const IDLE_SESSIONS = 4;
const IDLE_HISTORY_BYTES = 16 * 1024 * 1024;

type Request = ViewerConnection['request'];

export interface SessionIo {
  request: Request;
  notify(method: string, params?: unknown): void;
  clock: Clock;
}

function errorMessage(error: unknown): { code: string; message: string } {
  if (error instanceof RemoteRpcError) return { code: error.code, message: displayText(error.message, 200) };
  return { code: 'internal', message: error instanceof Error ? displayText(error.message, 200) : 'error' };
}

/**
 * One session as this browser sees it. It attaches (resuming from the last
 * `(epoch, seq)` it holds when it can), assembles the snapshot the desktop
 * sends in pieces, applies live records in order, and offers the commands.
 * Live records that arrive while a snapshot is still being assembled are
 * held back and applied after it, skipping what the snapshot already covers.
 */
export class SessionController {
  private idleSize?: number;
  private current: SessionState;
  private readonly listeners = new Set<() => void>();
  private notifyScheduled = false;

  private active = false;
  private attachId = 0;
  private historyId = 0;
  private cursor: RemoteCursor | undefined;
  private baseMessages: MessageDto[] = [];
  private firstMessageIndex = 0;
  private records: RemoteSeqRecord[] = [];
  private readonly voiceListeners = new Set<(packet: unknown) => void>();
  private readonly voiceDisconnect = new Set<() => void>();
  private interruptVoice() {
    for (const close of [...this.voiceDisconnect]) close();
    this.voiceListeners.clear();
    this.voiceDisconnect.clear();
  }
  readonly liveVoice = {
    request: (command: Record<string,unknown>) => {
      if (command.action !== 'end') {
        this.requireConversation();
        if (!this.active || !this.foreground) throw new Error('VOICE_INACTIVE');
      } else if (!this.connected()) throw new Error('VOICE_DISCONNECTED');
      return this.io.request('bot.voice', {session_id: this.sessionId, command},
        command.action === 'start' ? { timeoutMs: 45000 } : undefined);
    },
    listen: (listener: (packet: unknown) => void, disconnected?: () => void) => {
      this.voiceListeners.add(listener);
      if (disconnected) this.voiceDisconnect.add(disconnected);
      return () => {
        this.voiceListeners.delete(listener);
        if (disconnected) this.voiceDisconnect.delete(disconnected);
      };
    },
  };
  voicePacket(packet: unknown) { for (const listener of this.voiceListeners) listener(packet); }
  private builder = new TranscriptBuilder();
  private assembly: SnapshotAssembly | undefined;
  private pendingSnapshot: { assembly: SnapshotAssembly; end: SnapshotEnd } | undefined;
  private held: RemoteSeqRecord[] = [];
  private heldPending: RemotePending | undefined;
  private modeWaitUpdates = 0;
  private modeWaitBytes = 0;
  private modeRejected = false;
  private approvalResponse: 'available' | 'inFlight' | 'consumed' = 'available';
  private snapshotFinishedDuringAttach = false;
  private droppedThroughSeq: number | undefined;
  private awaitingAttach = false;
  private previewShown = false;
  private resetTimer: unknown;
  private readonly seenTurns = new Set<number>();
  private readonly images = new CancellableImageRequests<string>(new LRUCache<string, string>({
    max: 128,
    maxSize: 32 * 1024 * 1024,
    sizeCalculation: (url) => url.length,
  }));

  constructor(
    readonly sessionId: string,
    private readonly io: SessionIo,
    private readonly connected: () => boolean,
    private readonly onIdle?: () => void,
    private readonly consumedApprovals?: Set<string>,
  ) {
    this.current = initialState(sessionId);
    if (consumedApprovals?.has(sessionId)) this.approvalResponse = 'consumed';
  }

  getState = (): SessionState => this.current;
  get imageEpoch(): string | undefined { return this.cursor?.epoch; }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      if (!this.active) this.onIdle?.();
    };
  };

  // Estimate retained data without serializing a large transcript or constructing a second buffer.
  // A controller with unsent/failed text must survive until the user resolves it.
  idleCost(): number | undefined {
    if (this.active || this.listeners.size || this.current.outgoing.length || this.approvalResponse === 'inFlight') return;
    if (this.idleSize !== undefined) return this.idleSize;
    let bytes = 0;
    const charge = (value: unknown, depth = 0) => {
      if (bytes > IDLE_HISTORY_BYTES) return;
      bytes += typeof value === 'string' ? 16 + value.length * 2 : 32;
      if (!value || typeof value !== 'object') return;
      if (depth > 64) { bytes = IDLE_HISTORY_BYTES + 1; return; }
      for (const key in value) {
        if (bytes > IDLE_HISTORY_BYTES) break;
        charge((value as Record<string, unknown>)[key], depth + 1);
      }
    };
    charge([this.baseMessages, this.records, this.current, this.assembly, this.held, this.heldPending]);
    return this.idleSize = bytes;
  }

  private commit(change: Partial<SessionState>): void {
    this.idleSize = undefined;
    if (change.status && change.status !== 'live') this.interruptVoice();
    this.current = { ...this.current, ...change };
    if (this.approvalResponse === 'consumed') {
      this.consumedApprovals?.add(this.sessionId);
      this.current = { ...this.current, pending: { ...this.current.pending, permissions: [] } };
    }
    if (this.notifyScheduled) return;
    this.notifyScheduled = true;
    // Records arrive in bursts; one render per burst is enough.
    queueMicrotask(() => {
      this.notifyScheduled = false;
      for (const listener of [...this.listeners]) listener();
      if (!this.active) this.onIdle?.();
    });
  }

  /** Conversation operations require the matching session's confirmed fixed mode. */
  requireConversation(): void {
    if (isTeamApproval(this.sessionId) || this.modeRejected || this.current.status !== 'live'
      || this.current.sessionMode === undefined || !this.connected()) {
      throw new RemoteRpcError('closed', 'The remote session does not have a confirmed mode.');
    }
  }

  private rejectMode(code = 'SESSION_MODE_MISMATCH'): void {
    this.clearPreview();
    this.modeRejected = true;
    this.attachId += 1;
    this.awaitingAttach = false;
    this.assembly = undefined;
    this.pendingSnapshot = undefined;
    this.held = [];
    this.heldPending = undefined;
    this.io.clock.clearTimeout(this.resetTimer);
    this.invalidateHistory();
    this.images.clear();
    this.commit({ status: 'error', error: { code, message: code === 'SESSION_MODE_OVERFLOW'
      ? 'Remote session data exceeded the mode confirmation limit.'
      : 'The remote session reported a different fixed mode.' } });
  }

  private chargeModeWait(value: unknown): boolean {
    if (this.current.sessionMode !== undefined || isTeamApproval(this.sessionId) || this.assembly?.mode !== undefined) return true;
    let bytes: number;
    try { bytes = new TextEncoder().encode(JSON.stringify(value)).byteLength; }
    catch { this.rejectMode('SESSION_MODE_OVERFLOW'); return false; }
    if (this.modeWaitUpdates >= MAX_MODE_WAIT_UPDATES || bytes > MAX_MODE_WAIT_BYTES - this.modeWaitBytes) {
      this.rejectMode('SESSION_MODE_OVERFLOW');
      return false;
    }
    this.modeWaitUpdates += 1;
    this.modeWaitBytes += bytes;
    return true;
  }

  private heldMode(known: SessionModeDto | undefined, after: number): SessionModeDto | undefined | null {
    let mode: SessionModeDto | undefined | null = known;
    let last = after;
    for (const item of [...this.held].sort((a, b) => a.seq - b.seq)) {
      if (item.seq <= last) continue;
      const next = recordMode(item, this.sessionId);
      if (next === null) return null;
      mode = combineModes(mode, next);
      if (mode === null) return null;
      last = item.seq;
    }
    return mode;
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Attaching
  // ───────────────────────────────────────────────────────────────────────────

  /** The page is showing this session: attach now if connected, and again after every reconnect. */
  activate(): void {
    if (this.modeRejected) return;
    this.active = true;
    if (this.connected()) void this.attach();
  }

  /** The page left the session. */
  deactivate(): void {
    if (!this.active) return;
    this.active = false;
    this.images.clear();
    this.assembly = undefined;
    this.pendingSnapshot = undefined;
    this.held = [];
    this.heldPending = undefined;
    this.awaitingAttach = false;
    this.idleSize = undefined;
    this.interruptVoice();
    this.attachId += 1;
    this.clearPreview();
    this.invalidateHistory();
    this.io.clock.clearTimeout(this.resetTimer);
    if (this.connected()) void this.io.request('session.detach', { session_id: this.sessionId }).catch(() => undefined);
    this.onIdle?.();
  }

  /** The connection became ready again. */
  connectionReady(): void {
    if (this.active && !this.modeRejected) void this.attach();
  }

  connectionLost(): void {
    this.attachId += 1;
    this.invalidateHistory();
    this.assembly = undefined;
    this.pendingSnapshot = undefined;
    this.awaitingAttach = false;
    this.clearPreview();
    if (this.current.status === 'loading' || this.current.status === 'live') this.commit({ status: 'offline' });
  }

  private async attach(): Promise<void> {
    if (this.modeRejected || !this.active || !this.connected()) return;
    this.clearPreview();
    const id = ++this.attachId;
    this.invalidateHistory();
    this.io.clock.clearTimeout(this.resetTimer);
    this.assembly = undefined;
    this.pendingSnapshot = undefined;
    this.held = [];
    this.heldPending = undefined;
    this.modeWaitUpdates = 0;
    this.modeWaitBytes = 0;
    this.droppedThroughSeq = undefined;
    this.awaitingAttach = true;
    this.snapshotFinishedDuringAttach = false;
    this.commit({ status: 'loading', error: undefined });
    const resume = this.cursor === undefined ? undefined : { epoch: this.cursor.epoch, after_seq: this.cursor.seq };
    try {
      const result = await this.io.request(
        'session.attach',
        resume !== undefined ? { session_id: this.sessionId, resume }
          : isTeamApproval(this.sessionId) || this.current.sessionMode !== undefined ? { session_id: this.sessionId }
          : { session_id: this.sessionId, preview: true },
        { timeoutMs: ATTACH_TIMEOUT_MS },
      );
      if (id !== this.attachId) return;
      this.awaitingAttach = false;
      if (result.mode === 'delta') {
        if (this.cursor === undefined || result.epoch !== this.cursor.epoch) {
          // A delta for a base we do not have cannot be applied: start over without resuming.
          this.cursor = undefined;
          void this.attach();
          return;
        }
        const mode = this.heldMode(this.current.sessionMode, this.cursor.seq);
        if (mode === null || (isTeamApproval(this.sessionId) && !approvalPendingOnly(result.pending))) { this.rejectMode(); return; }
        const approval = isTeamApproval(this.sessionId);
        this.commit({ status: mode !== undefined || approval ? 'live' : 'loading', sessionMode: mode, pending: this.heldPending ?? result.pending });
        this.heldPending = undefined;
        if ((mode !== undefined || approval) && this.flushHeld()) this.sendPresence();
      } else if (this.snapshotFinishedDuringAttach && this.cursor?.epoch === result.epoch) {
        this.snapshotFinishedDuringAttach = false;
        const mode = this.heldMode(this.current.sessionMode, this.cursor.seq);
        if (mode === null) { this.rejectMode(); return; }
        if (mode !== undefined || isTeamApproval(this.sessionId)) {
          this.commit({ status: 'live', sessionMode: mode });
          if (this.flushHeld()) this.sendPresence();
        }
      }
    } catch (error) {
      if (id !== this.attachId) return;
      this.awaitingAttach = false;
      this.clearPreview();
      const failure = errorMessage(error);
      if (failure.code === 'closed') this.commit({ status: 'offline' });
      else this.commit({ status: 'error', error: failure });
    }
  }

  private foreground = true;

  /** Tell the desktop whether this browser is looking at the session (it uses this to decide about notifications). */
  setForeground(foreground: boolean): void {
    this.foreground = foreground;
    if (!foreground) this.interruptVoice();
    if (this.current.status === 'live' && !isTeamApproval(this.sessionId)) this.sendPresence();
  }

  private sendPresence(): void {
    if (this.modeRejected || isTeamApproval(this.sessionId) || this.current.status !== 'live' || this.current.sessionMode === undefined) return;
    this.io.notify('session.presence', { session_id: this.sessionId, foreground: this.foreground });
  }

  // ───────────────────────────────────────────────────────────────────────────
  // From the desktop
  // ───────────────────────────────────────────────────────────────────────────

  private clearPreview(): void {
    if (!this.previewShown) return;
    this.previewShown = false;
    this.commit({ transcript: this.builder.snapshot() });
  }

  handlePreview(params: SessionPreviewParams): void {
    if (this.modeRejected || !this.active || !this.awaitingAttach || this.cursor || this.assembly
      || this.pendingSnapshot || this.previewShown || this.current.status !== 'loading'
      || isTeamApproval(this.sessionId) || params.session_id !== this.sessionId
      || (params.session_mode !== 'code' && params.session_mode !== 'chat')
      || (this.current.sessionMode !== undefined && this.current.sessionMode !== params.session_mode)
      || !Array.isArray(params.messages) || params.messages.length === 0 || params.messages.length > 200) return;
    this.previewShown = true;
    this.commit({ transcript: TranscriptBuilder.from(params.messages, []).snapshot(), hasOlder: false });
  }

  handleSnapshot(params: SessionSnapshotParams): void {
    if (this.modeRejected || params.session_id !== this.sessionId) return;
    switch (params.phase) {
      case 'begin': {
        const mode = combineModes(this.current.sessionMode, params.session_mode);
        if (mode === null || (isTeamApproval(this.sessionId)
          && (params.session_mode !== undefined || params.first_message_index !== 0))) { this.rejectMode(); return; }
        this.invalidateHistory();
        this.pendingSnapshot = undefined;
        this.heldPending = undefined;
        this.assembly = { epoch: params.epoch, mode, first: params.first_message_index, messages: [], records: [] };
        this.commit({ status: 'loading', error: undefined });
        this.io.clock.clearTimeout(this.resetTimer);
        break;
      }
      case 'messages':
        if (isTeamApproval(this.sessionId) && params.messages.length > 0) { this.rejectMode(); return; }
        if (this.assembly && !this.chargeModeWait(params.messages)) return;
        this.assembly?.messages.push(...params.messages);
        break;
      case 'records':
        if (isTeamApproval(this.sessionId) && params.records.length > 0) { this.rejectMode(); return; }
        if (this.assembly && !this.chargeModeWait(params.records)) return;
        this.assembly?.records.push(...params.records);
        break;
      case 'end':
        if (!this.assembly || !this.chargeModeWait(params)) return;
        this.pendingSnapshot = { assembly: this.assembly, end: params };
        this.assembly = undefined;
        this.finishSnapshot();
        break;
    }
  }

  private finishSnapshot(): void {
    const pending = this.pendingSnapshot;
    if (pending === undefined) return;
    const { assembly, end } = pending;
    if (assembly.epoch !== end.cursor.epoch) {
      this.pendingSnapshot = undefined;
      this.cursor = undefined;
      this.commit({ status: 'loading' });
      if (this.active && this.connected()) void this.attach();
      return;
    }
    let mode: SessionModeDto | undefined | null = combineModes(this.current.sessionMode, assembly.mode);
    for (const item of assembly.records) {
      const next = recordMode(item, this.sessionId);
      if (next === null || mode === null) { this.rejectMode(); return; }
      mode = combineModes(mode, next);
    }
    if (mode !== null) mode = this.heldMode(mode, end.cursor.seq);
    if (mode === null) { this.rejectMode(); return; }
    const approval = isTeamApproval(this.sessionId);
    if (approval && (mode !== undefined || end.cursor.seq !== 0 || assembly.messages.length > 0 || assembly.records.length > 0
      || this.held.length > 0 || !approvalPendingOnly(end.pending) || end.turn.running
      || end.turn.turn_id !== undefined || end.controls !== undefined)) { this.rejectMode(); return; }
    if (mode === undefined && !approval) return;
    this.pendingSnapshot = undefined;
    this.previewShown = false;
    this.modeWaitUpdates = 0;
    this.modeWaitBytes = 0;
    if (this.cursor?.epoch !== end.cursor.epoch) this.images.clear();
    this.baseMessages = assembly.messages;
    this.firstMessageIndex = assembly.first;
    this.records = [...assembly.records].sort((a, b) => a.seq - b.seq);
    this.seenTurns.clear();
    for (const { record } of this.records) if (record.type === 'prompt') this.seenTurns.add(record.turn_id);
    this.cursor = { epoch: end.cursor.epoch, seq: end.cursor.seq };
    this.builder = TranscriptBuilder.from(this.baseMessages, this.records);
    this.builder.setRunning(end.turn.running);
    this.commit({
      status: 'live',
      sessionMode: mode,
      transcript: this.builder.snapshot(),
      pending: this.heldPending ?? end.pending,
      turn: end.turn,
      controls: end.controls ?? this.controlsFromRecords(),
      hasOlder: this.firstMessageIndex > 0,
      loadingOlder: false,
      outgoing: this.current.outgoing.filter((prompt) => prompt.turnId === undefined || !this.seenTurns.has(prompt.turnId)),
    });
    this.heldPending = undefined;
    this.snapshotFinishedDuringAttach = this.awaitingAttach;
    if (this.flushHeld() && !this.awaitingAttach) this.sendPresence();
  }

  private controlsFromRecords(): ConversationControlsDto | undefined {
    let controls: ConversationControlsDto | undefined;
    for (const { record } of this.records) {
      if (record.type === 'event' && record.event.type === 'conversation_controls_changed') controls = record.event.controls;
    }
    return controls;
  }

  handleEvent(item: RemoteSeqRecord): void {
    if (this.modeRejected) return;
    if (isTeamApproval(this.sessionId)) { this.rejectMode(); return; }
    if (this.assembly !== undefined || this.awaitingAttach || this.current.status === 'loading') {
      if (!this.chargeModeWait(item)) return;
      if (this.held.length < MAX_BUFFERED_EVENTS) this.held.push(item);
      else this.droppedThroughSeq = Math.max(this.droppedThroughSeq ?? item.seq, item.seq);
      if (this.pendingSnapshot) this.finishSnapshot();
      return;
    }
    this.applyLive(item);
  }

  private flushHeld(): boolean {
    const held = this.held.sort((a, b) => a.seq - b.seq);
    this.held = [];
    const dropped = this.droppedThroughSeq;
    this.droppedThroughSeq = undefined;
    if (dropped !== undefined && (this.cursor === undefined || dropped > this.cursor.seq)) {
      // A full buffer is recoverable, but advancing past the omitted records
      // would make them impossible to recover with a delta. Request a new base.
      this.cursor = undefined;
      this.commit({ status: 'loading' });
      if (this.active && this.connected()) void this.attach();
      return false;
    }
    for (const item of held) this.applyLive(item);
    return true;
  }

  private applyLive(item: RemoteSeqRecord): void {
    if (this.cursor === undefined || item.seq <= this.cursor.seq) return; // already covered
    const next = recordMode(item, this.sessionId);
    if (next === null || combineModes(this.current.sessionMode, next) === null) { this.rejectMode(); return; }
    this.cursor = { epoch: this.cursor.epoch, seq: item.seq };
    this.records.push(item);
    this.builder.apply(item.record);
    const change: Partial<SessionState> = { transcript: this.builder.snapshot() };
    const record = item.record;
    if (record.type === 'prompt') {
      this.seenTurns.add(record.turn_id);
      const outgoing = this.current.outgoing.filter((prompt) => prompt.turnId !== record.turn_id);
      if (outgoing.length !== this.current.outgoing.length) change.outgoing = outgoing;
    } else if (record.type === 'event') {
      const event = record.event;
      if (event.type === 'turn_started') change.turn = { running: true, ...(event.turn_id === undefined ? {} : { turn_id: event.turn_id }) };
      else if (event.type === 'turn_ended') change.turn = { running: false };
      else if (event.type === 'conversation_controls_changed') change.controls = event.controls;
      else if (event.type === 'model_changed' && this.current.controls) {
        change.controls = { ...this.current.controls, qualified_model: event.model };
      } else if (event.type === 'permission_mode_changed' && this.current.controls && isPermissionModeId(event.mode)) {
        const permission = this.current.controls.permission;
        change.controls = { ...this.current.controls, permission: { ...permission, requested: event.mode, effective: event.mode } };
      }
    }
    this.commit(change);
  }

  handlePending(pending: RemotePending): void {
    if (this.modeRejected) return;
    if (isTeamApproval(this.sessionId) && !approvalPendingOnly(pending)) { this.rejectMode(); return; }
    if (this.current.sessionMode === undefined && !isTeamApproval(this.sessionId)) {
      if (this.chargeModeWait(pending)) this.heldPending = pending;
      return;
    }
    this.commit({ pending, answeredElsewhere: false });
  }

  handleReset(): void {
    if (this.modeRejected) return;
    this.previewShown = false;
    this.invalidateHistory();
    this.cursor = undefined;
    this.baseMessages = [];
    this.records = [];
    this.held = [];
    this.heldPending = undefined;
    this.pendingSnapshot = undefined;
    this.modeWaitUpdates = 0;
    this.modeWaitBytes = 0;
    this.droppedThroughSeq = undefined;
    this.assembly = undefined;
    this.firstMessageIndex = 0;
    this.seenTurns.clear();
    this.builder = new TranscriptBuilder();
    this.images.clear();
    this.commit({ status: 'loading', transcript: this.builder.snapshot(), pending: NO_PENDING, turn: { running: false }, hasOlder: false });
    this.io.clock.clearTimeout(this.resetTimer);
    // The desktop sends a fresh snapshot by itself; if it does not, ask.
    this.resetTimer = this.io.clock.setTimeout(() => {
      if (this.active && this.assembly === undefined && this.current.status === 'loading') void this.attach();
    }, RESET_SNAPSHOT_WAIT_MS);
  }

  handleClosed(): void {
    if (this.modeRejected) return;
    this.attachId += 1;
    this.clearPreview();
    this.invalidateHistory();
    this.commit({ status: 'closed' });
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Commands
  // ───────────────────────────────────────────────────────────────────────────

  /** Send a prompt. The desktop accepts only text while a turn is running. */
  sendPrompt(text: string, images: readonly ImageRefDto[] = [], files: readonly string[] = []): Promise<void> {
    this.requireConversation();
    const running = this.current.turn.running || this.current.transcript.conversation.running;
    if (running && (images.length > 0 || files.length > 0)) {
      throw new RemoteRpcError('forbidden', 'Attachments cannot be sent while a turn is running.');
    }
    if (images.length > MAX_IMAGE_ATTACHMENTS || images.some((image) => !isSupportedImageMediaType(image.media_type)) || files.length > 4) {
      throw new RemoteRpcError('invalid_params', 'The prompt contains unsupported or too many attachments.');
    }
    const attachments = [...images];
    if (text.trim().length === 0 && attachments.length === 0 && files.length === 0) return Promise.resolve();
    const prompt: OutgoingPrompt = { id: randomId(), text, images: attachments, files, status: 'sending' };
    this.commit({ outgoing: [...this.current.outgoing, prompt] });
    return this.dispatchPrompt(prompt);
  }

  /** Send a failed prompt again with the same request id, so the desktop can tell it is a repeat. */
  async retryPrompt(id: string): Promise<void> {
    this.requireConversation();
    const prompt = this.current.outgoing.find((entry) => entry.id === id);
    if (prompt === undefined || prompt.status !== 'failed') return;
    const running = this.current.turn.running || this.current.transcript.conversation.running;
    if (running && (prompt.images.length > 0 || (prompt.files?.length ?? 0) > 0)) {
      throw new RemoteRpcError('forbidden', 'Attachments cannot be sent while a turn is running.');
    }
    this.updateOutgoing(id, { status: 'sending', error: undefined });
    await this.dispatchPrompt(prompt);
  }

  dismissPrompt(id: string): void {
    this.commit({ outgoing: this.current.outgoing.filter((entry) => entry.id !== id) });
  }

  private async dispatchPrompt(prompt: OutgoingPrompt): Promise<void> {
    try {
      const result = await this.io.request('prompt.send', {
        session_id: this.sessionId,
        text: prompt.text,
        ...(prompt.images.length > 0 ? { images: [...prompt.images] } : {}),
        ...((prompt.files?.length ?? 0) > 0 ? { file_refs: [...prompt.files!] } : {}),
        client_request_id: prompt.id,
      });
      if (!promptExpectsEcho(prompt.text) || this.seenTurns.has(result.turn_id)) this.dismissPrompt(prompt.id);
      else this.updateOutgoing(prompt.id, { turnId: result.turn_id });
    } catch (error) {
      this.updateOutgoing(prompt.id, { status: 'failed', error: errorMessage(error).code });
    }
  }

  private updateOutgoing(id: string, change: Partial<OutgoingPrompt>): void {
    this.commit({ outgoing: this.current.outgoing.map((entry) => (entry.id === id ? { ...entry, ...change } : entry)) });
  }

  async submitVoice(text: string, id: string) {
    this.requireConversation();
    const { pending, turn, transcript } = this.current;
    if (turn.running || transcript.conversation.running || pending.permissions.length || pending.questions.length
      || pending.computer_access.length || !text.trim() || text.trim().startsWith('/') || new TextEncoder().encode(text).length > 8192)
      throw new Error('VOICE_UNAVAILABLE');
    const receipt = await this.io.request('prompt.send', { session_id: this.sessionId, text, client_request_id: id });
    if (!Number.isSafeInteger(receipt.turn_id)) throw new Error('NO_RECEIPT');
    return receipt.turn_id;
  }

  // Bind speech to the acknowledged turn. Never voice intermediate tool text,
  // the previous reply or an unrelated turn when another device sends a prompt.
  voiceResult(turn: number): string | null | undefined {
    if (this.current.turn.running && this.current.turn.turn_id === turn) return undefined;
    let active = false, reply = '';
    for (const { record } of this.records) {
      if (record.type === 'prompt' && active && record.turn_id !== turn) return null;
      if (record.type !== 'event') continue;
      const event = record.event;
      if (event.type === 'turn_started') {
        if (active) return null;
        active = event.turn_id === turn;
      } else if (active && event.type === 'message_complete') {
        const message = event.message;
        reply = !record.truncated && message?.role === 'assistant' ? message.blocks.map(b => b.type === 'text' ? b.text : '').join('').trim() : '';
      } else if (active && event.type === 'turn_ended') return event.outcome.type === 'end_turn' ? reply : null;
    }
    return undefined;
  }

  async cancelVoice(turn: number) {
    this.requireConversation();
    if (!this.current.turn.running || this.current.turn.turn_id !== turn) throw new Error('TURN_CHANGED');
    await this.command('turn.cancel', { session_id: this.sessionId, turn_id: turn });
  }

  async cancelTurn(): Promise<void> {
    const turnId = this.current.turn.turn_id;
    await this.command('turn.cancel', { session_id: this.sessionId, ...(turnId === undefined ? {} : { turn_id: turnId }) });
  }

  /** Allow once or deny; always-allow is not offered from here. */
  async respondPermission(requestId: number, decision: Extract<PermissionResponseDto, { type: 'allow_once' | 'deny' }>): Promise<void> {
    if (isTeamApproval(this.sessionId)) {
      if (this.modeRejected || this.current.status !== 'live' || !this.connected()
        || this.approvalResponse !== 'available'
        || this.current.sessionMode !== undefined || !this.current.pending.permissions.some((request) => request.request_id === requestId)
        || (decision.type !== 'allow_once' && decision.type !== 'deny')) {
        throw new RemoteRpcError('closed', 'The remote approval is unavailable.');
      }
      this.approvalResponse = 'inFlight';
      try {
        await this.answer(() => this.io.request('permission.respond', { session_id: this.sessionId, request_id: requestId, decision }));
        this.approvalResponse = 'consumed';
        this.commit({});
      } catch (error) {
        if (!(error instanceof RemoteRpcError) || error.code === 'timeout' || error.code === 'closed' || error.code === 'internal') {
          // The host may have received the answer even when its reply was lost.
          this.approvalResponse = 'consumed';
          this.commit({});
        } else {
          this.approvalResponse = 'available';
        }
        throw error;
      }
    } else {
      this.requireConversation();
      await this.answer(() => this.io.request('permission.respond', { session_id: this.sessionId, request_id: requestId, decision }));
    }
  }

  async answerQuestion(requestId: number, answers: Record<string, string>): Promise<void> {
    this.requireConversation();
    await this.answer(() => this.io.request('question.answer', { session_id: this.sessionId, request_id: requestId, answers }));
  }

  async cancelQuestion(requestId: number): Promise<void> {
    this.requireConversation();
    await this.answer(() => this.io.request('question.cancel', { session_id: this.sessionId, request_id: requestId }));
  }

  /** First answer wins: losing the race to another device is not an error, only a quiet note. */
  private async answer(send: () => Promise<unknown>): Promise<void> {
    try {
      await send();
    } catch (error) {
      if (error instanceof RemoteRpcError && error.code === 'not_pending') this.commit({ answeredElsewhere: true });
      else throw error;
    }
  }

  async setModel(model: string): Promise<void> {
    await this.command('controls.set_model', { session_id: this.sessionId, model });
  }

  async setReasoning(selection: ReasoningSelectionDto): Promise<void> {
    await this.command('controls.set_reasoning', { session_id: this.sessionId, selection });
  }

  async setPermissionMode(mode: PermissionModeId): Promise<void> {
    if (mode === 'bypassPermissions') return; // never offered, never sent
    await this.command('controls.set_permission_mode', { session_id: this.sessionId, mode });
  }

  private async command<K extends 'turn.cancel' | 'controls.set_model' | 'controls.set_reasoning' | 'controls.set_permission_mode'>(
    method: K,
    params: Parameters<Request>[1],
  ): Promise<void> {
    this.requireConversation();
    await this.io.request(method, params as never);
  }

  /** Fetch the page of messages before the ones held. */
  async loadOlder(): Promise<void> {
    try { this.requireConversation(); } catch { return; }
    if (!this.current.hasOlder || this.current.loadingOlder) return;
    const id = ++this.historyId;
    this.commit({ loadingOlder: true });
    try {
      const result = await this.io.request('session.history', {
        session_id: this.sessionId,
        before_index: this.firstMessageIndex,
        limit: HISTORY_PAGE,
      });
      if (id !== this.historyId) return;
      this.baseMessages = [...result.messages, ...this.baseMessages];
      this.firstMessageIndex = result.first_index;
      this.builder.prepend(result.messages, result.first_index);
      this.commit({
        transcript: this.builder.snapshot(),
        hasOlder: result.has_more !== false && this.firstMessageIndex > 0,
        loadingOlder: false,
      });
    } catch {
      if (id === this.historyId) this.commit({ loadingOlder: false });
    }
  }

  /** A history page belongs to one transcript base, never to a later reset or attach. */
  private invalidateHistory(): void {
    this.historyId += 1;
    if (this.current.loadingOlder) this.commit({ loadingOlder: false });
  }

  /** Fetch key includes the variant so a preview cannot serve as an original. */
  fetchImage = async (ref: string, size?: ImageGetParams['size'], signal?: AbortSignal): Promise<string> => {
    this.requireConversation();
    if (!ref.startsWith(`${this.sessionId}:`)) {
      throw new RemoteRpcError('forbidden', 'The image belongs to a different remote session.');
    }
    return this.images.fetch(JSON.stringify([ref, size]), loadSignal => this.readImage({ ref, size }, loadSignal), signal);
  };

  private async readImage(params: ImageGetParams, signal: AbortSignal): Promise<string> {
    const epoch = this.cursor?.epoch;
    const chunks: string[] = [];
    let mediaType: string | undefined;
    let offset = 0;
    for (;;) {
      signal.throwIfAborted();
      const result = await this.io.request('image.get', offset ? { ...params, offset } : params,
        params.size === 'thumbnail' ? { signal } : undefined);
      this.requireConversation();
      if (signal.aborted || this.cursor?.epoch !== epoch) throw new RemoteRpcError('closed', 'The remote session changed.');
      if (!isSupportedImageMediaType(result.media_type) || (mediaType && mediaType !== result.media_type)
        || !/^[A-Za-z0-9+/]+={0,2}$/u.test(result.base64)
        || offset + result.base64.length > 28 * 1024 * 1024) throw new Error('unsupported image');
      mediaType = result.media_type;
      chunks.push(result.base64);
      if (result.next_offset === undefined) return `data:${mediaType};base64,${chunks.join('')}`;
      if (params.size !== 'original' || result.base64.length !== 1024 * 1024
        || result.base64.endsWith('=') || result.next_offset !== offset + result.base64.length) throw new Error('invalid image range');
      offset = result.next_offset;
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// A Bot's chats
// ─────────────────────────────────────────────────────────────────────────────

export interface BotThreadsState {
  /** The Bot's chats, newest first, as the desktop listed them last; `undefined` until it has. */
  threads: readonly RemoteSessionSummary[] | undefined;
  /** Why the last listing failed; the next one that works clears it. */
  error?: { code: string; message: string };
}

interface BotThreadsIo {
  request: Request;
  /** Whether a request can go out now: the connection is ready and the desktop knows Bots. */
  canRequest(): boolean;
  /** The chats just listed, for the client to remember whose they are. */
  listed(sessionIds: readonly string[]): void;
}

/**
 * The chats of one Bot. The desktop has no `bot.threads.watch`, so the list is
 * asked for again whenever something says it may have changed, and only while
 * a page shows it (`activate`): when the page opens, after each reconnect, and
 * when `bots.changed` reports other activity for the Bot (`refresh`).
 */
export class BotThreads {
  private current: BotThreadsState = { threads: undefined };
  private readonly listeners = new Set<() => void>();
  private shown = 0;
  private fetching = false;
  /** A change came in while a listing was on its way: that listing may be out of date. */
  private stale = false;

  constructor(
    readonly botId: string,
    private readonly io: BotThreadsIo,
  ) {}

  getState = (): BotThreadsState => this.current;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private commit(change: Partial<BotThreadsState>): void {
    this.current = { ...this.current, ...change };
    for (const listener of [...this.listeners]) listener();
  }

  /** A page is showing the Bot's chats: list them now, and keep them current until `deactivate`. */
  activate(): void {
    this.shown += 1;
    if (!this.fetching) this.refresh();
  }

  deactivate(): void {
    this.shown = Math.max(0, this.shown - 1);
  }

  /** The connection became ready again. */
  connectionReady(): void {
    this.refresh();
  }

  /** List the chats again, if a page is showing them. */
  refresh(): void {
    if (this.shown === 0 || !this.io.canRequest()) return;
    if (this.fetching) {
      this.stale = true;
      return;
    }
    this.fetching = true;
    void this.load();
  }

  private async load(): Promise<void> {
    try {
      const result = await this.io.request('bot.threads.list', { bot_id: this.botId });
      const threads = result.sessions.map(cleanSummary);
      this.io.listed(threads.map((thread) => thread.session_id));
      this.commit({ threads, error: undefined });
    } catch (error) {
      // The link dropped: the next `connectionReady` asks again.
      if (!(error instanceof RemoteRpcError && error.code === 'closed')) this.commit({ error: errorMessage(error) });
    } finally {
      this.fetching = false;
      if (this.stale) {
        this.stale = false;
        this.refresh();
      }
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// The folders a Bot works in
// ─────────────────────────────────────────────────────────────────────────────

export interface BotWorkspacesState {
  /** The Bot's folders, the desktop's projects it could be given and what it asked for, as the desktop said last; `undefined` until it has. */
  folders: BotWorkspacesResult | undefined;
  /** Why the last listing or change failed; the next one that works clears it. */
  error?: { code: string; message: string };
  /** A change is on its way: no other is sent until it is answered. */
  busy: boolean;
}

/** What a Bot has when the desktop does not know folders: none of any kind. */
const NO_FOLDERS: BotWorkspacesResult = { workspaces: [], projects: [], requests: [] };

interface BotWorkspacesIo {
  request: Request;
  /** Whether a request can go out now: the connection is ready and the desktop knows Bots. */
  canRequest(): boolean;
}

/**
 * The folders of one Bot. They are asked for when a page shows them (`activate`), after each reconnect, and when
 * `bots.changed` says the Bot has folders to answer for (`refresh`). Each change (`add`, `setMode`, `removeFolder`,
 * `decide`) is one request, which the desktop answers with the folders as they are afterwards. A viewer gives a Bot
 * only a folder from `projects`: it never names a path of its own.
 */
export class BotWorkspaces {
  private current: BotWorkspacesState = { folders: undefined, busy: false };
  private readonly listeners = new Set<() => void>();
  private shown = 0;
  private fetching = false;
  /** A change came in while a listing was on its way: that listing may be out of date. */
  private stale = false;
  /** The desktop answered that it does not know folders (a version from before them): it is asked again after the next reconnect. */
  private unsupported = false;

  constructor(
    readonly botId: string,
    private readonly io: BotWorkspacesIo,
  ) {}

  getState = (): BotWorkspacesState => this.current;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private commit(change: Partial<BotWorkspacesState>): void {
    this.current = { ...this.current, ...change };
    for (const listener of [...this.listeners]) listener();
  }

  /** A page is showing the Bot's folders: list them now, and keep them current until `deactivate`. */
  activate(): void {
    this.shown += 1;
    if (!this.fetching) this.refresh();
  }

  deactivate(): void {
    this.shown = Math.max(0, this.shown - 1);
  }

  /** The connection became ready again, to a desktop that may be of another version. */
  connectionReady(): void {
    this.unsupported = false;
    this.refresh();
  }

  /** List the folders again, if a page is showing them. */
  refresh(): void {
    if (this.shown === 0 || this.unsupported || !this.io.canRequest()) return;
    if (this.fetching || this.current.busy) {
      this.stale = true;
      return;
    }
    this.fetching = true;
    void this.load();
  }

  private async load(): Promise<void> {
    try {
      const result = await this.io.request('bot.workspaces.list', { bot_id: this.botId });
      // A change made meanwhile has its own, newer answer.
      if (!this.current.busy) this.commit({ folders: cleanFolders(result), error: undefined });
    } catch (error) {
      if (isUnknownMethod(error)) {
        // A desktop with Bots but not folders has none to show, and is not asked again on this connection.
        this.unsupported = true;
        this.commit({ folders: NO_FOLDERS, error: undefined });
      } else if (!(error instanceof RemoteRpcError && error.code === 'closed')) {
        // (A dropped link is not a failure: the next `connectionReady` asks again.)
        this.commit({ error: errorMessage(error) });
      }
    } finally {
      this.fetching = false;
      if (this.stale) {
        this.stale = false;
        this.refresh();
      }
    }
  }

  /** Give the Bot one of the desktop's projects (a `path` of `projects`). Resolves to whether the desktop took it. */
  add(path: string, mode: RemoteBotWorkspaceMode): Promise<boolean> {
    return this.change(() => this.io.request('bot.workspace.add', { bot_id: this.botId, path, mode }));
  }

  /** Change how far the Bot may go in one of its folders. */
  setMode(workspaceId: string, mode: RemoteBotWorkspaceMode): Promise<boolean> {
    return this.change(() => this.io.request('bot.workspace.set_mode', { bot_id: this.botId, workspace_id: workspaceId, mode }));
  }

  /** Take a folder away from the Bot: its chats in the folder end, and what was said in them is kept. */
  removeFolder(workspaceId: string): Promise<boolean> {
    return this.change(() => this.io.request('bot.workspace.remove', { bot_id: this.botId, workspace_id: workspaceId }));
  }

  /** Answer a folder the Bot asked for: approving gives it the folder with the access it asked for. */
  decide(requestId: string, decision: 'approve' | 'deny'): Promise<boolean> {
    return this.change(() => this.io.request('bot.workspace.request.decide', { bot_id: this.botId, request_id: requestId, decision }));
  }

  /** One change at a time, as a page disables what would be a second. Resolves to whether the desktop took it; why not is in `error`. */
  private async change(send: () => Promise<BotWorkspacesResult>): Promise<boolean> {
    if (this.current.busy || !this.io.canRequest()) return false;
    this.commit({ busy: true });
    try {
      const result = await send();
      this.commit({ folders: cleanFolders(result), error: undefined, busy: false });
      return true;
    } catch (error) {
      this.commit({ error: errorMessage(error), busy: false });
      return false;
    } finally {
      if (this.stale) {
        this.stale = false;
        this.refresh();
      }
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// RemoteClient
// ─────────────────────────────────────────────────────────────────────────────

export interface RemoteClientState {
  /** `undefined` until the first list arrives. */
  sessions: readonly RemoteSessionSummary[] | undefined;
  /**
   * The Bots whose Remote Control switch is on, as the desktop sent them last.
   * `undefined` until it has answered; `'unsupported'` when it answered that it
   * does not know Bots (a version from before them), which is asked again after
   * every reconnect.
   */
  bots: readonly RemoteBotSummary[] | undefined | 'unsupported';
}

/** The Bots of a client state, none while they are not known or the desktop has none to give. */
export function knownBots(state: RemoteClientState): readonly RemoteBotSummary[] {
  return state.bots === undefined || state.bots === 'unsupported' ? [] : state.bots;
}

function cleanSummary(summary: RemoteSessionSummary): RemoteSessionSummary {
  const clean: RemoteSessionSummary = {
    ...summary,
    title: displayText(summary.title, 120),
    project_label: displayText(summary.project_label, 60),
    viewers: typeof summary.viewers === 'number' ? summary.viewers : 0,
  };
  if (summary.model !== undefined) clean.model = displayText(summary.model, 80);
  return clean;
}

function cleanBot(bot: RemoteBotSummary): RemoteBotSummary {
  const clean: RemoteBotSummary = {
    ...bot,
    name: displayText(bot.name, 60),
    description: displayText(bot.description, 160),
    waiting_threads: typeof bot.waiting_threads === 'number' ? bot.waiting_threads : 0,
  };
  // Folders asked for: a count, and none when it is anything else.
  if (!Number.isInteger(bot.pending_workspace_requests) || bot.pending_workspace_requests! <= 0) delete clean.pending_workspace_requests;
  return clean;
}

/**
 * What the desktop sends of a Bot's folders, made safe to show: names and reasons on one line, cut. Paths stay as
 * they are, since a project's path is what `bot.workspace.add` is asked with.
 */
function cleanFolders(result: BotWorkspacesResult): BotWorkspacesResult {
  return {
    workspaces: result.workspaces.map((folder) => ({ ...folder, label: displayText(folder.label, 60) })),
    projects: result.projects.map((project) => ({ ...project, label: displayText(project.label, 60) })),
    requests: result.requests.map((request) => ({ ...request, reason: displayText(request.reason, 300) })),
  };
}

/** What a desktop that has never heard of a method answers: `invalid_params`, "unknown method <name>". */
function isUnknownMethod(error: unknown): boolean {
  return error instanceof RemoteRpcError && error.code === 'invalid_params' && error.message.startsWith('unknown method');
}

/** Whether `bots.changed` shows something in the Bot's chats that its last summary did not. */
function activityChanged(was: RemoteBotSummary | undefined, now: RemoteBotSummary): boolean {
  return was === undefined || was.last_activity_at !== now.last_activity_at || was.status !== now.status || was.waiting_threads !== now.waiting_threads;
}

export type RemoteActivityPage = import('@lingxi/bridge-client/remote').SessionActivityResult;

/**
 * Everything above one connection that the pages share: the list of shared
 * sessions, the Bots and their chats, the per-session controllers (kept for the
 * life of the tab so a session's `(epoch, seq)` survives going back to the list
 * and a reconnect), and the routing of host notifications to them.
 */
export class RemoteClient {
  async activityPreview(sessionId:string,through:number){
    this.session(sessionId).requireConversation();
    return this.connection.request('session.activityPreview',{session_id:sessionId,through});
  }
  async activity(sessionId:string,after:number):Promise<RemoteActivityPage>{
    this.session(sessionId).requireConversation();
    return this.connection.request('session.activity',{session_id:sessionId,after});
  }

  private current: RemoteClientState = { sessions: undefined, bots: undefined };
  private readonly listeners = new Set<() => void>();
  private readonly controllers = new Map<string, SessionController>();
  private readonly consumedApprovals = new Set<string>();
  private readonly pendingCommands = new Map<string, number>();
  private readonly threadStores = new Map<string, BotThreads>();
  private readonly workspaceStores = new Map<string, BotWorkspaces>();
  /** The Bot each chat belongs to, for the chats listed to this browser and the ones it started. */
  private readonly threadBots = new Map<string, string>();
  private readonly clock: Clock;
  private modelsCache: Promise<ModelsListResult> | undefined;
  private readonly offs: Array<() => void> = [];

  constructor(
    private readonly connection: ViewerConnection,
    options: { clock?: Clock } = {},
  ) {
    this.clock = options.clock ?? systemClock;
    this.offs.push(
      connection.onNotification((method, params) => this.route(method, params)),
      connection.onReady(() => this.ready()),
      connection.subscribe((state) => {
        if (state.phase !== 'ready') for (const controller of this.controllers.values()) controller.connectionLost();
      }),
    );
  }

  getState = (): RemoteClientState => this.current;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private commit(change: Partial<RemoteClientState>): void {
    this.current = { ...this.current, ...change };
    for (const listener of [...this.listeners]) listener();
  }

  // Keep recent idle transcripts while they fit both budgets. Eviction discards the resume
  // cursor along with the history. A subsequent session() starts with a new snapshot.
  private trimSessions(): void {
    let bytes = 0, retained = 0;
    for (const [id, controller] of [...this.controllers].reverse()) {
      if (this.pendingCommands.has(id)) continue;
      const cost = controller.idleCost();
      if (cost === undefined) continue;
      if (retained >= IDLE_SESSIONS || bytes + cost > IDLE_HISTORY_BYTES) this.controllers.delete(id);
      else { retained++; bytes += cost; }
    }
  }

  private readonly commandRequest: Request = (method, params, options) => {
    const id = (params as { session_id?: string })?.session_id;
    if (!id || method.startsWith('session.') || method === 'image.get') return this.connection.request(method, params, options);
    this.pendingCommands.set(id, (this.pendingCommands.get(id) ?? 0) + 1);
    const release = () => {
      const remaining = (this.pendingCommands.get(id) ?? 1) - 1;
      if (remaining) this.pendingCommands.set(id, remaining);
      else { this.pendingCommands.delete(id); queueMicrotask(() => this.trimSessions()); }
    };
    try { return this.connection.request(method, params, options).finally(release); }
    catch (error) { release(); throw error; }
  };

  /** Reuse a resident session and update its access order. */
  session(sessionId: string): SessionController {
    let controller = this.controllers.get(sessionId);
    if (controller === undefined) {
      controller = new SessionController(
        sessionId,
        {
          request: this.commandRequest,
          notify: (method, params) => this.connection.notify(method, params),
          clock: this.clock,
        },
        () => this.connection.state.phase === 'ready',
        () => queueMicrotask(() => this.trimSessions()),
        this.consumedApprovals,
      );
    } else this.controllers.delete(sessionId);
    this.controllers.set(sessionId, controller);
    this.trimSessions();
    return controller;
  }

  /** The chats of a Bot, created on first use and kept. A page must `activate` it for it to list anything. */
  botThreads(botId: string): BotThreads {
    let store = this.threadStores.get(botId);
    if (store === undefined) {
      store = new BotThreads(botId, {
        request: (method, params, options) => this.connection.request(method, params, options),
        canRequest: () => this.connection.state.phase === 'ready' && this.current.bots !== 'unsupported',
        listed: (sessionIds) => {
          for (const sessionId of sessionIds) this.threadBots.set(sessionId, botId);
        },
      });
      this.threadStores.set(botId, store);
    }
    return store;
  }

  /** The folders of a Bot, created on first use and kept. A page must `activate` it for it to list anything. */
  botWorkspaces(botId: string): BotWorkspaces {
    let store = this.workspaceStores.get(botId);
    if (store === undefined) {
      store = new BotWorkspaces(botId, {
        request: (method, params, options) => this.connection.request(method, params, options),
        canRequest: () => this.connection.state.phase === 'ready' && this.current.bots !== 'unsupported',
      });
      this.workspaceStores.set(botId, store);
    }
    return store;
  }

  /** The Bot a chat belongs to, if this browser has been told: from a list of the Bot's chats, or by starting the chat. */
  botOfThread(sessionId: string): string | undefined {
    return this.threadBots.get(sessionId);
  }

  /**
   * Start a new chat of a Bot and resolve to its session id: in the folder `workspaceId` names (a `workspace_id` of
   * `BotWorkspaces`), or in the Bot's own folder if there is none. If the link drops with the request on it, the
   * desktop may have made the chat already: ask once more when the link is back, with the same `client_request_id`,
   * which the desktop answers with the first chat instead of a second.
   */
  async createBotThread(botId: string, workspaceId?: string): Promise<string> {
    if (this.current.bots === 'unsupported') throw new RemoteRpcError('unknown_session', 'this computer does not know Bots');
    const params = { bot_id: botId, client_request_id: randomId(), ...(workspaceId !== undefined ? { workspace_id: workspaceId } : {}) };
    let created: BotThreadCreateResult;
    try {
      created = await this.connection.request('bot.thread.create', params);
    } catch (error) {
      if (!(error instanceof RemoteRpcError && error.code === 'closed')) throw error;
      await this.untilReady();
      created = await this.connection.request('bot.thread.create', params);
    }
    if (typeof created.session_id !== 'string' || created.session_id.length === 0) throw new RemoteRpcError('internal', 'no session id');
    this.threadBots.set(created.session_id, botId);
    return created.session_id;
  }

  /** Resolve once the connection is ready (now, if it is); reject with `closed` if it is not within {@link RECONNECT_WAIT_MS}. */
  private untilReady(): Promise<void> {
    if (this.connection.state.phase === 'ready') return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const stop = this.connection.onReady(() => {
        this.clock.clearTimeout(timer);
        stop();
        resolve();
      });
      const timer = this.clock.setTimeout(() => {
        stop();
        reject(new RemoteRpcError('closed', 'not connected'));
      }, RECONNECT_WAIT_MS);
    });
  }

  private async fileReceipts(session_id: string, page?: { limit: number; after?: string }) {
    this.session(session_id).requireConversation();
    const result = await this.connection.request('file.list', { session_id, ...page });
    const files = result.files.map(file => {
      const offer = validateFileOffer(file);
      if (offer.session_id !== session_id || file.ref !== offer.transfer_id) throw new Error('Invalid file receipt');
      return { ...offer, ref: file.ref };
    });
    const next = result.next;
    if (next !== undefined && (typeof next !== 'string' || !/^[0-9a-f]{32}$/.test(next) || next <= (page?.after ?? ''))) {
      throw new Error('Invalid file page');
    }
    return { files, next };
  }
  async listFiles(session: string): Promise<FileReceipt[]> { return (await this.fileReceipts(session)).files; }
  listFilesPage(session: string, after?: string) { return this.fileReceipts(session, { limit: 64, after }); }
  async uploadFile(session: string, file: File, progress?: FileProgress, signal?: AbortSignal): Promise<FileReceipt> {
    this.session(session).requireConversation();
    return uploadFile(this.connection, session, file, progress, signal);
  }
  async downloadFile(file: FileReceipt, progress?: FileProgress, signal?: AbortSignal): Promise<File> {
    this.session(file.session_id).requireConversation();
    return downloadFile(this.connection, file, progress, signal);
  }

  /** The models the desktop offers; asked once per connection. */
  models(): Promise<ModelsListResult> {
    this.modelsCache ??= this.connection.request('models.list', {}).catch((error: unknown) => {
      this.modelsCache = undefined;
      throw error;
    });
    return this.modelsCache;
  }

  private ready(): void {
    this.modelsCache = undefined;
    this.connection
      .request('sessions.watch', {})
      .then((result) => this.commit({ sessions: result.sessions.map(cleanSummary) }))
      .catch(() => undefined);
    this.watchBots();
    for (const store of this.threadStores.values()) store.connectionReady();
    for (const store of this.workspaceStores.values()) store.connectionReady();
    for (const controller of this.controllers.values()) controller.connectionReady();
  }

  /**
   * Ask for the Bots and to be told when they change. A desktop built before
   * Bots answers with the unknown-method error: it has none, and nothing more
   * about Bots is asked of it until the next connection. Any other failure
   * leaves the list as it was.
   */
  private watchBots(): void {
    this.connection
      .request('bots.watch', {})
      .then(
        (result) => this.setBots(result.bots),
        (error: unknown) => {
          if (isUnknownMethod(error)) this.commit({ bots: 'unsupported' });
        },
      )
      .catch(() => undefined);
  }

  /** Replace the list of Bots; a Bot whose chats a page is showing has them listed again if its activity changed. */
  private setBots(value: unknown): void {
    if (!Array.isArray(value)) return;
    const bots = (value as RemoteBotSummary[]).filter((bot) => typeof bot?.bot_id === 'string').map(cleanBot);
    const before = knownBots(this.current);
    this.commit({ bots });
    for (const [botId, store] of this.threadStores) {
      const now = bots.find((bot) => bot.bot_id === botId);
      if (now !== undefined && activityChanged(before.find((bot) => bot.bot_id === botId), now)) store.refresh();
    }
    // A Bot that asked for a folder, or whose request was answered elsewhere, or whose chats ended with a folder, has its folders listed again.
    for (const [botId, store] of this.workspaceStores) {
      const now = bots.find((bot) => bot.bot_id === botId);
      const was = before.find((bot) => bot.bot_id === botId);
      if (now !== undefined && (activityChanged(was, now) || (was?.pending_workspace_requests ?? 0) !== (now.pending_workspace_requests ?? 0))) store.refresh();
    }
  }

  private route(method: string, params: unknown): void {
    const body = params as Record<string, unknown> | null;
    if (typeof body !== 'object' || body === null) return;
    if (method === 'sessions.changed') {
      const sessions = body['sessions'];
      if (Array.isArray(sessions)) this.commit({ sessions: (sessions as RemoteSessionSummary[]).map(cleanSummary) });
      return;
    }
    if (method === 'bots.changed') {
      this.setBots(body['bots']);
      return;
    }
    const sessionId = body['session_id'];
    const controller = typeof sessionId === 'string' ? this.controllers.get(sessionId) : undefined;
    if (controller === undefined) return;
    switch (method) {
      case 'session.preview':
        controller.handlePreview(body as unknown as SessionPreviewParams);
        break;
      case 'session.snapshot':
        controller.handleSnapshot(body as unknown as SessionSnapshotParams);
        break;
      case 'bot.voice.event':
        controller.voicePacket(body);
        break;
      case 'session.event':
        controller.handleEvent({ seq: body['seq'] as number, record: body['record'] as RemoteSeqRecord['record'] });
        break;
      case 'session.pending':
        controller.handlePending(body['pending'] as RemotePending);
        break;
      case 'session.reset':
        controller.handleReset();
        break;
      case 'session.closed':
        controller.handleClosed();
        break;
    }
  }

  dispose(): void {
    for (const off of this.offs.splice(0)) off();
    for (const controller of [...this.controllers.values()]) controller.deactivate();
    this.controllers.clear();
    this.consumedApprovals.clear();
  }
}
