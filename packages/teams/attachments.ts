import { executionCommand, type ExecutionScope } from './execution.js';
import type { MessageApi } from './messages.js';

/**
 * Files in a Team message. A file is uploaded for one conversation in parts, the service checks the whole of it, and a message then
 * carries it. Its bytes are read back through the service every time, so they are only ever shown to someone who reads that conversation now.
 */
export const ATTACHMENT_PART_BYTES = 700 * 1024, ATTACHMENT_FILE_BYTES = 10 * 1024 * 1024, ATTACHMENT_MESSAGE_FILES = 5, ATTACHMENT_MESSAGE_BYTES = 20 * 1024 * 1024;
export const ATTACHMENT_PREVIEW_BYTES = 256 * 1024;
export const ATTACHMENT_WRITE_PARTS = 3, ATTACHMENT_READ_PARTS = 5;
export const MEDIA_ATTACHMENT_TYPES = ['audio/wav', 'video/mp4'] as const;
export const ATTACHMENT_TYPES = ['image/png', 'image/jpeg', 'application/pdf', 'text/plain', ...MEDIA_ATTACHMENT_TYPES] as const;
export const isMediaAttachment = ({ mime }: { mime: string }): boolean => (MEDIA_ATTACHMENT_TYPES as readonly string[]).includes(mime);
export const supportsMediaAttachments = (kind: string): boolean => kind === 'channel' || kind === 'dm' || kind === 'bot_dm';
export const VIDEO_ATTACHMENT_ACCEPT = 'video/mp4,.mp4';
export const MEDIA_ATTACHMENT_ACCEPT = `${VIDEO_ATTACHMENT_ACCEPT},audio/wav,.wav`;
export type AttachmentType = typeof ATTACHMENT_TYPES[number];
/** What a file picker is asked for. */
export const PHOTO_ATTACHMENT_ACCEPT = 'image/png,image/jpeg,.png,.jpg,.jpeg';
export const ATTACHMENT_ACCEPT = `${PHOTO_ATTACHMENT_ACCEPT},application/pdf,text/plain,.pdf,.txt,.md,.csv,.log`;
/** A file as a message carries it. `revoked`: its sender took it back and its bytes are inaccessible. */
export interface MessageAttachment { attachmentId: string; name: string; mime: AttachmentType; byteLength: number; sha256: string; revoked?: boolean }
export interface UploadView { uploadId: string; state: 'uploading' | 'verified' | 'attached' | 'failed' | 'cancelled' | 'revoked'; parts: number; partBytes: number; received?: number[]; expiresAt?: number; code?: string }
/** A file in an unsent message. `sent` is how many of its bytes the service has. */
export interface DraftFile { uploadId: string; name: string; mime: AttachmentType; byteLength: number; state: 'uploading' | 'ready' | 'failed'; sent: number; error?: string; retryable?: boolean; voicePreview?: Blob }
export type FileRefusal = 'ATTACHMENT_TYPE' | 'ATTACHMENT_EMPTY' | 'ATTACHMENT_TOO_LARGE' | 'ATTACHMENT_COUNT' | 'ATTACHMENT_TOTAL';

