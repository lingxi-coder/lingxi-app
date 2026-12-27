import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { ClientEvent, ModelDetailsDto } from '@lingxi/bridge-client';
import {
  beginTaskRefresh,
  emptyDesktopState,
  orderedTasks,
  reduceDesktopEvent,
  reduceDesktopEvents,
} from '../src/renderer/bridge/desktopState';

test('session and model events replace authoritative host state', () => {
  const sessions = [{
    uuid: 's1', title: 'First', modified_rfc3339: '2026-07-21T00:00:00Z', message_count: 3, path: '/tmp/s1.jsonl',
  }];
  const state = reduceDesktopEvents(emptyDesktopState(), [
    { type: 'session_list', sessions },
    { type: 'session_resumed', session_id: 's1', messages: [] },
    {
      type: 'model_list',
      models: ['openai/gpt-5.4', 'anthropic/claude-sonnet-5'],
      current: 'openai/gpt-5.4',
      details: [{ reference: 'openai/gpt-5.4', supports_fast_mode: true } as ModelDetailsDto],
    },
    { type: 'model_changed', model: 'anthropic/claude-sonnet-5' },
    { type: 'fast_mode_changed', enabled: true },
    { type: 'permission_mode_changed', mode: 'auto' },
  ]);
  assert.deepEqual(state.sessions, sessions);
  assert.equal(state.activeSessionId, 's1');
  assert.deepEqual(state.models, ['openai/gpt-5.4', 'anthropic/claude-sonnet-5']);
  assert.equal(state.modelDetails[0]?.supports_fast_mode, true);
  assert.equal(state.currentModel, 'anthropic/claude-sonnet-5');
  assert.equal(state.fastMode, true);
  assert.equal(state.permissionMode, 'auto');
});

test('model source companion carries the displayed logical model without replacing its route', () => {
  const listed = reduceDesktopEvent(emptyDesktopState(), {
    type: 'model_list',
    models: ['anthropic/known-route'],
    current: 'anthropic/known-route',
    current_model_source: 'claude-custom-2026',
  });
  assert.equal(listed.currentModel, 'anthropic/known-route');
  assert.equal(listed.currentModelSource, 'claude-custom-2026');

  const changed = reduceDesktopEvent(listed, {
    type: 'model_changed',
    model: 'anthropic/known-route',
    model_source: 'claude-custom-next',
  });
  assert.equal(changed.currentModel, 'anthropic/known-route');
  assert.equal(changed.currentModelSource, 'claude-custom-next');
});

test('a started session stays visible until the file-backed catalog catches up', () => {
  const started = reduceDesktopEvent(emptyDesktopState(), {
    type: 'session_started',
    session_id: 'fresh-session',
    mode: 'code',
  });

  assert.equal(started.activeSessionId, 'fresh-session');
  assert.deepEqual(started.sessions.map((session) => session.uuid), ['fresh-session']);
  assert.equal(started.sessions[0]?.message_count, 0);
  assert.equal(started.sessions[0]?.mode, 'code');
  assert.equal(started.sessions[0]?.path, '');

  const beforeFirstTurnPersists = reduceDesktopEvent(started, {
    type: 'session_list',
    sessions: [],
  });
  assert.deepEqual(beforeFirstTurnPersists.sessions.map((session) => session.uuid), ['fresh-session']);

  const durable = {
    uuid: 'fresh-session',
    title: 'First prompt',
    modified_rfc3339: '2026-08-26T12:00:00Z',
    message_count: 2,
    path: '/tmp/fresh-session.jsonl',
  };
  const afterFirstTurnPersists = reduceDesktopEvent(beforeFirstTurnPersists, {
    type: 'session_list',
    sessions: [durable],
  });
  assert.deepEqual(afterFirstTurnPersists.sessions, [durable]);
});

test('session_started preserves the engine-provided mode when present', () => {
  const started = reduceDesktopEvent(emptyDesktopState(), {
    type: 'session_started',
    session_id: 'chat-session',
    mode: 'chat',
  });

  assert.equal(started.sessions[0]?.mode, 'chat');
});

