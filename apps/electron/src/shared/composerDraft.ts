import { isBase64 } from './base64';
import { contextMentionHref, parseContextMentionHref } from './contextMention';
import {
  detectImageMediaType,
  isSupportedImageMediaType,
  MAX_IMAGE_ATTACHMENTS,
  MAX_IMAGE_BYTES,
  type SupportedImageMediaType,
} from './imageInput';

type DraftPart = { kind: 'text'; text: string } | { kind: 'file'; path: string } | { kind: 'context'; href: string };
type DraftImage = { name: string; media_type: SupportedImageMediaType; base64: string };

/** Only editor content crosses IPC. DOM markup, object URLs and attachment IDs are process-local. */
export type ComposerDraftContent = { parts: DraftPart[]; images: DraftImage[] };

const MAX_CONTENT_LENGTH = 256 * 1024;
const MAX_PARTS = 4096;
const MAX_BASE64_LENGTH = Math.ceil(MAX_IMAGE_BYTES / 3) * 4;

function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !keys.includes(key))) throw new Error('Invalid composer draft fields');
  return value as Record<string, unknown>;
}

function validLabel(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit && Boolean(value.trim()) && !/[\u0000-\u001f\u007f]/.test(value);
}

// Workspace results are relative. Files dragged in from the desktop and installed skills can be absolute.
function validPath(value: unknown): value is string {
  return validLabel(value, 4096)
    && !value.split(/[\\/]/).includes('..')
    && (!/^[a-z][a-z\d+.-]*:/i.test(value) || /^[a-z]:[\\/]/i.test(value));
}

function parsePart(value: unknown): DraftPart {
  const kind = value && typeof value === 'object' && 'kind' in value ? value.kind : null;
  if (kind === 'text') {
    const { text } = object(value, ['kind', 'text']);
    if (typeof text === 'string' && text.length <= MAX_CONTENT_LENGTH && !text.includes('\0')) return { kind, text };
  } else if (kind === 'file') {
    const { path } = object(value, ['kind', 'path']);
    if (validPath(path)) return { kind, path };
  } else if (kind === 'context') {
    const { href } = object(value, ['kind', 'href']);
    if (typeof href === 'string' && href.length <= 48 * 1024) {
      const mention = parseContextMentionHref(href);
      if (mention && mention.name.trim() && validPath(mention.target) && contextMentionHref(mention) === href) {
        return { kind, href };
      }
    }
  }
  throw new Error('Invalid composer draft part');
}

function parseImage(value: unknown): DraftImage {
  const { name, media_type, base64 } = object(value, ['name', 'media_type', 'base64']);
  if (!validLabel(name, 512) || !isSupportedImageMediaType(media_type)
    || typeof base64 !== 'string' || !base64.length || base64.length > MAX_BASE64_LENGTH || !isBase64(base64)) {
    throw new Error('Invalid composer draft image');
  }
  // Check the exact byte count, canonical padding bits and signature without decoding the full image.
  const tail = base64.slice(-4);
  const lastBytes = atob(tail);
  const bytes = (base64.length / 4 - 1) * 3 + lastBytes.length;
  const header = Uint8Array.from(atob(base64.slice(0, 16)), char => char.charCodeAt(0));
  if (bytes > MAX_IMAGE_BYTES || btoa(lastBytes) !== tail || detectImageMediaType(header) !== media_type) {
    throw new Error('Invalid composer draft image format');
  }
  return { name, media_type, base64 };
}

export function parseComposerDraft(value: unknown): ComposerDraftContent {
  const { parts, images } = object(value, ['parts', 'images']);
  if (!Array.isArray(parts) || parts.length > MAX_PARTS || !Array.isArray(images) || images.length > MAX_IMAGE_ATTACHMENTS) {
    throw new Error('Invalid composer draft size');
  }
  let length = 0;
  const parsed = Array.from(parts, raw => {
    const part = parsePart(raw);
    length += (part.kind === 'text' ? part.text : part.kind === 'file' ? part.path : part.href).length;
    if (length > MAX_CONTENT_LENGTH) throw new Error('Composer draft is too long');
    return part;
  });
  if (!images.length && !parsed.some(part => part.kind !== 'text' || part.text.trim())) {
    throw new Error('Empty composer draft');
  }
  return { parts: parsed, images: Array.from(images, parseImage) };
}

export function draftPreview(content: ComposerDraftContent): string {
  const text = content.parts.map(part => {
    if (part.kind === 'text') return part.text;
    if (part.kind === 'file') return '@' + part.path.replace(/[\\/]$/, '').split(/[\\/]/).pop();
    return '@' + parseContextMentionHref(part.href)?.name;
  }).join('').trim() || content.images.map(image => image.name).join(' ');
  return text.replace(/\s+/g, ' ').slice(0, 80).replace(/[\ud800-\udbff]$/, '');
}