const TEXT_NAMES = /\.(txt|md|markdown|csv|log)$/iu;
/** The type a file is sent as, from what the system says about it and from its name; `undefined` for a kind of file Teams does not take. */
export function attachmentType(name: string, type: string): AttachmentType | undefined {
  const given = type.toLowerCase().split(';')[0]!.trim();
  if (given === 'image/png' || given === 'image/jpeg' || given === 'application/pdf') return given;
  if (given === 'video/mp4' || given === 'audio/wav') return given;
  if (given === 'audio/x-wav' || given === 'audio/wave' || given === 'audio/vnd.wave') return 'audio/wav';
  if (given === 'image/jpg') return 'image/jpeg';
  if (given === 'text/plain' || given === 'text/markdown' || given === 'text/csv') return 'text/plain';
  if (given && given !== 'application/octet-stream') return undefined;
  if (/\.mp4$/iu.test(name)) return 'video/mp4';
  if (/\.wav$/iu.test(name)) return 'audio/wav';
  if (/\.png$/iu.test(name)) return 'image/png';
  if (/\.jpe?g$/iu.test(name)) return 'image/jpeg';
  if (/\.pdf$/iu.test(name)) return 'application/pdf';
  return TEXT_NAMES.test(name) ? 'text/plain' : undefined;
}
/** A file's own name as the service takes it: no path, no control characters, at most 120 characters with its ending kept. */
export function attachmentName(name: string): string {
  const base = (name.split(/[/\\]/u).pop() ?? '').replace(/[\u0000-\u001f\u007f]/gu, '').trim();
  if (!base || base === '.' || base === '..') return 'file';
  if (base.length <= 120) return base;
  // The limit is in UTF-16 units, as the service counts; a character is never cut in half.
  const dot = base.lastIndexOf('.'), ending = dot > 0 && base.length - dot <= 10 ? base.slice(dot) : '';
  let stem = '';
  for (const point of base.slice(0, base.length - ending.length)) { if (stem.length + point.length > 120 - ending.length) break; stem += point; }
  return `${stem.trimEnd()}${ending}`;
}
export const isImage = (file: Pick<MessageAttachment, 'mime'>): boolean => file.mime === 'image/png' || file.mime === 'image/jpeg';
/** 1.4 MB, 320 KB, 12 B. */
export function fileSize(bytes: number, locale = 'en-US'): string {
  const [value, unit] = bytes >= 1024 * 1024 ? [bytes / (1024 * 1024), 'MB'] : bytes >= 1024 ? [bytes / 1024, 'KB'] : [bytes, 'B'];
  return `${value.toLocaleString(locale, { maximumFractionDigits: unit === 'MB' ? 1 : 0 })} ${unit}`;
}

/**
 * Which of the chosen files go into a draft that already holds `draft`, in the order they were chosen, and why each of the others
 * does not: not a kind Teams takes, empty, over 10 MiB, a sixth file, or more than 20 MiB together.
 */
export function admitFiles<F extends { name: string; type: string; size: number }>(draft: readonly Pick<DraftFile, 'byteLength'>[], files: readonly F[], allowMedia = true): {
  accepted: { file: F; name: string; mime: AttachmentType }[]; refused: { name: string; code: FileRefusal; byteLength?: number }[];
} {
  const accepted: { file: F; name: string; mime: AttachmentType }[] = [], refused: { name: string; code: FileRefusal; byteLength?: number }[] = [];
  let count = draft.length, total = draft.reduce((sum, file) => sum + file.byteLength, 0);
  for (const file of files) {
    const mime = attachmentType(file.name, file.type), name = attachmentName(file.name);
    const code: FileRefusal | undefined = !mime || (!allowMedia && isMediaAttachment({ mime })) ? 'ATTACHMENT_TYPE' : file.size === 0 ? 'ATTACHMENT_EMPTY' : file.size > ATTACHMENT_FILE_BYTES ? 'ATTACHMENT_TOO_LARGE'
      : count >= ATTACHMENT_MESSAGE_FILES ? 'ATTACHMENT_COUNT' : total + file.size > ATTACHMENT_MESSAGE_BYTES ? 'ATTACHMENT_TOTAL' : undefined;
    if (code) {
      const byteLength = code === 'ATTACHMENT_TOTAL' ? total + file.size : code === 'ATTACHMENT_TOO_LARGE' ? file.size : undefined;
      refused.push({ name, code, ...(byteLength !== undefined ? { byteLength } : {}) });
      continue;
    }
    accepted.push({ file, name, mime: mime! }); count += 1; total += file.size;
  }
  return { accepted, refused };
}

