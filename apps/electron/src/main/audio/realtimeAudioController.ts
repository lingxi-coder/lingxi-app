import { audioAccountMessages, realtimeAccountIssue, realtimeFailureEvent } from '../../shared/audioAccountIssue.js';
import { parseAudioUsageContext } from '../../shared/audioUsage.js';
import type { AudioUsageRecord } from '../../shared/audioUsage.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { AudioConfigurationV4 } from '../../shared/generatedAudioConfiguration.js';
import type { NativeAudioEvent } from '../../shared/nativeAudio.js';
import { MediaCaptureStopError, type MediaCaptureStartResult, type NativeAudioManager } from './nativeAudioManager.js';
import { checkedClip, realtimeFailureDetail, type RealtimeFailure, type RecordedTurn, type NativeRealtimeAudioState } from '../../shared/realtimeAudio.js';

export type RealtimeAudioDiagnostic = (
  stage: 'preflight' | 'preflight_failed' | 'connecting' | 'session_ready' | 'capture_started' | 'input_audio' | 'input_signal'
    | 'reply_audio' | 'reply_played' | 'failed' | 'closed' | 'close_unconfirmed',
  reason?: RealtimeFailure,
) => void;

function providerFailure(kind: unknown): RealtimeFailure {
  switch (kind) {
    case 'realtime_configuration': case 'unsupported': case 'invalid_request': return 'configuration';
    case 'needs_configuration': case 'all_accounts_unavailable': return 'account';
    case 'stale_session': case 'realtime_session': return 'session';
    case 'realtime_connection': return 'connection';
    case 'timeout': case 'busy': case 'permission_denied': return kind;
    default: return 'provider';
  }
}

type RealtimeAdmission = Pick<AudioUsageRecord, 'kind' | 'configurationRevision' | 'sessionId' | 'profileId' | 'providerId' | 'accountScope'>
  & { modelId?: string | null };

// Managed scopes are serialized JSON records. Non-managed service fingerprints
// are opaque strings and must match exactly.
export function sameRealtimeScope(expected: string, actual: unknown): boolean {
  if (expected === actual) return true;
  if (typeof actual !== 'string' || !expected.trimStart().startsWith('{') || !actual.trimStart().startsWith('{')) return false;
  try {
    const scope = JSON.parse(expected);
    return Number.isSafeInteger(scope.identity_generation) && isDeepStrictEqual(scope, JSON.parse(actual));
  } catch { return false; }
}

export interface RealtimeAudioRuntime {
  sessionId: string;
  realtimeAudioSupported: boolean;
  onRealtimeAudioEvent(callback: (eventJson: string) => void): () => void;
  prepareAiConsent?(model: string | undefined, service: 'Audio'): Promise<void>;
  audioSessionContext?: { profileId: string };
  startRealtimeAudio(requestJson: string, disconnected?: () => void): void;
  realtimeAudioInput(inputJson: string): void;
  stopRealtimeAudio(): void;
}
// Match AudioHelper's silenceThreshold on input for diagnostics only. The
// quieter playback floor (-60 dBFS) excludes WebRTC decoder dither.
const INPUT_SIGNAL_RMS = 0.015;
const OUTPUT_SIGNAL_RMS = 0.001;
function hasPcm16Signal(pcm: Buffer, minimumRms: number): boolean {
  const minimumEnergy = (minimumRms * 32768) ** 2 * (pcm.length / 2);
  let energy = 0;
  for (let i = 0; i < pcm.length; i += 2) {
    const sample = pcm.readInt16LE(i);
    energy += sample * sample;
    if (energy >= minimumEnergy) return true;
  }
  return false;
}
interface AudioDelta { bytes: number; data: string | Buffer; sampleRateHz: number; itemId?: string; audible: boolean }
interface CaptureAttempt {
  runtime: RealtimeAudioRuntime;
  generation: number;
  start: Promise<MediaCaptureStartResult>;
}
interface InputCloseFlight {
  attempt?: CaptureAttempt;
  observed: Promise<void>;
  observers: number;
  onClosed: Set<() => void>;
}
const INPUT_CLOSE_OBSERVER_MS = 30_000;
const INPUT_CLOSE_MAX_OBSERVERS = 64;
const REALTIME_REQUEST_MS = 120_000;

