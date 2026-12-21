import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import type { BotSkillUi } from '../../shared/bots.js';

export const DESKTOP_KEY = /^desktop:[0-9a-f]{64}$/;
export const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export type DesktopImportReader = (request?: 'reserved' | 'personal' | { key: string; directory: string }) => Promise<string>;
type Source = { skill: BotSkillUi; path?: string };

export interface ImportInventory {
  sources: Map<string, Source>;
  choices: BotSkillUi[];
  reserved: Set<string>;
  pluginsUnavailable: boolean;
}

/** Keep the identity of the source separate from the portable name of its Bot copy. */
function assignNames(sources: Map<string, Source>, reserved: Set<string>): BotSkillUi[] {
  const used = new Set(reserved);
  return [...sources.values()].map(({ skill }) => skill)
    .sort((a, b) => Number(!!a.origin) - Number(!!b.origin) || a.importKey!.localeCompare(b.importKey!))
    .map(item => {
      let name = item.name;
      if (used.has(name)) {
        const prefix = ('my-' + name).slice(0, 55);
        name = prefix;
        for (let suffix = 2; used.has(name); suffix++) name = prefix + '-' + suffix;
      }
      used.add(name);
      return item.name === name ? item : { ...item, name, originalName: item.originalName ?? item.name };
    }).sort((a, b) => a.name.localeCompare(b.name));
}

/** Read only Runtime-selected sources. Absolute paths never enter the renderer. */
export async function desktopInventory(home: string, read: DesktopImportReader, scope?: 'personal' | 'reserved'): Promise<ImportInventory> {
  const sources = new Map<string, Source>();
  let data;
  try { data = JSON.parse(await read(scope)); }
  catch (error) {
    if (scope) throw error;
    data = JSON.parse(await read('personal'));
    data.pluginsUnavailable = true;
  }
  if (!Array.isArray(data?.imports) || !Array.isArray(data?.reserved)) throw new Error('Invalid Desktop skill inventory');
  const reserved = new Set<string>(data.reserved);
  const commands = await realpath(join(home, 'commands')).catch(() => undefined);
  for (const row of data.imports) {
    if (!row || !['personal', 'plugin', 'command'].includes(row.source)
      || typeof row.name !== 'string' || !row.name.trim() || typeof row.chat !== 'boolean' || typeof row.code !== 'boolean') continue;
    const personal = row.source === 'personal';
    let path: string | undefined;
    let key: string;
    if (row.source === 'plugin') {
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
  return { sources, choices: assignNames(sources, reserved), reserved, pluginsUnavailable: data.pluginsUnavailable === true };
}
