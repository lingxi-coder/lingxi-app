import type { ImageRefDto, AudioOperationDto, AudioOperationResultDto } from '@lingxi/bridge-client';
import type { TrackedSpeechTerminal } from '../../bridge/bridgeTypes.js';

import type { AudioConfigurationV4 } from '../../../shared/generatedAudioConfiguration.js';
import { resolveAudioLanguage } from '../../../shared/generatedAudioConfiguration.js';
import { offlineVoiceModelById } from '../../../shared/voiceModelCatalog.js';
import { sanitizeSpeakableText, StreamingSpeechSegmenter } from './segmenter.js';
import { tr } from '../../i18n/locale.js';
import { audioAccountIssue } from '../../../shared/audioAccountIssue.js';

export type VoiceFlowPhase =
  | 'requestingPermission'
  | 'configurationRequired'
  | 'checking'
  | 'listening'
  | 'recognizing'
  | 'thinking'
  | 'speaking'
  | 'interrupting'
  | 'paused'
  | 'failed';

export interface VoiceFlowState {
  phase: VoiceFlowPhase;
  failedOperation?: 'recognition' | 'speech';
  detail: string;
  detailTranslation?: { message: VoiceFlowMessage; value: string };
  generation: number;
  activeTurnId?: number;
}

interface VoiceFlowMessage {
  key: string;
  args: readonly (string | number | VoiceFlowMessage)[];
}

function flowMessage(key: string, ...args: VoiceFlowMessage['args']): VoiceFlowMessage {
  return { key, args };
}

function resolveFlowMessage(message: VoiceFlowMessage): string {
  return tr(message.key, ...message.args.map(argument => typeof argument === 'object' ? resolveFlowMessage(argument) : argument));
}

function flowDetail(message: string | VoiceFlowMessage): Pick<VoiceFlowState, 'detail' | 'detailTranslation'> {
  if (typeof message === 'string') return { detail: message, detailTranslation: undefined };
  const value = resolveFlowMessage(message);
  return { detail: value, detailTranslation: { message, value } };
}

/** Re-resolve app copy when the UI language changes; backend and user text stay intact. */
export function voiceFlowDetail(state: VoiceFlowState): string {
  if (state.phase === 'configurationRequired' || state.phase === 'failed') {
    const issue = audioAccountIssue(state.detail);
    if (issue) return tr(`desktop_flow_cloud_${issue}`);
    if (state.detail.startsWith('no_speech: ')) return tr('voice_no_speech_recognized');
  }
  const translation = state.detailTranslation;
  // External state adapters may spread the default state and replace its detail.
  return translation && state.detail === translation.value ? resolveFlowMessage(translation.message) : state.detail;
}

export const DEFAULT_VOICE_FLOW_STATE: VoiceFlowState = {
  phase: 'paused',
  ...flowDetail(flowMessage('desktop_flow_idle')),
  generation: 0,
};

export interface VoiceFlowPreferences {
  configuration: AudioConfigurationV4;
  revision: number;
  providerSpeech?: boolean;
}

export interface VoiceFlowTurnToken {
  sessionId: string;
  clientTurnId: string;
  purpose: 'composer' | 'flow';
  turnId?: number;
}

export interface VoiceFlowTrackedSpeechEvent {
  type: 'started' | 'delta' | 'message' | 'quota_exhausted' | 'api_error' | 'completion';
  token: VoiceFlowTurnToken;
  text: string;
  turnId?: number;
  terminal?: TrackedSpeechTerminal;
}

export interface VoiceFlowBridge {
  sendTrackedPrompt(
    text: string,
    images?: ImageRefDto[],
    imageNames?: string[],
    filePaths?: string[],
    options?: { purpose?: 'composer' | 'flow' },
  ): { token: VoiceFlowTurnToken; queued: Promise<void> } | null;
  subscribeTrackedSpeech(token: VoiceFlowTurnToken, listener: (event: VoiceFlowTrackedSpeechEvent) => void): () => void;
  cancelTrackedPrompt(token: VoiceFlowTurnToken): Promise<void>;
}

interface FlowRecognition {
  sequence: number;
  text: string;
  isFinal: boolean;
}