/** The authenticated current Agent owns provider realtime history, tools, and permissions. */
export class RealtimeAudioController {
  private generation = 0;
  private runtime?: RealtimeAudioRuntime;
  private releaseRuntime?: () => void;
  private operationId?: string;
  private offRuntime?: () => void;
  private offDevice?: () => void;
  private capturing = false;
  private captureAttempt?: CaptureAttempt;
  private inputClose?: InputCloseFlight;
  private inputFault?: Error;
  private inputRate = 24_000;
  private inputIdentity?: string;
  private inputSequence = -1;
  private sentInput = false;
  private sentSignal = false;
  private queue: Array<AudioDelta | undefined> = [];
  private queueHead = 0;
  private queuedBytes = 0;
  private trailingSilenceMs = 0;
  private recording?: RecordedTurn;
  private isolatedRecording = false;
  private receivedAudio = false;
  private receivedVoice = false;
  private playedVoice = false;
  private responseTimer?: ReturnType<typeof setTimeout>;
  private singleTurn = false;

  // Excludes the chunk already handed to the device.
  get pendingPlayback() {
    let durationMs = 0;
    for (let i = this.queueHead; i < this.queue.length; ++i) {
      const chunk = this.queue[i]!;
      durationMs += chunk.bytes * 500 / chunk.sampleRateHz;
    }
    return { bytes: this.queuedBytes, chunks: this.queue.length - this.queueHead, durationMs };
  }
  private duplex = false;
  private continuous = false;
  private captureReady = false;
  private outputAbort?: AbortController;
  private playback?: Promise<void>;
  private completedTurn = false;
  private requestId?: string;
  private readonly playedItems = new Set<string>();
  private usageContext?: Pick<AudioUsageRecord, 'kind' | 'configurationRevision' | 'sessionId'>;

  constructor(private readonly options: {
    audio: Pick<NativeAudioManager, 'onEvent' | 'startRealtimeCapture' | 'stopRealtimeCapture' | 'playRealtimeAudio'>;
    currentRuntime(): RealtimeAudioRuntime | undefined;
    retainRuntime?(runtime: RealtimeAudioRuntime): () => void;
    publish(state: NativeRealtimeAudioState): void;
    recordUsage?(metadata: Omit<AudioUsageRecord, 'sequence' | 'usage'>, usage: unknown): void;
    diagnostic?: RealtimeAudioDiagnostic;
    inputCloseObserverMs?: number;
  }) {}

  get sessionId(): string | undefined { return this.runtime?.sessionId; }

  private current(generation: number): boolean { return this.generation === generation && this.runtime !== undefined; }
  private waitForResponse(generation: number): void {
    clearTimeout(this.responseTimer);
    this.responseTimer = setTimeout(() => {
      if (this.current(generation)) void this.fail(realtimeFailureDetail('timeout'), 'timeout');
    }, REALTIME_REQUEST_MS);
    this.responseTimer.unref?.();
  }
  private publish(phase: NativeRealtimeAudioState['phase'], detail: string, sessionId = this.runtime?.sessionId, rejectedReviewId?: string) {
    this.options.publish({ phase, detail, generation: this.generation,
      ...(this.requestId ? { requestId: this.requestId } : {}), ...(sessionId ? { sessionId } : {}),
      ...(rejectedReviewId ? { rejectedReviewId } : {}) });
  }

