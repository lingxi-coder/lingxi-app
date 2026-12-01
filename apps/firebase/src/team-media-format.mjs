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
    yield { kind, offset: start, start: start + header, end: start + size };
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

function mediaRegion(media, offset) {
  let low = 0, high = media.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (media[mid].end <= offset) low = mid + 1; else high = mid;
  }
  return media[low]?.start <= offset ? media[low] : undefined;
}

function videoSample(bytes, start, end, nalWidth, region, budget) {
  if (end <= start || end > region.end || end - start > budget.remaining) throw new Error('invalid video sample size');
  budget.remaining -= end - start;
  let picture = false;
  for (let at = start; at < end;) {
    if (at + nalWidth > end) throw new Error('truncated NAL size');
    const length = bytes.readUIntBE(at, nalWidth);
    at += nalWidth;
    if (!length || at + length > end || bytes[at] & 128) throw new Error('invalid video NAL');
    const type = bytes[at] & 31;
    if (type >= 1 && type <= 5 && length > 1) picture = true;
    at += length;
  }
  return picture;
}

function validVideoSamples(bytes, table, descriptions, media, budget) {
  const sizes = child(bytes, table, 'stsz') ?? child(bytes, table, 'stz2');
  const mapping = child(bytes, table, 'stsc');
  const offsets = child(bytes, table, 'stco') ?? child(bytes, table, 'co64');
  const timing = child(bytes, table, 'stts');
  if (!sizes || sizes.end - sizes.start < 12 || !mapping || !offsets || !timing) return false;
  const sampleCount = bytes.readUInt32BE(sizes.start + 8);
  if (!sampleCount || sampleCount > bytes.length) return false;
  const fixedSize = sizes.kind === 'stsz' ? bytes.readUInt32BE(sizes.start + 4) : 0;
  const sizeBits = sizes.kind === 'stsz' ? 32 : bytes[sizes.start + 7];
  if (![4, 8, 16, 32].includes(sizeBits) ||
      sizes.end - sizes.start !== 12 + (fixedSize ? 0 : Math.ceil(sampleCount * sizeBits / 8))) return false;
  function sampleSize(index) {
    if (fixedSize) return fixedSize;
    const offset = sizes.start + 12 + Math.floor(index * sizeBits / 8);
    if (sizeBits === 4) return (bytes[offset] >> (index % 2 ? 0 : 4)) & 15;
    return bytes.readUIntBE(offset, sizeBits / 8);
  }
  function entryCount(box, width) {
    if (box.end - box.start < 8) return 0;
    const count = bytes.readUInt32BE(box.start + 4);
    return box.end - box.start === 8 + count * width ? count : 0;
  }
  const offsetWidth = offsets.kind === 'co64' ? 8 : 4;
  const chunks = entryCount(offsets, offsetWidth), mappings = entryCount(mapping, 12);
  const times = entryCount(timing, 8);
  if (!chunks || chunks > sampleCount || !mappings || !times) return false;
  let timed = 0;
  for (let i = 0; i < times; i++) timed += bytes.readUInt32BE(timing.start + 8 + i * 8);
  if (timed !== sampleCount) return false;
  let previous = 0;
  for (let i = 0; i < mappings; i++) {
    const position = mapping.start + 8 + i * 12;
    const first = bytes.readUInt32BE(position), perChunk = bytes.readUInt32BE(position + 4);
    const description = bytes.readUInt32BE(position + 8);
    if ((!i && first !== 1) || first <= previous || first > chunks || !perChunk || !descriptions[description - 1]) return false;
    previous = first;
  }

  let sample = 0, map = 0, picture = false;
  for (let chunk = 1; chunk <= chunks; chunk++) {
    if (map + 1 < mappings && bytes.readUInt32BE(mapping.start + 8 + (map + 1) * 12) === chunk) map++;
    const position = mapping.start + 8 + map * 12;
    const count = bytes.readUInt32BE(position + 4);
    const nalWidth = descriptions[bytes.readUInt32BE(position + 8) - 1];
    const offset = offsets.start + 8 + (chunk - 1) * offsetWidth;
    let at = offsetWidth === 8 ? Number(bytes.readBigUInt64BE(offset)) : bytes.readUInt32BE(offset);
    const region = mediaRegion(media, at);
    if (!region || count > sampleCount - sample) return false;
    for (let i = 0; i < count; i++, sample++) {
      const end = at + sampleSize(sample);
      picture = videoSample(bytes, at, end, nalWidth, region, budget) || picture;
      at = end;
    }
  }
  return sample === sampleCount && picture;
}

