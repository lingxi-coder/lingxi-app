import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import ts from 'typescript';
import type { MessageDto } from '@lingxi/bridge-client';
import { historyReadAhead } from '../src/renderer/bridge/historyReadAhead';
import { historyCursor, historyOverview, initialDisplayPage, initialHistory, recentTranscript } from '../src/shared/sessionHistory';
import { conversationFromMessages, emptyConversation, prependHistory, reduceEvent } from '../src/renderer/bridge/conversation';
import { addRuntimeResources, emptyRuntimeCenterState, prependRuntimeHistory, resourcesFromRestoredMessages, reduceRuntimeCenterEvent } from '../src/renderer/bridge/runtimeCenterState';
import { conversationPlans } from '../src/renderer/bridge/planDocuments';
import { transcriptRowUuids } from '../src/renderer/model/runItem';

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const message = (n: number): MessageDto => ({ transcript_uuid: uuid(n), role: 'user', blocks: [{ type: 'text', text: `message ${n}` }] });
const boundary = (n: number): MessageDto => ({ transcript_uuid: uuid(n), role: 'system', blocks: [{ type: 'compact_boundary', summary: '', messages_before: 10, messages_after: 2 }] });

test('initial replay retains only the latest compact and all later messages', () => {
  const rows = [message(1), boundary(2), message(3), boundary(4), message(5)];
  assert.deepEqual(recentTranscript(rows), rows.slice(3));
  assert.deepEqual(initialHistory(recentTranscript(rows)).before, { uuid: uuid(4) });
  assert.equal(initialHistory([message(1)]).before, null);
  const state = reduceEvent(emptyConversation(), { type: 'session_resumed', session_id: uuid(100), messages: rows } as any);
  assert.equal(state.items.length, 2);
});

test('100 and 600 persisted messages both start with the newest 60 visual rows', () => {
  for (const count of [100, 600]) {
    const rows = Array.from({ length: count }, (_, index) => message(index));
    const page = initialDisplayPage(rows);
    assert.deepEqual(page.messages, rows.slice(-60));
    assert.deepEqual(page.before, { uuid: uuid(count - 60) });
    assert.equal(rows.length, count);
  }
});

test('the visual cursor preserves deferred tool pairs and the compact marker', () => {
  const rows = Array.from({ length: 100 }, (_, index) => message(index));
  rows[35] = { ...message(35), role: 'assistant', blocks: [
    { type: 'tool_use', id: 'call', tool: 'Read', input_json: '{}', header: { verb: 'read', label: 'Read', title: 'Read' } },
  ] };
  rows[42] = { ...message(42), blocks: [
    { type: 'tool_result', id: 'call', tool: 'Read', result_json: '{}', is_error: false, display: { body_lines: 1, body: 'done' } },
  ] };
  assert.deepEqual(initialDisplayPage(rows), { messages: rows.slice(35), before: { uuid: uuid(35) } });
  rows[33] = boundary(33);
  const page = initialDisplayPage(rows.slice(0, 91));
  assert.deepEqual(page, { messages: rows.slice(33, 91), before: { uuid: uuid(33) } });
});

test('a 600-row single turn loads only the tail, even with no user anchor in the tail', () => {
  const rows = Array.from({ length: 600 }, (_, index) => ({ ...message(index), role: index ? 'assistant' : 'user' }));
  assert.deepEqual(initialDisplayPage(rows), { messages: rows.slice(-60), before: { uuid: uuid(540) } });
});

