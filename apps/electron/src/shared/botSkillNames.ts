import type { BotSkillEntry, BotSkillUi } from './bots.js';

export function workspaceSkillNames(entries: readonly BotSkillEntry[]): string[] {
  return entries.filter(row => row.source === 'project' || row.source === 'local' || row.source === 'managed' || row.source === 'user' || row.source === 'bundled').map(row => row.name);
}

export function skillNameKey(name: string, insensitive = false): string {
  return insensitive ? name.normalize('NFC').toLowerCase() : name;
}

/** Keep the identity of the source separate from the portable name of its Bot copy. */
export function assignSkillNames(items: readonly BotSkillUi[], reserved: Iterable<string>, insensitive = false): BotSkillUi[] {
  const key = (name: string) => skillNameKey(name, insensitive);
  const used = new Set(Array.from(reserved, key));
  return [...items]
    .sort((a, b) => Number(!!a.origin) - Number(!!b.origin) || (a.importKey ?? a.name).localeCompare(b.importKey ?? b.name))
    .map(item => {
      let name = item.name;
      if (used.has(key(name))) {
        const prefix = ('my-' + name).slice(0, 55);
        name = prefix;
        for (let suffix = 2; used.has(key(name)); suffix++) name = prefix + '-' + suffix;
      }
      used.add(key(name));
      return item.name === name ? item : { ...item, name, originalName: item.originalName ?? item.name };
    }).sort((a, b) => a.name.localeCompare(b.name));
}
