// Validate the container and permitted track types before a media upload can be attached.
export const mediaTypes = ['audio/wav', 'video/mp4'];
export const isMediaType = mime => mediaTypes.includes(mime);

function wav(bytes) {
  if (bytes.length < 46 || bytes.toString('ascii', 0, 4) !== 'RIFF'
    || bytes.toString('ascii', 8, 12) !== 'WAVE' || bytes.readUInt32LE(4) !== bytes.length - 8) return false;
  let format = false, samples = false;
  for (let i = 12; i < bytes.length;) {
    if (i + 8 > bytes.length) return false;
    const kind = bytes.toString('ascii', i, i + 4), size = bytes.readUInt32LE(i + 4), start = i + 8;
    i = start + size + size % 2;
    if (i > bytes.length) return false;
    if (kind === 'fmt ') {
      if (format || size < 16 || bytes.readUInt16LE(start) !== 1 || bytes.readUInt16LE(start + 2) !== 1
        || bytes.readUInt32LE(start + 4) !== 16_000 || bytes.readUInt32LE(start + 8) !== 32_000
        || bytes.readUInt16LE(start + 12) !== 2 || bytes.readUInt16LE(start + 14) !== 16) return false;
      format = true;
    }
    if (kind === 'data') {
      if (samples || !format || !size || size % 2 || size > 60 * 32_000) return false;
      samples = true;
    }
  }
  return format && samples;
}

function* boxes(bytes, start, end) {
  while (start < end) {
    if (start + 8 > end) throw new Error('truncated box');
    const kind = bytes.toString('latin1', start + 4, start + 8);
    let size = bytes.readUInt32BE(start), header = 8;
    if (size === 1) {
      header = 16;
      if (start + header > end) throw new Error('truncated box');
      const extended = bytes.readBigUInt64BE(start + 8);
      if (extended > BigInt(end - start)) throw new Error('invalid box length');
      size = Number(extended);
    } else if (size === 0) size = end - start;
    if (size < header || size > end - start) throw new Error('invalid box length');
    yield { kind, start: start + header, end: start + size };
    start += size;
  }
}
function child(bytes, parent, kind) {
  if (!parent) return undefined;
  for (const box of boxes(bytes, parent.start, parent.end)) if (box.kind === kind) return box;
}

function validAvcConfiguration(bytes, { start, end }, inBand) {
  if (end - start < 7 || bytes[start] !== 1 || (bytes[start + 4] & 3) === 2) return false;
  let offset = start + 6;
  const sequenceCount = bytes[start + 5] & 31;
  for (const kind of [7, 8]) {
    if (offset >= end) return false;
    const count = kind === 7 ? sequenceCount : bytes[offset++];
    if (!count && !inBand) return false;
    for (let index = 0; index < count; index++) {
      if (offset + 2 > end) return false;
      const size = bytes.readUInt16BE(offset);
      offset += 2;
      if (!size || offset + size > end || (bytes[offset] & 31) !== kind) return false;
      offset += size;
    }
  }
  return true;
}

function mp4(bytes) {
  try {
    let ftyp, moov, media = false, video = false;
    for (const box of boxes(bytes, 0, bytes.length)) {
      if (box.kind === 'ftyp' && box.end - box.start >= 8) ftyp = box;
      if (box.kind === 'moov') moov = box;
      if (box.kind === 'mdat' && box.end > box.start) media = true;
    }
    if (!ftyp || !moov || !media || bytes.toString('ascii', ftyp.start, ftyp.start + 4) === 'qt  ') return false;
    for (const track of boxes(bytes, moov.start, moov.end)) {
      if (track.kind !== 'trak') continue;
      const mdia = child(bytes, track, 'mdia'), handler = child(bytes, mdia, 'hdlr');
      if (!handler || handler.end - handler.start < 12) return false;
      const type = bytes.toString('ascii', handler.start + 8, handler.start + 12);
      if (type !== 'vide' && type !== 'soun') continue;
      const table = child(bytes, child(bytes, mdia, 'minf'), 'stbl');
      const description = child(bytes, table, 'stsd');
      if (!description || description.end - description.start < 8) return false;
      const expected = bytes.readUInt32BE(description.start + 4);
      let count = 0;
      for (const entry of boxes(bytes, description.start + 8, description.end)) {
        if (type === 'vide') {
          if (!['avc1', 'avc3'].includes(entry.kind) || entry.end - entry.start <= 78) return false;
          const avc = child(bytes, { start: entry.start + 78, end: entry.end }, 'avcC');
          if (!avc || !validAvcConfiguration(bytes, avc, entry.kind === 'avc3')) return false;
        } else if (entry.kind !== 'mp4a' || entry.end - entry.start < 28) return false;
        count++;
      }
      if (!count || count !== expected) return false;
      if (type === 'vide') video = true;
    }
    return video;
  } catch {
    return false;
  }
}

export function validTeamMedia(mime, bytes) {
  return mime === 'audio/wav' ? wav(bytes) : mime === 'video/mp4' && mp4(bytes);
}