  async start(configuration: AudioConfigurationV4, admission?: RealtimeAdmission,
    runtime = this.options.currentRuntime(), recording?: RecordedTurn, stillCurrent?: () => boolean, requestId?: string): Promise<void> {
    if (!runtime?.realtimeAudioSupported) throw new Error('当前 Agent 宿主尚未提供已验证的实时会话契约。');
    if (!['turn_based', 'interruptible'].includes(configuration.conversation.interaction)) throw new Error('此设备尚未验证回声消除。请使用轮流说话模式。');
    // Pin the captured owner before awaiting teardown of any previous lane.
    const release = this.options.retainRuntime?.(runtime);
    let adopted = false;
    try {
    const stopping = this.stop();
    const stoppedGeneration = this.generation;
    await stopping;
    if (this.generation !== stoppedGeneration) return;
    if (runtime.prepareAiConsent) {
      const cloud = configuration.conversation.cloud;
      await runtime.prepareAiConsent(cloud.binding === 'explicit_profile' ? cloud.profileId ?? undefined : runtime.audioSessionContext?.profileId, 'Audio');
      if (this.generation !== stoppedGeneration) return;
    }
    // Teardown may have waited on the previous microphone. Do not adopt a stale route.
    if (stillCurrent && !stillCurrent()) throw new Error('Realtime audio context changed');
    this.duplex = !recording && configuration.conversation.interaction === 'interruptible';
    this.recording = recording;
    this.singleTurn = !!recording;
    this.isolatedRecording = recording?.isolated === true;
    this.sentInput = false;
    this.sentSignal = false;
    this.receivedAudio = false;
    this.receivedVoice = false;
    this.playedVoice = false;
    this.runtime = runtime;
    this.requestId = requestId;
    this.releaseRuntime = release;
    adopted = true;
    const generation = ++this.generation;
    const frozen = structuredClone(configuration);
    this.operationId = randomUUID();
    const { cloud } = frozen.conversation;
    const follow = cloud.binding === 'follow_session';
    const profile = follow ? admission?.profileId : cloud.profileId;
    const scope = follow && admission?.accountScope !== 'unbound' ? admission?.accountScope : undefined;
    const model = cloud.modelId ?? admission?.modelId;
    // Only a usage event can attest which provider, account and model ran.
    this.usageContext = admission && {
      kind: admission.kind, configurationRevision: admission.configurationRevision, sessionId: runtime.sessionId,
    };
    this.offRuntime = runtime.onRealtimeAudioEvent((eventJson) => {
      if (!this.current(generation)) return;
      try {
        const event = JSON.parse(eventJson);
        if (event.operationId !== this.operationId || (event.sessionId !== undefined && event.sessionId !== runtime.sessionId)) return;
        if (event.type === 'session_ready' && stillCurrent && !stillCurrent()) {
          void this.fail(realtimeFailureDetail('session'), 'session');
          return;
        }
        if (event.type === 'session_ready' && !recording) {
          // The bridge exposes a concrete profile for a bound managed account.
          // Otherwise the requested profile is the logical pool, not its selected key.
          const negotiatedProfile = scope && profile?.startsWith('account.')
            ? event.profileId : (event.requestedProfileId ?? event.profileId);
          if ((profile && negotiatedProfile !== profile) || (scope && !sameRealtimeScope(scope, event.accountScope))) {
            void this.fail(realtimeFailureDetail('session'), 'session');
            return;
          }
          if ((model && event.model !== model) || (event.continuousAudio && (!this.duplex || event.isolated !== true))) {
            void this.fail(realtimeFailureDetail('configuration'), 'configuration');
            return;
          }
        }
        this.receive(event, generation);
      }
      catch (error) { void this.fail(error instanceof Error ? error.message : '实时事件无效'); }
    });
    this.offDevice = this.options.audio.onEvent((event) => this.deviceEvent(event, generation));
    this.waitForResponse(generation);
    this.options.diagnostic?.('connecting');
    this.publish('requestingPermission', '正在连接实时语音服务…');
    try {
      if (stillCurrent && !stillCurrent()) throw new Error('Realtime audio context changed');
      runtime.startRealtimeAudio(JSON.stringify({ operationId: this.operationId, kind: 'realtime', cloud: frozen.conversation.cloud,
        language: frozen.language, rate: frozen.rate, ...(recording?.chatVoice ? { question: recording.question } : {}), interaction: recording?.chatVoice ? "chat_voice" : recording ? (recording.isolated ? "isolated" : "turn_based") : frozen.conversation.interaction, ...(frozen.conversation.voice ? { voice: frozen.conversation.voice.id } : {}), maxPayloadBytes: 8 * 1024 * 1024, timeoutMs: REALTIME_REQUEST_MS }), () => {
          if (this.current(generation)) void this.fail(realtimeFailureDetail('connection'), 'connection');
        });
    } catch {
      if (this.current(generation)) await this.fail(realtimeFailureDetail('session'), 'session');
      throw new Error(realtimeFailureDetail('session'));
    }
    } finally {
      if (!adopted) release?.();
    }
  }

