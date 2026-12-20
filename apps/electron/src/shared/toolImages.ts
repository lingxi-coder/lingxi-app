import { detectImageMediaType, isSupportedImageMediaType, MAX_IMAGE_BYTES } from './imageInput.js';

function record(value: unknown) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

// Live Computer results carry a file. Replayed tool results carry model image
// blocks. Only accept inline raster bytes or session image references.
function imageSource(value: unknown, allowRemote: boolean): string | undefined {
  const block = record(value);
  if (block?.type !== 'image') return;
  const file = record(block.file);
  const source = record(block.source);
  if (allowRemote && source?.type === 'remote' && isSupportedImageMediaType(source.media_type)
    && typeof source.ref === 'string' && /^[0-9a-f-]{36}:[em]:[0-9]{1,16}:[0-9]{1,4}$/i.test(source.ref)) return source.ref;
  if (source && source.type !== 'base64') return;
  const mime = file?.type ?? source?.media_type ?? block.mimeType;
  const data = file?.base64 ?? source?.data ?? block.data;
  if (!isSupportedImageMediaType(mime) || typeof data !== 'string' || data.length < 16
    || data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 || data.length % 4 !== 0
    || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return;
  const prefix = Uint8Array.from(atob(data.slice(0, 16)), char => char.charCodeAt(0));
  if (detectImageMediaType(prefix) !== mime) return;
  return `data:${mime};base64,${data}`;
}

export function acceptsToolImages(tool: string): boolean {
  return /^(?:computer|read|(?:.*[_./:])?(?:view_?image|read_?image|screenshot))$/i.test(tool);
}

export function toolImageSources(output: unknown, allowRemote = false): string[] {
  const steps = record(output)?.results;
  const blocks = Array.isArray(output) ? output : Array.isArray(steps) ? steps.map(step => record(step)?.result) : [output];
  const images: string[] = [];
  for (const block of blocks) {
    const src = imageSource(block, allowRemote);
    if (src) images.push(src);
  }
  return images;
}