/** The PCM format shared by the recorder and the upload validator. */
export function isTeamVoiceWav(bytes: Uint8Array): boolean {
  if (bytes.length < 46) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (at: number) => view.getUint16(at, true), u32 = (at: number) => view.getUint32(at, true);
  if (view.getUint32(0) !== 0x52494646 || view.getUint32(8) !== 0x57415645 || u32(4) !== bytes.length - 8) return false;
  let format = false, samples = false;
  for (let at = 12; at < bytes.length;) {
    if (at + 8 > bytes.length) return false;
    const kind = view.getUint32(at), size = u32(at + 4), start = at + 8;
    at = start + size + size % 2;
    if (at > bytes.length) return false;
    if (kind === 0x666d7420) {
      if (format || size < 16 || u16(start) !== 1 || u16(start + 2) !== 1 || u32(start + 4) !== 16_000 ||
        u32(start + 8) !== 32_000 || u16(start + 12) !== 2 || u16(start + 14) !== 16) return false;
      format = true;
    }
    if (kind === 0x64617461) {
      if (samples || !format || !size || size % 2 || size > 60 * 32_000) return false;
      samples = true;
    }
  }
  return format && samples;
}

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map(value => value.toString(16).padStart(2, '0')).join('');
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const view = bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : Uint8Array.from(bytes);
  return hex(await crypto.subtle.digest('SHA-256', view));
}
// These typed-array codecs are available in newer engines. Keep the existing
// string codec for Web engines that have not shipped them yet.
const typedBase64 = Uint8Array.prototype as {
  toBase64?: () => string;
  setFromBase64?: (data: string) => { read: number; written: number };
};
function base64(bytes: Uint8Array): string {
  if (typedBase64.toBase64) return typedBase64.toBase64.call(bytes);
  let text = '';
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
}
/** Answers that will not change by asking again. Anything else (no connection, a busy service) is tried again. */
const FINAL = /^(UPLOAD_|ATTACHMENT_|CONVERSATION_REQUIRED$|MEMBERSHIP_REQUIRED$|STALE_(?:CHANNEL_)?MEMBERSHIP$|INVALID_|SIGN_IN_REQUIRED$|REQUEST_TOO_LARGE$|COMMAND_ID_CONFLICT$)/u;
export const isFinalUploadError = (error: unknown): boolean => error instanceof Error && FINAL.test(error.message);
async function insist<T>(signal: AbortSignal | undefined, wait: (ms: number) => Promise<void>, step: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    signal?.throwIfAborted();
    try { return await step(); }
    catch (error) { if (attempt >= 3 || isFinalUploadError(error) || signal?.aborted) throw error; await wait(500 * 2 ** attempt); }
  }
}
type Api = Pick<MessageApi, 'messages'>;
export interface UploadOptions { voiceMessage?: true; channelGeneration?: number; signal?: AbortSignal; onCreated?(): void; onProgress?(sent: number): void; /** Test seam: the pause before a step is tried again. */ wait?(ms: number): Promise<void> }

type UploadFile = { name: string; mime: AttachmentType } & ({ bytes: Uint8Array } | { blob: Blob });

// Keep the whole-file read in a short-lived frame. A delayed createUpload
// response must not retain the bytes used to validate and hash a File.
async function prepareUpload(file: UploadFile, signal?: AbortSignal): Promise<string> {
  const bytes = 'bytes' in file ? file.bytes : new Uint8Array(await file.blob.arrayBuffer());
  signal?.throwIfAborted();
  if (file.mime === 'audio/wav' && !isTeamVoiceWav(bytes)) throw new Error('ATTACHMENT_VOICE_FORMAT');
  return sha256Hex(bytes);
}

/**
 * Upload one file for one conversation and have it checked. Each step has its own stable command id, so a step repeated after a lost
 * answer is the same step, and the whole upload can be started again with the same `uploadId`. Throws the service's code when the file
 * is refused (`UPLOAD_TYPE_MISMATCH`, `UPLOAD_DIGEST_MISMATCH`, `UPLOAD_QUOTA_EXCEEDED`, …).
 */
