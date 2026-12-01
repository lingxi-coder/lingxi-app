// Layout metadata comes from validated upload bytes and stays with the message.
export function attachmentPresentation(mime, bytes) {
  if (mime === 'audio/wav') return voicePresentation(bytes);
  if (mime === 'image/png' && bytes.length >= 24 && bytes.toString('ascii', 12, 16) === 'IHDR') {
    return dimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
  }
  if (mime === 'image/jpeg') return jpegDimensions(bytes);
}

export function dimensions(width, height) {
  return Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 &&
    width <= 65_535 && height <= 65_535 ? { width, height } : undefined;
}

export function jpegDimensions(bytes) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return;
  for (let offset = 2; offset + 4 <= bytes.length;) {
    if (bytes[offset++] !== 0xff) return;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xd9 || marker === 0xda || offset + 2 > bytes.length) return;
    const size = bytes.readUInt16BE(offset);
    if (size < 2 || offset + size > bytes.length) return;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && size >= 8) {
      return dimensions(bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3));
    }
    offset += size;
  }
}

export function voicePresentation(bytes) {
  for (let offset = 12; offset + 8 <= bytes.length;) {
    const size = bytes.readUInt32LE(offset + 4), start = offset + 8;
    if (start + size > bytes.length) return;
    if (bytes.toString('ascii', offset, offset + 4) === 'data') {
      const count = size / 2;
      const waveform = Array.from({ length: 48 }, (_, index) => {
        const from = Math.floor(count * index / 48);
        const end = Math.min(count, Math.max(from + 1, Math.floor(count * (index + 1) / 48)));
        let peak = 0;
        for (let i = from; i < end; i++) peak = Math.max(peak, Math.abs(bytes.readInt16LE(start + i * 2)));
        return peak;
      });
      const reference = Math.max(1024, ...waveform);
      return { durationMs: Math.round(count / 16), waveform: waveform.map(peak => Math.round(Math.sqrt(peak / reference) * 31)) };
    }
    offset = start + size + (size % 2);
  }
}

export const POSTER_BYTES = 24 * 1024;

export function checkedVideoPoster(value) {
  if (!value) return;
  const bytes = Buffer.from(value, 'base64'), size = jpegDimensions(bytes);
  if (bytes.length <= POSTER_BYTES && bytes.toString('base64') === value && bytes.at(-2) === 0xff &&
      bytes.at(-1) === 0xd9 && size && Math.max(size.width, size.height) <= 480) return value;
}
