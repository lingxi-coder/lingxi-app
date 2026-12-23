import type { AudioOperationDto } from '@lingxi/bridge-client';
import type { NativeAudioManager } from '../audio/nativeAudioManager.js';

export type LocalAppVoiceDevice = Pick<NativeAudioManager,
  'localAppVoiceCapabilities' | 'executeLocalAppVoice' | 'finishUiAudioListen' | 'cancelUiAudioOperations'>;

type Operation = Extract<AudioOperationDto, { type: 'listen' | 'speak' }>;
type Reply = { ok: true; value?: unknown } | { ok: false; code: string };
type Access = { agent: boolean; microphone: boolean };
interface Flight {
  operation: Operation;
  started: boolean;
  finishRequested: boolean;
  cancelled: boolean;
  cleanup?: Promise<void>;
}

function operationFor(method: string, args: Record<string, unknown>): Operation | undefined {
  const { language, text, rate } = args;
  if (language !== undefined && (typeof language !== 'string' || language.length > 64
    || !/^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/i.test(language))) return;
  if (method === 'listen' && Object.keys(args).every(key => key === 'language')) {
    return { type: 'listen', language };
  }
  if (method !== 'speak' || Object.keys(args).some(key => !['language', 'text', 'rate'].includes(key))
      || typeof text !== 'string' || !text.trim() || text.length > 4096 || text.includes('\0')
      || (rate !== undefined && (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0.5 || rate > 2))) return;
  return { type: 'speak', text, language, rate };
}

const failure = (code: string): Reply => ({ ok: false, code });
const unavailable = { listen: false, speak: false, realtime: false } as const;

/** One foreground operation per guest. Controls never select an owner supplied by the page. */
export class LocalAppVoice {
  private readonly flights = new Map<number, Flight>();
  private readonly realtime = new Map<number, { token: string; close(): void }>();
  constructor(private readonly device?: LocalAppVoiceDevice) {}

  async cancel(contentsId: number): Promise<void> {
    this.realtime.get(contentsId)?.close();
    const flight = this.flights.get(contentsId);
    if (!flight) return;
    flight.cancelled = true;
    if (flight.started) {
      flight.cleanup ??= this.device!.cancelUiAudioOperations(`local-app:${contentsId}`, true);
      await flight.cleanup;
    }
  }

  async dispose(): Promise<void> {
    await Promise.allSettled([...this.flights.keys(), ...this.realtime.keys()].map(id => this.cancel(id)));
  }

  async invoke(
    contentsId: number, method: string, args: Record<string, unknown>,
    access: () => Promise<Access>, foreground: () => boolean, stopRealtime: (token: string) => void,
  ): Promise<Reply> {
    const instanceId = `local-app:${contentsId}`;
    const device = this.device;
    try {
      if (method === 'capabilities') {
        const grants = await access();
        if (!device || !grants.agent) return { ok: true, value: unavailable };
        const supported = await device.localAppVoiceCapabilities();
        return { ok: true, value: { listen: grants.microphone && supported.listen, speak: supported.speak,
          realtime: grants.microphone } };
      }
      if (!device) return failure('unsupported');
      if (method === 'cancel') {
        await this.cancel(contentsId);
        return { ok: true };
      }
      const current = this.flights.get(contentsId);
      if (method === 'finishListening') {
        if (!current || current.cancelled || current.operation.type !== 'listen') return failure('not_recording');
        if (current.started) await device.finishUiAudioListen(instanceId);
        else current.finishRequested = true;
        return { ok: true };
      }
      if (method === 'endRealtime') {
        const lease = this.realtime.get(contentsId);
        if (lease && lease.token === args.token) lease.close();
        return { ok: true };
      }
      if (current || this.realtime.has(contentsId)) return failure('busy');
      if (method === 'beginRealtime') {
        const { token } = args;
        if (typeof token !== 'string' || !/^[a-f0-9-]{36}$/i.test(token)) return failure('invalid_request');
        if (!foreground()) return failure('foreground_required');
        // Reserve the same window as native listen/speak before awaiting grants.
        // The token prevents a late close from retiring a newer document's stream.
        const close = (notify = true) => {
          if (this.realtime.get(contentsId)?.close !== close) return;
          clearTimeout(timeout);
          this.realtime.delete(contentsId);
          if (notify) stopRealtime(token);
        };
        const timeout = setTimeout(close, 30_000);
        this.realtime.set(contentsId, { token, close });
        let admitted = false;
        try {
          const grants = await access();
          if (!grants.agent || !grants.microphone) return failure('permission_denied');
          if (!foreground() || this.realtime.get(contentsId)?.close !== close) return failure('cancelled');
          admitted = true;
          return { ok: true };
        } finally {
          if (!admitted) close(false);
        }
      }
      const operation = operationFor(method, args);
      if (!operation) return failure('invalid_request');
      if (!foreground()) return failure('foreground_required');
      // Reserve before the first asynchronous grant lookup so a fast release
      // or cancellation cannot get ahead of admission and strand a microphone.
      const flight: Flight = { operation, started: false, finishRequested: false, cancelled: false };
      this.flights.set(contentsId, flight);
      try {
        const grants = await access();
        if (!grants.agent || (operation.type !== 'speak' && !grants.microphone)) return failure('permission_denied');
        const active = () => !flight.cancelled && foreground();
        if (!active() || flight.finishRequested) return failure('cancelled');
        flight.started = true;
        const result = await device.executeLocalAppVoice(operation, instanceId, active);
        if (!active()) return failure('cancelled');
        if (result.type === 'failed' || result.type === 'failed_without_resource') return failure(result.error.kind);
        if (operation.type === 'speak' && result.type === 'playback_completed') return { ok: true };
        if (operation.type !== 'listen' || result.type !== 'transcript') return failure('unavailable');
        const text = result.text.trim();
        if (!text) return failure('no_speech');
        return { ok: true, value: { text, ...(result.language ? { language: result.language } : {}) } };
      } finally {
        try { await flight.cleanup; } finally { this.flights.delete(contentsId); }
      }
    } catch {
      // Never forward device diagnostics, provider state or filesystem paths.
      return failure('unavailable');
    }
  }
}