export interface VoiceFlowAudio {
  execute(operation: AudioOperationDto, configurationRevision: number, localSpeechOnly?: boolean,
    observe?: (progress: FlowRecognition) => void): Promise<{ result: AudioOperationResultDto }>;
  finishListen(): Promise<void>;
  cancel(): Promise<void>;
}

export interface VoiceFlowTimers {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface VoiceFlowControllerOptions {
  audio: VoiceFlowAudio;
  bridge: VoiceFlowBridge;
  getPreferences: () => VoiceFlowPreferences;
  timers: VoiceFlowTimers;
  onStateChange: (state: VoiceFlowState) => void;
}

interface InterruptContext {
  pausedSegments: string[];
  modelError?: 'api_error' | 'quota_exhausted';
  streamOwner?: VoiceFlowTurnToken;
  turnId?: number;
  previousPreferences: VoiceFlowPreferences | null;
}

function errorDetail(result: AudioOperationResultDto): string | null {
  return result.type === 'failed' || result.type === 'failed_without_resource' ? `${result.error.kind}: ${result.error.message}` : null;
}

function requiresConfiguration(result: AudioOperationResultDto): boolean {
  if (result.type !== 'failed' && result.type !== 'failed_without_resource') return false;
  const issue = audioAccountIssue(result.error.message);
  if (issue === 'rate_limited' || issue === 'quota_exhausted' || issue === 'service_error') return false;
  return ['permission_denied', 'model_missing', 'voice_missing', 'unavailable', 'unsupported', 'invalid_request'].includes(result.error.kind);
}

function voiceOverride(configuration: AudioConfigurationV4): string | undefined {
  const voice = configuration.speech.voice;
  if (!voice) return undefined;
  return voice.source === 'offline'
    ? `sherpa:${voice.modelId ?? configuration.speech.offlineModelId ?? ''}:${voice.id}`
    : voice.source === 'system' ? `system:${voice.id}` : undefined;
}

export class VoiceFlowController {
  private generation = 0;
  private state: VoiceFlowState = DEFAULT_VOICE_FLOW_STATE;
  private offTrackedSpeech: (() => void) | null = null;
  private relistenTimer: unknown = null;
  private playbackHandoff: unknown = null;
  private playbackDeadline: unknown = null;
  private stream?: { committed: string[]; hearingSpeech: boolean };
  private activeStreamTurn?: VoiceFlowTurnToken;
  // Only subscriptions live here. Pending messages and their admission
  // policy belong to the same bridge as typed composer input.
  private readonly replyObservers = new Set<() => void>();
  private currentToken: VoiceFlowTurnToken | null = null;
  private cancellationTask: { token: VoiceFlowTurnToken; promise: Promise<boolean> } | null = null;
  private currentTurnId: number | undefined;
  private speechQueue: string[] = [];
  private playback?: { segment: string };
  private streamComplete = false;
  private acceptedSpeechText = '';
  private interruptContext: InterruptContext | null = null;
  private listeningActive = false;
  private listeningFinalizeRequested = false;
  private turnPreferences: VoiceFlowPreferences | null = null;
  private disposed = false;

  constructor(private readonly options: VoiceFlowControllerOptions) {
    this.publish();
  }

  isActive(): boolean {
    const { phase } = this.getState();
    return !this.disposed && phase !== 'failed' && phase !== 'configurationRequired' && phase !== 'paused';
  }

  getState(): VoiceFlowState {
    return this.state;
  }

  /** The first input level (including silence) confirms that the microphone is live. */
  noteCaptureStarted(): void {
    if (this.state.phase !== 'checking' || !this.listeningActive || this.listeningFinalizeRequested || this.disposed) return;
    this.update({ phase: 'listening', ...flowDetail(flowMessage('voice_listening')) });
  }

  /** The first syllable may precede the decoder's first token. Defer playback
   * until quiet, with a separate deadline for persistent background noise. */
  noteInputActivity(): void {
    if (this.playbackHandoff === null || !this.stream) return;
    this.resumePlayback(this.generation);
  }

  /** The recorder has released the microphone. The transcription request
   * may still be in flight. Do not finish the same recording again. */
  noteCaptureEnded(): void {
    if (!this.listeningActive || this.listeningFinalizeRequested || this.disposed || this.stream) return;
    this.listeningFinalizeRequested = true;
    this.showFinalizing();
  }

