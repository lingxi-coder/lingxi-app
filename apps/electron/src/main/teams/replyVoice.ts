import { createHash, randomUUID } from 'node:crypto';
import { VOICE_SECONDS, voiceWav } from '../../../../../packages/teams/voice-capture.js';
import { isTeamVoiceWav } from '../../../../../packages/teams/attachments.js';
import { defaultBotVoice, resolveBotVoice, type BotVoice } from '../../shared/botVoice.js';
import { resolveAudioLanguage, type AudioConfigurationV4 } from '../../shared/generatedAudioConfiguration.js';
import type { NativeAudioManager } from '../audio/nativeAudioManager.js';

export type VoiceRequest = { mode: 'voice' | 'follow'; preset: string };
export type VoiceJob = { deploymentId: string; taskId: string; preset: string };
export interface TeamVoiceHost {
  preference(instanceId: string, input: 'voice_message' | 'text'): VoiceRequest | undefined;
  synthesize(instanceId: string, preset: string, text: string, signal: AbortSignal): Promise<string>;
}

/** Convert the helper's mono, signed little-endian PCM into the same WAV
 * used by Team voice capture. Reject long results before the capture helper's
 * duration cap so an incomplete answer can never look complete. */
export async function teamVoiceWave(base64: string, hz: number) {
  if (!Number.isInteger(hz) || hz < 8000 || hz > 48000 || !base64 || base64.length > Math.ceil(hz * VOICE_SECONDS * 2 / 3) * 4) {
    throw new Error('UNSUPPORTED_SPEECH');
  }
  const pcm = Buffer.from(base64, 'base64');
  if (pcm.length % 2 || pcm.length > hz * VOICE_SECONDS * 2 || pcm.toString('base64') !== base64) throw new Error('INVALID_SPEECH');
  const samples = new Float32Array(pcm.length / 2);
  for (let i = 0; i < samples.length; i++) {
    const sample = pcm.readInt16LE(i * 2);
    samples[i] = sample / (sample < 0 ? 32768 : 32767);
  }
  const data = Buffer.from(await voiceWav([samples], hz).arrayBuffer());
  if (!isTeamVoiceWav(data)) throw new Error('INVALID_SPEECH');
  return data.toString('base64');
}

/** Local synthesis only. A shared Bot's text must never be sent to an
 * interactive user's cloud account just because that session is in front. */
export function localTeamVoice(audio: Pick<NativeAudioManager, 'getSnapshot' | 'executeUiAudioOperation' | 'cancelUiAudioOperations'>,
  settings: (instanceId: string) => { global: AudioConfigurationV4; voice?: BotVoice } | undefined): TeamVoiceHost {
  const resolve = (id: string) => {
    const prefs = settings(id);
    if (!prefs) return;
    const voice = prefs.voice ?? defaultBotVoice;
    const { configuration, issue } = resolveBotVoice(prefs.global, voice);
    const { speech, rate, language } = configuration;
    if (voice.reply === 'text' || issue || !['automatic', 'system', 'offline'].includes(speech.source)
      || speech.voice?.source === 'provider'
      || (speech.voice && speech.source !== 'automatic' && speech.voice.source !== speech.source)
      || (speech.voice?.source === 'offline' && speech.offlineModelId && speech.offlineModelId !== speech.voice.modelId)) return;
    const preset = createHash('sha256').update(JSON.stringify([id, voice.reply, speech, rate, language])).digest('hex');
    return { request: { mode: voice.reply, preset } as VoiceRequest, configuration };
  };
  return {
    preference(instanceId, input) {
      const request = resolve(instanceId)?.request;
      return request && (input === 'voice_message' || request.mode === 'voice') ? request : undefined;
    },
    async synthesize(instanceId, preset, text, signal) {
      signal.throwIfAborted();
      const current = resolve(instanceId);
      if (!current || current.request.preset !== preset) throw new Error('VOICE_PRESET_CHANGED');
      const { configuration } = current;
      const snapshot = audio.getSnapshot();
      const language = resolveAudioLanguage(configuration.language, snapshot.localeTag);
      const selected = configuration.speech.voice;
      if (selected?.source === 'system' && !snapshot.voices.some(v => v.source === 'system'
        && v.id.replace(/^system:/, '') === selected.id && v.networkRequired === false)) throw new Error('VOICE_UNAVAILABLE');
      if (selected?.source === 'offline' && !snapshot.voices.some(v => v.source === 'sherpa'
        && v.familyId === selected.modelId && !v.networkRequired
        && (v.id === selected.id || v.id === `sherpa:${selected.modelId}:${selected.id}`))) throw new Error('VOICE_UNAVAILABLE');
      const owner = 'team-synthesis-' + randomUUID();
      const stop = () => { void audio.cancelUiAudioOperations(owner, true).catch(() => {}); };
      signal.addEventListener('abort', stop, { once: true });
      try {
        const { result } = await audio.executeUiAudioOperation({ type: 'synthesize', language,
          rate: configuration.rate, text }, owner, undefined, configuration, {});
        signal.throwIfAborted();
        if (result.type !== 'synthesized') throw new Error('VOICE_UNAVAILABLE');
        return await teamVoiceWave(result.pcm_base64, result.sample_rate_hz);
      } finally { signal.removeEventListener('abort', stop); }
    },
  };
}