  private deviceEvent(event: NativeAudioEvent, generation: number) {
    if (!this.current(generation)) return;
    if (event.type !== 'capture_chunk' || !this.capturing || event.owner.kind !== 'session' || event.owner.id !== this.runtime?.sessionId) return;
    if (event.sampleRateHz !== this.inputRate) { void this.fail('麦克风采样率与实时会话输入格式不一致。'); return; }
    const identity = `${event.identity.service_epoch}:${event.identity.generation}:${event.identity.id}`;
    if (this.inputIdentity === undefined) this.inputIdentity = identity;
    if (identity !== this.inputIdentity || event.sequence <= this.inputSequence) return;
    if (event.sequence !== this.inputSequence + 1) { void this.fail('实时输入序列中断，请重新开始。'); return; }
    const bytes = Buffer.byteLength(event.pcmBase64, 'base64');
    if (!bytes || bytes % 2) { void this.fail('实时音频输入帧长度无效。'); return; }
    this.inputSequence = event.sequence;
    try { this.runtime.realtimeAudioInput(JSON.stringify({ type: 'audio', operationId: this.operationId, audioBase64: event.pcmBase64 })); }
    catch (error) { void this.fail(error instanceof Error ? error.message : '实时音频输入发送失败'); return; }
    if (!this.current(generation) || !this.options.diagnostic) return;
    if (!this.sentInput) {
      this.sentInput = true;
      this.options.diagnostic('input_audio');
    }
    if (!this.sentSignal && hasPcm16Signal(Buffer.from(event.pcmBase64, 'base64'), INPUT_SIGNAL_RMS)) {
      this.sentSignal = true;
      this.options.diagnostic('input_signal');
    }
  }