  async start(): Promise<void> {
    if (this.listeningActive || this.disposed) return;
    const generationBeforeCancellation = this.generation;
    // A playback failure can leave the backend turn alive. Do not let Retry
    // silently replace its cancellation handle with a competing submission.
    if (this.currentToken && !await this.cancelOwnedTurn(this.currentToken)) return;
    if (!this.isCurrent(generationBeforeCancellation) || this.listeningActive || this.currentToken) return;
    const generation = this.bumpGeneration();
    this.clearTimers();
    this.resetTurnState();
    this.update({ phase: 'requestingPermission', ...flowDetail(flowMessage('desktop_flow_preparing_audio')) });
    await this.startListening(generation, false);
  }

  async stop(prompt: 'cancel' | 'detach' = 'cancel'): Promise<boolean> {
    const generation = this.bumpGeneration();
    // Losing the audio surface does not revoke an already submitted task.
    if (prompt === 'detach' && this.currentToken) this.releaseOwnedTurn(this.currentToken);
    const token = this.currentToken;
    this.clearTimers();
    this.listeningActive = false;
    // Revoke a queued credential hydration immediately, even if native audio
    // teardown is slow. Both cancellations retain the captured old owner.
    const cancelTurn = token ? this.cancelOwnedTurn(token) : Promise.resolve(true);
    let closeError: string | VoiceFlowMessage | undefined;
    try { await this.options.audio.cancel(); }
    catch { closeError = flowMessage('desktop_flow_audio_close_pending'); }
    const released = await cancelTurn;
    if (!this.isCurrent(generation) || !released) return false;
    if (closeError !== undefined) {
      this.fail(closeError);
      return false;
    }
    this.cleanupTrackedSpeech();
    this.resetTurnState();
    this.update({ phase: 'paused', ...flowDetail(flowMessage('desktop_flow_idle')) });
    return true;
  }

  async retry(): Promise<void> {
    await this.start();
  }

  async orb(): Promise<void> {
    switch (this.state.phase) {
      case 'listening':
      case 'recognizing':
      case 'interrupting':
        await this.finishListening(this.generation);
        return;
      case 'thinking':
      case 'speaking':
        await this.beginInterrupt();
        return;
      case 'paused':
        await this.start();
        return;
      case 'requestingPermission':
      case 'configurationRequired':
      case 'failed':
        await this.retry();
        return;
      default:
        return;
    }
  }

  dispose(prompt: 'cancel' | 'detach' = 'cancel'): void {
    if (prompt === 'detach' && this.currentToken) this.releaseOwnedTurn(this.currentToken);
    if (this.disposed) {
      if (this.currentToken) void this.cancelOwnedTurn(this.currentToken);
      return;
    }
    this.disposed = true;
    const token = this.currentToken;
    this.clearTimers();
    this.cleanupTrackedSpeech();
    void this.options.audio.cancel().catch(() => undefined);
    if (token) void this.cancelOwnedTurn(token);
    else this.resetTurnState();
  }

