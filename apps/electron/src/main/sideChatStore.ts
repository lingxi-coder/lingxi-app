import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { SideCheckpoint } from './sideChatRecovery.js';

type Vault = Pick<
  Electron.SafeStorage,
  'isEncryptionAvailable' | 'getSelectedStorageBackend' | 'encryptString' | 'decryptString'
>;
export interface SideChatStorage {
  root: string;
  vault: Vault;
  account: () => string;
  ready?: () => Promise<unknown>;
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';

/** Only the native host can open this data. One atomic file per child keeps
 * an unreadable or interrupted write from overwriting a sibling's history. */
export class SideChatStore {
  private readonly directory: string;
  private readonly owner: string;
  private readonly order = new Map<string, number>();
  private nextOrder = 0;
  // Persist the replacement relation inside the encrypted record. A crash
  // between publishing the new ID and retiring the old one must not fork it.
  private readonly supersedes = new Map<string, string[]>();
  replaces(id: string, previous: string): void {
    this.supersedes.set(id, [previous, ...(this.supersedes.get(previous) ?? [])]);
  }
  constructor(
    private readonly storage: SideChatStorage,
    private readonly account: string,
    private readonly sessionId: string,
    project: string,
    mode: string,
    private readonly warn: (phase: 'save' | 'remove' | 'read' | 'decrypt' | 'validate') => void,
  ) {
    this.owner = digest(JSON.stringify([account, sessionId, project, mode]));
    this.directory = join(storage.root, this.owner);
  }

  private secureVault(): Vault {
    const { vault, account } = this.storage;
    if (
      account() !== this.account ||
      !vault.isEncryptionAvailable() ||
      (process.platform === 'linux' && vault.getSelectedStorageBackend() === 'basic_text')
    ) {
      throw new Error('Side Chat secure storage unavailable');
    }
    return vault;
  }

  private path(id: string): string {
    return join(this.directory, digest(id) + '.enc');
  }

  private sealed = new Map<string, Buffer>();

  // Seal the checkpoint while its owner is current. If the account changes
  // before the debounced disk write, only this owner's ciphertext may be flushed.
  stage(id: string, checkpoint: SideCheckpoint): void {
    try { this.sealed.set(id, this.encrypt(id, checkpoint)); }
    catch { this.sealed.delete(id); }
  }

  private encrypt(id: string, checkpoint: SideCheckpoint): Buffer {
    if (!this.order.has(id)) this.order.set(id, ++this.nextOrder);
    return this.secureVault().encryptString(
      JSON.stringify({ version: 1, owner: this.owner, id, order: this.order.get(id), supersedes: this.supersedes.get(id), ...checkpoint }),
    );
  }

  save(id: string, checkpoint: SideCheckpoint): boolean {
    const target = this.path(id);
    const temporary = target + '.' + randomUUID() + '.tmp';
    try {
      const bytes = this.storage.account() === this.account ? this.encrypt(id, checkpoint) : this.sealed.get(id);
      if (!bytes) throw new Error('No sealed checkpoint for this owner');
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 });
      renameSync(temporary, target);
      this.sealed.delete(id);
      return true;
    } catch {
      try {
        rmSync(temporary, { force: true });
      } catch {
        /* encrypted temporary file only */
      }
      this.warn('save');
      return false;
    }
  }

  remove(id: string): boolean {
    this.sealed.delete(id);
    if (this.storage.account() !== this.account) {
      this.warn('remove');
      return false;
    }
    const path = this.path(id);
    const retired = path + '.ended';
    try {
      // Never load a retired checkpoint even if cleanup is interrupted.
      renameSync(path, retired);
      this.order.delete(id);
      this.supersedes.delete(id);
      rmSync(retired, { force: true });
      return true;
    } catch (error) {
      if (missing(error)) return true;
      this.warn('remove');
      return false;
    }
  }

  async load(): Promise<Map<string, SideCheckpoint>> {
    const result = new Map<string, SideCheckpoint>();
    let names: string[];
    try {
      names = await readdir(this.directory);
    } catch (error) {
      if (!missing(error)) this.warn('read');
      return result;
    }
    for (const name of names) {
      if (!/^[a-f0-9]{64}\.enc$/.test(name)) continue;
      let phase: 'read' | 'decrypt' | 'validate' = 'read';
      try {
        const file = join(this.directory, name);
        // One file at a time bounds outstanding ciphertext and yields between decryptions.
        const bytes = await readFile(file);
        phase = 'decrypt';
        const plaintext = this.secureVault().decryptString(bytes);
        phase = 'validate';
        const row = JSON.parse(plaintext);
        if (
          row.version !== 1 ||
          row.owner !== this.owner ||
          typeof row.id !== 'string' ||
          file !== this.path(row.id) ||
          typeof row.context !== 'string' ||
          !Array.isArray(row.events) ||
          !row.events.every((e: unknown) => typeof e === 'string')
        )
          throw new Error();
        const data = JSON.parse(row.context);
        if (
          data.version !== 1 ||
          data.host_session_id !== 'sess:' + this.sessionId ||
          data.side_id !== row.id ||
          !data.context
        )
          throw new Error();
        // A previous Full access confirmation must never grant a new process unrestricted access.
        if (data.context.permission_mode === 'bypassPermissions') {
          data.context.permission_mode = 'default';
          row.context = JSON.stringify(data);
        }
        const order = Number.isSafeInteger(row.order) ? row.order : this.nextOrder + 1;
        if (Array.isArray(row.supersedes) && row.supersedes.every((v: unknown) => typeof v === 'string' && v !== row.id))
          this.supersedes.set(row.id, row.supersedes);
        this.order.set(row.id, order);
        this.nextOrder = Math.max(this.nextOrder, order);
        result.set(row.id, { context: row.context, events: row.events });
      } catch {
        this.warn(phase);
      }
    }
    const storedFiles = new Set(names);
    for (const id of result.keys()) {
      const pending: string[] = [];
      for (const previous of this.supersedes.get(id) ?? []) {
        result.delete(previous);
        if (storedFiles.has(digest(previous) + '.enc') && !this.remove(previous)) pending.push(previous);
      }
      if (pending.length) this.supersedes.set(id, pending);
      else this.supersedes.delete(id);
    }
    return new Map([...result].sort(([a], [b]) => this.order.get(a)! - this.order.get(b)!));
  }
}
