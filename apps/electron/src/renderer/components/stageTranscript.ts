import type { SessionAgentSummaryDto } from '@lingxi/bridge-client';
import type { SubmittedPlan } from '../bridge/submittedPlan';
import type { RunItem } from '../model/runItem';
import { isTranscriptActivity, type TranscriptActivity } from './transcriptActivities';
import { anchorTranscriptAgents, type AgentAnchors, type AgentTranscriptRow } from './transcriptAgentPlacement';

/** Inputs to grouping and window layout. The mounted tail reads its live text separately. */
export interface StageStructure {
  readonly sessionKey: string;
  readonly items: readonly RunItem[];
  readonly agents: readonly SessionAgentSummaryDto[] | undefined;
  readonly anchors: AgentAnchors;
  readonly planIds: readonly string[];
}

function sameStructure(previous: readonly RunItem[], next: readonly RunItem[]): boolean {
  if (previous === next) return true;
  if (previous.length !== next.length) return false;
  const before = previous.at(-1);
  const after = next.at(-1);
  if (!before || !after) return before === after;
  if (before !== after) {
    if (before.type === 'thinking') {
      // A deep link can turn persisted reasoning into a separate narration row.
      if (before.done || before.transcriptUuid || before.transcriptUuids?.length) return false;
    } else if (before.type !== 'narration' || before.role !== 'assistant') return false;
    if (!before.streamed || Object.keys(before).length !== Object.keys(after).length
      || Object.entries(before).some(([key, value]) => !(key in after) || (key !== 'text' && Reflect.get(after, key) !== value))) return false;
  }
  // The reducer preserves untouched objects. Check the entire prefix so a batched
  // tool result, UUID assignment or history replacement cannot hide behind a delta.
  for (let i = 0; i < next.length - 1; i++) if (previous[i] !== next[i]) return false;
  return true;
}

export function stageStructure(previous: StageStructure | undefined, sessionKey: string,
  items: readonly RunItem[], agents: readonly SessionAgentSummaryDto[] | undefined,
  plans: readonly SubmittedPlan[]): StageStructure {
  const prior = previous?.sessionKey === sessionKey ? previous : undefined;
  const samePlacement = prior && prior.agents === agents && sameStructure(prior.items, items);
  if (samePlacement && prior.planIds.length === plans.length
    && plans.every((plan, index) => plan.id === prior.planIds[index])) return prior;
  return {
    sessionKey, items, agents, planIds: plans.map(plan => plan.id),
    anchors: samePlacement ? prior.anchors : anchorTranscriptAgents(prior?.anchors ?? new Map(), items, agents ?? []),
  };
}

/** Only called for mounted rows. Agent cards may follow the streaming row. */
export function liveStageRow(row: AgentTranscriptRow, before: RunItem | undefined, after: RunItem | undefined): AgentTranscriptRow {
  if (before === after || !before || !after) return row;
  if (row === before && after.type === 'narration') return after;
  if (after.type === 'thinking' && isTranscriptActivity(row) && row.thoughts.at(-1) === before) {
    const activity: TranscriptActivity = { ...row, thoughts: [...row.thoughts.slice(0, -1), after] };
    return activity;
  }
  return row;
}

// Item IDs are unique. A missing old tail can occur on replacement.
export function promptFollowsTail(items: readonly RunItem[], prompt: string, tail: string) {
  for (let i = items.length - 1; i >= 0; i--) {
    const id = items[i]!.id;
    if (id === tail) return false;
    if (id === prompt) return true;
  }
  return false;
}