  private async startListening(generation: number, interrupting: boolean): Promise<void> {
    const preferences = this.options.getPreferences();
    this.turnPreferences = {
      configuration: structuredClone(preferences.configuration),
      revision: preferences.revision,
      providerSpeech: preferences.configuration.speech.source === 'provider' ||
        (preferences.configuration.speech.source === 'automatic' && !preferences.configuration.speech.voice && preferences.providerSpeech === true),
    };
    this.listeningActive = true;
    this.listeningFinalizeRequested = false;
    this.update({
      phase: interrupting ? 'interrupting' : 'checking',
      ...flowDetail(flowMessage(interrupting ? 'desktop_flow_replacement_question' : 'desktop_flow_checking_detail')),
    });
    const configuration = this.turnPreferences.configuration;
    const stream = !interrupting && configuration.conversation.mode === 'agent' && configuration.recognition.source === 'offline'
      && offlineVoiceModelById(configuration.recognition.offlineModelId ?? '')?.streaming
      ? { committed: [] as string[], hearingSpeech: false } : undefined;
    this.stream = stream;
    let result: AudioOperationResultDto;
    try {
      ({ result } = await this.options.audio.execute({
        type: 'listen',
        language: resolveAudioLanguage(this.turnPreferences.configuration.language, typeof navigator !== 'undefined' ? navigator.language : 'en-US'),
      }, this.turnPreferences.revision, undefined, stream ? progress => {
        if (!this.isCurrent(generation) || !this.listeningActive || this.stream !== stream) return;
        if (progress.sequence !== stream.committed.length || !progress.text.trim()) return;
        this.clearPlaybackHandoff();
        stream.hearingSpeech = !progress.isFinal;
        if (!progress.isFinal) return;
        const text = progress.text.trim();
        stream.committed.push(text);
        this.submitRecognizedSegment(text, generation);
      } : undefined));
    } catch (cause) {
      if (!this.isCurrent(generation)) return;
      this.listeningActive = false;
      this.listeningFinalizeRequested = false;
      this.fail(cause instanceof Error ? cause.message : flowMessage('desktop_flow_recognition_failed'));
      return;
    }
    if (!this.isCurrent(generation)) return;
    this.listeningActive = false;
    this.listeningFinalizeRequested = false;
    // Native silence and an empty transcript both mean there is no replacement.
    if (this.interruptContext && (result.type === 'failed' || result.type === 'failed_without_resource')
        && result.error.kind === 'no_speech') {
      this.resumeAfterEmptyInterrupt();
      return;
    }
    const detail = errorDetail(result);
    if (detail) {
      this.handleFailure(result, detail, 'recognition');
      return;
    }
    if (result.type !== 'transcript') {
      this.fail(flowMessage('desktop_flow_recognition_invalid'));
      return;
    }
    const transcript = result.text.trim();
    this.stream = undefined;
    this.clearPlaybackHandoff();
    if (stream && (stream.committed.length || transcript)) {
      // The helper returns the complete listen transcript on finish. Only
      // its unobserved suffix can be new. Identical consecutive phrases
      // are intentionally different inputs.
      const previous = stream.committed.join('\n');
      if (previous && transcript !== previous && !transcript.startsWith(previous + '\n')) {
        this.fail(flowMessage('desktop_flow_recognition_invalid'));
        return;
      }
      for (const tail of transcript.slice(previous.length).split('\n')) {
        if (tail.trim() && this.isCurrent(generation)) this.submitRecognizedSegment(tail.trim(), generation);
      }
      if (!this.isCurrent(generation)) return;
      if (this.replyObservers.size) this.update({ phase: 'thinking', ...flowDetail(flowMessage('voice_flow_thinking_hint')) });
      else this.resumePlayback(generation);
      return;
    }
    if (this.interruptContext) {
      if (transcript) await this.commitInterrupt(transcript);
      else this.resumeAfterEmptyInterrupt();
      return;
    }
    if (!transcript) {
      this.scheduleRelisten();
      return;
    }
    await this.beginTrackedPrompt(transcript);
  }

  private submitRecognizedSegment(text: string, generation: number): void {
    const prompt = this.options.bridge.sendTrackedPrompt(text, [], [], [], { purpose: 'flow' });
    if (!prompt) {
      this.fail(flowMessage('desktop_flow_send_unavailable'));
      return;
    }
    this.streamComplete = false;
    this.update({ phase: this.listeningActive ? 'listening' : 'thinking', ...flowDetail(text) });
    const off = this.options.bridge.subscribeTrackedSpeech(prompt.token, event => {
      if (!this.isCurrent(generation)) return;
      if (event.type === 'quota_exhausted' || event.type === 'api_error') {
        this.pauseForModelError(event.type);
        return;
      }
      if (event.type === 'started') this.activeStreamTurn = prompt.token;
      if (event.type !== 'completion' || !this.replyObservers.delete(off)) return;
      if (this.activeStreamTurn === prompt.token) this.activeStreamTurn = undefined;
      off();
      if (event.terminal === 'stale') { void this.stop(); return; }
      if (this.pauseForModelError(event.terminal)) return;
      if (!event.terminal || event.terminal === 'turn_ended') {
        const segments = this.turnPreferences?.providerSpeech
          ? [sanitizeSpeakableText(event.text)].filter(Boolean)
          : new StreamingSpeechSegmenter().finish(event.text);
        this.speechQueue.push(...segments);
      }
      this.resumePlayback(generation);
    });
    this.replyObservers.add(off);
    void prompt.queued.catch((cause: unknown) => {
      if (!this.isCurrent(generation) || !this.replyObservers.has(off)) return;
      this.fail(cause instanceof Error ? cause.message : flowMessage('desktop_flow_send_failed'));
    });
  }