  private receive(event: Record<string, unknown>, generation: number) {
    if (realtimeFailureEvent(event)) {
      if (event.kind === 'cancelled') { void this.stop().catch(() => undefined); return; }
      const issue = realtimeAccountIssue(event);
      const reason = issue ? 'account' : providerFailure(event.kind);
      void this.fail(issue ? audioAccountMessages[issue] : realtimeFailureDetail(reason), reason);
      return;
    }
    switch (event.type) {
      case 'usage':
        {
          const context = parseAudioUsageContext(event.usageContext);
          if (this.usageContext && context && context.operationId === this.operationId) {
            this.options.recordUsage?.({ ...this.usageContext, ...context, ...(typeof event.turnId === 'string' ? { turnId: event.turnId } : {}) }, event);
          }
        }
        break;
      case 'session_ready':
        // A reviewed recording retains its end-to-end response budget.
        // Ordinary listening is unlimited until the user commits a turn.
        if (!this.singleTurn) clearTimeout(this.responseTimer);
        this.continuous = this.duplex && event.continuousAudio === true;
        {
          const format = event.inputFormat && typeof event.inputFormat === 'object' ? event.inputFormat as Record<string, unknown> : {};
          if (format.encoding !== 'pcm16' || format.channels !== 1 || typeof format.sampleRateHz !== 'number' || !Number.isInteger(format.sampleRateHz) || format.sampleRateHz < 8_000 || format.sampleRateHz > 768_000) throw new Error('实时音频输入格式不受支持。');
          this.inputRate = format.sampleRateHz;
        }
        this.options.diagnostic?.('session_ready');
        if (this.singleTurn) {
          const clip = this.recording;
          if (!clip || event.model !== clip.model || (event.requestedProfileId ?? event.profileId) !== clip.profileId ||
              (clip.isolated && event.isolated !== true) ||
              (clip.accountScope !== 'unbound' && event.accountScope !== clip.accountScope) ||
              !event.accountScope || this.runtime?.sessionId !== clip.sessionId) {
            throw new Error('录音接收方已改变，请重新确认。');
          }
          const { rate } = checkedClip(clip.wav);
          if (rate !== this.inputRate) throw new Error('录音采样率与模型不匹配。');
          // No retry token can be issued after handing any audio to the runtime.
          this.recording = undefined;
          // Up to 20 chunks plus commit, within the 32-entry ingress queue.
          for (let offset = 44; offset < clip.wav.length; offset += rate * 2) {
            if (!this.current(generation)) return;
            const chunk = clip.wav.subarray(offset, offset + rate * 2);
            const audioBase64 = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString('base64');
            this.runtime.realtimeAudioInput(JSON.stringify({ type: 'audio', operationId: this.operationId, audioBase64 }));
          }
          if (!this.current(generation)) return;
          this.runtime.realtimeAudioInput(JSON.stringify({ type: 'commit', operationId: this.operationId }));
          if (this.current(generation)) this.publish('thinking', '正在处理录音');
          break;
        }
        void this.capture(generation);
        break;
      case 'interrupted':
        if (this.duplex) {
          this.outputAbort?.abort();
          this.queue = []; this.queueHead = 0; this.queuedBytes = 0; this.trailingSilenceMs = 0;
          this.completedTurn = false; this.playedItems.clear();
          this.publish('listening', '正在聆听…');
        }
        break;
      case 'audio_delta': {
        if (typeof event.audioBase64 !== 'string' || event.audioBase64.length > 2 * 1024 * 1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(event.audioBase64)
          || event.encoding !== 'pcm16' || event.channels !== 1 || typeof event.sampleRateHz !== 'number' || !Number.isInteger(event.sampleRateHz) || event.sampleRateHz < 8_000 || event.sampleRateHz > 768_000) throw new Error('实时音频输出格式无效。');
        const bytes = Buffer.byteLength(event.audioBase64, 'base64');
        if (!bytes || bytes % 2 || event.audioBase64.length % 4) throw new Error('实时音频帧长度无效。');
        // A continuous peer keeps sending silence after it finishes speaking.
        // Keep short pauses, but don't let a busy player accumulate seconds
        // of empty output or delay the next reply. Never gate the microphone.
        const pcm = this.continuous || (!this.playedVoice && this.options.diagnostic) ? Buffer.from(event.audioBase64, 'base64') : undefined;
        const audible = !!pcm && hasPcm16Signal(pcm, OUTPUT_SIGNAL_RMS);
        if (this.continuous && !audible) {
          const playing = this.playback && !this.outputAbort?.signal.aborted;
          const pauseMs = this.trailingSilenceMs + bytes * 500 / event.sampleRateHz;
          if ((!playing && this.queueHead === this.queue.length) || pauseMs > 200) break;
          this.trailingSilenceMs = pauseMs;
        } else {
          this.trailingSilenceMs = 0;
        }
        if (this.queue.length - this.queueHead >= 128 || this.queuedBytes + bytes > 8 * 1024 * 1024) throw new Error('实时音频输出队列已满，请重新开始。');
        this.receivedAudio = true;
        if (audible && !this.receivedVoice) {
          this.receivedVoice = true;
          this.options.diagnostic?.('reply_audio');
        }
        const queued = this.playback || !this.captureReady || this.queueHead !== this.queue.length;
        this.queue.push({ bytes, audible, data: pcm && queued ? pcm : event.audioBase64, sampleRateHz: event.sampleRateHz, ...(typeof event.itemId === 'string' ? { itemId: event.itemId } : {}) });
        this.queuedBytes += bytes;
        this.drain(generation);
        break;
      }
      case 'turn_completed':
        clearTimeout(this.responseTimer);
        if (this.isolatedRecording) {
          if (!this.receivedAudio) throw new Error('模型没有返回可播放的语音。');
        }
        this.completedTurn = true;
        this.drain(generation);
        break;
      case 'closed': void this.stop().catch(() => undefined); break;
      default: break;
    }
  }

