import type { NativeRealtimeAudioCommand, NativeRealtimeAudioRequest, NativeRealtimeAudioState } from '../../shared/realtimeAudio.js';
import { messageFrom } from './bridgeConnection.js';

type Invoke = (command: NativeRealtimeAudioCommand, request: NativeRealtimeAudioRequest) => Promise<void>;

/** The host owns a single realtime lane. A retry in the same chat is a new
 * request even when neither the configuration nor the account has changed. */
export class RealtimeAudioRequests {
  private owner?: NativeRealtimeAudioRequest;
  private generation = 0;
  private terminal = false;

  constructor(private readonly publish: (state: NativeRealtimeAudioState) => void) {}

  receive(state: NativeRealtimeAudioState) {
    const owner = this.owner;
    // A host may report an independent background session before the renderer
    // has made a request. Such updates never own an interactive start.
    if (!state.requestId && state.sessionId && state.sessionId !== owner?.sessionId) {
      this.publish(state);
      return;
    }
    if (!owner || owner.sessionId !== state.sessionId || owner.requestId !== state.requestId ||
        this.terminal || state.generation < this.generation) return;
    this.generation = state.generation;
    this.terminal = state.phase === 'failed' || state.phase === 'configurationRequired';
    this.publish(state);
  }

  async run(sessionId: string | null, command: NativeRealtimeAudioCommand, invoke: Invoke, requestId?: string): Promise<void> {
    if (command === 'start' || typeof command === 'object') {
      if (!sessionId) throw new Error('No active voice session');
      this.owner = { sessionId, requestId: requestId ?? crypto.randomUUID() };
      this.generation = 0;
      this.terminal = false;
      // Clear the previous failure before preflight. The host can emit a
      // session-less pause while draining the previous microphone.
      this.publish({ ...this.owner, generation: 0, phase: 'checking', detail: '' });
    }
    const owner = this.owner;
    if (!owner || (command === 'commit' && (this.terminal || sessionId !== owner.sessionId))) return;
    if (command === 'stop') this.terminal = true;
    try {
      await invoke(command, owner);
      if (command === 'stop' && this.owner === owner) {
        this.owner = undefined;
        this.publish({ ...owner, generation: this.generation, phase: 'paused', detail: '' });
      }
    } catch (error) {
      // Suppress stale rejections and never replace a specific wire failure
      // with a less informative IPC error. Retry a failed close with its owner.
      if (this.owner !== owner || (this.terminal && command !== 'stop')) return;
      if (command !== 'stop') {
        this.receive({ ...owner, generation: this.generation, phase: 'configurationRequired', detail: messageFrom(error),
          ...(typeof command === 'object' && command.reviewId ? { rejectedReviewId: command.reviewId } : {}) });
      }
      throw error;
    }
  }
}