test('task rows, output and status updates remain correlated by id', () => {
  const events: ClientEvent[] = [
    {
      type: 'task_row',
      task: { task_id: 'b', task_type: 'agent', status: { type: 'running' }, description: 'Run B' },
    },
    {
      type: 'task_row',
      task: { task_id: 'a', task_type: 'agent', status: { type: 'pending' }, description: 'Run A' },
    },
    { type: 'task_output_chunk', task_id: 'b', content: 'line', total_lines: 1, truncated: false },
    { type: 'task_status_changed', task_id: 'b', status: { type: 'completed' } },
  ];
  const state = reduceDesktopEvents(emptyDesktopState(), events);
  assert.equal(state.tasks['b']?.status.type, 'completed');
  assert.equal(state.taskOutput['b']?.content, 'line');
  assert.deepEqual(orderedTasks(state).map((task) => task.task_id), ['a', 'b']);
});

test('unknown task status update is ignored without inventing mock rows', () => {
  const before = emptyDesktopState();
  const after = reduceDesktopEvent(before, {
    type: 'task_status_changed', task_id: 'missing', status: { type: 'failed' },
  });
  assert.equal(after, before);
});

test('slash command catalogs replace stale commands for initial and live updates', () => {
  const initial = reduceDesktopEvent(emptyDesktopState(), {
    type: 'slash_command_catalog',
    commands: [{ name: 'model', description: 'Switch model', source: 'builtin' }],
  });
  assert.deepEqual(initial.slashCommands.map((command) => command.name), ['model']);

  const changed = reduceDesktopEvent(initial, {
    type: 'commands_changed',
    commands: [{ name: 'review-pr', description: 'Review a pull request', source: 'plugin' }],
  });
  assert.deepEqual(changed.slashCommands.map((command) => command.name), ['review-pr']);
});

test('task refresh replaces stale rows and outputs instead of merging forever', () => {
  const populated = reduceDesktopEvents(emptyDesktopState(), [
    {
      type: 'task_row',
      task: { task_id: 'stale', task_type: 'agent', status: { type: 'running' }, description: 'Old task' },
    },
    { type: 'task_output_chunk', task_id: 'stale', content: 'old output', total_lines: 1, truncated: false },
  ]);

  const cleared = beginTaskRefresh(populated);
  assert.deepEqual(cleared.tasks, {});
  assert.deepEqual(cleared.taskOutput, {});

  const refreshed = reduceDesktopEvent(cleared, {
    type: 'task_row',
    task: { task_id: 'fresh', task_type: 'agent', status: { type: 'pending' }, description: 'New task' },
  });
  assert.deepEqual(Object.keys(refreshed.tasks), ['fresh']);
  assert.equal(refreshed.taskOutput['stale'], undefined);
});