  private clearPlaybackHandoff(): void {
    if (this.playbackHandoff !== null) this.options.timers.clearTimeout(this.playbackHandoff);
    if (this.playbackDeadline !== null) this.options.timers.clearTimeout(this.playbackDeadline);
    this.playbackHandoff = null;
    this.playbackDeadline = null;
  }

  private resumePlayback(generation: number): void {
    if (!this.isCurrent(generation) || this.replyObservers.size || this.playback || this.interruptContext) return;
    this.streamComplete = true;
    if (this.listeningActive) {
      // Agent playback shares the physical device. Let the recognizer finish
      // the user's next phrase before releasing capture to the speaker.
      if (!this.speechQueue.length || this.stream?.hearingSpeech || this.listeningFinalizeRequested) return;
      if (this.playbackHandoff !== null) this.options.timers.clearTimeout(this.playbackHandoff);
      const finishWhenIdle = () => {
        if (!this.isCurrent(generation)) return;
        this.clearPlaybackHandoff();
        if (!this.stream?.hearingSpeech && !this.replyObservers.size) void this.finishListening(generation);
      };
      this.playbackHandoff = this.options.timers.setTimeout(finishWhenIdle, 1000);
      this.playbackDeadline ??= this.options.timers.setTimeout(finishWhenIdle, 4000);
      return;
    }
    if (this.speechQueue.length) void this.maybeStartSpeaking(generation);
    else this.scheduleRelisten();
  }

  private async finishListening(generation: number): Promise<void> {
    if (!this.listeningActive || this.listeningFinalizeRequested || !this.isCurrent(generation)) return;
    this.clearPlaybackHandoff();
    this.listeningFinalizeRequested = true;
    this.showFinalizing();
    try {
      await this.options.audio.finishListen();
    } catch (cause) {
      if (!this.isCurrent(generation) || !this.listeningActive || !this.listeningFinalizeRequested) return;
      this.listeningFinalizeRequested = false;
      const error = cause instanceof Error ? cause.message : flowMessage('desktop_flow_finish_failed');
      this.update(this.interruptContext
        ? { phase: 'interrupting', ...flowDetail(flowMessage('desktop_flow_wait_interruption_failed', error)) }
        : { phase: 'recognizing', ...flowDetail(flowMessage('desktop_flow_wait_recognition_failed', error)) });
    }
  }

  private showFinalizing(): void {
    this.update(this.interruptContext
      ? { phase: 'interrupting', ...flowDetail(flowMessage('desktop_flow_wait_interruption')) }
      : { phase: 'recognizing', ...flowDetail(flowMessage('voice_flow_finalizing_hint')) });
  }

  private async beginTrackedPrompt(text: string): Promise<void> {
    const generationBeforeCancellation = this.generation;
    if (this.currentToken && !await this.cancelOwnedTurn(this.currentToken)) return;
    if (!this.isCurrent(generationBeforeCancellation)) return;
    this.cleanupTrackedSpeech();
    this.speechQueue = [];
    this.playback = undefined;
    this.streamComplete = false;
    this.acceptedSpeechText = '';
    this.currentTurnId = undefined;
    const tracked = this.options.bridge.sendTrackedPrompt(text, [], [], [], { purpose: 'flow' });
    if (!tracked) {
      this.fail(flowMessage('desktop_flow_send_unavailable'));
      return;
    }
    this.currentToken = tracked.token;
    const generation = this.generation;
    this.update({ phase: 'thinking', detail: text });
    this.offTrackedSpeech = this.options.bridge.subscribeTrackedSpeech(tracked.token, (event) => {
      this.handleTrackedSpeech(event, generation);
    });
    void tracked.queued.catch((cause: unknown) => {
      if (!this.isCurrent(generation)) return;
      this.fail(cause instanceof Error ? cause.message : flowMessage('desktop_flow_send_failed'));
    });
  }

