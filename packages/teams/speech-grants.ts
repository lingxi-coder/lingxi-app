import { MAX_SOURCE_BYTES, planWave, SPEECH_RATE, type BotSpeechResult } from './voice-input.js';

export interface SpeechInputHost {
  scope(): string | undefined;
  allow(kind: 'file' | 'call', seconds: number, signal: AbortSignal): Promise<boolean>;
  recognize(samples: Int16Array, signal: AbortSignal): Promise<string>;
}
interface Grant {
  id: string;
  scope: string;
  ready: boolean;
  busy: boolean;
  abort: AbortController;
  deadline: number;
  timer: ReturnType<typeof setTimeout>;
  file?: { bytes: Uint8Array; wave: ReturnType<typeof planWave>; attempts: number[]; completed: Set<number> };
}

/** Each grant is held by the host and bound to one window, account,
 * configuration and file or live call. No raw data is accepted by a segment retry. */
export class BotSpeechGrants {
  private readonly active = new Map<number, Grant>();

  constructor(private readonly now = () => performance.now()) {}

  private expiration(owner: number) {
    const timer = setTimeout(() => this.close(owner), 30 * 60_000);
    (timer as { unref?: () => void }).unref?.();
    return { timer, deadline: this.now() + 30 * 60_000 };
  }

  get activeInput() { return this.active.size > 0; }

  close(owner: number) {
    const grant = this.active.get(owner);
    if (!grant) return;
    this.active.delete(owner);
    clearTimeout(grant.timer);
    grant.abort.abort();
    grant.file?.bytes.fill(0);
  }
  dispose() { for (const owner of this.active.keys()) this.close(owner); }

  async handle(owner: number, value: unknown, host: SpeechInputHost): Promise<BotSpeechResult> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { status: 'denied' };
    const request = value as Record<string, unknown>;
    const { id, action } = request;
    if (typeof id !== 'string' || !/^[a-z0-9-]{16,64}$/i.test(id)) return { status: 'denied' };
    const prior = this.active.get(owner);
    if (action === 'close') {
      if (prior?.id === id) this.close(owner);
      return { status: 'closed' };
    }
    const scope = host.scope();
    if (!scope || prior && scope !== prior.scope) {
      if (prior) this.close(owner);
      return { status: 'expired' };
    }
    if (action === 'file' || action === 'call') {
      if (this.active.size) return { status: 'denied' };
      let file: Grant['file'];
      if (action === 'file') {
        if (!(request.bytes instanceof Uint8Array) || request.bytes.length > MAX_SOURCE_BYTES) return { status: 'denied' };
        const bytes = new Uint8Array(request.bytes);
        try {
          const wave = planWave(bytes);
          file = { bytes, wave, attempts: wave.parts.map(() => 0), completed: new Set() };
        } catch { bytes.fill(0); return { status: 'denied' }; }
      }
      const grant = { id, scope, file, ...this.expiration(owner), abort: new AbortController(), ready: false, busy: false };
      this.active.set(owner, grant);
      try {
        if (await host.allow(action, Math.ceil((file?.wave.durationMs ?? 0) / 1000), grant.abort.signal)
          && this.active.get(owner) === grant && scope === host.scope()) {
          grant.ready = true;
          return { status: 'allowed' };
        }
      } catch { /* Do not expose native errors or retain data after a dismissed prompt. */ }
      if (this.active.get(owner) === grant) this.close(owner);
      return { status: 'denied' };
    }
    if (prior?.id !== id || !prior.ready) return { status: 'expired' };
    if (prior.busy) return { status: 'denied' };
    if (this.now() >= prior.deadline) { this.close(owner); return { status: 'expired' }; }
    const file = prior.file;
    let samples: Int16Array;
    let index: number | undefined;
    if (action === 'segment' && file && typeof request.index === 'number') {
      index = request.index;
      if (!Number.isSafeInteger(index) || index < 0 || index >= file.wave.parts.length || file.completed.has(index)
        || file.attempts[index]! >= 3 || (index > 0 && file.attempts[index - 1] === 0)) return { status: 'denied' };
      // A browser consumes a track at real time. Overlapping windows can
      // exceed 30 minutes. Ask again *before* starting the last windows,
      // never extend a silent grant or restart completed segments.
      if (prior.deadline - this.now() < 45_000) {
        prior.busy = true;
        const ok = await host.allow('file', Math.ceil(file.wave.durationMs / 1000), prior.abort.signal).catch(() => false);
        if (!ok || this.active.get(owner) !== prior || scope !== host.scope() || this.now() >= prior.deadline) {
          if (this.active.get(owner) === prior) this.close(owner);
          return { status: 'expired' };
        }
        clearTimeout(prior.timer);
        Object.assign(prior, this.expiration(owner));
        prior.busy = false;
      }
      file.attempts[index]!++;
      samples = file.wave.decode(index);
    } else if (action === 'utterance' && !file && request.pcm instanceof Int16Array
        && request.pcm.length >= SPEECH_RATE / 10 && request.pcm.length <= 26 * SPEECH_RATE) {
      samples = new Int16Array(request.pcm);
    } else return { status: 'denied' };
    prior.busy = true;
    try {
      const text = (await host.recognize(samples, prior.abort.signal)).trim();
      if (this.active.get(owner) !== prior || scope !== host.scope() || this.now() >= prior.deadline) {
        if (this.active.get(owner) === prior) this.close(owner);
        return { status: 'expired' };
      }
      if (!text || text.length > 8192) return { status: 'failed' };
      if (file && index !== undefined) {
        file.completed.add(index);
        if (file.completed.size === file.wave.parts.length) this.close(owner);
      }
      return { status: 'transcribed', text };
    } catch { return { status: prior.abort.signal.aborted ? 'expired' : 'failed' }; }
    finally { samples.fill(0); prior.busy = false; }
  }
}
