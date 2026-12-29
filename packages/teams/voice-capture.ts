import { browserAudio } from './audio-interaction.js';

export const VOICE_SECONDS = 60;
const WAV_RATE = 16_000;
const WAV_HEADER_BYTES = 44;
const WAV_MAX_DATA_BYTES = VOICE_SECONDS * WAV_RATE * 2;

export interface TeamVoiceSession {
  stop(): Promise<Blob>;
  cancel(): void;
}
export type StartTeamVoice = (signal: AbortSignal) => Promise<TeamVoiceSession>;

export function voiceWav(samples: readonly Float32Array[], sampleRate: number): Blob {
  const total = samples.reduce((size, samples) => size + samples.length, 0);
  const captured = samples.length === 1 ? samples[0]! : new Float32Array(total);
  if (samples.length !== 1) {
    let offset = 0;
    for (const chunk of samples) { captured.set(chunk, offset); offset += chunk.length; }
  }
  return new Blob([encodeWave(total, sampleRate, i => captured[i]!)], { type: 'audio/wav' });
}

/** The desktop synthesizer already produces signed little-endian PCM16.
 * Preserve the Float32 capture path's interpolation and rounding exactly. */
export function pcm16VoiceWave(pcm: Uint8Array, sampleRate: number): ArrayBuffer {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  return encodeWave(pcm.byteLength / 2, sampleRate, index => {
    const sample = view.getInt16(index * 2, true);
    return Math.fround(sample / (sample < 0 ? 32768 : 32767));
  }, pcm);
}

function encodeWave(total: number, sampleRate: number, read: (index: number) => number, pcm?: Uint8Array): ArrayBuffer {
  const frames = Math.min(VOICE_SECONDS * WAV_RATE, Math.floor(total * WAV_RATE / sampleRate));
  const wav = new DataView(new ArrayBuffer(WAV_HEADER_BYTES + frames * 2));
  wav.setUint32(0, 0x52494646); wav.setUint32(4, wav.byteLength - 8, true);
  wav.setUint32(8, 0x57415645); wav.setUint32(12, 0x666d7420); wav.setUint32(16, 16, true);
  wav.setUint16(20, 1, true); wav.setUint16(22, 1, true); wav.setUint32(24, WAV_RATE, true);
  wav.setUint32(28, WAV_RATE * 2, true); wav.setUint16(32, 2, true); wav.setUint16(34, 16, true);
  wav.setUint32(36, 0x64617461); wav.setUint32(40, frames * 2, true);
  if (pcm && sampleRate === WAV_RATE) {
    new Uint8Array(wav.buffer, WAV_HEADER_BYTES).set(pcm.subarray(0, frames * 2));
    return wav.buffer;
  }
  const write = (i: number, value: number) => {
    const sample = Math.min(1, Math.max(-1, value));
    // A PCM16 sample normalized to Float32 may land just below its
    // original integer. Round to the nearest value instead of truncating it.
    wav.setInt16(WAV_HEADER_BYTES + i * 2, Math.round(sample * (sample < 0 ? 32768 : 32767)), true);
  };
  if (sampleRate === WAV_RATE) {
    for (let i = 0; i < frames; i++) write(i, read(i));
  } else {
    const ratio = sampleRate / WAV_RATE;
    for (let i = 0; i < frames; i++) {
      const position = i * ratio, left = Math.floor(position), fraction = position - left;
      const first = read(left), second = left + 1 < total ? read(left + 1) : first;
      write(i, first + (second - first) * fraction);
    }
  }
  return wav.buffer;
}

