import type { AttachmentPresentation } from './attachments.js';

export const WAVEFORM_BARS = 48;

export function mediaFrame(presentation: AttachmentPresentation | undefined, video: boolean) {
  const { width, height } = presentation ?? {};
  const ratio = width && height && Number.isFinite(width / height) && width > 0 && height > 0
    ? Math.min(2.4, Math.max(0.75, width / height)) : video ? 16 / 9 : 4 / 3;
  const displayWidth = Math.min(320, Math.round(240 * ratio));
  return { width: displayWidth, height: Math.round(displayWidth / ratio) };
}

export const mediaTime = (ms: number) => {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

export function voicePresentation(bytes: ArrayBuffer): AttachmentPresentation | undefined {
  const view = new DataView(bytes);
  for (let offset = 12; offset + 8 <= bytes.byteLength;) {
    const size = view.getUint32(offset + 4, true), start = offset + 8;
    if (start + size > bytes.byteLength) return;
    if (view.getUint32(offset) === 0x64617461 && size >= 2 && size % 2 === 0) {
      const count = size / 2;
      const peaks = Array.from({ length: WAVEFORM_BARS }, (_, index) => {
        const from = Math.floor(count * index / WAVEFORM_BARS);
        const end = Math.min(count, Math.max(from + 1, Math.floor(count * (index + 1) / WAVEFORM_BARS)));
        let peak = 0;
        for (let i = from; i < end; i++) peak = Math.max(peak, Math.abs(view.getInt16(start + 2 * i, true)));
        return peak;
      });
      const reference = Math.max(1024, ...peaks);
      return { durationMs: Math.round(count / 16), waveform: peaks.map(peak => Math.round(Math.sqrt(peak / reference) * 31)) };
    }
    offset = start + size + size % 2;
  }
}

/** A small still travels with the upload. A stalled decoder can never hold up sending the video. */
export async function makeVideoPoster(file: Blob, signal: AbortSignal): Promise<string | undefined> {
  if (typeof document === 'undefined' || signal.aborted) return;
  const video = document.createElement('video');
  const url = URL.createObjectURL(file);
  try {
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    await new Promise<void>(resolve => {
      const stop = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
        video.removeEventListener('loadeddata', stop);
        video.removeEventListener('error', stop);
        resolve();
      };
      const timer = setTimeout(stop, 2500);
      signal.addEventListener('abort', stop, { once: true });
      video.addEventListener('loadeddata', stop, { once: true });
      video.addEventListener('error', stop, { once: true });
      video.src = url;
    });
    if (signal.aborted || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 320 / Math.max(video.videoWidth, video.videoHeight));
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) return;
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.78, 0.55, 0.35]) {
      const jpeg = canvas.toDataURL('image/jpeg', quality);
      if (jpeg.startsWith('data:image/jpeg;base64,') && jpeg.length <= 32 * 1024 + 23) return jpeg.slice(23);
    }
  } catch { /* The receiver can preview a frame from the stream. */ }
  finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  }
}