  private handleTrackedSpeech(event: VoiceFlowTrackedSpeechEvent, generation: number): void {
    if (!this.ownsToken(event.token)) return;
    if (event.type === 'completion') {
      // Even a failed/stopped playback keeps this subscription until its
      // captured backend owner is actually terminal or cancellation succeeds.
      this.releaseOwnedTurn(event.token);
    }
    if (!this.isCurrent(generation)) return;
    if (event.type === 'quota_exhausted' || event.type === 'api_error') {
      this.pauseForModelError(event.type);
      return;
    }
    if (event.turnId !== undefined && event.turnId !== this.currentTurnId) {
      this.currentTurnId = event.turnId;
      this.update({ activeTurnId: event.turnId });
    }
    // Raw deltas may belong to an attempt the SDK immediately retracts. Only
    // confirmed message chunks enter playback; completion owns relistening.
    if (event.type === 'started' || event.type === 'delta') return;
    if (event.type === 'completion' && event.terminal === 'stale') {
      void this.stop();
      return;
    }
    if (event.type === 'completion' && this.pauseForModelError(event.terminal)) return;
    // A paid synthesis receives one confirmed reply. Never replay its partial messages.
    const preferences = this.interruptContext?.previousPreferences ?? this.turnPreferences;
    const providerSpeech = preferences?.providerSpeech;
    let text = event.text;
    if (event.type === 'message') {
      if (providerSpeech) return;
      this.acceptedSpeechText += text;
    } else {
      if (!providerSpeech && text.startsWith(this.acceptedSpeechText)) text = text.slice(this.acceptedSpeechText.length);
      this.streamComplete = true;
    }
    const segments = providerSpeech
      ? [sanitizeSpeakableText(text)].filter(Boolean)
      : new StreamingSpeechSegmenter().finish(text);
    if (segments.length > 0) {
      this.speechQueue.push(...segments);
      void this.maybeStartSpeaking(generation);
    } else if (event.type === 'completion' && !this.playback && !this.interruptContext) {
      this.scheduleRelisten();
    }
  }

  private async maybeStartSpeaking(generation: number): Promise<void> {
    if (!this.isCurrent(generation) || this.playback || this.speechQueue.length === 0 || this.interruptContext) return;
    const segment = this.speechQueue.shift()!;
    const preferences = this.turnPreferences ?? this.options.getPreferences();
    const playback = { segment };
    this.playback = playback;
    this.update({ phase: 'speaking', detail: segment });
    try {
      const { result } = await this.options.audio.execute({
        type: 'speak',
        text: segment,
        language: resolveAudioLanguage(preferences.configuration.language, typeof navigator !== 'undefined' ? navigator.language : 'en-US'),
        rate: preferences.configuration.rate,
        ...(voiceOverride(preferences.configuration) ? { voice: voiceOverride(preferences.configuration) } : {}),
      }, preferences.revision, !preferences.providerSpeech);
      if (!this.isCurrent(generation) || this.playback !== playback) return;
      this.playback = undefined;
      const detail = errorDetail(result);
      if (detail) {
        this.handleFailure(result, detail);
        return;
      }
      if (result.type !== 'playback_completed') {
        this.fail(flowMessage('desktop_flow_playback_unconfirmed'));
        return;
      }
      if (this.speechQueue.length > 0) void this.maybeStartSpeaking(generation);
      else if (this.streamComplete) this.scheduleRelisten();
      else this.update({ phase: 'thinking', ...flowDetail(flowMessage('desktop_flow_continuing_reply')) });
    } catch (cause) {
      if (!this.isCurrent(generation) || this.playback !== playback) return;
      this.fail(cause instanceof Error ? cause.message : flowMessage('desktop_flow_playback_failed'));
    }
  }

  private async beginInterrupt(): Promise<void> {
    if (this.interruptContext || (this.state.phase !== 'thinking' && this.state.phase !== 'speaking' && this.state.phase !== 'paused')) return;
    const generation = this.generation;
    this.options.timers.clearTimeout(this.relistenTimer);
    this.relistenTimer = null;
    this.interruptContext = {
      streamOwner: this.activeStreamTurn,
      pausedSegments: [
        ...(this.playback && !this.turnPreferences?.providerSpeech ? [this.playback.segment] : []),
        ...this.speechQueue,
      ],
      turnId: this.currentTurnId,
      previousPreferences: this.turnPreferences,
    };
    this.speechQueue = [];
    // Retire this specific playback before cancellation. Its result can
    // arrive after a confirmed stop and even after the segment is resumed.
    this.playback = undefined;
    this.update({ phase: 'interrupting', ...flowDetail(flowMessage('desktop_flow_replacement_question')) });
    try { await this.options.audio.cancel(); }
    catch {
      if (this.isCurrent(generation)) this.fail(flowMessage('desktop_flow_audio_close_pending'));
      return;
    }
    if (!this.isCurrent(generation)) return;
    await this.startListening(generation, true);
  }

