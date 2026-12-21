import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import { assignSkillNames } from '../../shared/botSkillNames.js';
import type { BotSkillUi } from '../../shared/bots.js';

export const DESKTOP_KEY = /^desktop:[0-9a-f]{64}$/;
export const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export type ImportRequest = 'reserved' | 'personal' | { keys: string[]; directory: string };
export type DesktopImportReader = (request?: ImportRequest) => Promise<string>;
type Source = { skill: BotSkillUi; path?: string };

export interface ImportInventory {
  sources: Map<string, Source>;
  choices: BotSkillUi[];
  reserved: Set<string>;
  pluginsUnavailable: boolean;
}

/** Read only Runtime-selected sources. Absolute paths never enter the renderer. */
export async function desktopInventory(home: string, read: DesktopImportReader, scope?: ImportRequest): Promise<ImportInventory> {
  const sources = new Map<string, Source>();
  let data;
  try { data = JSON.parse(await read(scope)); }
  catch (error) {
    // An opaque desktop key may be a legacy command or a non-ASCII
    // personal name. A fallback still has to resolve every requested key.
    if (typeof scope === 'string') throw error;
    data = JSON.parse(await read('personal'));
    data.pluginsUnavailable = true;
  }
  if (!Array.isArray(data?.imports) || !Array.isArray(data?.reserved)) throw new Error('Invalid Desktop skill inventory');
  const reserved = new Set<string>(data.reserved);
  const commands = await realpath(join(home, 'commands')).catch(() => undefined);
  for (const row of data.imports) {
    if (!row || !['personal', 'plugin', 'command', 'workflow'].includes(row.source)
      || typeof row.name !== 'string' || !row.name.trim() || typeof row.chat !== 'boolean' || typeof row.code !== 'boolean') continue;
    const personal = row.source === 'personal';
    let path: string | undefined;
    let key: string;
    if (row.source === 'plugin' || row.source === 'workflow') {
      if (typeof row.key !== 'string' || !DESKTOP_KEY.test(row.key)) continue;
      key = row.key;
    } else {
      if (typeof row.path !== 'string' || !isAbsolute(row.path) || !(await lstat(row.path).catch(() => undefined))?.isFile()) continue;
      if (personal) {
        // A link owned by the user may point to a skill folder elsewhere.
        if (dirname(dirname(row.path)) !== join(home, 'skills') || basename(row.path) !== 'SKILL.md') continue;
        path = row.path;
      } else {
        path = await realpath(row.path).catch(() => undefined);
        if (!path || !commands || !path.startsWith(commands + sep)) continue;
      }
      key = 'desktop:' + createHash('sha256').update(row.path).digest('hex');
    }
    const portable = personal && SKILL_NAME.test(row.name) && !row.name.includes('..');
    const slug = portable ? row.name : (row.source === 'command' ? 'command-' : '') +
      row.name.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '');
    const name = slug && slug.length <= 64 ? slug : (slug.slice(0, 52) || 'skill') + '-' + key.slice(-10);
    const importKey = portable ? name : key;
    sources.set(importKey, { path, skill: { name, importKey, chat: row.chat, code: row.code,
      ...(row.name !== name ? { originalName: row.name } : {}), ...(!personal ? { origin: row.source } : {}),
      ...(typeof row.description === 'string' && row.description ? { description: row.description.slice(0, 300) } : {}),
      ...(row.requiresPlugin ? { requiresPlugin: true } : {}), ...(row.manualOnly ? { manualOnly: true } : {}) } });
  }
  return { sources, choices: assignSkillNames([...sources.values()].map(source => source.skill), reserved), reserved, pluginsUnavailable: data.pluginsUnavailable === true };
}
