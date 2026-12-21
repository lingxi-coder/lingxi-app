import assert from 'node:assert/strict';
import test from 'node:test';
import { admitQueuedPrompt, editQueuedPrompt, queueSidePrompt, rejectQueuedPrompt, acknowledgeSidePrompt, disconnectSideChat, newSideChat, reduceSideChat, replaySideChat, sidePageStart, sideCommandInput, sideCreationInput } from '../src/renderer/bridge/sideChatState';

test('/side parsing matches only a full invocation and preserves multiline initial input', () => {
  assert.equal(sideCreationInput('/side'), undefined);
  assert.equal(sideCreationInput('/side first\nsecond'), 'first\nsecond');
  assert.equal(sideCreationInput('/sideways hello'), null);
  assert.equal(sideCreationInput('explain /side'), null);
});
test('side state starts empty and parent restored context never populates its timeline', () => {
  const side = newSideChat('child', 'parent');
  const next = reduceSideChat(side, { type: 'session_resumed', messages: [{ role: 'user', content: 'private parent' }] } as any);
  assert.equal(next, side);
  assert.deepEqual(next.conversation.items, []);
});
test('ack clears only matching draft and appends the child prompt once at admission', () => {
  const side = { ...newSideChat('child', 'parent'), draft: 'question' };
  const next = acknowledgeSidePrompt(side, 'question');
  assert.equal(next.draft, '');
  assert.equal(next.conversation.items.length, 1);
  assert.equal(acknowledgeSidePrompt({ ...side, draft: 'new typing' }, 'question').draft, 'new typing');
  assert.deepEqual(side.conversation.items, []);
});
test('side events route only to the targeted RAM conversation', () => {
  const parent = newSideChat('parent', 'host');
  const child = reduceSideChat(newSideChat('child', 'host'), { type: 'text_delta', text: 'side answer' } as any);
  assert.equal(parent.conversation.items.length, 0);
  assert.equal(child.conversation.items.length, 1);
  assert.equal(child.conversation.sessionKey, 'side:child');
});
test('child slash input is sent to runtime admission rather than local parent commands', () => {
  assert.deepEqual(sideCommandInput('/side should fail'), { type: 'run_slash_command', raw: '/side should fail', images: [] });
  assert.deepEqual(sideCommandInput('/model ready-model'), { type: 'run_slash_command', raw: '/model ready-model', images: [] });
  assert.deepEqual(sideCommandInput('normal question'), { type: 'send_prompt', text: 'normal question', images: [] });
  const images = [{ media_type: 'image/png', base64: 'AQID' }];
  assert.deepEqual(sideCommandInput('/review image', images), { type: 'run_slash_command', raw: '/review image', images });
  assert.deepEqual(sideCommandInput('describe this', images), { type: 'send_prompt', text: 'describe this', images });
  const side = { ...newSideChat('child', 'parent'), draft: '/side should fail' };
  assert.equal(side.draft, '/side should fail');
});
test('RAM snapshot replays only new side user messages with stable image presentation', () => {
  const side = newSideChat('child', 'parent');
  const replayed = reduceSideChat(side, { type: 'message_complete', message: { role: 'user', blocks: [{ type: 'text', text: 'side only' }], images: [{ media_type: 'image/png', url: 'data:image/png;base64,aGVsbG8=' }] } });
  assert.equal(replayed.conversation.items.length, 1);
  assert.equal(replayed.conversation.items[0].type, 'narration');
  assert.equal((replayed.conversation.items[0] as any).role, 'user');
  assert.equal((replayed.conversation.items[0] as any).text, 'side only');
});
test('RAM replay restores pending side permissions and resolution removes only that request', () => {
  const side = newSideChat('child', 'parent');
  const request = { request_id: 7, kind: { type: 'tool_use_confirm', tool_name: 'Bash', tool_input_json: '{"command":"pwd"}', default_allow: false }, suppress_always_allow_rule: true } as const;
  const pending = reduceSideChat(side, { type: 'side_chat_permission', side_id: 'child', request });
  assert.equal(pending.permissions[0]?.request_id, 7);
  assert.equal(reduceSideChat(side, { type: 'side_chat_permission', side_id: 'other', request }), side);
  assert.equal(reduceSideChat(pending, { type: 'permission_request_resolved', request_id: 7, resolution: 'approved' } as any).permissions.length, 0);
});