  private async commitInterrupt(transcript: string): Promise<void> {
    // Only an explicit replacement gesture can cancel a streamed prompt.
    // Never follow a completed owner into its queued successor.
    if (this.activeStreamTurn && this.activeStreamTurn === this.interruptContext?.streamOwner) {
      this.currentToken = this.activeStreamTurn;
    }
    const token = this.currentToken;
    const replacementPreferences = this.turnPreferences;
    this.interruptContext = null;
    const generation = this.bumpGeneration();
    this.clearTimers();
    if (token) {
      if (!await this.cancelOwnedTurn(token)) return;
      if (!this.isCurrent(generation)) return;
    }
    this.resetTurnState();
    this.turnPreferences = replacementPreferences;
    await this.beginTrackedPrompt(transcript);
  }

  private resumeAfterEmptyInterrupt(): void {
    const paused = this.interruptContext;
    this.interruptContext = null;
    if (this.pauseForModelError(paused?.modelError)) return;
    if (paused) this.turnPreferences = paused.previousPreferences;
    if (paused && (paused.pausedSegments.length > 0 || this.speechQueue.length > 0)) {
      this.speechQueue = [...paused.pausedSegments, ...this.speechQueue];
      this.update({ phase: 'paused', ...flowDetail(flowMessage('desktop_flow_resume_reply')) });
      const generation = this.generation;
      this.relistenTimer = this.options.timers.setTimeout(() => {
        void this.maybeStartSpeaking(generation);
      }, 0);
      return;
    }
    if (this.currentToken || this.replyObservers.size) {
      // Preserve the original turn and let its reply own playback/relistening.
      this.update({ phase: 'thinking', ...flowDetail(flowMessage('desktop_flow_continuing_reply')) });
      return;
    }
    this.update({ phase: 'paused', ...flowDetail(flowMessage('desktop_flow_no_interruption')) });
    this.scheduleRelisten();
  }

  private scheduleRelisten(): void {
    this.options.timers.clearTimeout(this.relistenTimer);
    const generation = this.generation;
    this.relistenTimer = this.options.timers.setTimeout(() => {
      if (!this.isCurrent(generation)) return;
      this.relistenTimer = null;
      if (this.options.getPreferences().configuration.conversation.mode === 'realtime') {
        // A saved provider change is not permission to start streaming audio.
        this.update({ phase: 'paused', ...flowDetail(flowMessage('desktop_flow_idle')) });
        return;
      }
      void this.startListening(generation, false);
    }, 350);
  }

  private pauseForModelError(terminal?: TrackedSpeechTerminal): boolean {
    if (terminal !== 'api_error' && terminal !== 'quota_exhausted') return false;
    // Keep listening for a replacement. An empty interruption still belongs
    // to the failed question, so it must not resume playback or the mic.
    if (this.interruptContext) {
      this.interruptContext.modelError = terminal;
      return true;
    }
    if (this.playback || this.listeningActive) void this.options.audio.cancel().catch(() => undefined);
    this.bumpGeneration();
    this.clearTimers();
    this.listeningActive = false;
    this.resetTurnState();
    this.update({ phase: 'paused', ...flowDetail(flowMessage(
      terminal === 'quota_exhausted' ? 'desktop_flow_model_quota' : 'desktop_flow_model_error',
    )) });
    return true;
  }

  private handleFailure(result: AudioOperationResultDto, detail: string): void {
    if ((result.type === 'failed' || result.type === 'failed_without_resource') && result.error.kind === 'unavailable'
        && /cleanup .*unconfirmed/.test(result.error.message)) {
      this.fail(flowMessage('desktop_flow_audio_close_pending'));
      return;
    }
    this.fail(detail, requiresConfiguration(result) ? 'configurationRequired' : 'failed');
  }

