import { BotSpeechGrants } from '../../../../packages/teams/speech-grants';
import type { SpeechInputApi } from '../../../../packages/teams/voice-input';
import type { CallPlayback } from '../../../../packages/teams/direct-voice';

interface LocalRecognizer {
  processLocally: boolean;
  lang: string;
  continuous: boolean;
  onresult?: (event: { results: SpeechRecognitionResultList }) => void;
  onend?: () => void;
  onerror?: () => void;
  start(track: MediaStreamTrack): void;
  stop(): void;
  abort(): void;
}
interface RecognizerType {
  new(): LocalRecognizer;
  available?(options: { langs: string[]; processLocally: true }): Promise<string>;
}
type SpeechWindow = Window & { SpeechRecognition?: RecognizerType; webkitSpeechRecognition?: RecognizerType };

// No implicit input device. Even engines that ignore start(track) cannot
// fall back to the microphone in this document. Never install a language pack.
function recognitionFrame() {
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.allow = "microphone 'none'";
  document.body.append(frame);
  const doc = frame.contentDocument as (Document & { featurePolicy?: { allowsFeature(name: string): boolean } }) | null;
  const view = frame.contentWindow as SpeechWindow | null;
  const Engine = view?.SpeechRecognition ?? view?.webkitSpeechRecognition;
  if (!Engine?.available || !('processLocally' in Engine.prototype) || doc?.featurePolicy?.allowsFeature('microphone') !== false) {
    frame.remove();
    throw new Error('LOCAL_UNAVAILABLE');
  }
  return { frame, Engine };
}

async function localRecognize(pcm: Int16Array, signal: AbortSignal, lang: string) {
  signal.throwIfAborted();
  const { frame, Engine } = recognitionFrame();
  let context: AudioContext | undefined, track: MediaStreamTrack | undefined, engine: LocalRecognizer | undefined;
  try {
    engine = new Engine();
    engine.lang = lang;
    engine.processLocally = true;
    engine.continuous = true;
    if (!engine.processLocally) throw new Error('LOCAL_UNAVAILABLE');
    context = new AudioContext({ sampleRate: 16000 });
    const output = context.createMediaStreamDestination();
    track = output.stream.getAudioTracks()[0];
    if (!track || track.readyState !== 'live') throw new Error('NO_TRACK');
    const source = context.createBufferSource();
    const buffer = context.createBuffer(1, pcm.length, 16000);
    const samples = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; ++i) samples[i] = pcm[i]! / 32768;
    source.buffer = buffer;
    source.connect(output);
    const asr = engine, input = track;
    return await new Promise<string>((resolve, reject) => {
      let text = '', complete = false;
      const timer = window.setTimeout(fail, 10000 + buffer.duration * 1000);
      function finish() {
        window.clearTimeout(timer);
        signal.removeEventListener('abort', fail);
        source.onended = null;
        asr.onend = asr.onerror = asr.onresult = undefined;
        samples.fill(0);
      }
      function fail() { finish(); reject(new Error('LOCAL_FAILED')); }
      signal.addEventListener('abort', fail, { once: true });
      asr.onresult = event => {
        text = Array.from(event.results).filter(row => row.isFinal).map(row => row[0]?.transcript).join(' ').trim();
      };
      asr.onerror = fail;
      asr.onend = () => { finish(); if (complete && text) resolve(text); else reject(new Error('INCOMPLETE')); };
      source.onended = () => { complete = true; try { asr.stop(); } catch { fail(); } };
      try {
        asr.start(input);
        source.start(0);
        void context!.resume().catch(fail);
      } catch { fail(); }
    });
  } finally {
    try { engine?.abort(); } catch { /* Already released. */ }
    track?.stop();
    frame.remove();
    if (context && context.state !== 'closed') await context.close();
  }
}

const grants = new BotSpeechGrants();
let nextOwner = 0;
export function browserSpeech(lang: string, allow: (kind: 'file' | 'call') => boolean,
  unavailable: () => void, scope: () => string | undefined): SpeechInputApi {
  const owner = ++nextOwner;
  return request => grants.handle(owner, request, {
    scope,
    async allow(kind) {
      if (!allow(kind)) return false;
      try {
        const { frame, Engine } = recognitionFrame();
        try {
          const ready = await Engine.available!({ langs: [lang], processLocally: true }) === 'available';
          if (!ready) unavailable();
          return ready;
        } finally { frame.remove(); }
      } catch { unavailable(); return false; }
    },
    recognize: (pcm, signal) => localRecognize(pcm, signal, lang),
  });
}

// Only speak the final, public assistant message. A browser without a
// matching local voice keeps the reply in the conversation as text.
export function localPlayback(text: string, lang: string): CallPlayback {
  const synth = window.speechSynthesis;
  const voice = synth?.getVoices().find(item => item.localService && item.lang.split('-')[0] === lang.split('-')[0]);
  if (!voice || synth.speaking || synth.pending || text.length > 4096) throw new Error('NO_VOICE');
  const phrase = new SpeechSynthesisUtterance(text);
  phrase.voice = voice;
  phrase.lang = voice.lang;
  let settle: (() => void) | undefined;
  const done = new Promise<void>((resolve, reject) => {
    settle = resolve;
    phrase.onend = () => { settle = undefined; resolve(); };
    phrase.onerror = () => { settle = undefined; reject(new Error('PLAYBACK_FAILED')); };
    synth.speak(phrase);
  });
  return { done, async stop() {
    if (!settle) return;
    synth.cancel();
    if (synth.speaking || synth.pending) throw new Error('CLOSE_UNCONFIRMED');
    settle?.();
    settle = undefined;
  } };
}