  private async capture(generation: number) {
    if (!this.current(generation) || this.capturing || this.captureAttempt || this.inputClose || this.inputFault) return;
    this.inputIdentity = undefined; this.inputSequence = -1; this.capturing = true;
    const runtime = this.runtime!;
    let resolveStart!: (result: MediaCaptureStartResult) => void;
    let rejectStart!: (error: unknown) => void;
    const start = new Promise<MediaCaptureStartResult>((resolve, reject) => { resolveStart = resolve; rejectStart = reject; });
    const attempt: CaptureAttempt = { runtime, generation, start };
    this.captureAttempt = attempt;
    try {
      void this.options.audio.startRealtimeCapture(runtime.sessionId, this.inputRate).then(resolveStart, rejectStart);
    } catch (error) {
      rejectStart(error);
    }
    try {
      const result = await start;
      if (!this.current(generation) || !this.capturing || this.captureAttempt !== attempt) return;
      if (result.type === 'failed' || result.type === 'failed_without_resource') {
        if (result.captureAdmission === 'never_admitted') { this.captureAttempt = undefined; this.capturing = false; }
        await this.fail(result.error.message); return;
      }
      if (result.type !== 'recording_started') { await this.fail('麦克风采集返回无效结果'); return; }
      this.captureReady = true;
      this.options.diagnostic?.('capture_started');
      this.publish('listening', this.duplex ? '正在聆听 · 可随时说话打断' : '正在聆听 · 说完后轻点 Orb 发送');
      if (this.duplex && (this.queueHead < this.queue.length || this.completedTurn)) this.drain(generation);
    } catch (error) {
      if (this.current(generation) && this.capturing && this.captureAttempt === attempt) {
        await this.fail(error instanceof Error ? error.message : '麦克风采集失败');
      }
    }
  }