export async function uploadAttachment(api: Api, scope: ExecutionScope, conversationId: string, uploadId: string,
  file: UploadFile, options: UploadOptions = {}): Promise<void> {
  const { signal, onCreated, onProgress } = options, wait = options.wait ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  signal?.throwIfAborted();
  if (options.voiceMessage && file.mime !== 'audio/wav') throw new Error('ATTACHMENT_VOICE_FORMAT');
  const size = 'bytes' in file ? file.bytes.length : file.blob.size;
  if (size > ATTACHMENT_FILE_BYTES) throw new Error('ATTACHMENT_TOO_LARGE');
  const sha256 = await prepareUpload(file, signal);
  // A cancellation waits for the creation acknowledgement before releasing the draft on the server.
  const created = await insist(signal, wait, () => api.messages<UploadView>(executionCommand(scope, 'createUpload',
    { conversationId, uploadId, name: file.name, mime: file.mime, byteLength: size, sha256,
      ...(options.voiceMessage === true ? { voiceMessage: true as const } : {}),
      ...(options.channelGeneration === undefined ? {} : { channelGeneration: options.channelGeneration }) }, `${uploadId}_c`)));
  onCreated?.();
  signal?.throwIfAborted();
  if (created.state === 'verified') { onProgress?.(size); return; }
  if (created.state !== 'uploading') throw new Error(created.code ?? 'UPLOAD_FAILED');
  if (created.partBytes !== ATTACHMENT_PART_BYTES || created.parts !== Math.ceil(size / ATTACHMENT_PART_BYTES)) {
    throw new Error('UPLOAD_PART_INVALID');
  }
  const received = new Set(created.received ?? []);
  const partLength = (index: number) => Math.min(created.partBytes, size - index * created.partBytes);
  let sent = 0;
  for (const index of received) if (Number.isInteger(index) && index >= 0 && index < created.parts) sent += partLength(index);
  if (sent) onProgress?.(sent);
  for (let index = 0; index < created.parts; index += ATTACHMENT_WRITE_PARTS) {
    const end = Math.min(index + ATTACHMENT_WRITE_PARTS, created.parts);
    const indexes = Array.from({ length: end - index }, (_, offset) => index + offset);
    const pending = indexes.filter(part => !received.has(part));
    if (!pending.length) continue;
    signal?.throwIfAborted();
    const startByte = index * created.partBytes, endByte = Math.min(size, end * created.partBytes);
    const batch = 'bytes' in file ? file.bytes.subarray(startByte, endByte)
      : new Uint8Array(await file.blob.slice(startByte, endByte).arrayBuffer());
    signal?.throwIfAborted();
    if (batch.byteLength !== endByte - startByte) throw new Error('UPLOAD_PART_INVALID');
    const data = indexes.map((_, offset) => base64(batch.subarray(offset * created.partBytes, (offset + 1) * created.partBytes)));
    await insist(signal, wait, () => api.messages(executionCommand(scope, 'putUploadParts', { uploadId, index, data }, `${uploadId}_p${index}`), signal));
    signal?.throwIfAborted();
    sent += pending.reduce((size, part) => size + partLength(part), 0);
    onProgress?.(sent);
  }
  const checked = await insist(signal, wait, () => api.messages<UploadView>(executionCommand(scope, 'finalizeUpload', { uploadId }, `${uploadId}_f`), signal));
  signal?.throwIfAborted();
  if (checked.state !== 'verified') throw new Error(checked.code ?? 'UPLOAD_FAILED');
}

interface TextPreview {
  attachmentId: string; sha256: string; byteLength: number;
  preview: { sha256: string; data: string } | null;
}