function validVideoFragments(bytes, moov, track, descriptions, media, fragments, budget) {
  const header = child(bytes, track, 'tkhd'), mvex = child(bytes, moov, 'mvex');
  if (!header || header.end - header.start < 24 || !mvex) return false;
  const trackId = bytes.readUInt32BE(header.start + (bytes[header.start] === 1 ? 20 : 12));
  const defaults = [...boxes(bytes, mvex.start, mvex.end)].find(box =>
    box.kind === 'trex' && box.end - box.start === 24 && bytes.readUInt32BE(box.start + 4) === trackId);
  if (!defaults) return false;
  let picture = false;
  for (const fragment of fragments) {
    let firstTrack = true;
    for (const traf of boxes(bytes, fragment.start, fragment.end)) {
      if (traf.kind !== 'traf') continue;
      const tfhd = child(bytes, traf, 'tfhd');
      if (!tfhd || tfhd.end - tfhd.start < 8) return false;
      const first = firstTrack;
      firstTrack = false;
      if (bytes.readUInt32BE(tfhd.start + 4) !== trackId) continue;
      const flags = bytes.readUIntBE(tfhd.start + 1, 3);
      let cursor = tfhd.start + 8;
      function take(width = 4) {
        if (cursor + width > tfhd.end) throw new Error('truncated fragment defaults');
        const value = width === 8 ? Number(bytes.readBigUInt64BE(cursor)) : bytes.readUInt32BE(cursor);
        cursor += width;
        return value;
      }
      const base = flags & 1 ? take(8) : (flags & 0x020000 || first) ? fragment.offset : undefined;
      if (base === undefined) return false;
      const description = flags & 2 ? take() : bytes.readUInt32BE(defaults.start + 8);
      if (flags & 8) take();
      const defaultSize = flags & 16 ? take() : bytes.readUInt32BE(defaults.start + 16);
      if (flags & 32) take();
      const nalWidth = descriptions[description - 1];
      if (!nalWidth) return false;
      let at = base;
      for (const run of boxes(bytes, traf.start, traf.end)) {
        if (run.kind !== 'trun') continue;
        if (run.end - run.start < 8) return false;
        const options = bytes.readUIntBE(run.start + 1, 3), count = bytes.readUInt32BE(run.start + 4);
        let position = run.start + 8;
        if (options & 1) {
          if (position + 4 > run.end) return false;
          at = base + bytes.readInt32BE(position);
          position += 4;
        }
        if (options & 4) position += 4;
        const width = [0x100, 0x200, 0x400, 0x800].filter(flag => options & flag).length * 4;
        if (position + count * width !== run.end || count > bytes.length) return false;
        if (!count) continue;
        const region = mediaRegion(media, at);
        if (!region) return false;
        for (let i = 0; i < count; i++, position += width) {
          const size = options & 0x200 ? bytes.readUInt32BE(position + (options & 0x100 ? 4 : 0)) : defaultSize;
          const end = at + size;
          picture = videoSample(bytes, at, end, nalWidth, region, budget) || picture;
          at = end;
        }
      }
    }
  }
  return picture;
}

function mp4(bytes) {
  try {
    let ftyp, moov, video = false;
    const media = [], fragments = [];
    for (const box of boxes(bytes, 0, bytes.length)) {
      if (box.kind === 'ftyp' && box.end - box.start >= 8) ftyp = box;
      if (box.kind === 'moov') { if (moov) return false; moov = box; }
      if (box.kind === 'moof') fragments.push(box);
      if (box.kind === 'mdat' && box.end > box.start) media.push(box);
    }
    if (!ftyp || !moov || !media.length || bytes.toString('ascii', ftyp.start, ftyp.start + 4) === 'qt  ') return false;
    const budget = { remaining: media.reduce((total, region) => total + region.end - region.start, 0) };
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
      const descriptions = [];
      for (const entry of boxes(bytes, description.start + 8, description.end)) {
        if (type === 'vide') {
          if (!['avc1', 'avc3'].includes(entry.kind) || entry.end - entry.start <= 78) return false;
          const avc = child(bytes, { start: entry.start + 78, end: entry.end }, 'avcC');
          if (!avc || !validAvcConfiguration(bytes, avc, entry.kind === 'avc3')) return false;
          descriptions.push((bytes[avc.start + 4] & 3) + 1);
        } else if (entry.kind !== 'mp4a' || entry.end - entry.start < 28) return false;
        count++;
      }
      if (!count || count !== expected) return false;
      if (type === 'vide') {
        const sizes = child(bytes, table, 'stsz') ?? child(bytes, table, 'stz2');
        const fragmented = fragments.length && sizes && sizes.end - sizes.start >= 12 && bytes.readUInt32BE(sizes.start + 8) === 0;
        if (!(fragmented ? validVideoFragments(bytes, moov, track, descriptions, media, fragments, budget)
          : validVideoSamples(bytes, table, descriptions, media, budget))) return false;
        video = true;
      }
    }
    return video;
  } catch {
    return false;
  }
}

export function validTeamMedia(mime, bytes) {
  return mime === 'audio/wav' ? wav(bytes) : mime === 'video/mp4' && mp4(bytes);
}