  // A caller's deadline is distinct from the cleanup task. The latter still
  // waits for a late start and sends at most one stop, even after a timeout.
  private closeInput(runtime: RealtimeAudioRuntime, attempt?: CaptureAttempt): Promise<void> {
    if (this.inputClose) {
      if (this.inputClose.attempt !== attempt) return Promise.reject(new Error('another input close is unresolved'));
      return this.observeInputClose(this.inputClose);
    }
    const cleanup = Promise.resolve().then(async () => {
      if (attempt) {
        const start = await attempt.start;
        if ((start.type === 'failed' || start.type === 'failed_without_resource') && start.captureAdmission === 'never_admitted') return;
        if (start.type !== 'recording_started') {
          throw new MediaCaptureStopError('capture admission and cleanup are unconfirmed', false, start.captureClosed);
        }
        await this.options.audio.stopRealtimeCapture(runtime.sessionId, start.handle);
      } else {
        await this.options.audio.stopRealtimeCapture(runtime.sessionId);
      }
    });
    const configured = this.options.inputCloseObserverMs ?? INPUT_CLOSE_OBSERVER_MS;
    const budget = Number.isFinite(configured) ? Math.max(1, Math.min(INPUT_CLOSE_OBSERVER_MS, configured)) : INPUT_CLOSE_OBSERVER_MS;
    let timer: ReturnType<typeof setTimeout>;
    const observed = new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('audio capture stop remains unconfirmed')), budget);
      cleanup.then(() => { clearTimeout(timer); resolve(); }, (error: unknown) => { clearTimeout(timer); reject(error); });
    });
    const flight: InputCloseFlight = { attempt, observed, observers: 0, onClosed: new Set() };
    this.inputClose = flight;
    // Exactly one continuation is installed on the close flight, regardless of
    // how many callers observe it. Failed/expired flights remain fenced.
    const retireConfirmed = () => {
      if (this.inputClose === flight) { this.inputClose = undefined; this.inputFault = undefined; }
      if (this.captureAttempt === attempt) this.captureAttempt = undefined;
      for (const callback of flight.onClosed) callback();
      flight.onClosed.clear();
    };
    void observed.then(retireConfirmed, (error: unknown) => {
      if (this.inputClose === flight) this.inputFault = error instanceof Error ? error : new Error(String(error));
      if (error instanceof MediaCaptureStopError) {
        if (error.cleanupConfirmed) retireConfirmed();
        else if (error.whenClosed) void error.whenClosed.then(retireConfirmed);
      }
    });
    // The observation deadline does not cancel the original cleanup. A later
    // verified close can unblock a new session without replaying this commit.
    void cleanup.then(retireConfirmed, (error: unknown) => {
      if (error instanceof MediaCaptureStopError) {
        if (error.cleanupConfirmed) retireConfirmed();
        else if (error.whenClosed) void error.whenClosed.then(retireConfirmed);
      }
    });
    return this.observeInputClose(flight);
  }

  private observeInputClose(flight: InputCloseFlight): Promise<void> {
    if (flight.observers >= INPUT_CLOSE_MAX_OBSERVERS) return Promise.reject(new Error('too many audio close observers'));
    flight.observers += 1;
    return flight.observed.then(
      () => { flight.observers -= 1; },
      (error: unknown) => { flight.observers -= 1; throw error; },
    );
  }

  async commit(): Promise<void> {
    if (this.duplex) return;
    const runtime = this.runtime;
    const attempt = this.captureAttempt;
    if (!runtime || !this.capturing || !attempt || attempt.runtime !== runtime) return;
    const generation = this.generation;
    // Close the input gate before the first await or native stop dispatch.
    this.capturing = false;
    try {
      await this.closeInput(runtime, attempt);
    } catch (error) {
      if (this.current(generation)) await this.fail(error instanceof Error ? error.message : '麦克风停止未确认');
      throw error;
    }
    if (!this.current(generation) || runtime !== this.runtime) return;
    this.waitForResponse(generation);
    try {
      runtime.realtimeAudioInput(JSON.stringify({ type: 'commit', operationId: this.operationId }));
      if (this.current(generation)) this.publish('thinking', '正在生成实时语音回复…');
    } catch {
      if (this.current(generation)) await this.fail(realtimeFailureDetail('connection'), 'connection');
      throw new Error(realtimeFailureDetail('connection'));
    }
  }

  private dequeuePlayback(): AudioDelta {
    const delta = this.queue[this.queueHead]!;
    // Release the payload now; compact only the empty slots in batches.
    this.queue[this.queueHead++] = undefined;
    // Drop the consumed prefix in batches so playback stays in order without shifting every sample.
    if (this.queueHead === this.queue.length) {
      this.queue = [];
      this.queueHead = 0;
    } else if (this.queueHead >= 64) {
      this.queue.splice(0, this.queueHead);
      this.queueHead = 0;
    }
    return delta;
  }

  // Combine adjacent short PCM packets that arrived during a native play call.
  // A bounded batch keeps interruption responsive and preserves item boundaries.
  private playbackBatch(): AudioDelta {
    const first = this.dequeuePlayback();
    if (!this.continuous || this.queueHead === this.queue.length) return first;
    const chunks = [first];
    let bytes = first.bytes;
    while (this.queueHead < this.queue.length) {
      const next = this.queue[this.queueHead]!;
      if (next.sampleRateHz !== first.sampleRateHz || next.itemId !== first.itemId ||
          bytes + next.bytes > first.sampleRateHz * 0.4) break;
      chunks.push(this.dequeuePlayback());
      bytes += next.bytes;
    }
    if (chunks.length === 1) return first;
    const data = Buffer.concat(chunks.map(item => typeof item.data === 'string' ? Buffer.from(item.data, 'base64') : item.data), bytes);
    return { ...first, bytes, data, audible: chunks.some(item => item.audible) };
  }

  private drain(generation: number) {
    if (this.playback || (this.duplex && !this.captureReady)) return;
    const output = this.duplex ? new AbortController() : undefined;
    this.outputAbort = output;
    let closeAfterDrain = false;
    const task = (async () => {
      if (this.queueHead < this.queue.length) {
        this.publish('speaking', this.duplex ? '正在播放 · 可随时说话打断' : '正在播放实时回复 · 轮流说话模式');
      }
      while (this.current(generation) && this.queueHead < this.queue.length) {
        const delta = this.playbackBatch(); this.queuedBytes -= delta.bytes;
        const result = await this.options.audio.playRealtimeAudio(this.runtime!.sessionId, typeof delta.data === 'string' ? delta.data : delta.data.toString('base64'), delta.sampleRateHz, output?.signal).catch(error => {
          if (!output?.signal.aborted) throw error;
          return undefined;
        });
        if (!result || output?.signal.aborted) return;
        if (!this.current(generation)) return;
        if (result.type === 'failed' || result.type === 'failed_without_resource') throw new Error(result.error.message);
        if (result.type !== 'playback_completed') throw new Error('实时音频播放未确认。');
        if (delta.audible && !this.playedVoice) {
          this.playedVoice = true;
          this.options.diagnostic?.('reply_played');
        }
        if (delta.itemId) this.playedItems.add(delta.itemId);
      }
      if (this.current(generation) && this.continuous && !this.completedTurn && this.queueHead >= this.queue.length) {
        // GPT-Live has a continuous timeline with no response.done marker.
        this.publish('listening', '正在聆听…');
      }
      if (this.current(generation) && this.completedTurn && this.queueHead >= this.queue.length) {
        this.completedTurn = false;
        if (this.playedItems.size) for (const itemId of this.playedItems) this.runtime!.realtimeAudioInput(JSON.stringify({ type: 'playback_completed', operationId: this.operationId, itemId }));
        else this.runtime!.realtimeAudioInput(JSON.stringify({ type: 'playback_completed', operationId: this.operationId }));
        this.playedItems.clear();
        if (this.singleTurn) {
          closeAfterDrain = this.isolatedRecording;
          if (!closeAfterDrain) this.publish('paused', '录音回复已播放，麦克风保持关闭。');
        } else if (this.duplex) this.publish('listening', '正在聆听…');
        else await this.capture(generation);
      }
    })();
    this.playback = task;
    void task.catch((error) => { if (this.current(generation)) void this.fail(error instanceof Error ? error.message : '实时播放失败'); }).finally(() => {
      if (this.playback !== task) return;
      this.playback = undefined;
      if (!this.current(generation)) return;
      if (closeAfterDrain) void this.stop().catch(() => undefined);
      else if (this.queueHead < this.queue.length || this.completedTurn) this.drain(generation);
    });
  }

  private async fail(message: string, reason: RealtimeFailure = 'device') {
    this.options.diagnostic?.('failed', reason);
    try { await this.closeSession(message); } catch { /* Unconfirmed device cleanup remains fenced. */ }
  }

  stop(): Promise<void> { return this.closeSession(); }

  private async closeSession(failure?: string): Promise<void> {
    const generation = ++this.generation;
    const rejectedReviewId = this.recording?.reviewId;
    const attempt = this.captureAttempt;
    const playbackActive = this.playback !== undefined;
    const runtime = this.runtime; this.runtime = undefined; this.operationId = undefined;
    const release = this.releaseRuntime; this.releaseRuntime = undefined;
    this.offRuntime?.(); this.offRuntime = undefined; this.offDevice?.(); this.offDevice = undefined;
    this.outputAbort?.abort(); this.duplex = false;
    this.continuous = false; this.captureReady = false;
    this.recording = undefined; this.singleTurn = false;
    clearTimeout(this.responseTimer);
    this.responseTimer = undefined;
    this.isolatedRecording = false;
    this.capturing = false; this.queue = []; this.queueHead = 0; this.queuedBytes = 0; this.trailingSilenceMs = 0; this.completedTurn = false; this.playedItems.clear(); this.playback = undefined;
    if (runtime) {
      try { runtime.stopRealtimeAudio(); } catch { /* A disconnected runtime still needs device capture released. */ }
    }
    // Register before awaiting: the close may both reject and confirm cleanup
    // in the same microtask. A timed-out observer must not release early.
    const closing = this.inputClose ? this.observeInputClose(this.inputClose)
      : attempt && runtime ? this.closeInput(runtime, attempt)
      : this.inputFault ? Promise.reject(this.inputFault)
      : runtime && playbackActive ? this.closeInput(runtime) : undefined;
    const flight = this.inputClose;
    if (release && flight) flight.onClosed.add(release);
    else release?.();
    // The device receipt can take seconds. Publish the original error now
    // without releasing the capture or letting a late stop overwrite it.
    if (failure && generation === this.generation) this.publish('failed', failure, runtime?.sessionId, rejectedReviewId);
    try {
      await closing;
    } catch (error) {
      this.options.diagnostic?.('close_unconfirmed', 'device');
      if (!failure && generation === this.generation) this.publish('failed', error instanceof Error ? error.message : '麦克风停止未确认', runtime?.sessionId);
      throw error;
    }
    if (runtime) this.options.diagnostic?.('closed');
    if (!failure && generation === this.generation) this.publish('paused', '实时会话已停止', runtime?.sessionId);
  }
}
