import { browserAudio } from './audio-interaction.js';
import type { DirectVoicePort } from './direct-voice.js';

/** A partial open still owns resources when cleanup fails. Retain the retry
 * operation so a permission error cannot be treated as a device receipt. */
export class CaptureCleanupRequired extends Error {
  constructor(readonly retry: () => Promise<void>) { super('CAPTURE_OPEN'); }
  get capture() { return { duplex:false, mute() {}, close:this.retry }; }
}

// getUserMedia has no cancellation API. Keep a cancelled prompt reserved until
// it settles and any late tracks have actually stopped, even if its dialog is gone.
let permission: AbortSignal | undefined;
export const waitingForMicrophone = (signal: AbortSignal) => permission === signal;

/** Only called after the user authorizes the call. No automatic device
 * migration. A route change must reacquire consent on the new device. */
export const openCallMicrophone: DirectVoicePort['open'] = async (signal, deliver, disconnected) => {
  signal.throwIfAborted();
  if (permission) throw new Error('CAPTURE_PENDING');
  const devices = navigator.mediaDevices;
  if (!devices?.getUserMedia || typeof AudioContext === 'undefined') throw new Error('UNAVAILABLE');
  // The call owns both directions, including muted and turn-processing gaps.
  const release = browserAudio.acquire();
  if (!release) throw new Error('CAPTURE_PENDING');
  let context: AudioContext;
  try { context = new AudioContext({ sampleRate: 16000 }); }
  catch (error) { release(); throw error; }
  let stream: MediaStream | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  let sink: AudioWorkletNode | undefined;
  let muted = false, epoch = 0, closing = false;
  const interrupt = () => { if (!closing && !signal.aborted) disconnected(); };
  const focus = () => { if (context.state !== 'running') interrupt(); };
  function silence() {
    muted = true;
    for (const track of stream?.getTracks() ?? []) {
      if (track.readyState !== 'ended') {
        try { track.enabled = false; } catch { /* still attempt to stop */ }
        try { track.stop(); } catch { /* close checks each track below */ }
      }
    }
  }
  let closingContext: Promise<void> | undefined;
  function closeContext() {
    return closingContext ??= context.close().finally(() => { closingContext = undefined; });
  }
  function cancel() {
    silence();
    if (permission === signal && context.state !== 'closed') void closeContext().catch(() => undefined);
  }
  const close = async () => {
    closing = true;
    signal.removeEventListener('abort', cancel);
    devices.removeEventListener('devicechange', interrupt);
    context.removeEventListener('statechange', focus);
    for (const track of stream?.getTracks() ?? []) {
      track.removeEventListener('ended', interrupt);
      track.removeEventListener('mute', interrupt);
    }
    silence();
    if (sink) { sink.port.onmessage = null; sink.port.close(); sink.disconnect(); }
    source?.disconnect();
    if (context.state !== 'closed') await closeContext();
    if (context.state !== 'closed' || stream?.getTracks().some(t => t.readyState !== 'ended')) throw new Error('CAPTURE_OPEN');
    if (permission === signal) permission = undefined;
    release();
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    if (context.sampleRate !== 16000 || !context.audioWorklet) throw new Error('UNSUPPORTED');
    await context.audioWorklet.addModule(new URL('./direct-voice-worklet.js?no-inline', import.meta.url).href);
    signal.throwIfAborted();
    if (permission) throw new Error('CAPTURE_PENDING');
    permission = signal;
    stream = await devices.getUserMedia({ video: false, audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
    signal.throwIfAborted();
    permission = undefined;
    const track = stream.getAudioTracks()[0];
    if (!track || track.readyState !== 'live') throw new Error('CAPTURE_CLOSED');
    source = context.createMediaStreamSource(stream);
    sink = new AudioWorkletNode(context, 'lingxi-direct-voice', { channelCount: 1, outputChannelCount: [1] });
    sink.port.onmessage = ({data}) => {
      if (!muted && !closing && !signal.aborted && data.epoch === epoch && data.samples instanceof Int16Array) deliver(data.samples);
    };
    source.connect(sink);
    sink.connect(context.destination);
    await context.resume();
    signal.throwIfAborted();
    if (context.state !== 'running' || track.muted || track.readyState !== 'live') throw new Error('CAPTURE_CLOSED');
    context.addEventListener('statechange', focus);
    devices.addEventListener('devicechange', interrupt);
    track.addEventListener('ended', interrupt);
    track.addEventListener('mute', interrupt);
    return {
      duplex: track.getSettings().echoCancellation === true,
      mute(value) {
        muted = value;
        sink?.port.postMessage({ muted, epoch: ++epoch });
        track.enabled = !value;
      },
      close,
    };
  } catch (error) {
    try { await close(); } catch { throw new CaptureCleanupRequired(close); }
    throw error;
  }
};
