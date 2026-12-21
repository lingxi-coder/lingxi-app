import type { BotSkillCatalog, BotSkillEntry } from '../../shared/bots.js';

type Reader = () => Promise<string>;

/** Only project command metadata. The ordinary Settings catalog also contains paths and diagnostics. */
function entries(json: string, live: boolean): BotSkillEntry[] {
  const rows = JSON.parse(json)?.botSkills;
  if (!Array.isArray(rows)) throw new Error('Invalid Bot skill catalog');
  const unique = new Map<string, BotSkillEntry>();
  for (const row of rows) {
    if (!row || typeof row.name !== 'string' || !row.name.trim() || typeof row.source !== 'string'
      || typeof row.chat !== 'boolean' || typeof row.code !== 'boolean'
      || (live && typeof row.loaded !== 'boolean')) throw new Error('Invalid Bot skill');
    unique.set(row.name, {
      name: row.name, source: row.source, chat: row.chat, code: row.code,
      ...(typeof row.description === 'string' && row.description ? { description: row.description } : {}),
      loaded: live && row.loaded ? 1 : 0,
    });
  }
  return [...unique.values()];
}

/** Keep the preview usable without a running chat. Only responding registries count as live. */
export async function collectBotSkills(preview: Reader, live: Reader[]): Promise<BotSkillCatalog> {
  const results = await Promise.allSettled([preview, ...live].map(async (read, index) => entries(await read(), index > 0)));
  const skills = new Map<string, BotSkillEntry>();
  let sessions = 0;
  let incomplete = false;
  for (const [index, result] of results.entries()) {
    if (result.status === 'rejected') { incomplete = true; continue; }
    if (index > 0) sessions++;
    for (const entry of result.value) {
      const known = skills.get(entry.name);
      skills.set(entry.name, { ...entry, loaded: (known?.loaded ?? 0) + entry.loaded });
    }
  }
  if (sessions === 0 && results[0]?.status === 'rejected') throw results[0].reason;
  return { entries: [...skills.values()].sort((a, b) => a.name.localeCompare(b.name)), sessions, incomplete };
}
