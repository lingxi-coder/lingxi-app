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
  const frames = Math.min(VOICE_SECONDS * WAV_RATE, Math.floor(total * WAV_RATE / sampleRate));
  const wav = new DataView(new ArrayBuffer(WAV_HEADER_BYTES + frames * 2));
  wav.setUint32(0, 0x52494646); wav.setUint32(4, wav.byteLength - 8, true);
  wav.setUint32(8, 0x57415645); wav.setUint32(12, 0x666d7420); wav.setUint32(16, 16, true);
  wav.setUint16(20, 1, true); wav.setUint16(22, 1, true); wav.setUint32(24, WAV_RATE, true);
  wav.setUint32(28, WAV_RATE * 2, true); wav.setUint16(32, 2, true); wav.setUint16(34, 16, true);
  wav.setUint32(36, 0x64617461); wav.setUint32(40, frames * 2, true);
  const captured = new Float32Array(total);
  let offset = 0;
  for (const chunk of samples) { captured.set(chunk, offset); offset += chunk.length; }
  const ratio = sampleRate / WAV_RATE;
  for (let i = 0; i < frames; i++) {
    const position = i * ratio, left = Math.floor(position), fraction = position - left;
    const first = captured[left]!, second = captured[left + 1] ?? first;
    const sample = Math.min(1, Math.max(-1, first + (second - first) * fraction));
    wav.setInt16(WAV_HEADER_BYTES + i * 2, sample < 0 ? sample * 32768 : sample * 32767, true);
  }
  return new Blob([wav.buffer], { type: 'audio/wav' });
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

export const startBrowserTeamVoice: StartTeamVoice = async signal => {
  if (!navigator.mediaDevices?.getUserMedia || typeof AudioContext === 'undefined') throw new Error('unsupported');
  const context = new AudioContext({ sampleRate: WAV_RATE });
  let stream: MediaStream | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  let processor: AudioWorkletNode | undefined;
  let detached = false;
  const chunks: Float32Array[] = [];
  let frames = 0;
  const close = () => {
    if (detached) return;
    detached = true;
    signal.removeEventListener('abort', close);
    processor?.port.close();
    processor?.disconnect();
    source?.disconnect();
    stream?.getTracks().forEach(track => track.stop());
    void context.close().catch(() => {});
  };
  signal.addEventListener('abort', close, { once: true });
  try {
    signal.throwIfAborted();
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 }, video: false });
    if (signal.aborted) { stream.getTracks().forEach(track => track.stop()); signal.throwIfAborted(); }
    if (!context.audioWorklet) throw new Error('unsupported');
    await context.audioWorklet.addModule(new URL('./team-voice-worklet.js?no-inline', import.meta.url).href);
    signal.throwIfAborted();
    source = context.createMediaStreamSource(stream);
    processor = new AudioWorkletNode(context, 'lingxi-team-voice', { outputChannelCount: [1] });
    processor.port.onmessage = ({ data }: MessageEvent<Float32Array>) => {
      if (detached || !data.length || frames >= VOICE_SECONDS * context.sampleRate) return;
      chunks.push(data);
      frames += data.length;
    };
    source.connect(processor).connect(context.destination);
    await context.resume();
    signal.throwIfAborted();
    return {
      stop: async () => { close(); return voiceWav(chunks, context.sampleRate); },
      cancel: close,
    };
  } catch (error) {
    close();
    throw error;
  }
};
