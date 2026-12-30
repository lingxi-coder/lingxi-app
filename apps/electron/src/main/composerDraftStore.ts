import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync,
  readSync, renameSync, unlinkSync, writeFileSync, type Stats,
} from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { draftPreview, parseComposerDraft, type ComposerDraftContent } from '../shared/composerDraft.js';
import type { ConversationSpace, OwnedConversation } from '../shared/conversationSpaces.js';
import { parseConversationOwner } from './conversationSpaceStore.js';
import { isSessionId } from './sessionIdentity.js';

export type DraftRecord = {
  owner: OwnedConversation;
  content: ComposerDraftContent;
  unsent: boolean;
  updatedAt: number;
};
export type DraftHeader = Omit<DraftRecord, 'content'> & { preview: string };

// One atomic file per session. A length-prefixed JSON header lets startup read
// only metadata, regardless of how many images are in the JSON body.
const MAX_HEADER_BYTES = 1024 * 1024;
const MAX_BODY_BYTES = 128 * 1024 * 1024;
const EXTENSION = '.draft';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function idFor(value: string): string {
  if (!isSessionId(value)) throw new Error('Invalid draft session.');
  return value.toLowerCase();
}

function checkPrivate(info: Stats, directory = false): void {
  if ((directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1)
    || (process.platform !== 'win32' && (info.mode & 0o077) !== 0)
    || (process.getuid && info.uid !== process.getuid())) throw new Error('Unsafe draft storage.');
}

function readExactly(fd: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  for (let offset = 0; offset < length;) {
    const count = readSync(fd, buffer, offset, length - offset, null);
    if (!count) throw new Error('Incomplete draft.');
    offset += count;
  }
  return buffer;
}

function readPrivate<T>(file: string, read: (fd: number, size: number) => T): T | undefined {
  try {
    const before = lstatSync(file);
    checkPrivate(before);
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      checkPrivate(info);
      if (info.dev !== before.dev || info.ino !== before.ino) return;
      return read(fd, info.size);
    } finally { closeSync(fd); }
  } catch {
    // Missing, damaged or unsafe rows must not prevent recovering the rest.
    return;
  }
}

function replacePrivate(file: string, ...chunks: (Buffer | string)[]): void {
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (existing) checkPrivate(existing);
  const temporary = file + '.' + randomUUID() + '.tmp';
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      for (const chunk of chunks) writeFileSync(fd, chunk);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temporary, file);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* Keep the original error. */ }
    throw error;
  }
}

function removePrivate(file: string): void {
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (!existing) return;
  checkPrivate(existing);
  unlinkSync(file);
}

/** One main-process instance per account and workspace root. Only headers are cached. */
export class ComposerDraftStore {
  private readonly scopeId: string;
  private readonly directory: string;
  private readonly headers = new Map<string, DraftHeader>();
  private readonly selections = new Map<ConversationSpace, string>();

  constructor(private readonly userData: string, scope: string) {
    if (!isAbsolute(userData) || typeof scope !== 'string' || !scope) throw new Error('Missing draft storage scope.');
    this.scopeId = hash(scope);
    this.directory = join(userData, 'composer-drafts-v1-' + this.scopeId);
    if (!this.available(false)) return;
    for (const name of readdirSync(this.directory)) {
      if (!name.endsWith(EXTENSION)) continue;
      const id = name.slice(0, -EXTENSION.length);
      if (!isSessionId(id) || id !== id.toLowerCase()) continue;
      const row = this.read(id, false);
      if (row) this.headers.set(id, row.header);
    }
    for (const mode of ['chat', 'code'] as const) {
      const id = readPrivate(this.marker(mode), (fd, size) => size === 36 ? readExactly(fd, size).toString() : undefined);
      if (isSessionId(id)) this.selections.set(mode, id.toLowerCase());
    }
  }

  private available(create: boolean): boolean {
    let root = lstatSync(this.userData, { throwIfNoEntry: false });
    if (!root) {
      if (!create) return false;
      mkdirSync(this.userData, { recursive: true, mode: 0o700 });
      root = lstatSync(this.userData);
    }
    if (!root.isDirectory()) throw new Error('Unsafe draft root.');
    let info = lstatSync(this.directory, { throwIfNoEntry: false });
    if (!info) {
      if (!create) return false;
      mkdirSync(this.directory, { mode: 0o700 });
      info = lstatSync(this.directory);
    }
    checkPrivate(info, true);
    return true;
  }

  private marker(mode: ConversationSpace): string {
    if (mode !== 'chat' && mode !== 'code') throw new Error('Invalid draft space.');
    return join(this.directory, 'selected-' + mode);
  }