test('permission events update the policy independently of planning', () => {
  const initial = emptyDesktopState();
  assert.equal(initial.permissionMode, 'default');
  for (const mode of ['default', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions'] as const) {
    const state = reduceDesktopEvent(initial, { type: 'permission_mode_changed', mode });
    assert.equal(state.permissionMode, mode);
    assert.equal(state.planActive, false);
  }
});

test('unknown permission mode events preserve the last confirmed desktop state', () => {
  const current = reduceDesktopEvent(emptyDesktopState(), { type: 'permission_mode_changed', mode: 'auto' });
  for (const mode of ['', 'PLAN', 'accept_edits', 'futureMode']) {
    assert.equal(reduceDesktopEvent(current, { type: 'permission_mode_changed', mode }), current);
  }
});

const SESSION_COST = { total_usd: 1, input_tokens: 10_000, output_tokens: 2_000, api_calls: 3, session_duration_secs: 60, formatted: '$1.00', by_account: [] };

test('session totals replace cumulative snapshots without double counting or per-call resets', () => {
  let state = reduceDesktopEvent(emptyDesktopState(), { type: 'cost_update', ...SESSION_COST });
  state = reduceDesktopEvent(state, { type: 'usage_update', input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 });
  assert.equal(state.lastCost?.input_tokens, 10_000);
  state = reduceDesktopEvent(state, { type: 'turn_ended', outcome: { type: 'end_turn' }, cost: { ...SESSION_COST, input_tokens: 12_000, output_tokens: 3_000 } });
  assert.equal(state.lastCost?.input_tokens, 12_000);
  assert.equal(state.lastCost?.output_tokens, 3_000);
  state = reduceDesktopEvent(state, { type: 'cost_update', ...state.lastCost! });
  assert.equal(state.lastCost?.input_tokens, 12_000);
});

test('a later cost total replaces account rows', () => {
  const first = [{
    attribution: { provider_id: 'anthropic', account_id: 'key-a', identity_generation: 1, auth_kind: 'api_key' },
    model: 'claude', total_nano_usd: 10, input_tokens: 2, output_tokens: 3,
    cache_read_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_tokens: 0, web_search_requests: 0, request_count: 1,
  }];
  const second = [{ ...first[0], attribution: { ...first[0].attribution, account_id: 'key-b' }, model: 'opus' }];
  let state = reduceDesktopEvent(emptyDesktopState(), {
    type: 'turn_ended', outcome: { type: 'end_turn' }, cost: { ...SESSION_COST, by_account: first },
  });
  assert.equal(state.lastCost?.by_account[0]?.attribution?.account_id, 'key-a');
  state = reduceDesktopEvent(state, { type: 'cost_update', ...SESSION_COST, input_tokens: 11_000, by_account: second });
  assert.equal(state.lastCost?.input_tokens, 11_000);
  assert.equal(state.lastCost?.by_account[0]?.attribution?.account_id, 'key-b');
  assert.equal(state.lastCost?.by_account[0]?.model, 'opus');
  state = reduceDesktopEvent(state, { type: 'cost_update', ...SESSION_COST });
  assert.deepEqual(state.lastCost?.by_account, []);
});

for (const type of ['session_started', 'session_resumed', 'session_ended'] as const) {
  test(`${type} clears another session's cost and status`, () => {
    const state = { ...emptyDesktopState(), lastCost: SESSION_COST, status: { session_id: 'old', input_tokens: 100, output_tokens: 20 } } as ReturnType<typeof emptyDesktopState>;
    const event = type === 'session_ended' ? { type } : type === 'session_resumed' ? { type, session_id: 'new', messages: [] } : { type, session_id: 'new', mode: 'code' as const };
    const next = reduceDesktopEvent(state, event as ClientEvent);
    assert.equal(next.lastCost, null);
    assert.equal(next.status, null);
  });
}


test('status refresh preserves the qualified route and source', () => {
  const reference = 'anthropic/claude-opus-4-7';
  const detail = { reference, context_budget: { policy: 'auto', effective_input_budget: 200000 } } as ModelDetailsDto;
  const listed = reduceDesktopEvent(emptyDesktopState(), {
    type: 'model_list', models: [reference], current: reference,
    current_model_source: 'selected-alias', details: [detail],
  });
  const snapshot = { model: 'claude-opus-4-7', session_id: 's', n_messages: 1,
    total_cost_usd: 0, input_tokens: 100, output_tokens: 10, n_mcp_connected: 0,
    n_mcp_total: 0, n_hooks: 0, n_agents: 0, started_at: '', cwd: '' };
  const refreshed = reduceDesktopEvent(listed, { type: 'status_snapshot', snapshot });
  assert.equal(refreshed.currentModel, reference);
  assert.equal(refreshed.currentModelSource, 'selected-alias');
  assert.equal(refreshed.modelDetails.find(row => row.reference === refreshed.currentModel)?.context_budget?.effective_input_budget, 200000);
  assert.deepEqual(refreshed.status, snapshot);
});


test('authoritative controls restore the displayed permission after runtime state resets', () => {
  for (const effective of ['default', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions'] as const) {
    const controls = { qualified_model: 'test/model',
      permission: { requested: 'auto' as const, effective, options: [] },
      reasoning: { requested: { type: 'automatic' as const }, effective: { type: 'automatic' as const },
        spec: { options: [], provider_default: { type: 'automatic' as const }, forced_reasoning: false, editable: false } },
      proactivity: { opted_in: true, selector_gate: true, selector_gate_ever_on: true,
        attachments_enabled: true, opt_in_available: true, level: 'default' as const } };
    const restored = reduceDesktopEvent(emptyDesktopState(), { type: 'conversation_controls_changed', controls });
    assert.equal(restored.permissionMode, effective);
    assert.equal(restored.planActive, false);
    assert.equal(restored.conversationControls, controls);
  }
});

test('session mode follows the started or resumed owner', () => {
  const original = { ...emptyDesktopState(), currentModel: 'provider/model', permissionMode: 'auto' as const, planActive: true };
  const resumed = reduceDesktopEvent(original, { type: 'session_resumed', session_id: 's1', mode: 'code', messages: [] });
  assert.deepEqual(resumed.sessionMode, { sessionId: 's1', active: 'code' });
  assert.equal(resumed.currentModel, original.currentModel);
  assert.equal(resumed.permissionMode, original.permissionMode);
  const nextSession = reduceDesktopEvent(resumed, { type: 'session_resumed', session_id: 's2', mode: 'chat', messages: [] });
  assert.deepEqual(nextSession.sessionMode, { sessionId: 's2', active: 'chat' });
});

test('an unknown effective mode in a controls snapshot does not replace the displayed mode', () => {
  const current = reduceDesktopEvent(emptyDesktopState(), { type: 'permission_mode_changed', mode: 'auto' });
  // Decode an actual wire-shaped payload because the nested handwritten DTO is
  // narrower than the engine's string field.
  const event: ClientEvent = JSON.parse(JSON.stringify({
    type: 'conversation_controls_changed',
    controls: {
      qualified_model: 'test/model',
      permission: { requested: 'auto', effective: 'futureMode', options: [] },
      reasoning: { requested: { type: 'automatic' }, effective: { type: 'automatic' },
        spec: { options: [], provider_default: { type: 'automatic' }, forced_reasoning: false, editable: false } },
    },
  }));
  const next = reduceDesktopEvent(current, event);
  assert.equal(next.permissionMode, current.permissionMode);
  assert.equal(next.planActive, false);
  assert.equal(next.conversationControls?.qualified_model, 'test/model');
});

test('task output uses overlapping line offsets, preserving partial lines, blank rows and task boundaries', () => {
  let state = emptyDesktopState();
  const chunk = (content: string, total_lines: number, task_id = 'x', truncated = false) => {
    state = reduceDesktopEvent(state, { type: 'task_output_chunk', task_id, content, total_lines, truncated });
    return state.taskOutput[task_id]!;
  };
  assert.equal(chunk('one\ntw', 2).nextOffset, 1);
  assert.equal(chunk('two', 2).content, 'one\ntwo');
  const unchanged = state;
  chunk('two', 2);
  assert.equal(state, unchanged);
  assert.equal(chunk('other\nfile', 2, 'y').nextOffset, 1);
  assert.equal(chunk('two\n\nfour', 4).content, 'one\ntwo\n\nfour');
  assert.equal(chunk('four\n', 5).content, 'one\ntwo\n\nfour\n');
  assert.equal(chunk('', 5).content, 'one\ntwo\n\nfour\n');
  assert.equal(state.taskOutput['y']?.content, 'other\nfile');
  assert.equal(chunk('replacement\nfirst', 2).content, 'replacement\nfirst');
  assert.equal(chunk('new', 6).nextOffset, 0, 'gap invalidates the line offset');
  assert.equal(chunk('truncated', 6, 'x', true).nextOffset, 0);
  assert.equal(chunk('', 0).content, '');
  state = beginTaskRefresh(state);
  assert.deepEqual(state.taskOutput, {});
});

test('task output retains a bounded tail without splitting surrogate pairs', () => {
  const limit = 256 * 1024;
  const state = reduceDesktopEvent(emptyDesktopState(), { type: 'task_output_chunk', task_id: 'x', total_lines: 2,
    content: 'header\n🙂' + 'b'.repeat(limit - 1), truncated: false });
  const row = state.taskOutput['x']!;
  assert.ok(row.truncated);
  assert.equal(row.content, 'b'.repeat(limit - 1));
  assert.equal(row.nextOffset, 1);
  const next = reduceDesktopEvent(state, { type: 'task_output_chunk', task_id: 'x', total_lines: 3,
    content: '🙂' + 'b'.repeat(limit - 1) + '\nlast', truncated: false });
  assert.equal(next.taskOutput['x']?.content.length, limit);
  assert.ok(next.taskOutput['x']?.content.endsWith('\nlast'));
});