interface Lease { taskId: string; text: string; version: string; remainingMs: number }
export interface VoiceWork {
  job: VoiceJob;
  instanceId: string;
  current(): boolean;
  claim(attemptId: string, signal: AbortSignal): Promise<Lease>;
  finish(attemptId: string, version: string, wav: string | undefined, signal: AbortSignal): Promise<unknown>;
}

// A cancelled or hung adapter must not keep another Bot's queue blocked.
// Still pass the signal to the operation so it can release its own resources.
function bounded<T>(signal: AbortSignal, run: () => Promise<T>) {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    run().then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/** One native renderer at a time. A queue wake never starts a model task.
 * Queue entries include identifiers only. Claim just before synthesis, then
 * revalidate on both sides of the boundary before attaching the result. */
export class TeamVoiceQueue {
  private readonly scheduled = new Map<string, { controller: AbortController; deploymentId: string; instanceId: string }>();
  private drain = Promise.resolve();

  offer(host: TeamVoiceHost, work: VoiceWork) {
    const { job, instanceId } = work;
    const key = JSON.stringify([job.deploymentId, job.taskId]);
    if (this.scheduled.has(key) || this.scheduled.size >= 64) return;
    const controller = new AbortController();
    this.scheduled.set(key, { controller, deploymentId: job.deploymentId, instanceId });
    const valid = () => !controller.signal.aborted && work.current()
      && host.preference(instanceId, 'voice_message')?.preset === job.preset;
    this.drain = this.drain.then(async () => {
      if (!valid()) return;
      const attemptId = randomUUID();
      const start = performance.now();
      const claimSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
      const grant = await bounded(claimSignal, () => work.claim(attemptId, claimSignal));
      const remaining = () => Math.floor(grant.remainingMs - (performance.now() - start));
      if (grant.taskId !== job.taskId || !grant.text?.trim() || !/^[a-f0-9]{64}$/.test(grant.version)
        || !Number.isSafeInteger(grant.remainingMs) || remaining() < 5000 || !valid()) return;
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(Math.min(70_000, remaining() - 3000))]);
      let wav: string | undefined;
      try { wav = await bounded(signal, () => host.synthesize(instanceId, job.preset, grant.text, signal)); }
      catch { /* Text was already delivered. Audio failures never retry the model. */ }
      const budget = Math.min(12_000, remaining());
      if (budget <= 0 || !valid()) return;
      const finishSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(budget)]);
      await bounded(finishSignal, () => work.finish(attemptId, grant.version, signal.aborted ? undefined : wav, finishSignal));
    }).catch(() => {
      // The service can reoffer an expired claim. Never log the provider error or reply.
    }).finally(() => { if (this.scheduled.get(key)?.controller === controller) this.scheduled.delete(key); });
    return this.drain;
  }
  cancel(filter?: { deploymentId: string } | { instanceId: string }) {
    for (const [key, entry] of this.scheduled) {
      if (filter && ('deploymentId' in filter ? entry.deploymentId !== filter.deploymentId : entry.instanceId !== filter.instanceId)) continue;
      this.scheduled.delete(key);
      entry.controller.abort();
    }
  }
}
