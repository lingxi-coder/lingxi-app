import type { RunItem } from '../model/runItem';
import { assistantFirstOfReplyByItem } from './nativeUiSiteProps';
import { transcriptActivities } from './transcriptActivities';
import type { AgentTranscriptRow } from './transcriptAgentPlacement';
import { transcriptRows } from './transcriptRows';

function projectBlock(items: readonly RunItem[], rows: AgentTranscriptRow[]) {
  const byId = new Map<string, RunItem>();
  let lastRole: 'assistant' | 'user' | undefined;
  let leadingAssistant: string | undefined;
  for (const item of items) {
    byId.set(item.id, item);
    if (item.type !== 'narration') continue;
    if (item.role === 'assistant') {
      if (!lastRole) leadingAssistant = item.id;
      lastRole = 'assistant';
    } else if (item.role === 'user') lastRole = 'user';
  }
  return { items, rows, byId, first: assistantFirstOfReplyByItem(items), leadingAssistant, lastRole };
}

type Block = ReturnType<typeof projectBlock>;

// A normal narration starts a new activity. Never split a skill invocation
// from the injected user text which can follow it, even through reasoning.
function boundary(items: readonly RunItem[], index: number) {
  const item = items[index]!;
  if (item.type !== 'narration') return false;
  if (item.role === 'assistant') return true;
  const prior = items[index - 1];
  return item.role === 'user' && !item.skillName && prior?.type !== 'tool' && prior?.type !== 'thinking';
}

export interface HistoryProjection {
  blocks: Block[];
  rows: AgentTranscriptRow[];
  source(id: string): RunItem | undefined;
  firstAssistant(id: string): boolean;
}

// Align chunks from the tail so a prepend only changes the leading chunk.
// Exact object checks also invalidate restored tools patched inside a page.
export function historyProjection(items: readonly RunItem[], previous?: HistoryProjection,
  completeRows?: AgentTranscriptRow[]): HistoryProjection {
  const blocks: Block[] = [];
  if (completeRows) blocks.push(projectBlock(items, completeRows));
  else {
    let end = items.length;
    while (end > 0) {
      const old = previous?.blocks[previous.blocks.length - blocks.length - 1];
      let start = end - (old?.items.length ?? 0);
      if (old && start >= 0 && (start === 0 || (old.items.length >= 128 && boundary(items, start)))
        && old.items.every((item, i) => items[start + i] === item)) {
        blocks.push(old);
      } else {
        start = Math.max(0, end - 128);
        while (start > 0 && !boundary(items, start)) start--;
        const part = items.slice(start, end);
        blocks.push(projectBlock(part, transcriptActivities(transcriptRows(part, false, false, true), false)));
      }
      end = start;
    }
    blocks.reverse();
  }
  const continuation = new Set<string>();
  let seen = false;
  const rows: AgentTranscriptRow[] = [];
  for (const block of blocks) {
    if (seen && block.leadingAssistant) continuation.add(block.leadingAssistant);
    if (block.lastRole) seen = block.lastRole === 'assistant';
    if (blocks.length > 1) for (const row of block.rows) rows.push(row);
  }
  return {
    blocks, rows: blocks.length === 1 ? blocks[0]!.rows : rows,
    source: id => blocks.find(block => block.byId.has(id))?.byId.get(id),
    firstAssistant: id => !continuation.has(id) && !!blocks.find(block => block.first.has(id))?.first.get(id),
  };
}