test('approved plans and resources stay available before older transcript pages are read', () => {
  const photo = `lingxi-history-image:${uuid(4)}:0:png`;
  const rows: MessageDto[] = [
    { role: 'assistant', blocks: [{ type: 'tool_use', id: 'write', tool: 'Write',
      input_json: '{"file_path":"/home/.lingxi/plans/old.md","content":"Historical plan body"}',
      header: { verb: 'create', label: 'Write', title: 'Write plan' } }] },
    { role: 'user', blocks: [{ type: 'tool_result', id: 'write', tool: 'Write', result_json: '{"large_ignored_field":"example"}',
      is_error: false, display: { body_lines: 1, body: 'written' } }] },
    { role: 'assistant', blocks: [{ type: 'tool_use', id: 'approved', tool: 'ExitPlanMode',
      input_json: '{}', header: { verb: 'plan', label: 'Plan', title: 'Submit plan' } }] },
    { role: 'user', blocks: [{ type: 'tool_result', id: 'approved', tool: 'ExitPlanMode',
      result_json: '{"model_content":"User has approved your plan."}', is_error: false, display: { body_lines: 1, body: 'approved' } }] },
    { role: 'user', transcript_uuid: uuid(4), images: [{ media_type: 'image/png', url: photo }],
      blocks: [{ type: 'text', text: '@"src/plan notes.md"\n\nOther history text' }] },
    ...Array.from({ length: 100 }, (_, index) => message(9 + index)),
  ];
  const tail = initialDisplayPage(rows).messages;
  const overview = historyOverview(rows.slice(0, -tail.length));
  assert.ok(JSON.stringify(overview).length < 1500);
  assert.ok(!JSON.stringify(overview).includes('Other history text'));
  const restored = [...overview, ...tail];
  const sessionId = uuid(800);
  const center = reduceRuntimeCenterEvent(emptyRuntimeCenterState(), {
    type: 'session_resumed', session_id: sessionId, mode: 'code', messages: restored,
  }, sessionId);
  const plan = conversationPlans(conversationFromMessages(tail).items, center.submittedPlanState.calls).find(plan => plan.id === 'approved');
  assert.equal(plan?.content, 'Historical plan body');
  assert.equal(plan?.status, 'approved');
  const resources = resourcesFromRestoredMessages(sessionId, restored);
  assert.ok(resources.some(resource => resource.url === photo));
  assert.ok(resources.some(resource => resource.path === 'src/plan notes.md'));
});

test('older pages preserve current item identities, streaming state and latest plan', () => {
  let state = conversationFromMessages([message(80)]);
  state = reduceEvent(state, { type: 'turn_started', turn: 1 } as any);
  state = reduceEvent(state, { type: 'text_delta', text: 'streaming' });
  const current = state.items.at(-1), currentIndex = state.openAssistantIndex;
  const prepended = prependHistory(state, [message(1), message(2)], 'first-page');
  assert.equal(prepended.items.at(-1), current);
  assert.equal(prepended.nextId, state.nextId);
  assert.equal(prepended.openAssistantIndex, currentIndex + 2);
  assert.equal(prepended.plan, state.plan);
  const streamed = reduceEvent(prepended, { type: 'text_delta', text: ' more' });
  assert.equal((streamed.items.at(-1) as any).text, 'streaming more');
  const second = prependHistory(streamed, [message(0)], 'second-page');
  assert.equal(new Set(second.items.map(item => item.id)).size, second.items.length);
  assert.equal(prependHistory(second, [message(0)], 'duplicate-page'), second);
});

test('a tool split across history pages retains its completed result and recovers its input', () => {
  const result: MessageDto = { role: 'user', transcript_uuid: uuid(2), blocks: [{ type: 'tool_result', id: 'tool1', tool: 'Read', result_json: '"done"', is_error: false, display: { body_lines: 1, body: 'done' } }] };
  const call: MessageDto = { role: 'assistant', transcript_uuid: uuid(1), blocks: [{ type: 'tool_use', id: 'tool1', tool: 'Read', input_json: '{"file_path":"a.ts"}', header: { verb: 'read', label: 'Read', title: 'Read a.ts', primary: 'a.ts' } as any }] };
  const state = prependHistory(conversationFromMessages([result]), [call], 'previous');
  assert.equal(state.items.length, 1);
  assert.equal((state.items[0] as any).status, 'done');
  assert.equal((state.items[0] as any).view.title, 'Read a.ts');
  assert.deepEqual((state.items[0] as any).nativeInput, { file_path: 'a.ts' });
  assert.deepEqual(new Set(transcriptRowUuids(state.items[0])), new Set([uuid(1), uuid(2)]));
  assert.equal(prependHistory(state, [call], 'repeated'), state);
});

