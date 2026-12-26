import { closeSync, mkdirSync, openSync, readSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

type Links = Record<string, Record<string, string>>;
const ID = /^[A-Za-z0-9._:-]{1,128}$/u;
const MAX_BYTES = 262_144;
export class VaultLinksError extends Error {
  constructor() { super('Provider vault links unavailable'); }
}

function validate(value: unknown): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new VaultLinksError();
}

function encode(links: Links): string {
  const data = JSON.stringify({ version: 1, links });
  if (Buffer.byteLength(data) > MAX_BYTES) throw new VaultLinksError();
  return data;
}

/** One consistent view of both sides of this user's account links. */
function snapshot(links: Links, uid: string) {
  if (!ID.test(uid)) throw new VaultLinksError();
  const own = new Map(Object.entries(Object.hasOwn(links, uid) ? links[uid]! : {}));
  const reverse = new Map([...own].map(([vault, account]) => [account, vault]));
  return {
    vaultIdFor: (id: string) => reverse.get(id),
    accountFor: (id: string) => own.get(id),
    withLink(vaultId: string, accountId: string): Links {
      if (!ID.test(vaultId) || !ID.test(accountId)) throw new VaultLinksError();
      const next = new Map(own);
      const old = reverse.get(accountId);
      if (old) next.delete(old);
      next.set(vaultId, accountId);
      return { ...links, [uid]: Object.fromEntries(next) };
    },
  };
}

/** Per LingXi account, map each vault record to just one local provider account. No credentials or labels. */
export class ProviderVaultLinks {
  private memory: Links = {};
  private readonly path?: string;
  constructor(userData?: string) { if (userData) this.path = join(userData, 'provider-vault-links.json'); }

  /** Check capacity before sending a key. Do not replace links changed while the network call was outstanding. */
  forSync(uid: string, accountId: string) {
    if (!ID.test(accountId)) throw new VaultLinksError();
    const view = snapshot(this.read(), uid);
    const linked = view.vaultIdFor(accountId);
    return {
      linked,
      heldByAnother: (id: string) => view.accountFor(id) !== undefined && view.accountFor(id) !== accountId,
      prepare: (id: string) => {
        if (view.accountFor(id) && view.accountFor(id) !== accountId) throw new VaultLinksError();
        encode(view.withLink(id, accountId));
        return () => {
          const current = snapshot(this.read(), uid);
          if (current.vaultIdFor(accountId) === id) return;
          if (current.vaultIdFor(accountId) !== linked || current.accountFor(id) !== view.accountFor(id)) throw new VaultLinksError();
          this.write(current.withLink(id, accountId));
        };
      },
    };
  }

  accountFor(uid: string, vaultId: string): string | undefined { return snapshot(this.read(), uid).accountFor(vaultId); }
  vaultIdFor(uid: string, accountId: string): string | undefined { return snapshot(this.read(), uid).vaultIdFor(accountId); }
  link(uid: string, vaultId: string, accountId: string): void {
    this.write(snapshot(this.read(), uid).withLink(vaultId, accountId));
  }
  prune(uid: string, accountIds: readonly string[]): void {
    const links = this.read();
    if (!Object.hasOwn(links, uid)) return;
    const own = links[uid]!;
    const kept = Object.fromEntries(Object.entries(own).filter(([, account]) => accountIds.includes(account)));
    if (Object.keys(kept).length !== Object.keys(own).length) this.write({ ...links, [uid]: kept });
  }

  private read(): Links {
    if (!this.path) return this.memory;
    let fd: number;
    try { fd = openSync(this.path, 'r'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw new VaultLinksError();
    }
    try {
      const bytes = Buffer.allocUnsafe(MAX_BYTES + 1);
      let used = 0;
      while (used < bytes.length) {
        const read = readSync(fd, bytes, used, bytes.length - used, null);
        if (!read) break;
        used += read;
      }
      if (used > MAX_BYTES) throw new VaultLinksError();
      const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, used)));
      validate(value);
      if (value.version !== 1) throw new VaultLinksError();
      validate(value.links);
      for (const [uid, own] of Object.entries(value.links)) {
        if (!ID.test(uid)) throw new VaultLinksError();
        validate(own);
        const accounts = new Set<string>();
        for (const [vault, account] of Object.entries(own)) {
          if (!ID.test(vault) || typeof account !== 'string' || !ID.test(account) || accounts.has(account)) throw new VaultLinksError();
          accounts.add(account);
        }
      }
      return value.links as Links;
    } catch { throw new VaultLinksError(); }
    finally { closeSync(fd); }
  }
  private write(links: Links): void {
    const data = encode(links);
    if (!this.path) { this.memory = links; return; }
    mkdirSync(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temporary, data, { mode: 0o600 });
    renameSync(temporary, this.path);
  }
}