  private read(id: string, withContent: boolean) {
    return readPrivate(join(this.directory, id + EXTENSION), (fd, size) => {
      const length = readExactly(fd, 4).readUInt32BE();
      const bytes = size - 4 - length;
      if (length > MAX_HEADER_BYTES || bytes < 1 || bytes > MAX_BODY_BYTES) return;
      const raw = JSON.parse(readExactly(fd, length).toString());
      const owner = parseConversationOwner(raw.owner);
      if (owner.sessionId !== id || raw.scope !== this.scopeId || raw.bytes !== bytes
        || typeof raw.unsent !== 'boolean' || !Number.isSafeInteger(raw.updatedAt) || raw.updatedAt < 0
        || typeof raw.preview !== 'string' || raw.preview.length > 80
        || typeof raw.checksum !== 'string' || !/^[a-f0-9]{64}$/.test(raw.checksum)) return;
      const header: DraftHeader = { owner, unsent: raw.unsent, updatedAt: raw.updatedAt, preview: raw.preview };
      if (!withContent) return { header };
      const body = readExactly(fd, bytes).toString();
      if (hash(body) !== raw.checksum) return;
      const content = parseComposerDraft(JSON.parse(body));
      if (draftPreview(content) !== header.preview) return;
      return { header, content };
    });
  }

  list(): DraftHeader[] {
    return structuredClone([...this.headers.values()].sort((a, b) => b.updatedAt - a.updatedAt));
  }

  captureRevision(sessionId: string): () => boolean {
    const id = idFor(sessionId);
    const revision = this.headers.get(id);
    return () => !!revision && this.headers.get(id) === revision;
  }

  markSubmitted(sessionId: string): void {
    const id = idFor(sessionId);
    const revision = this.headers.get(id);
    if (!revision?.unsent) return;
    const record = this.get(id);
    if (!record) return;
    const saved = this.save(record.owner, record.content, false);
    // Reclassifying a new conversation as history isn't a composer edit.
    revision.unsent = false;
    revision.updatedAt = saved.updatedAt;
    this.headers.set(id, revision);
  }

  get(sessionId: string): DraftRecord | undefined {
    const id = idFor(sessionId);
    if (!this.available(false)) return;
    const row = this.read(id, true);
    if (!row?.content) {
      this.headers.delete(id);
      return;
    }
    const { owner, unsent, updatedAt } = row.header;
    return { owner, unsent, updatedAt, content: row.content };
  }

  save(owner: OwnedConversation, content: ComposerDraftContent, unsent: boolean): DraftRecord {
    if (typeof unsent !== 'boolean') throw new Error('Invalid draft state.');
    const parsedOwner = parseConversationOwner(owner);
    const parsedContent = parseComposerDraft(content);
    const updatedAt = Date.now();
    const header: DraftHeader = { owner: parsedOwner, unsent, updatedAt, preview: draftPreview(parsedContent) };
    const body = JSON.stringify(parsedContent);
    const bytes = Buffer.byteLength(body);
    const metadata = Buffer.from(JSON.stringify({ ...header, scope: this.scopeId, bytes, checksum: hash(body) }));
    if (metadata.length > MAX_HEADER_BYTES || bytes > MAX_BODY_BYTES) throw new Error('Draft is too large.');
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32BE(metadata.length);
    this.available(true);
    const id = parsedOwner.sessionId;
    replacePrivate(join(this.directory, id + EXTENSION), prefix, metadata, body);
    this.headers.set(id, structuredClone(header));
    if (!unsent && this.selections.get(parsedOwner.mode) === id) this.select(parsedOwner.mode, null);
    return { owner: parsedOwner, content: parsedContent, unsent, updatedAt };
  }

  remove(sessionId: string): void {
    const id = idFor(sessionId);
    if (this.available(false)) removePrivate(join(this.directory, id + EXTENSION));
    this.headers.delete(id);
    for (const [mode, selected] of this.selections) {
      if (selected === id) this.select(mode, null);
    }
  }

  select(mode: ConversationSpace, sessionId: string | null): void {
    const marker = this.marker(mode);
    if (sessionId === null) {
      if (this.available(false)) removePrivate(marker);
      this.selections.delete(mode);
      return;
    }
    const id = idFor(sessionId);
    if (this.selections.get(mode) === id) return;
    this.available(true);
    replacePrivate(marker, id);
    this.selections.set(mode, id);
  }

  selected(mode: ConversationSpace): string | undefined {
    const id = this.selections.get(mode);
    const header = id && this.headers.get(id);
    return header && header.unsent && header.owner.mode === mode ? id : undefined;
  }
}