test('history cursors reject invalid offsets and mismatched identity carriers', () => {
  assert.deepEqual(historyCursor({ uuid: uuid(1) }), { uuid: uuid(1) });
  for (const value of [{ uuid: 'bad' }, { uuid: uuid(1), offset: -1, identity: 'file' },
    { uuid: uuid(1), offset: 3 }, { uuid: uuid(1), offset: 4, identity: 'file', path: '/secret' }]) assert.throws(() => historyCursor(value));
});

test('an Agent result crossing the compact display cut recovers its name and child identity', () => {
  const result: MessageDto = { role: 'user', transcript_uuid: uuid(2), blocks: [{ type: 'tool_result', id: 'agent', tool: '', result_json: '{"agentId":"saved-child","status":"completed"}', is_error: false, display: { body_lines: 1, body: 'completed' } }] };
  const call: MessageDto = { role: 'assistant', transcript_uuid: uuid(1), blocks: [{ type: 'tool_use', id: 'agent', tool: 'Agent', input_json: '{"description":"Inspect"}', header: { verb: 'agent', label: 'Agent', title: 'Inspect' } }] };
  const state = prependHistory(conversationFromMessages([result]), [call], 'older');
  const item = state.items[0];
  assert.equal(item.type, 'tool');
  if (item.type !== 'tool') return;
  assert.equal(item.tool, 'Agent');
  assert.equal(item.agentId, 'saved-child');
  assert.deepEqual(item.nativeOutput, { agentId: 'saved-child', status: 'completed' });
});

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function loader() {
  const response = deferred<any>();
  const states = new Map([[uuid(100), { conversation: conversationFromMessages([boundary(10), message(11)]), history: initialHistory([boundary(10)]), runtimeCenter: emptyRuntimeCenterState() }]]);
  let reads = 0;
  const context: any = {
    readAhead: undefined, useCallback: (fn: unknown) => fn, Promise, prependHistory, messageFrom: String,
    addRuntimeResources, resourcesFromRestoredMessages, prependRuntimeHistory,
    activeSessionIdRef: { current: uuid(100) }, sessionLoadingRef: { current: false },
    runtimeStatesRef: { current: states }, historyFlights: { current: new Map() },
    updateRuntime: (id: string, update: (state: any) => any) => states.set(id, update(states.get(id))),
    host: { loadSessionHistory: () => { reads++; return response.promise; } },
  };
  const source = ts.createSourceFile('useBridge.ts', readFileSync('src/renderer/bridge/useBridge.ts', 'utf8'), ts.ScriptTarget.Latest, true);
  let initializer: ts.Expression | undefined;
  const visit = (node: ts.Node) => { if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'loadMoreHistory') initializer = node.initializer; ts.forEachChild(node, visit); };
  visit(source); assert.ok(initializer);
  runInNewContext(ts.transpileModule('globalThis.load = ' + initializer.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
  return { context, response, states, get reads() { return reads; } };
}

test('repeated top-scroll events share one request and prepend exactly once', async () => {
  const f = loader();
  const first = f.context.load(), second = f.context.load();
  assert.equal(first, second);
  await Promise.resolve(); assert.equal(f.reads, 1);
  f.response.resolve({ messages: [message(1)], before: null });
  await first;
  const state = f.states.get(uuid(100))!;
  assert.equal(state.conversation.items.length, 3);
  assert.equal(state.history.before, null);
  assert.equal(state.history.loading, false);
});

test('a late page from an obsolete resume cannot mutate the replacement transcript', async () => {
  const f = loader(), opening = f.context.load();
  await Promise.resolve();
  const replacement = { conversation: conversationFromMessages([message(500)]), history: initialHistory([boundary(20)]), runtimeCenter: emptyRuntimeCenterState() };
  f.states.set(uuid(100), replacement);
  f.response.resolve({ messages: [message(1)], before: null }); await opening;
  assert.equal(f.states.get(uuid(100)), replacement);
});

test('failed history requests retain their cursor and show a retryable error', async () => {
  const f = loader(), opening = f.context.load();
  f.response.reject(new Error('offline')); await opening;
  const state = f.states.get(uuid(100))!;
  assert.equal(state.history.before?.uuid, uuid(10));
  assert.equal(state.history.loading, false);
  assert.match(state.history.error ?? '', /offline/);
});

test('images restored from separate pages keep distinct resource identities', async () => {
  const image = (n: number): MessageDto => ({ ...message(n), images: [{ media_type: 'image/png', url: `data:image/png;base64,${n}` }] });
  const f = loader(), current = f.states.get(uuid(100))!;
  current.runtimeCenter = addRuntimeResources(current.runtimeCenter, resourcesFromRestoredMessages(uuid(100), [image(11)]));
  const pending = f.context.load();
  f.response.resolve({ messages: [image(1)], before: null }); await pending;
  const resources = f.states.get(uuid(100))!.runtimeCenter.resources;
  assert.equal(resources.length, 2);
  assert.notEqual(resources[0].id, resources[1].id);
});

test('loading an older approved plan restores its card without replacing the current approval', async () => {
  const f = loader(), current = f.states.get(uuid(100))!;
  current.runtimeCenter = reduceRuntimeCenterEvent(current.runtimeCenter, {
    type: 'tool_use_started', id: 'current-plan', tool: 'ExitPlanMode', input_json: '{"plan":"Current plan"}',
  } as any, uuid(100));
  const pending = f.context.load();
  f.response.resolve({ messages: [
    { role: 'assistant', transcript_uuid: uuid(1), blocks: [{ type: 'tool_use', id: 'old-plan', tool: 'ExitPlanMode', input_json: '{}', header: { verb: 'plan', label: 'Plan', title: 'Submit plan' } }] },
    { role: 'user', transcript_uuid: uuid(2), blocks: [{ type: 'tool_result', id: 'old-plan', tool: 'ExitPlanMode', result_json: '{"plan":"Historical plan","model_content":"User has approved your plan."}', is_error: false, display: { body: 'approved', body_lines: 1 } }] },
  ], before: null });
  await pending;
  const state = f.states.get(uuid(100))!;
  const plans = conversationPlans(state.conversation.items, state.runtimeCenter.submittedPlanState.calls);
  assert.equal(plans.find(plan => plan.id === 'old-plan')?.content, 'Historical plan');
  assert.equal(plans.find(plan => plan.id === 'old-plan')?.status, 'approved');
  assert.equal(state.runtimeCenter.submittedPlan?.id, 'current-plan');
  assert.equal(state.runtimeCenter.submittedPlanState.calls.at(-1)?.status, 'submitted');
  const repeated = prependRuntimeHistory(state.runtimeCenter, uuid(100), []);
  assert.equal(repeated, state.runtimeCenter);
});

test('loading a pre-compact plan call recovers the approved plan from the current tail result', async () => {
  const f = loader(), current = f.states.get(uuid(100))!;
  const result: MessageDto = { role: 'user', transcript_uuid: uuid(12), blocks: [{ type: 'tool_result', id: 'cross-plan', tool: '', result_json: '{"plan":"Plan read from a file","model_content":"User has approved your plan."}', is_error: false, display: { body: 'approved', body_lines: 1 } }] };
  current.conversation = conversationFromMessages([boundary(10), result]);
  current.runtimeCenter = reduceRuntimeCenterEvent(current.runtimeCenter, { type: 'session_resumed', session_id: uuid(100), messages: [boundary(10), result] } as any, uuid(100));
  const pending = f.context.load();
  f.response.resolve({ messages: [{ role: 'assistant', transcript_uuid: uuid(1), blocks: [{ type: 'tool_use', id: 'cross-plan', tool: 'ExitPlanMode', input_json: '{}', header: { verb: 'plan', label: 'Plan', title: 'Submit plan' } }] }], before: null });
  await pending;
  const state = f.states.get(uuid(100))!;
  const plan = conversationPlans(state.conversation.items, state.runtimeCenter.submittedPlanState.calls).find(plan => plan.id === 'cross-plan');
  assert.equal(plan?.content, 'Plan read from a file');
  assert.equal(plan?.status, 'approved');
  assert.equal(state.runtimeCenter.submittedPlan?.id, 'cross-plan');
});

test('upward scrolling prepares only one page and demand joins the in-flight read', async () => {
  const f = loader(), id = uuid(100), state = f.states.get(id)!;
  const ahead = historyReadAhead(id, state.history.before!, f.context.host.loadSessionHistory);
  f.context.readAhead = ahead;
  ahead.prepare();
  ahead.prepare();
  assert.equal(f.reads, 1);
  assert.equal(f.states.get(id), state);
  const loading = f.context.load();
  assert.equal(f.states.get(id)!.history.loading, true);
  f.response.resolve({ messages: [message(1)], before: null });
  await loading;
  assert.equal(f.reads, 1);
  assert.equal(f.states.get(id)!.conversation.items.length, 3);
});

test('a ready page skips loading feedback and cannot cross session or resume boundaries', async () => {
  const f = loader(), id = uuid(100), before = f.states.get(id)!.history.before!;
  const ahead = historyReadAhead(id, before, f.context.host.loadSessionHistory);
  f.context.readAhead = ahead;
  ahead.prepare();
  f.response.resolve({ messages: [message(1)], before: null });
  await Promise.resolve();
  assert.equal(ahead.take(uuid(101), before), undefined);
  assert.equal(ahead.take(id, { ...before }), undefined);
  const loading = f.context.load();
  assert.equal(f.states.get(id)!.history.loading, false);
  await loading;
  assert.equal(f.states.get(id)!.conversation.items.length, 3);
  assert.equal(f.reads, 1);
});

test('a failed speculative read is silent and the explicit request retries once', async () => {
  const f = loader(), id = uuid(100), state = f.states.get(id)!;
  const ahead = historyReadAhead(id, state.history.before!, async () => { throw new Error('busy'); });
  f.context.readAhead = ahead;
  ahead.prepare();
  await Promise.resolve();
  assert.equal(f.states.get(id), state);
  f.response.resolve({ messages: [message(1)], before: null });
  await f.context.load();
  assert.equal(f.reads, 1);
  assert.equal(f.states.get(id)!.conversation.items.length, 3);
});

test('a replacement cursor with the same session and UUID starts its own flight', async () => {
  const f = loader(), id = uuid(100);
  const obsolete = f.context.load();
  await Promise.resolve();
  const nextRead = deferred<any>();
  f.context.host.loadSessionHistory = () => nextRead.promise;
  f.states.set(id, { conversation: conversationFromMessages([message(500)]), history: initialHistory([boundary(10)]), runtimeCenter: emptyRuntimeCenterState() });
  const next = f.context.load();
  assert.notEqual(next, obsolete);
  f.response.resolve({ messages: [message(1)], before: null });
  await obsolete;
  assert.equal(f.context.load(), next, 'stale cleanup must not remove the newer request');
  nextRead.resolve({ messages: [message(2)], before: null });
  await next;
  assert.deepEqual(f.states.get(id)!.conversation.items.flatMap(transcriptRowUuids), [uuid(2), uuid(500)]);
});

test('a stale response disables repeat reads until a new resume', async () => {
  const f = loader();
  f.response.resolve({ stale: true });
  await f.context.load();
  assert.equal(f.states.get(uuid(100))!.history.stale, true);
  await f.context.load();
  assert.equal(f.reads, 1);
});

test('a pause expires a prepared page and a new gesture can prefetch again', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cursor = { uuid: uuid(30) };
  let calls = 0;
  const ahead = historyReadAhead(uuid(1), cursor, async () => ({ messages: [message(++calls)], before: null }));
  ahead.prepare(); await Promise.resolve();
  t.mock.timers.tick(30_001);
  ahead.prepare(); await Promise.resolve();
  assert.equal(calls, 2);
  const read = await ahead.take(uuid(1), cursor)?.page;
  assert.deepEqual(read, { messages: [message(2)], before: null });
});