// The Desktop recorder writes PCM with a fixed WAV header. Its stop command
// can arrive after the composer's timer, so clip the final samples to the limit.
export function limitTeamVoiceWav(wav: Uint8Array<ArrayBuffer>): Blob {
  const limit = WAV_HEADER_BYTES + WAV_MAX_DATA_BYTES;
  if (wav.length <= limit) return new Blob([wav], { type: 'audio/wav' });
  const header = new DataView(wav.buffer, wav.byteOffset, WAV_HEADER_BYTES);
  if (header.getUint32(0) !== 0x52494646 || header.getUint32(8) !== 0x57415645 ||
      header.getUint32(12) !== 0x666d7420 || header.getUint32(16, true) !== 16 ||
      header.getUint16(20, true) !== 1 || header.getUint16(22, true) !== 1 ||
      header.getUint32(24, true) !== WAV_RATE || header.getUint16(34, true) !== 16 ||
      header.getUint32(36) !== 0x64617461) throw new Error('unsupported recording format');
  const trimmed = wav.slice(0, limit);
  const trimmedHeader = new DataView(trimmed.buffer);
  trimmedHeader.setUint32(4, limit - 8, true);
  trimmedHeader.setUint32(40, WAV_MAX_DATA_BYTES, true);
  return new Blob([trimmed], { type: 'audio/wav' });
}

export const startBrowserTeamVoice = async (signal: AbortSignal, maxSeconds = VOICE_SECONDS): Promise<TeamVoiceSession> => {
  if (!navigator.mediaDevices?.getUserMedia || typeof AudioContext === 'undefined') throw new Error('unsupported');
  const release = browserAudio.acquire();
  if (!release) throw Object.assign(new Error('Audio input busy'), { code: 'AUDIO_BUSY' });
  let context: AudioContext;
  try { context = new AudioContext({ sampleRate: WAV_RATE }); }
  catch (error) { release(); throw error; }
  let requesting = false;
  let stream: MediaStream | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  let processor: AudioWorkletNode | undefined;
  let detached = false;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let recording: Promise<Blob> | undefined;
  let finish!: (samples: Float32Array) => void;
  let fail!: (reason: unknown) => void;
  const captured = new Promise<Float32Array>((resolve, reject) => { finish = resolve; fail = reject; });
  // A permission failure or a cancellation can happen before the composer asks to stop.
  void captured.catch(() => {});
  const abort = () => close(signal.reason);
  const close = (reason?: unknown) => {
    if (detached) return;
    detached = true;
    clearTimeout(flushTimer);
    signal.removeEventListener('abort', abort);
    processor?.port.close();
    processor?.disconnect();
    source?.disconnect();
    stream?.getTracks().forEach(track => track.stop());
    if (!requesting) release();
    void context.close().catch(() => {});
    if (reason !== undefined) fail(reason);
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    requesting = true;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 }, video: false });
    } finally {
      requesting = false;
      if (detached) {
        stream?.getTracks().forEach(track => track.stop());
        release();
      }
    }
    signal.throwIfAborted();
    if (!context.audioWorklet) throw new Error('unsupported');
    await context.audioWorklet.addModule(new URL('./team-voice-worklet.js?no-inline', import.meta.url).href);
    signal.throwIfAborted();
    source = context.createMediaStreamSource(stream);
    processor = new AudioWorkletNode(context, 'lingxi-team-voice', {
      outputChannelCount: [1], processorOptions: { maxFrames: Math.floor(Math.min(VOICE_SECONDS, maxSeconds) * context.sampleRate) },
    });
    processor.port.onmessage = ({ data }: MessageEvent<Float32Array>) => {
      if (detached) return;
      finish(data);
      close();
    };
    processor.onprocessorerror = () => close(new Error('Recording failed'));
    source.connect(processor).connect(context.destination);
    await context.resume();
    signal.throwIfAborted();
    return {
      stop: () => {
        if (!recording) {
          recording = captured.then(samples => {
            signal.throwIfAborted();
            return voiceWav([samples], context.sampleRate);
          });
          if (!detached) {
            flushTimer = setTimeout(() => close(new Error('Recording could not finish')), 3_000);
            try { processor!.port.postMessage('stop'); } catch (error) { close(error); }
          }
        }
        return recording;
      },
      cancel: () => close(new DOMException('Recording cancelled', 'AbortError')),
    };
  } catch (error) {
    close(error);
    throw error;
  }
};