  private handleFailure(result: AudioOperationResultDto, detail: string, operation: 'recognition' | 'speech'): void {
    if ((result.type === 'failed' || result.type === 'failed_without_resource') && result.error.kind === 'unavailable'
        && /cleanup .*unconfirmed/.test(result.error.message)) {
      this.fail(flowMessage('desktop_flow_audio_close_pending'));
      return;
    }
    this.fail(detail, requiresConfiguration(result) ? 'configurationRequired' : 'failed', operation);
  }

  private fail(detail: string | VoiceFlowMessage, phase: 'failed' | 'configurationRequired' = 'failed',
    failedOperation?: VoiceFlowState['failedOperation']): void {
    const token = this.currentToken;
    if (this.listeningActive && this.stream) void this.options.audio.cancel().catch(() => undefined);
    this.bumpGeneration();
    this.clearTimers();
    this.speechQueue = [];
    this.playback = undefined;
    this.streamComplete = false;
    this.acceptedSpeechText = '';
    this.interruptContext = null;
    this.listeningActive = false;
    this.listeningFinalizeRequested = false;
    this.turnPreferences = null;
    this.update({ phase, ...flowDetail(detail), failedOperation });
    if (token) void this.cancelOwnedTurn(token, detail);
    else this.cleanupTrackedSpeech();
  }

  private resetTurnState(): void {
    this.speechQueue = [];
    this.playback = undefined;
    this.streamComplete = false;
    this.acceptedSpeechText = '';
    this.currentToken = null;
    this.currentTurnId = undefined;
    this.interruptContext = null;
    this.listeningFinalizeRequested = false;
    this.turnPreferences = null;
  }

  private cleanupTrackedSpeech(): void {
    this.offTrackedSpeech?.();
    this.offTrackedSpeech = null;
  }

  private ownsToken(token: VoiceFlowTurnToken): boolean {
    return this.currentToken?.sessionId === token.sessionId
      && this.currentToken?.clientTurnId === token.clientTurnId;
  }

  private releaseOwnedTurn(token: VoiceFlowTurnToken): void {
    if (!this.ownsToken(token)) return;
    this.currentToken = null;
    this.cleanupTrackedSpeech();
  }

  private cancelOwnedTurn(token: VoiceFlowTurnToken, failureDetail?: string | VoiceFlowMessage): Promise<boolean> {
    if (!this.ownsToken(token)) return Promise.resolve(true);
    if (this.cancellationTask?.token.sessionId === token.sessionId
      && this.cancellationTask.token.clientTurnId === token.clientTurnId) return this.cancellationTask.promise;
    const attempt = { token, promise: Promise.resolve(false) };
    attempt.promise = this.options.bridge.cancelTrackedPrompt(token).then(() => {
      this.releaseOwnedTurn(token);
      return true;
    }).catch((cause: unknown) => {
      if (!this.ownsToken(token)) return true;
      if (!this.disposed) {
        const message = cause instanceof Error ? cause.message : flowMessage('desktop_flow_stop_failed');
        this.update({ phase: 'failed', ...flowDetail(failureDetail
          ? flowMessage('desktop_flow_stop_previous_with_detail', failureDetail, message)
          : flowMessage('desktop_flow_stop_previous', message)) });
      }
      return false;
    }).finally(() => {
      if (this.cancellationTask === attempt) this.cancellationTask = null;
    });
    this.cancellationTask = attempt;
    return attempt.promise;
  }

  private clearTimers(): void {
    this.stream = undefined;
    this.activeStreamTurn = undefined;
    this.clearPlaybackHandoff();
    for (const off of this.replyObservers) off();
    this.replyObservers.clear();
    this.options.timers.clearTimeout(this.relistenTimer);
    this.relistenTimer = null;
  }

  private bumpGeneration(): number {
    this.generation += 1;
    return this.generation;
  }

  private isCurrent(generation: number): boolean {
    return !this.disposed && generation === this.generation;
  }

  private update(patch: Partial<VoiceFlowState>): void {
    this.state = {
      ...this.state,
      ...(Object.prototype.hasOwnProperty.call(patch, 'detail') ? { detailTranslation: undefined, failedOperation: undefined } : {}),
      ...patch,
      generation: this.generation,
    };
    this.publish();
  }

  private publish(): void {
    this.options.onStateChange(this.state);
  }
}
