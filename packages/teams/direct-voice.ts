import { CaptureCleanupRequired, waitingForMicrophone } from './call-microphone';

/** Call media and Bot work have independent lifetimes. The only route to a
 * durable task is confirm(). Neither speech detection nor playback owns it. */
export type CallPhase = 'connecting' | 'listening' | 'capturing' | 'recognizing' | 'review' | 'speaking' | 'stopping' | 'unconfirmed' | 'ended';
export type TaskState = 'idle' | 'submitting' | 'thinking' | 'rendering' | 'approval' | 'stopping' | 'unknown';
export type VoiceIssue = 'permission' | 'disconnected' | 'recognition' | 'playback' | 'task' | 'stop' | 'limit';
export interface CallState {
  phase: CallPhase;
  task: TaskState;
  muted: boolean;
  duplex: boolean;
  outputStopping?: boolean;
  draft: string;
  reply: string;
  issue?: VoiceIssue;
  playbackProblem?: string;
  canReplay?: boolean;
}
export interface CallMicrophone {
  duplex: boolean;
  mute(value: boolean): void;
  close(): Promise<void>;
}
/** Only a locally translated, allowlisted explanation may reach the UI.
 * Transport errors and provider response bodies use the generic fallback. */
export class CallPlaybackFailure extends Error {
  constructor(readonly label: string) { super('PLAYBACK_FAILED'); }
}
export interface CallPlayback {
  done: Promise<void>;
  stop(): Promise<void>;
}
export interface VoiceReply { text: string; play?: () => CallPlayback }
export interface CallTask {
  id: string;
  observe(onStage: (stage: 'thinking' | 'approval', publishedText?: string) => void, onResult: (reply?: VoiceReply) => void): () => void;
  cancel(): Promise<void>;
}
export interface DirectVoicePort {
  allow(): Promise<boolean>;
  open(signal: AbortSignal, frames: (samples: Int16Array) => void, disconnected: () => void): Promise<CallMicrophone>;
  recognize(pcm: Int16Array): Promise<string>;
  release(): Promise<void>;
  submit(text: string, id: string): Promise<CallTask>;
  current(): boolean;
}
export const initialCall: CallState = {
  phase: 'connecting', task: 'idle', muted: false, duplex: false, draft: '', reply: '',
};
const RATE = 16000, FRAME = RATE / 50;
const MAX_FRAMES = 25 * 50;

export class DirectVoiceCall {
  private state = initialCall;
  private capture?: CallMicrophone;
  private opening?: Promise<void>;
  private readonly lifetime = new AbortController();
  private frames: Int16Array[] = [];
  private voiced = 0;
  private quiet = 0;
  private generation = 0;
  private speaking?: CallPlayback;
  private replay?: () => CallPlayback;
  private stoppingPlayback?: Promise<void>;
  private task?: CallTask;
  private unwatch?: () => void;
  private closing?: Promise<void>;
  private started = false;
  private released = false;
  private leaseTimer?: ReturnType<typeof setTimeout>;
  private cancelTimer?: ReturnType<typeof setTimeout>;
  private draftTimer?: ReturnType<typeof setTimeout>;
  private suppression = 0;
  private pendingInput = false;

