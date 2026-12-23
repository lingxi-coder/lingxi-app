import { createHash } from 'node:crypto';
import { basename, dirname, normalize, sep } from 'node:path';
import type { BotSkillCatalog, BotSkillEntry } from '../../shared/bots.js';

type Reader = () => Promise<string>;
type Workspace = { path: string; label?: string };

/** Only a short, unambiguous display name crosses the renderer boundary. */
function workspaceLabels(workspaces: readonly Workspace[]): Map<string, string> {
  // A project skill may be owned by an ancestor of the bound folder.
  // Only expose labels for keys supplied by the Bridge.
  const roots = new Map(workspaces.map(folder => [folder.path, folder]));
  for (const { path } of workspaces) {
    for (let parent = dirname(path); parent !== dirname(parent); parent = dirname(parent)) {
      if (!roots.has(parent)) roots.set(parent, { path: parent });
    }
  }
  // Synthetic ancestors must never alter a user's existing label.
  const boundCount = workspaces.length;
  workspaces = [...roots.values()];
  const names = workspaces.map(folder => folder.label || basename(folder.path));
  // Windows accepts both separators. Normalize only the display components,
  // keeping the exact path spelling for the Bridge workspace key.
  const components = (path: string) => normalize(path).split(sep).filter(Boolean);
  return new Map(workspaces.map(({ path, label }, index) => {
    const name = names[index]!;
    const parts = components(path);
    const peers = workspaces.filter((_, i) => i !== index && names[i] === name && (index >= boundCount || i < boundCount));
    let display = name;
    for (let depth = 1; peers.length && depth <= parts.length; depth++) {
      const suffix = parts.slice(-depth).join('/');
      display = label ? label + ' · ' + suffix : suffix;
      if (!peers.some(peer => components(peer.path).slice(-depth).join('/') === suffix)) break;
    }
    return [createHash('sha256').update(path).digest('hex').slice(0, 24), display];
  }));
}

/** Only project command metadata. The ordinary Settings catalog also contains paths and diagnostics. */
function entries(json: string, live: boolean, labels: Map<string, string>) {
  const { botSkills: rows, incomplete, managedOnly, reserved } = JSON.parse(json);
  if (!Array.isArray(rows)) throw new Error('Invalid Bot skill catalog');
  const unique = new Map<string, BotSkillEntry>();
  for (const row of rows) {
    if (!row || typeof row.id !== 'string' || !row.id.trim() || typeof row.name !== 'string' || !row.name.trim() || typeof row.source !== 'string'
      || typeof row.chat !== 'boolean' || typeof row.code !== 'boolean'
      || (live && typeof row.loaded !== 'boolean')) throw new Error('Invalid Bot skill');
    const root = labels.get(row.workspaceRootKey);
    const relative = typeof row.workspaceRelative === 'string' ? row.workspaceRelative : '';
    const workspace = labels.get(row.workspaceKey) ?? (root && relative ? root + ' · ' + relative : row.workspace);
    unique.set(row.id, {
      id: row.id, name: row.name, source: row.source, chat: row.chat, code: row.code,
      ...(row.shadowsProject ? { shadowsProject: true } : {}),
      ...(row.conditional ? { conditional: true } : {}),
      ...(typeof row.previousId === 'string' ? { previousId: row.previousId } : {}),
      ...(typeof row.legacyPathId === 'string' ? { previousIds: [row.legacyPathId] } : {}),
      ...(row.commandOnly === true ? { commandOnly: true } : {}),
      ...(row.manualOnly === true ? { manualOnly: true } : {}),
      ...(typeof workspace === 'string' && workspace ? { workspace } : {}),
      ...(typeof row.description === 'string' && row.description ? { description: row.description } : {}),
      ...(live && (row.listingUnknown === true || (incomplete && row.loaded && row.listed === false)) ? { listingUnknown: true } : {}),
      ...(live && typeof row.listed === 'boolean' && !row.listingUnknown && !(incomplete && row.loaded && !row.listed) ? { listed: Number(row.listed), nameOnly: Number(!!row.nameOnly) } : {}),
      loaded: live && row.loaded ? 1 : 0,
    });
  }
  return { rows: [...unique.values()], reserved: Array.isArray(reserved) ? reserved.filter((s): s is string => typeof s === 'string') : [], incomplete: incomplete === true, managedOnly: managedOnly === true };
}

