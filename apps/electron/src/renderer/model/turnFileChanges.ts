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
  const files = new Map<string, TurnFileChange>();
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
    const previous = files.get(path);
    // Keep each sequential edit for review, detached from mutable wire payloads.
    const snapshot = diff ? structuredClone(diff) : undefined;
    // Only these private accumulators are mutable. No caller sees them until the pass ends.
    const toolIdsForFile = previous?.toolIds ?? [];
    const diffs = previous?.diffs ?? [];
    toolIdsForFile.push(item.id);
    if (snapshot) diffs.push(snapshot);
    files.set(path, {
      path,
      additions: (previous?.additions ?? 0) + (diff?.additions ?? 0),
      removals: (previous?.removals ?? 0) + (diff?.removals ?? 0),
      snapshot: typeof token === 'string' && (!previous || previous.snapshot === token) ? token : undefined,
      toolIds: toolIdsForFile, diffs,
    });
  }
  return [...files.values()];
}
