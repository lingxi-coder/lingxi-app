import type { RunItem, TurnFileChange } from './runItem';

/** Snapshot only confirmed edits owned by this turn, never other transcript tools. */
export function collectTurnFileChanges(items: readonly RunItem[], toolIds: readonly string[]): TurnFileChange[] {
  // Provider tool IDs can repeat in later turns. Resolve the latest row,
  // preserving this turn's dispatch order.
  const current = new Map<string, Extract<RunItem, { type: 'tool' }>>();
  const wanted = new Set(toolIds);
  for (let i = items.length - 1; i >= 0 && current.size < wanted.size; i--) {
    const item = items[i]!;
    if (item.type === 'tool' && wanted.has(item.id) && !current.has(item.id)) current.set(item.id, item);
  }
  type Accumulator = { -readonly [K in keyof TurnFileChange]: TurnFileChange[K] } & { toolIds: string[] };
  const files = new Map<string, Accumulator>();
  for (const id of wanted) {
    const item = current.get(id);
    if (item?.status !== 'done') continue;
    const output = item.nativeOutput;
    const payload = output && typeof output === 'object' && !Array.isArray(output) ? output : undefined;
    const token = payload?.['_lingxiTurnSnapshot'];
    const diff = item.result?.diff;
    const emptyWrite = item.tool === 'Write' && typeof token === 'string' && payload?.['content'] === '';
    const path = diff?.file_path?.trim() || (emptyWrite && typeof payload?.['filePath'] === 'string' ? payload['filePath'] : undefined);
    if (!path || (!emptyWrite && (!diff || (!diff.additions && !diff.removals)))) continue;
    let file = files.get(path);
    if (!file) {
      file = { path, additions: 0, removals: 0, snapshot: typeof token === 'string' ? token : undefined, toolIds: [], diffs: [] };
      files.set(path, file);
    } else if (file.snapshot !== token) file.snapshot = undefined;
    file.toolIds.push(item.id);
    if (diff) {
      file.additions += diff.additions;
      file.removals += diff.removals;
      file.diffs.push(structuredClone(diff));
    }
  }
  return [...files.values()];
}