/** Read a verified UTF-8 prefix. A legacy file has no prefix digest and needs whole-file verification. */
export async function previewAttachment(api: Api, scope: ExecutionScope, file: MessageAttachment, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  signal?.throwIfAborted();
  if (file.revoked) throw new Error('ATTACHMENT_REVOKED');
  if (file.mime !== 'text/plain') throw new Error('ATTACHMENT_TYPE');
  if (file.byteLength <= ATTACHMENT_PREVIEW_BYTES) return downloadAttachment(api, scope, file, signal);
  if (!Number.isSafeInteger(file.byteLength) || file.byteLength > ATTACHMENT_FILE_BYTES) throw new Error('ATTACHMENT_DAMAGED');
  const legacy = async () => {
    const bytes = await downloadAttachment(api, scope, file, signal);
    let end = ATTACHMENT_PREVIEW_BYTES;
    while (end && (bytes[end]! & 0xc0) === 0x80) end--;
    return bytes.subarray(0, end);
  };
  let result: TextPreview;
  try {
    result = await api.messages<TextPreview>(
      executionCommand(scope, 'readAttachmentParts', { attachmentId: file.attachmentId, index: 0, previewOnly: true }), signal);
  } catch (error) {
    if (error instanceof Error && error.message === 'INVALID_INPUT') return legacy(); // Pre-preview server.
    throw error;
  }
  signal?.throwIfAborted();
  if (result?.attachmentId !== file.attachmentId || result.sha256 !== file.sha256 || result.byteLength !== file.byteLength)
    throw new Error('ATTACHMENT_DAMAGED');
  if (result.preview === null) return legacy();
  const data = result.preview?.data;
  if (typeof data !== 'string' || data.length > 4 * Math.ceil(ATTACHMENT_PREVIEW_BYTES / 3)) throw new Error('ATTACHMENT_DAMAGED');
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    const raw = atob(data);
    if (raw.length < ATTACHMENT_PREVIEW_BYTES - 3 || raw.length > ATTACHMENT_PREVIEW_BYTES) throw new Error();
    bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    if (await sha256Hex(bytes) !== result.preview.sha256) throw new Error();
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch { throw new Error('ATTACHMENT_DAMAGED'); }
  signal?.throwIfAborted();
  return bytes;
}

/** A file of a message, whole and checked against what the message says it is. Asked of the service every time; nothing is kept. */
export async function downloadAttachment(api: Api, scope: ExecutionScope, file: MessageAttachment, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(file.byteLength) || file.byteLength <= 0 || file.byteLength > ATTACHMENT_FILE_BYTES) throw new Error('ATTACHMENT_DAMAGED');
  const bytes = new Uint8Array(file.byteLength), parts = Math.ceil(bytes.length / ATTACHMENT_PART_BYTES);
  let at = 0;
  for (let index = 0; index < parts; index += ATTACHMENT_READ_PARTS) {
    signal?.throwIfAborted();
    const page = await api.messages<{ attachmentId: string; index: number; parts: number; data: string[] }>(
      executionCommand(scope, 'readAttachmentParts', { attachmentId: file.attachmentId, index }), signal);
    signal?.throwIfAborted();
    if (page?.attachmentId !== file.attachmentId || page.index !== index || page.parts !== parts ||
        !Array.isArray(page.data) || page.data.length !== Math.min(ATTACHMENT_READ_PARTS, parts - index)) throw new Error('ATTACHMENT_DAMAGED');
    for (const data of page.data) {
      const expected = Math.min(ATTACHMENT_PART_BYTES, bytes.length - at);
      if (typeof data !== 'string' || data.length !== 4 * Math.ceil(expected / 3)) throw new Error('ATTACHMENT_DAMAGED');
      try {
        if (typedBase64.setFromBase64) {
          const { read, written } = typedBase64.setFromBase64.call(bytes.subarray(at, at + expected), data);
          if (read !== data.length || written !== expected) throw new Error('incomplete decode');
        } else {
          const raw = atob(data);
          if (raw.length !== expected) throw new Error('incomplete decode');
          for (let offset = 0; offset < raw.length; offset++) bytes[at + offset] = raw.charCodeAt(offset);
        }
      } catch {
        throw new Error('ATTACHMENT_DAMAGED');
      }
      at += expected;
    }
  }
  if (at !== bytes.length || await sha256Hex(bytes) !== file.sha256) throw new Error('ATTACHMENT_DAMAGED');
  signal?.throwIfAborted();
  return bytes;
}
