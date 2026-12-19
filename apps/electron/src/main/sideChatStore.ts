import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';

/** Only the native host can open this data. One atomic file per child keeps
 * an unreadable or interrupted write from overwriting a sibling's history. */
export class SideChatStore {
  private readonly directory: string;
  private readonly owner: string;
  constructor(
    private readonly storage: SideChatStorage,
    private readonly account: string,
    private readonly sessionId: string,
    project: string,
    mode: string,
    private readonly warn: () => void,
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

  save(id: string, checkpoint: SideCheckpoint): void {
    const target = this.path(id);
    const temporary = target + '.' + randomUUID() + '.tmp';
    try {
      const bytes = this.secureVault().encryptString(
        JSON.stringify({ version: 1, owner: this.owner, id, ...checkpoint }),
      );
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 });
      renameSync(temporary, target);
    } catch {
      try {
        rmSync(temporary, { force: true });
      } catch {
        /* encrypted temporary file only */
      }
      this.warn();
    }
  }

  remove(id: string): void {
    try {
      rmSync(this.path(id), { force: true });
    } catch {
      this.warn();
    }
  }

  load(): Map<string, SideCheckpoint> {
    const result = new Map<string, SideCheckpoint>();
    let names: string[];
    try {
      names = readdirSync(this.directory);
    } catch (error) {
      if (!missing(error)) this.warn();
      return result;
    }
    for (const name of names) {
      if (!/^[a-f0-9]{64}\.enc$/.test(name)) continue;
      try {
        const file = join(this.directory, name);
        const row = JSON.parse(this.secureVault().decryptString(readFileSync(file)));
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
        result.set(row.id, { context: row.context, events: row.events });
      } catch {
        this.warn();
      }
    }
    return result;
  }
}
