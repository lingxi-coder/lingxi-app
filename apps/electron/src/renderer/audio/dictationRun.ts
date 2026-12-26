import type { NativeAudioFlowLease } from '../../shared/nativeAudio';
import type { UseBridge } from '../bridge/bridgeTypes';

type DictationHost = Pick<UseBridge, 'audioRetainFlow' | 'audioCancel'>;

// Releasing the same (session, lease) is idempotent in the host. Never publish
// cleanup failures into the composer, which may already belong to a new run.
async function releaseLease(audio: DictationHost, { sessionId, leaseId }: NativeAudioFlowLease) {
  for (let attempt = 0; attempt < 2; attempt++) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        audio.audioRetainFlow(sessionId, leaseId, false),
        new Promise<never>((_, reject) => { timer = setTimeout(reject, 2_000); }),
      ]);
      return;
    } catch {
      if (attempt === 1) console.warn('Dictation lease release was not acknowledged');
    } finally {
      clearTimeout(timer);
    }
  }
}

/** A run is also the identity checked by each composer after every IPC await. */
export class DictationRun {
  readonly lease?: NativeAudioFlowLease;
  private retained = false;
  private closed = false;

  constructor(private readonly audio: DictationHost, sessionId?: string) {
    // Team chat may be open without a runtime.
    if (sessionId) this.lease = { sessionId, leaseId: crypto.randomUUID() };
  }

  async retain() {
    if (!this.lease) return;
    await this.audio.audioRetainFlow(this.lease.sessionId, this.lease.leaseId, true);
    this.retained = true;
    if (this.closed) this.release();
  }

  cancel() {
    if (this.closed) return;
    // The host validates the lease on cancel and independently retains the
    // runtime for the native operation until capture actually closes.
    if (!this.lease || this.retained) void this.audio.audioCancel(this.lease).catch(() => {});
    this.release();
  }

  release() {
    this.closed = true;
    if (!this.retained || !this.lease) return;
    this.retained = false;
    void releaseLease(this.audio, this.lease);
  }
}