test('/side creation retains selected rich-file mentions without matching /sideways', () => {
  assert.equal(sideCreationInput('/side explain ', ['src/app.ts', 'docs/my notes.md']), '@src/app.ts @"docs/my notes.md"\n\nexplain');
  assert.equal(sideCreationInput('/side', ['src/app.ts']), '@src/app.ts');
  assert.equal(sideCreationInput('/sideways explain', ['src/app.ts']), null);
});


test('bridge disconnect retains side history and drafts while clearing dead interactions', () => {
  const base = acknowledgeSidePrompt(newSideChat('side', 'host'), 'remember private marker');
  const side = { ...base, draft: 'unsent next question', conversation: { ...base.conversation, running: true }, permissions: [{ request_id: 1 }] as any[], questions: [{ request_id: 2 }] as any[] };
  const next = disconnectSideChat(side);
  assert.equal(next.id, side.id);
  assert.equal(next.draft, side.draft);
  assert.equal(next.conversation.items, side.conversation.items);
  assert.equal(next.conversation.running, false);
  assert.equal(next.restoring, true);
  assert.deepEqual(next.permissions, []);
  assert.deepEqual(next.questions, []);
});

test('queued side prompts preserve streaming, ACK order and a newer identical draft', () => {
  const active = reduceSideChat(newSideChat('child', 'host'), { type: 'turn_started' } as any);
  const first = queueSidePrompt({ ...active, draft: 'follow up' }, 100);
  const both = queueSidePrompt({ ...first, draft: 'next' }, 200);
  assert.equal(both.conversation, active.conversation);
  assert.equal(both.draft, '');
  assert.equal(admitQueuedPrompt(both, both.queued[1]), both);
  const idle = reduceSideChat(both, { type: 'turn_ended', outcome: { type: 'end_turn' } } as any);
  const admitted = admitQueuedPrompt({ ...idle, draft: 'follow up' }, first.queued[0]);
  assert.equal(admitted.draft, 'follow up');
  assert.equal(admitted.conversation.running, true);
  assert.deepEqual(admitted.queued.map(row => row.text), ['next']);
  assert.equal(admitQueuedPrompt(admitted, first.queued[0]), admitted);
  const failed = reduceSideChat(admitted, { type: 'error', message: 'failed before start' } as any);
  assert.equal(failed.conversation.running, false);
  assert.equal(failed.draft, 'next\n\nfollow up');
});

test('editing takes only the latest waiting row and never overwrites a newer side draft', () => {
  const first = queueSidePrompt({ ...newSideChat('child', 'host'), draft: 'same' }, 100);
  const both = queueSidePrompt({ ...first, draft: 'same' }, 200);
  const row = both.queued[1]!;
  assert.equal(editQueuedPrompt(both, first.queued[0]!), both);
  const typing = { ...both, draft: 'newer typing' };
  assert.equal(editQueuedPrompt(typing, row), typing);
  const placeholder = editQueuedPrompt({ ...both, draft: '\n' }, row);
  assert.deepEqual(placeholder.queued, first.queued);
  assert.equal(placeholder.draft, row.text);
  const edited = editQueuedPrompt(both, row);
  assert.deepEqual(edited.queued, first.queued);
  assert.equal(edited.draft, 'same');
  assert.equal(edited.draftRevision, both.draftRevision + 1);
  assert.equal(admitQueuedPrompt(edited, row), edited);
  assert.equal(admitQueuedPrompt(edited, first.queued[0]!).draft, 'same');
});

test('cancel and disconnect return unsent side messages to the draft without replay', () => {
  const queued = queueSidePrompt({ ...newSideChat('child', 'host'), draft: 'waiting' }, 100);
  const editing = { ...queued, draft: 'in progress' };
  for (const next of [disconnectSideChat(editing), reduceSideChat(editing, { type: 'turn_ended', outcome: { type: 'cancelled' } } as any)]) {
    assert.deepEqual(next.queued, []);
    assert.equal(next.draft, 'waiting\n\nin progress');
  }
});

test('ordinary side prompts clear images locally and recover only into an unchanged draft', () => {
  const image = { id: 's', base64: 'AQID', media_type: 'image/png' as const, name: 'file.png', previewUrl: 'data:image/png;base64,AQID' };
  const submitted = queueSidePrompt({ ...newSideChat('side', 'host'), draft: 'describe', images: [image] }, 123);
  assert.equal(submitted.draft, '');
  assert.deepEqual(submitted.images, []);
  const row = submitted.queued[0];
  assert.equal(row.images?.length, 1);
  assert.equal(row.delivery, 'pending');
  const restored = rejectQueuedPrompt(submitted, row);
  assert.equal(restored.draft, 'describe');
  assert.deepEqual(restored.images, [image]);
  const edited = { ...submitted, draft: 'new draft', draftRevision: submitted.draftRevision + 1 };
  const rejected = rejectQueuedPrompt(edited, row);
  assert.equal(rejected.draft, 'new draft');
  assert.deepEqual(rejected.images, []);
  assert.equal((rejected.conversation.items[0] as any).delivery, 'failed');
  const admitted = admitQueuedPrompt(edited, row);
  assert.equal((admitted.conversation.items[0] as any).images.length, 1);
  assert.equal(admitted.draft, 'new draft');
});

