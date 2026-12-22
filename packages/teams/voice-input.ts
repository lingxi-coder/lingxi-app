/** File speech is a sender-side draft. No file paths, account references, chat
 * writes or tool requests are accepted over this channel. */
export const CH_BOT_SPEECH_INPUT = 'lingxi:audio:bot-input';
export const MAX_SOURCE_BYTES = 64 * 1024 * 1024;
export const MAX_SECONDS = 30 * 60;
export const SPEECH_RATE = 16000;
export const SEGMENT_SECONDS = 25;
const overlapMs = 650;
export interface SpeechPart { index: number; startMs: number; endMs: number }
export type SpeechProgress = SpeechPart & { state: 'waiting' | 'processing' | 'failed' | 'done'; text?: string };
export type BotSpeechInput =
  | { action: 'file'; id: string; bytes: Uint8Array }
  | { action: 'segment'; id: string; index: number }
  | { action: 'call'; id: string }
  | { action: 'utterance'; id: string; pcm: Int16Array }
  | { action: 'close'; id: string };
export type BotSpeechResult = { status: 'allowed' | 'closed' | 'denied' | 'expired' | 'failed' }
  | { status: 'transcribed'; text: string };
export type SpeechInputApi = (request: BotSpeechInput) => Promise<BotSpeechResult>;

function unsupported(): never { throw new Error('UNSUPPORTED_WAVE'); }

/** Never trust a container duration or decode an entire long file to floats.
 * Accept ordinary RIFF PCM with padded metadata chunks and exactly one data section. */
export function planWave(bytes: Uint8Array) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 46 || bytes.length > MAX_SOURCE_BYTES) unsupported();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const word = (p: number) => view.getUint16(p, true);
  const uint = (p: number) => view.getUint32(p, true);
  if (view.getUint32(0) !== 0x52494646 || view.getUint32(8) !== 0x57415645 || uint(4) + 8 !== bytes.length) unsupported();
  let hz = 0, channels = 0, offset = 0, length = 0, chunks = 0;
  for (let p = 12; p < bytes.length;) {
    if (++chunks > 256 || p + 8 > bytes.length) unsupported();
    const kind = view.getUint32(p), size = uint(p + 4), start = p + 8;
    p = start + size + (size % 2);
    if (p > bytes.length) unsupported();
    if (kind === 0x666d7420) {
      if (hz || size < 16 || word(start) !== 1 || word(start + 14) !== 16) unsupported();
      channels = word(start + 2); hz = uint(start + 4);
      if (![1, 2].includes(channels) || hz < 8000 || hz > 48000
        || word(start + 12) !== channels * 2 || uint(start + 8) !== hz * channels * 2) unsupported();
    } else if (kind === 0x64617461) {
      if (offset || !hz || !size || size % (channels * 2)) unsupported();
      offset = start; length = size;
    }
  }
  if (!offset) unsupported();
  const frames = length / (channels * 2);
  if (frames > MAX_SECONDS * hz || frames < hz / 10) unsupported();
  const durationMs = Math.ceil(frames * 1000 / hz);
  const parts: SpeechPart[] = [];
  for (let ms = 0; ms < durationMs; ms += SEGMENT_SECONDS * 1000) {
    parts.push({ index: parts.length, startMs: Math.max(0, ms - overlapMs), endMs: Math.min(durationMs, ms + SEGMENT_SECONDS * 1000) });
  }
  function sample(frame: number) {
    const pos = offset + Math.min(frames - 1, frame) * channels * 2;
    const left = view.getInt16(pos, true);
    return channels === 1 ? left : (left + view.getInt16(pos + 2, true)) / 2;
  }
  return { durationMs, parts, decode(index: number) {
    const part = parts[index];
    if (!part || !Number.isSafeInteger(index)) unsupported();
    const first = Math.floor(part.startMs * hz / 1000), end = Math.min(frames, Math.ceil(part.endMs * hz / 1000));
    const samples = new Int16Array(Math.ceil((end - first) * SPEECH_RATE / hz));
    for (let i = 0; i < samples.length; i++) {
      const source = first + i * hz / SPEECH_RATE;
      const left = Math.floor(source), fraction = source - left;
      samples[i] = Math.round(sample(left) * (1 - fraction) + sample(left + 1) * fraction);
    }
    return samples;
  } };
}

export function speechTime(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}

/** Only merge an exact, bounded word or CJK overlap between adjacent
 * results. Never bridge missing intervals or drop a repeated short word. */
export function joinedTranscript(parts: readonly SpeechProgress[]) {
  let result = '', previous = '';
  for (const part of parts) {
    if (part.state !== 'done' || !part.text) throw new Error('INCOMPLETE_TRANSCRIPT');
    let text = part.text.trim();
    const left = Array.from(previous.slice(-96)), right = Array.from(text.slice(0, 96));
    for (let n = Math.min(left.length, right.length, 36); n >= 3; n--) {
      const prefix = right.slice(0, n).join('');
      if (!previous.endsWith(prefix)) continue;
      if (/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+$/u.test(prefix)
        || (n >= 6 && /\s/u.test(prefix.trim()) && (n === left.length || /\s/u.test(left[left.length - n - 1]!))
          && (!right[n] || /[\s.,!?]/u.test(right[n]!)))) {
        text = text.slice(prefix.length).trimStart();
        break;
      }
    }
    if (text) result += (result ? '\n' : '') + text;
    previous = part.text.trim();
  }
  return result;
}

export async function recognizeParts(api: SpeechInputApi, id: string, parts: SpeechProgress[], signal: AbortSignal,
  update: (parts: SpeechProgress[]) => void) {
  for (const part of parts) {
    signal.throwIfAborted();
    if (part.state === 'done') continue;
    part.state = 'processing';
    update(parts.map(row => ({ ...row })));
    try {
      const result = await api({ action: 'segment', id, index: part.index });
      signal.throwIfAborted();
      if (result.status === 'expired' || result.status === 'denied') throw new Error('GRANT_CLOSED');
      if (result.status !== 'transcribed' || !result.text.trim()) part.state = 'failed';
      else { part.text = result.text.trim(); part.state = 'done'; }
    } catch (cause) {
      signal.throwIfAborted();
      if (cause instanceof Error && cause.message === 'GRANT_CLOSED') throw cause;
      part.state = 'failed';
    }
    update(parts.map(row => ({ ...row })));
  }
  return parts.every(part => part.state === 'done') ? joinedTranscript(parts) : undefined;
}