/** Keep the preview usable without a running chat. Only responding registries count as live. */
export async function collectBotSkills(preview: Reader, live: Reader[], workspaces: readonly Workspace[] = []): Promise<BotSkillCatalog> {
  const labels = workspaceLabels(workspaces);
  const results = await Promise.allSettled([preview, ...live].map(async (read, index) => entries(await read(), index > 0, labels)));
  const definitions = new Map((results[0]?.status === 'fulfilled' ? results[0].value.rows : []).map(row => [row.id, row]));
  // Without a disk definition prefer the restrictive version, then a stable
  // metadata order independent of the order in which chats were opened.
  const rank = (item: BotSkillEntry) => JSON.stringify([!item.manualOnly, !item.commandOnly, item.name, item.description, item.workspace, item.source, item.chat, item.code, item.conditional]);
  const skills = new Map<string, BotSkillEntry>();
  const reserved = new Set<string>();
  let sessions = 0;
  let incomplete = false;
  let managedOnly = false;
  for (const [index, result] of results.entries()) {
    if (result.status === 'rejected') { incomplete = true; continue; }
    if (index > 0) sessions++;
    for (const name of result.value.reserved) reserved.add(name);
    incomplete ||= result.value.incomplete;
    managedOnly ||= result.value.managedOnly;
    for (const entry of result.value.rows) {
      const known = skills.get(entry.id);
      // A file may still have a short name in one session while another
      // has discovered a sibling. Prefer a qualified name and retain every
      // migration key regardless of response order.
      const aliases = new Set([...(known?.previousIds ?? []), ...(entry.previousIds ?? []), known?.previousId, entry.previousId]
        .filter((id): id is string => !!id));
      const display = known && known.name !== entry.name &&
        (known.name.length > entry.name.length ||
         (known.name.length === entry.name.length && known.name < entry.name)) ? known : entry;
      const definition = definitions.get(entry.id) ?? (known && rank(known) <= rank(entry) ? known : entry);
      const chosen = { ...definition, name: display.name };
      const previous = [...aliases].sort();
      skills.set(entry.id, { ...chosen,
        ...(previous.length ? { previousId: previous[0] } : {}),
        ...(previous.length > 1 ? { previousIds: previous } : {}),
        loaded: (known?.loaded ?? 0) + entry.loaded,
        ...(known?.listingUnknown || entry.listingUnknown ? { listingUnknown: true } : {}),
        ...(known?.shadowsProject || entry.shadowsProject ? { shadowsProject: true } : {}),
        ...(entry.listed !== undefined || known?.listed !== undefined ? {
          listed: (known?.listed ?? 0) + (entry.listed ?? 0),
          nameOnly: (known?.nameOnly ?? 0) + (entry.nameOnly ?? 0),
        } : {}) });
    }
  }
  if (sessions === 0 && results[0]?.status === 'rejected') throw results[0].reason;
  const rows = [...skills.values()].sort((a, b) => a.name.localeCompare(b.name)
    || (a.workspace ?? '').localeCompare(b.workspace ?? '') || a.id.localeCompare(b.id));
  const previewIncomplete = results[0]?.status !== 'fulfilled' || results[0].value.incomplete;
  return { entries: rows, sessions, incomplete, ...(previewIncomplete ? { previewIncomplete: true } : {}), ...(reserved.size ? { reserved: [...reserved] } : {}), ...(managedOnly ? { managedOnly } : {}) };
}
