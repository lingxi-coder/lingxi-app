import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptyConversation, reduceEvent } from '../src/renderer/bridge/conversation';
import { liveStageRow, stageStructure, type StageStructure } from '../src/renderer/components/stageTranscript';
import { placeTranscriptAgents } from '../src/renderer/components/transcriptAgentPlacement';
import { isTranscriptActivity, transcriptActivities } from '../src/renderer/components/transcriptActivities';
import { transcriptRows } from '../src/renderer/components/transcriptRows';
import type { RunItem } from '../src/renderer/model/runItem';

function project({ items, agents, anchors, planIds }: StageStructure) {
  return transcriptActivities(placeTranscriptAgents(transcriptRows(items, true, false, true),
    items, agents ?? [], anchors), true, new Set(planIds));
}

const prompt: RunItem = { type: 'narration', id: 'prompt', role: 'user', text: 'Hello' };
const answer: RunItem = { type: 'narration', id: 'reply', role: 'assistant', streamed: true, text: 'A' };
const agents = [{ agent_id: 'worker', name: 'Worker', status: 'running', agent_type: 'explorer' }];

test('streamed text reuses grouping with fresh plan arrays and an agent after the reply', () => {
  const plans = [{ id: 'plan', status: 'approved' as const, content: 'first' }];
  const base = stageStructure(undefined, 'session', [prompt, answer], agents, plans);
  const rows = project(base);
  assert.ok(rows.some(row => row.type === 'agents'));
  for (const text of ['AB', 'ABC', 'ABCD']) {
    const items = [prompt, { ...answer, text }];
    const next = stageStructure(base, 'session', items, agents, [{ ...plans[0]!, content: text }]);
    assert.equal(next, base);
    const live = rows.map(row => liveStageRow(row, base.items.at(-1), items.at(-1)));
    assert.equal(live[0], prompt);
    assert.equal(live[1], items[1]);
    assert.deepEqual(live, project({ ...base, items }));
  }
  assert.equal(rows[1], answer, 'a new render must not mutate a prior snapshot');
});

test('live reasoning updates its activity and seals before the answer', () => {
  const first = reduceEvent(emptyConversation(), { type: 'thinking_delta', thinking: 'one' });
  const base = stageStructure(undefined, 'session', first.items, undefined, []);
  const rows = project(base);
  const second = reduceEvent(first, { type: 'thinking_delta', thinking: ' two' });
  assert.equal(stageStructure(base, 'session', second.items, undefined, []), base);
  const live = rows.map(row => liveStageRow(row, first.items.at(-1), second.items.at(-1)));
  assert.deepEqual(live, project({ ...base, items: second.items }));
  assert.ok(isTranscriptActivity(rows[0]!));
  assert.equal(rows[0].thoughts[0]?.text, 'one');
  const reply = reduceEvent(second, { type: 'text_delta', text: 'answer' });
  const sealed = stageStructure(base, 'session', reply.items, undefined, []);
  assert.equal(sealed.items, reply.items);
  const activity = project(sealed)[0]!;
  assert.ok(isTranscriptActivity(activity));
  assert.equal(activity.thoughts[0]?.done, true);
  assert.equal(activity.thoughts[0]?.text, 'one two');
});

test('history changes, durable identities, plans, agent updates and session switches invalidate grouping', () => {
  const items = [prompt, answer];
  const base = stageStructure(undefined, 'session', items, agents, []);
  const delta = { ...answer, text: 'AB' };
  for (const changed of [
    [{ ...prompt, text: 'edited' }, delta],
    [prompt, { ...delta, transcriptUuid: 'persisted' }],
    [prompt, { ...delta, id: 'replacement' }],
    [prompt, { ...delta, role: 'user' as const }],
    [prompt], [prompt, delta, prompt],
  ]) assert.equal(stageStructure(base, 'session', changed, agents, []).items, changed);
  const plan = stageStructure(base, 'session', items, agents, [{ id: 'reply', content: 'proposal', status: 'submitted' }]);
  assert.deepEqual(plan.planIds, ['reply']);
  assert.deepEqual(stageStructure(plan, 'session', items, agents, []).planIds, []);
  assert.notEqual(stageStructure(base, 'session', items, [], []), base);
  const other = stageStructure(base, 'other', [answer, prompt], agents, []);
  assert.equal(other.anchors.get('worker'), 'prompt');
});

test('retraction removes the streamed tail and a later reply never reuses its text', () => {
  let state = reduceEvent(emptyConversation(), { type: 'text_delta', text: 'old' });
  const base = stageStructure(undefined, 'session', state.items, undefined, []);
  state = reduceEvent(state, { type: 'text_delta', text: ' draft' });
  assert.equal(stageStructure(base, 'session', state.items, undefined, []), base);
  state = reduceEvent(state, { type: 'message_identity', message_id: 'attempt' });
  state = reduceEvent(state, { type: 'message_retracted', message_id: 'attempt' });
  const removed = stageStructure(base, 'session', state.items, undefined, []);
  assert.equal(removed.items.length, 0);
  state = reduceEvent(state, { type: 'text_delta', text: 'new' });
  const replacement = stageStructure(removed, 'session', state.items, undefined, []);
  assert.equal(project(replacement)[0], state.items[0]);
});

import { historyProjection } from '../src/renderer/components/historyProjection';
import { promptFollowsTail } from '../src/renderer/components/stageTranscript';
import { assistantFirstOfReplyByItem } from '../src/renderer/components/nativeUiSiteProps';

test('history chunks preserve activity grouping and reply boundaries across prepends and patches', () => {
  const items: RunItem[] = Array.from({ length: 500 }, (_, i) => i % 4 === 0
    ? { type: 'thinking', id: String(i), done: true, text: 'done' }
    : { ...answer, role: i % 19 ? 'assistant' : 'user', id: String(i) });
  const previous = historyProjection(items);
  const merged = [prompt, answer, ...items];
  const next = historyProjection(merged, previous);
  assert.equal(next.blocks.at(-1), previous.blocks.at(-1));
  assert.deepEqual(next.rows, transcriptActivities(transcriptRows(merged, false, false, true), false));
  for (const [id, first] of assistantFirstOfReplyByItem(merged)) assert.equal(next.firstAssistant(id), first);
  const patched = merged.slice();
  patched[480] = { ...prompt, id: merged[480]!.id };
  const changed = historyProjection(patched, next);
  assert.notEqual(changed.blocks.at(-1), next.blocks.at(-1));
  assert.equal(changed.source(patched[480]!.id), patched[480]);
  assert.deepEqual(changed.rows, transcriptActivities(transcriptRows(patched, false, false, true), false));
});

test('tail comparison preserves absent, replaced, identical and prepended prompt behavior', () => {
  const rows = [prompt, answer];
  for (const id of ['prompt', 'reply', 'missing']) for (const tail of ['prompt', 'reply', 'missing']) {
    assert.equal(promptFollowsTail(rows, id, tail), rows.findIndex(r => r.id === id) > rows.findIndex(r => r.id === tail));
  }
});
