/** Read dimensions without decoding pixels or buffering an entire metadata section. */
const HEADER_BYTES = 256 * 1024;
const FALLBACK_PIXELS = 16 * 1024 * 1024;

function rotatedExif(view: DataView, start: number, end: number): boolean {
  if (start + 8 > end) return false;
  const little = view.getUint16(start) === 0x4949;
  if (!little && view.getUint16(start) !== 0x4d4d) return false;
  if (view.getUint16(start + 2, little) !== 42) return false;
  const ifd = start + view.getUint32(start + 4, little);
  if (ifd + 2 > end) return false;
  const count = view.getUint16(ifd, little);
  for (let i = 0, at = ifd + 2; i < count && at + 12 <= end; i++, at += 12) {
    if (view.getUint16(at, little) !== 0x112 || view.getUint16(at + 2, little) !== 3 || view.getUint32(at + 4, little) !== 1) continue;
    const orientation = view.getUint16(at + 8, little);
    return orientation >= 5 && orientation <= 8;
  }
  return false;
}

async function dimensions(file: Blob) {
  const read = async (start: number) => new DataView(await file.slice(start, start + HEADER_BYTES).arrayBuffer());
  let view = await read(0);
  const size = view.byteLength;
  const tag = (at: number) => view.getUint32(at);
  if (size >= 24 && tag(0) === 0x89504e47 && tag(4) === 0x0d0a1a0a && tag(12) === 0x49484452) {
    return { type: 'image/png', width: tag(16), height: tag(20) };
  }
  if (size >= 10 && (tag(0) === 0x47494638) && [0x3761, 0x3961].includes(view.getUint16(4))) {
    return { type: 'image/gif', width: view.getUint16(6, true), height: view.getUint16(8, true) };
  }
  if (size >= 30 && tag(0) === 0x52494646 && tag(8) === 0x57454250) {
    const type = 'image/webp';
    if (tag(12) === 0x56503858) return { type, width: 1 + (view.getUint32(24, true) & 0xffffff), height: 1 + (view.getUint32(26, true) >>> 8) };
    if (tag(12) === 0x5650384c && view.getUint8(20) === 0x2f) {
      const bits = view.getUint32(21, true);
      return { type, width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
    }
    if (tag(12) === 0x56503820) return { type, width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
  }
  if (size >= 4 && view.getUint16(0) === 0xffd8) {
    let rotated = false;
    // Long ICC and XMP profiles may occupy many JPEG segments. Keep a
    // bounded window with space for the next complete 16-bit segment.
    let offset = 0;
    for (let at = 2; offset + at + 4 <= file.size;) {
      if (offset + view.byteLength < file.size && at + 2 + 0xffff > view.byteLength) {
        offset += at;
        view = await read(offset);
        at = 0;
      }
      if (view.getUint8(at) !== 0xff) break;
      const marker = view.getUint8(++at);
      if (marker === 0xff) continue;
      const length = view.getUint16(++at);
      if (length < 2 || marker === 0xda || marker === 0xd9) break;
      if (marker === 0xe1 && length >= 8 && at + length <= view.byteLength && tag(at + 2) === 0x45786966 && !view.getUint16(at + 6)) {
        rotated = rotatedExif(view, at + 8, at + length);
      }
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && length >= 7 && at + 7 <= view.byteLength) {
        const height = view.getUint16(at + 3), width = view.getUint16(at + 5);
        return { type: 'image/jpeg', width: rotated ? height : width, height: rotated ? width : height };
      }
      at += length;
    }
  }
  return undefined;
}

let resizeSupport: Promise<boolean> | undefined;
async function canResize() {
  try {
    const probe = await createImageBitmap(new ImageData(2, 2), { resizeWidth: 1, resizeHeight: 1 });
    try { return probe.width === 1 && probe.height === 1; }
    finally { probe.close(); }
  } catch { return false; }
}

/** Avatar callers crop the oriented bitmap's centre in their own canvas.
 * For uploads use the long edge and keep small files byte-for-byte intact. */
export async function decodeImage(file: Blob, edge: number, mode: 'avatar' | 'upload') {
  const size = await dimensions(file);
  if (!size?.width || !size.height || (file.type && size.type !== file.type)) throw new Error('Invalid photo');
  const { width, height } = size;
  const scale = edge / (mode === 'avatar' ? Math.min(width, height) : Math.max(width, height));
  const safe = width <= FALLBACK_PIXELS / height;
  const resize = scale < 1;
  if (resize && await (resizeSupport ??= canResize())) {
    const resizeWidth = Math.max(1, Math.round(width * scale));
    const resizeHeight = Math.max(1, Math.round(height * scale));
    if (resizeWidth > FALLBACK_PIXELS / resizeHeight) throw new Error('Image too large');
    const bitmap = await createImageBitmap(file, { resizeWidth, resizeHeight, imageOrientation: 'from-image', resizeQuality: 'high' });
    return { bitmap, resize };
  }
  if (!safe) throw new Error('Image too large');
  return { bitmap: await createImageBitmap(file), resize };
}