  constructor(private readonly port: DirectVoicePort, private readonly publish: (state: CallState) => void) {}
  get snapshot() { return this.state; }
  /** The dialog may leave a cancelled permission prompt to background cleanup.
   * Nothing that has begun recording or playing can use this exception. */
  get waitingForPermission() { return waitingForMicrophone(this.lifetime.signal); }
  private update(fields: Partial<CallState>) {
    if (Object.entries(fields).every(([key, value]) => this.state[key as keyof CallState] === value)) return;
    this.state = { ...this.state, ...fields };
    this.publish(this.state);
  }
  private live() {
    if (this.lifetime.signal.aborted) return false;
    if (this.port.current()) return true;
    void this.hangup('disconnected');
    return false;
  }
  async start() {
    if (this.started || !this.live()) return;
    this.started = true;
    this.update({ ...initialCall });
    try {
      if (!await this.port.allow()) { await this.hangup('permission'); return; }
      if (!this.live()) return;
      this.leaseTimer = setTimeout(() => { void this.hangup('disconnected'); }, 30 * 60_000);
      this.opening = this.port.open(this.lifetime.signal, samples => this.accept(samples),
        () => { void this.hangup('disconnected'); }).then(async microphone => {
          this.capture = microphone;
          if (!this.live()) return;
          this.update({ phase: 'listening', duplex: microphone.duplex });
        }).catch(error => {
          if (error instanceof CaptureCleanupRequired) this.capture = error.capture;
          throw error;
        });
      await this.opening;
    } catch { if (!this.lifetime.signal.aborted) await this.hangup('permission'); }
    finally { this.opening = undefined; }
  }
  private wipe() {
    for (const frame of this.frames) frame.fill(0);
    this.frames = [];
    this.voiced = this.quiet = 0;
  }
  /** 20 ms frames. Keep a short pre-roll. Require consecutive voiced frames
   * before interrupting. Half duplex never treats speaker output as speech. */
  private accept(samples: Int16Array) {
    if (samples.length !== FRAME || !this.live() || !this.capture || this.state.muted || this.pendingInput
      || !['listening','capturing','speaking'].includes(this.state.phase)
      || (this.state.phase === 'speaking' && !this.state.duplex)) return;
    let energy = 0;
    for (const value of samples) energy += value * value;
    const voice = energy / FRAME > 650 * 650;
    this.frames.push(samples.slice());
    if (this.state.phase !== 'capturing') {
      if (this.frames.length > 12) this.frames.shift()?.fill(0);
      this.voiced = voice ? this.voiced + 1 : 0;
      if (this.voiced < 4) return;
      if (this.state.phase === 'speaking' || this.state.task === 'rendering') void this.interrupt();
      this.suppression++;
      this.update({ phase: 'capturing', issue: undefined });
    }
    this.quiet = voice ? 0 : this.quiet + 1;
    if (this.quiet >= 33 || this.frames.length >= MAX_FRAMES) void this.finishUtterance();
  }
  async finishUtterance() {
    if (!this.live() || this.state.phase !== 'capturing' || this.pendingInput || this.state.muted) return;
    const generation = ++this.generation;
    const pcm = new Int16Array(this.frames.length * FRAME);
    this.frames.forEach((part, index) => pcm.set(part, index * FRAME));
    const limited = this.frames.length >= MAX_FRAMES;
    this.wipe();
    this.pendingInput = true;
    this.update({ phase: 'recognizing' });
    try {
      const text = (await this.port.recognize(pcm)).trim();
      if (generation !== this.generation || !this.live()) return;
      if (!text) throw new Error();
      this.update({ draft: text, phase: 'review', issue: limited ? 'limit' : undefined });
      this.draftTimer = setTimeout(() => this.discard(), 120000);
    } catch (error) {
      if (error instanceof Error && error.message === 'ACCESS_LOST') await this.hangup('disconnected');
      else if (generation === this.generation && this.live()) this.update({ phase: 'listening', issue: 'recognition' });
    } finally { pcm.fill(0); this.pendingInput = false; }
  }
  discard() {
    if (!this.live() || this.state.phase !== 'review') return;
    clearTimeout(this.draftTimer);
    this.update({ draft: '', phase: 'listening', issue: undefined });
  }
  mute(value: boolean) {
    if (!this.live() || !this.capture) return;
    this.capture.mute(value);
    this.wipe();
    this.generation++;
    const reset = ['recognizing','capturing'].includes(this.state.phase);
    this.update({ muted: value, ...(reset ? { phase: 'listening' } : {}) });
  }
  async confirm(body: string) {
    const text = body.trim();
    if (!this.live() || this.state.phase !== 'review' || !this.state.draft || this.state.task !== 'idle'
      || !text || new TextEncoder().encode(text).length > 8192 || text.startsWith('/')) return;
    clearTimeout(this.draftTimer);
    const version = this.suppression;
    this.replay = undefined;
    this.update({ draft: '', reply: '', task: 'submitting', phase: 'listening', issue: undefined, canReplay: false });
    try {
      const task = await this.port.submit(text, crypto.randomUUID());
      if (!this.live()) return;
      this.task = task;
      this.update({ task: 'thinking' });
      const off = task.observe((stage, publishedText) => {
        if (this.task === task && this.live() && this.state.task !== 'stopping' && this.state.task !== 'unknown') {
          this.update({ task: publishedText ? 'rendering' : stage, ...(publishedText ? { reply: publishedText } : {}) });
        }
      }, reply => {
        if (this.task !== task || !this.live()) return;
        const shouldSpeak = this.state.task !== 'stopping' && version === this.suppression;
        clearTimeout(this.cancelTimer);
        this.task = undefined;
        this.unwatch?.(); this.unwatch = undefined;
        this.update({ task: 'idle', reply: reply?.text ?? '', issue: reply ? undefined : 'task' });
        if (shouldSpeak && reply?.play && this.state.phase === 'listening') {
          if (this.state.playbackProblem) {
            this.replay = reply.play;
            this.update({ canReplay: true });
          } else void this.play(reply.play);
        }
      });
      if (this.task === task && this.live()) this.unwatch = off;
      else off();
    } catch {
      // The original conversation owns any accepted work. Do not let a
      // dropped receipt automatically replay a command with a new id.
      if (this.live()) this.update({ task: 'unknown', issue: 'task' });
    }
  }
  async stopTask() {
    const task = this.task;
    if (!task || !this.live() || !['thinking', 'approval'].includes(this.state.task)) return;
    this.suppression++;
    this.update({ task: 'stopping' });
    this.cancelTimer = setTimeout(() => {
      if (this.task === task && this.live()) this.update({ task: 'unknown', issue: 'stop' });
    }, 15000);
    try { await task.cancel(); }
    catch { if (this.task === task && this.live()) this.update({ task: 'unknown', issue: 'stop' }); }
  }
  async retryPlayback() {
    if (!this.replay || this.state.phase !== 'listening' || this.state.task !== 'idle' || this.stoppingPlayback) return;
    const replay = this.replay;
    this.replay = undefined;
    this.update({ canReplay: false, playbackProblem: undefined, issue: undefined });
    await this.play(replay);
  }
  private async play(start: () => CallPlayback) {
    if (!this.live() || this.speaking || this.stoppingPlayback) return;
    let playback: CallPlayback | undefined;
    try {
      this.wipe();
      this.speaking = playback = start();
      this.update({ phase: 'speaking' });
      await playback.done;
      if (this.live() && this.speaking === playback && !this.stoppingPlayback) {
        this.speaking = undefined;
        this.update({ phase: 'listening' });
      }
    } catch (error) {
      if (this.live() && !this.stoppingPlayback && this.speaking === playback) {
        if (error instanceof CallPlaybackFailure) {
          // Preserve the cause through the transition back to microphone input.
          // Further replies stay text-only until an explicit replay.
          this.replay = start;
          this.update({ issue: 'playback', playbackProblem: error.label, canReplay: true });
        } else this.update({ issue: 'playback' });
        if (playback) await this.interrupt();
      }
    }
  }
  private stopOutput(): Promise<void> {
    if (this.stoppingPlayback) return this.stoppingPlayback;
    const active = this.speaking;
    if (!active) return Promise.resolve();
    this.stoppingPlayback = Promise.resolve().then(() => active.stop()).then(() => {
      if (this.speaking === active) this.speaking = undefined;
    }).finally(() => { this.stoppingPlayback = undefined; });
    return this.stoppingPlayback;
  }
  async interrupt() {
    if (!this.live()) return;
    this.suppression++;
    if (this.state.task === 'rendering') {
      this.unwatch?.(); this.unwatch = undefined; this.task = undefined;
      this.update({ task: 'idle' });
    }
    this.update({ outputStopping: true });
    try {
      await this.stopOutput();
      if (this.live()) this.update({ outputStopping: false, ...(this.state.phase === 'speaking' ? { phase: 'listening' } : {}) });
    } catch { if (this.live()) await this.hangup('stop'); }
  }
  hangup(issue?: VoiceIssue): Promise<void> {
    if (this.closing) return this.closing;
    if (this.state.phase === 'ended') return Promise.resolve();
    this.generation++;
    this.lifetime.abort();
    clearTimeout(this.leaseTimer); clearTimeout(this.draftTimer); clearTimeout(this.cancelTimer);
    this.unwatch?.(); this.unwatch = undefined; this.task = undefined;
    this.wipe();
    this.replay = undefined;
    this.update({ phase: 'stopping', draft: '', reply: '', outputStopping: false, muted: true, issue, playbackProblem: undefined, canReplay: false });
    const closing = async () => {
      const pending = this.opening;
      const waiting = this.waitingForPermission;
      const closeCapture = (async () => {
        if (pending) await pending.catch(() => {});
        await this.capture?.close();
        this.capture = undefined;
      })();
      const shutdown = Promise.allSettled([
        this.stopOutput(), closeCapture,
        (async () => {
          if (this.released) return;
          // A pending browser prompt cannot be cancelled. Retain the call's
          // device grant until the browser's answer has actually been cleaned up.
          if (waiting) await closeCapture;
          await this.port.release();
          this.released = true;
        })(),
      ]);
      const deadline = setTimeout(() => {
        if (this.state.phase === 'stopping') this.update({ phase: 'unconfirmed', issue: 'stop' });
      }, 4000);
      try {
        const receipts = await shutdown;
        if (receipts.some(item => item.status === 'rejected')) throw new Error('CLOSE_UNCONFIRMED');
        this.update({ phase: 'ended', task: 'idle', issue });
      } catch { this.update({ phase: 'unconfirmed', issue: 'stop' }); }
      finally { clearTimeout(deadline); this.closing = undefined; }
    };
    this.closing = closing();
    return this.closing;
  }
}