test('cleanup cancels abandoned reads but never a read claimed by demand', async () => {
  const requests: string[] = [], cancelled: string[] = [];
  const cursor = { uuid: uuid(12) }, response = deferred<any>();
  const ahead = historyReadAhead(uuid(1), cursor, id => { requests.push(id); return response.promise; },
    async id => { cancelled.push(id); });
  ahead.prepare(); ahead.release(); ahead.prepare();
  const claimed = ahead.take(uuid(1), cursor);
  ahead.release();
  assert.equal(requests.length, 2);
  assert.deepEqual(cancelled, [requests[0]]);
  response.resolve({ messages: [], before: null });
  assert.deepEqual(await claimed?.page, { messages: [], before: null });
});

test('incremental prepend indexes survive branching, replays and new live events', () => {
  const tool: MessageDto = { role: 'user', transcript_uuid: uuid(999), blocks: [{
    type: 'tool_result', id: 'saved', tool: 'Read', result_json: '"done"', is_error: false, display: { body_lines: 1, body: 'done' },
  }] };
  const original = conversationFromMessages([tool]);
  let current = original;
  for (let i = 0; i < 500; i++) current = prependHistory(current, [message(i)], String(i));
  assert.equal(current.items.length, 501);
  assert.equal(current.toolIndex.saved, 500);
  assert.equal(original.toolIndex.saved, 0);
  assert.equal(prependHistory(current, [message(10)], 'duplicate'), current);
  const branch = prependHistory(original, [message(10)], 'other');
  assert.equal(branch.items.length, 2);
  assert.equal(branch.toolIndex.saved, 1);
  const live = reduceEvent(current, { type: 'tool_use_result', id: 'saved', tool: 'Read', is_error: false,
    result_json: '"changed"', display: { body_lines: 1, body: 'changed' } } as any);
  const after = prependHistory(live, [message(700)], 'after-live');
  assert.equal(after.toolIndex.saved, 501);
  assert.equal((after.items[501] as any).result.body, 'changed');
  assert.equal((original.items[0] as any).result.body, 'done');
});

test('backoff silences repeated wheel events and permits the next speculative read', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const before = { uuid: uuid(12) };
  let reads = 0;
  const slot = historyReadAhead(uuid(1), before, async () => {
    if (++reads === 1) throw new Error('busy');
    return { messages: [], before: null };
  });
  slot.prepare(); await Promise.resolve(); slot.prepare();
  assert.equal(reads, 1);
  t.mock.timers.tick(1001);
  slot.prepare(); await Promise.resolve();
  assert.equal(reads, 2);
  assert.equal(slot.take(uuid(1), before)?.ready, true);
});

test('a permanent page limit cannot retry the same cursor', async () => {
  const f = loader();
  f.response.resolve({ tooLarge: true });
  await f.context.load();
  await f.context.load();
  assert.equal(f.states.get(uuid(100))!.history.tooLarge, true);
  assert.equal(f.reads, 1);
});

test('plan-free history does not iterate merged items', () => {
  const items = new Proxy([], { get() { throw new Error('unexpected merged scan'); } });
  const state = emptyRuntimeCenterState();
  assert.equal(prependRuntimeHistory(state, uuid(1), [message(2)], items).submittedPlanState, state.submittedPlanState);
});