test('engine interruption settles a Side Chat compact on disconnect and history replay', () => {
  const active = reduceSideChat(newSideChat('child', 'parent'), { type: 'compaction_status', phase: 'preparing' });
  const ended = reduceSideChat(active, { type: 'turn_ended', outcome: { type: 'cancelled' } } as any);
  for (const side of [disconnectSideChat(active), ended]) {
    assert.equal(side.conversation.activeCompactionId, null);
    const row = side.conversation.items[0];
    assert.ok(row.type === 'compaction' && row.status === 'cancelled');
  }
  const complete = reduceSideChat(active, { type: 'compaction_status', phase: 'complete' });
  const row = reduceSideChat(complete, { type: 'turn_ended', outcome: { type: 'cancelled' } } as any).conversation.items[0];
  assert.ok(row.type === 'compaction' && row.status === 'complete');
});

test('switching sessions preserves the live compact clock only for the same operation', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const start = { type: 'compaction_status', phase: 'preparing' } as const;
  const active = replaySideChat('child', 'parent', [start]);
  t.mock.timers.tick(5000);
  const replay = replaySideChat('child', 'parent', [start], active);
  const row = replay.conversation.items[0];
  assert.ok(row.type === 'compaction' && row.status === 'running');
  assert.equal(row.startedAt, 1000);
  assert.equal(row.phaseStartedAt, 1000);
  const next = replaySideChat('child', 'parent', [start, { type: 'compaction_status', phase: 'complete' }, start], replay);
  const second = next.conversation.items[1];
  assert.ok(second.type === 'compaction' && second.startedAt === 6000);
});

test('repeated snapshots after engine recovery cannot restart an interrupted compact', () => {
  const events = [
    { type: 'compaction_status', phase: 'preparing' },
    { type: 'compaction_status', phase: 'summarizing' },
    { type: 'turn_ended', outcome: { type: 'cancelled' } },
    { type: 'system_notice', message: 'Restored', is_error: false },
  ] as Parameters<typeof replaySideChat>[2];
  const restored = replaySideChat('child', 'parent', events);
  const switched = replaySideChat('child', 'parent', events, restored);
  assert.equal(switched.conversation.activeCompactionId, null);
  const row = switched.conversation.items[0];
  assert.ok(row.type === 'compaction' && row.status === 'cancelled');
});

test('paged replay matches sequential reduction across turns, delayed tools and active streams', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 12345 });
  const events: Parameters<typeof replaySideChat>[2] = [];
  for (let i = 0; i < 80; i++) {
    events.push({ type: 'message_complete', message: { role: 'user', blocks: [{ type: 'text', text: 'prompt ' + i }] } } as any,
      { type: 'turn_started', turn_id: i }, { type: 'text_delta', text: 'a' }, { type: 'text_delta', text: 'b' });
    if (i === 1) events.push({ type: 'tool_use_started', id: 'late', tool: 'Read', input_json: '{}' } as any);
    if (i === 75) events.push({ type: 'tool_use_result', id: 'late', tool: 'Read', result_json: '{}', is_error: false } as any);
    if (i < 79) events.push({ type: 'message_complete' }, { type: 'turn_ended', outcome: { type: 'end_turn' } } as any);
  }
  const expected = events.reduce(reduceSideChat, newSideChat('child', 'parent'));
  const actual = replaySideChat('child', 'parent', events);
  assert.deepEqual(actual.conversation, expected.conversation);
  assert.deepEqual(actual.desktop, expected.desktop);
  const rows = actual.conversation.items;
  let start = actual.historyStart!;
  assert.equal(rows.length - start, 60);
  const pages = rows.slice(start);
  while (start) {
    const next = sidePageStart(rows, start);
    assert.ok(next < start);
    pages.unshift(...rows.slice(next, start));
    start = next;
  }
  assert.deepEqual(pages, rows);
  assert.equal(replaySideChat('child', 'parent', events, { ...actual, historyStart: 0 }).historyStart, 0);
});
