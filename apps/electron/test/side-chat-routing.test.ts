import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateClientCommand, assertCommandAllowedDuringTurn } from '../src/main/validation';
import { validateClientEvent } from '@lingxi/bridge-client';

const submit = (command: unknown) => ({ type: 'side_chat_submit', side_id: 'side-1', request_id: 'send-1', command_json: JSON.stringify(command) });

test('side commands retain admission correlation and work during a parent turn', () => {
  const create = validateClientCommand({ type: 'side_chat_create', request_id: 'create-1', initial_input: 'hello' });
  assert.doesNotThrow(() => assertCommandAllowedDuringTurn(create, true));
  for (const enabled of [true, false]) {
    const plan = submit({ type: 'set_plan_mode', enabled });
    assert.deepEqual(validateClientCommand(plan), plan);
    assert.throws(() => validateClientCommand(submit({ type: 'set_plan_mode', enabled, mode: 'bypassPermissions' })));
  }
  assert.deepEqual(validateClientCommand(submit({ type: 'cancel' })), submit({ type: 'cancel' }));
  assert.deepEqual(validateClientCommand(submit({ type: 'approve_permission', request_id: 7, response: { type: 'allow_once' } })), submit({ type: 'approve_permission', request_id: 7, response: { type: 'allow_once' } }));
});

test('Side Chat slash requests carry validated inline images to runtime admission', () => {
  const command = { type: 'run_slash_command', raw: '/model ready-model', images: [{ media_type: 'image/png', base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }] };
  assert.deepEqual(validateClientCommand(submit(command)), submit(command));
  const source = readFileSync(join(process.cwd(), 'src/renderer/bridge/useSideChats.ts'), 'utf8');
  assert.doesNotMatch(source, /run_slash_command'\s*&&\s*side\.images\.length/);
  assert.match(source, /sideCommandInput\(side\.draft, images\)/);
});

test('Side Chat hydration permits slash listings without admitting host listings', () => {
  for (const command of [
    { type: 'list_models' },
    { type: 'get_conversation_controls' },
    { type: 'refresh_listings', which: [{ type: 'slash_commands' }] },
  ]) {
    const validated = validateClientCommand(submit(command));
    assert.deepEqual(validated, submit(command));
    assert.doesNotThrow(() => assertCommandAllowedDuringTurn(validated, true));
  }
  for (const which of [
    [], [{ type: 'settings' }], [{ type: 'mcp' }], [{ type: 'skills' }],
    [{ type: 'status' }], [{ type: 'doctor' }], [{ type: 'agents' }], [{ type: 'hooks' }],
    [{ type: 'slash_commands' }, { type: 'settings' }],
    [{ type: 'slash_commands', extra: true }],
  ]) {
    assert.throws(() => validateClientCommand(submit({ type: 'refresh_listings', which })));
  }
  assert.throws(() => validateClientCommand(submit({ type: 'refresh_listings', which: [{ type: 'slash_commands' }], extra: true })));
});

test('side control cannot start authentication, persistence, nested sides or forbidden slash', () => {
  for (const type of ['login', 'logout', 'new_session', 'resume_session', 'update_settings', 'task_message', 'side_chat_create']) {
    assert.throws(() => validateClientCommand(submit({ type })), /not allowed/);
  }
  assert.throws(() => validateClientCommand(submit({ type: 'send_prompt', text: '/side nested', images: [] })), /nested/);
  assert.throws(() => validateClientCommand(submit({ type: 'run_slash_command', raw: '/loop do work', images: [] })), /main chat/);
  assert.throws(() => validateClientCommand({ ...submit({ type: 'cancel' }), request_id: undefined }), /request id/);
});

test('child event envelope preserves a valid side identity and rejects an empty side id', () => {
  const event = { type: 'side_chat_event', side_id: 'side-1', event_json: JSON.stringify({ type: 'error', message: 'side failure' }) };
  assert.deepEqual(validateClientEvent(event), event);
  assert.deepEqual(validateClientEvent({ type: 'side_chat_submitted', side_id: 'side-1', request_id: 'send-1' }), { type: 'side_chat_submitted', side_id: 'side-1', request_id: 'send-1' });
  assert.throws(() => validateClientEvent({ ...event, side_id: '' }), { message: 'invalid side chat id' });
  assert.throws(() => validateClientEvent({ ...event, side_id: 7 }), { message: 'invalid side chat id' });
});

test('Side Chat model checkpoints and restoration remain host-private', () => {
  assert.throws(() => validateClientCommand({ type: 'side_chat_restore', side_id: 'side-1', checkpoint_json: '{}', events_json: [] }));
  assert.throws(() => validateClientCommand(submit({ type: 'side_chat_restore', side_id: 'side-1', checkpoint_json: '{}', events_json: [] })));
});

test('dynamic commands require the matching child catalog and never enable nested sides', () => {
  const catalog = new Map([['side-1', new Set(['review-doc', 'side'])]]);
  const request = submit({ type: 'run_slash_command', raw: '/review-doc README', images: [], turn_id: 1 });
  assert.deepEqual(validateClientCommand(request, undefined, catalog), request);
  assert.throws(() => validateClientCommand({ ...request, side_id: 'side-2' }, undefined, catalog), /not allowed/);
  assert.throws(() => validateClientCommand(submit({ type: 'run_slash_command', raw: '/side', images: [] }), undefined, catalog), /not allowed/);
});

test('long-running side work is redirected before create, queued send and slash admission', () => {
  for (const text of ['/loop 5m check status', '/goal finish it', '请每隔10分钟检查状态', '持续监控构建', 'Monitor the job overnight']) {
    assert.throws(() => validateClientCommand({ type: 'side_chat_create', request_id: 'create', initial_input: text }), /main chat/);
    assert.throws(() => validateClientCommand(submit({ type: 'send_prompt', text, images: [] })), /main chat/);
  }
  assert.throws(() => validateClientCommand(submit({ type: 'run_slash_command', raw: '/cron add job' })), /main chat/);
  for (const text of ['解释一下定时任务怎么实现', '每分钟检查一次有什么问题？', 'Explain /goal', '检查这个函数', 'Fix the cron job test']) {
    assert.doesNotThrow(() => validateClientCommand(submit({ type: 'send_prompt', text, images: [] })));
  }
});
