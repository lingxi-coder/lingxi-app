/**
 * How a Bot's engine learns of the Bot router: one entry among the MCP servers
 * of the global configuration file of the Bot's home. The entry holds no secret.
 * It names two environment variables, and the engine fills them in from the
 * environment of each session, where the host puts the router's address and the
 * token for that session. Every other key of the file stays as it is. Free of
 * Electron.
 */

import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { ROUTER_SERVER_NAME, ROUTER_TOKEN_ENV, ROUTER_URL_ENV } from './routerTools.js';

/** The entry as the engine reads it. */
export function routerServerEntry(): Record<string, unknown> {
  return {
    type: 'http',
    url: `\${${ROUTER_URL_ENV}}`,
    headers: { Authorization: `Bearer \${${ROUTER_TOKEN_ENV}}` },
  };
}

function plainObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/**
 * Make the router's entry the one named {@link ROUTER_SERVER_NAME} among the
 * file's `mcpServers`, writing the file (all at once, or not at all) only if it
 * is not so already. A file that is a link, or does not hold a JSON object, is
 * left alone and refused: what a Bot's configuration points at is not something
 * to follow or to guess.
 */
export function ensureRouterEntry(configPath: string): Promise<void> {
  const active = pending.get(configPath);
  if (active) return active;
  const update = updateRouter(configPath).finally(() => pending.delete(configPath));
  pending.set(configPath, update);
  return update;
}

const pending = new Map<string, Promise<void>>();
const verified = new Map<string, string>();
async function version(path: string): Promise<string | undefined> {
  const stat = await fs.lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (stat?.isSymbolicLink()) throw new Error(`${path} is a symbolic link`);
  return stat && [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join('/');
}

// Share the Rust writer's owner contract. Only an absent process is proof
// of abandonment. Permission failures and unknown owners remain locked.
async function recoverAbandonedLock(lock: string): Promise<void> {
  const readOwner = async (path: string) => {
    const raw = await fs.readFile(join(path, 'owner.json'), 'utf8');
    return plainObject(JSON.parse(raw));
  };
  const owner = await readOwner(lock).catch(() => undefined);
  const pid = owner?.pid;
  const token = owner?.token;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 1 ||
      typeof token !== 'string' || !token) return;
  try { process.kill(pid, 0); return; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return; }
  if ((await readOwner(lock).catch(() => undefined))?.token !== token) return;
  const quarantine = lock + '.abandoned-' + randomUUID();
  try { await fs.rename(lock, quarantine); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const moved = await readOwner(quarantine).catch(() => undefined);
  if (moved?.token !== token || moved.pid !== pid) {
    await fs.rename(quarantine, lock);
    return;
  }
  await fs.unlink(join(quarantine, 'owner.json'));
  await fs.rmdir(quarantine);
}

async function updateRouter(configPath: string): Promise<void> {
  const current = await version(configPath);
  if (current && verified.get(configPath) === current) return;
  const directory = dirname(configPath);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  // Match migrations::global_config. Publish a populated lock directory
  // atomically, so another writer never sees a partially written owner.
  const lock = join(directory, `.${basename(configPath)}.lock`);
  const token = randomUUID();
  const staging = `${lock}.${token}`;
  await fs.mkdir(staging, { mode: 0o700 });
  try {
    await fs.writeFile(join(staging, 'owner.json'), JSON.stringify({ pid: process.pid, token, procStart: null }), { mode: 0o600, flag: 'wx' });
    const deadline = performance.now() + 5000;
    for (;;) {
      try { await fs.rename(staging, lock); break; }
      catch (error) {
        if (!['ENOTEMPTY', 'EEXIST', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '') || performance.now() >= deadline) throw error;
        await recoverAbandonedLock(lock);
        await delay(25);
      }
    }
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true });
    throw error;
  }
  try {
    await writeRouterEntry(configPath);
    const stamp = await version(configPath);
    if (stamp) {
      if (verified.size >= 256) verified.clear();
      verified.set(configPath, stamp);
    }
  }
  finally {
    // Move our directory away before unlinking its owner record.
    await fs.rename(lock, staging);
    await fs.rm(staging, { recursive: true, force: true });
  }
}

async function writeRouterEntry(configPath: string): Promise<void> {
  let text: string | undefined;
  try {
    if ((await fs.lstat(configPath)).isSymbolicLink()) throw new Error(`${configPath} is a symbolic link`);
    text = await fs.readFile(configPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  let config: Record<string, unknown> = {};
  if (text !== undefined && text.trim() !== '') {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { throw new Error(`${configPath} is not valid JSON`); }
    const object = plainObject(parsed);
    if (object === undefined) throw new Error(`${configPath} is not a JSON object`);
    config = object;
  }
  const servers = config['mcpServers'] === undefined ? {} : plainObject(config['mcpServers']);
  if (servers === undefined) throw new Error(`${configPath}: mcpServers must be an object`);
  const entry = routerServerEntry();
  if (JSON.stringify(servers[ROUTER_SERVER_NAME]) === JSON.stringify(entry)) return;
  const temporary = `${configPath}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, `${JSON.stringify({ ...config, mcpServers: { ...servers, [ROUTER_SERVER_NAME]: entry } }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await fs.rename(temporary, configPath);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}
