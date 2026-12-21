/**
 * Wire-compatibility test: load the F1-08 golden snapshots (the canonical JSON
 * the Rust serde produces) and prove every one parses into the TypeScript wire
 * types. Rust declarations generate the envelopes; these golden examples and
 * the handwritten guards provide independent behavior and coverage evidence.
 * Every snapshot under each category is checked.
 */

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import type {
  ClientCommand,
  ClientError,
  ClientEvent,
  CronAutomationDto,
  MessageDto,
  PermissionRequest,
  PermissionResolved,
  TaskRowDto,
} from '../src/protocol.js';
import {
  ALL_CLIENT_COMMAND_TYPES,
  ALL_CLIENT_EVENT_TYPES,
} from '../src/protocolCoverage.js';
import { validateClientEvent, validateServerHello } from '../src/validation.js';
import {
  validateMediaConnectionResponse,
  validateMediaControlResponse,
  validateMediaDeviceResponse,
  validateMediaServiceRequest,
} from '../src/protocol.js';
import { runtimePath } from './runtimeSource.js';

const SNAP_ROOT = runtimePath('crates/client/snapshots');

function loadSnapshot<T>(category: string, name: string): T {
  const raw = readFileSync(join(SNAP_ROOT, category, name), 'utf8');
  return JSON.parse(raw) as T;
}

function listSnapshots(category: string): string[] {
  return readdirSync(join(SNAP_ROOT, category))
    .filter((f) => f.endsWith('.json'))
    .sort();
}

function assertSnapshotCoverage(category: string, files: string[], forbidden: string[] = []): void {
  assert.ok(files.length > 0, `expected ${category} snapshots to be non-empty`);
  for (const name of forbidden) {
    assert.ok(
      !files.includes(name),
      `${category} snapshot ${name} still exists after its protocol variant was removed`,
    );
  }
}

/**
 * The distinct `type` tag values actually carried by every golden under
 * `category` — read from each file's JSON CONTENT, never its filename.
 */
function typeTagsOnDisk(category: string): Set<string> {
  const tags = new Set<string>();
  for (const file of listSnapshots(category)) {
    const { type } = loadSnapshot<{ type: string }>(category, file);
    tags.add(type);
  }
  return tags;
}

// ── Generic structural helpers ───────────────────────────────────────────────

const isString = (v: unknown): v is string => typeof v === 'string';
const isNumber = (v: unknown): v is number => typeof v === 'number';
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';

function rec(v: unknown): Record<string, unknown> {
  assert.equal(typeof v, 'object');
  assert.notEqual(v, null);
  return v as Record<string, unknown>;
}

function exactObjectKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
  label = 'object',
): void {
  const keys = Object.keys(value).sort();
  const allowed = new Set([...required, ...optional]);
  for (const key of required) {
    assert.ok(key in value, `${label} is missing required key ${key}`);
  }
  for (const key of keys) {
    assert.ok(allowed.has(key), `${label} carries unknown key ${key}`);
  }
}

/** Assert an internally-tagged value carries exactly the expected `type` tag. */
function tag(v: unknown, expected: string): Record<string, unknown> {
  const o = rec(v);
  assert.equal(o['type'], expected, `expected type="${expected}", got "${String(o['type'])}"`);
  return o;
}

// ── Per-DTO validators (mirror the TS unions exactly) ─────────────────────────

function validatePromptMode(v: unknown): void {
  const o = rec(v);
  assert.ok(['normal', 'bash', 'memory', 'plan'].includes(o['type'] as string));
}

function validateListingKind(v: unknown): void {
  const o = rec(v);
  assert.ok(
    [
      'sessions',
      'models',
      'mcp',
      'skills',
      'hooks',
      'agents',
      'slash_commands',
      'memory',
      'status',
      'settings',
      'doctor',
      'tasks',
    ].includes(o['type'] as string),
  );
}

function validatePermissionResponse(v: unknown): void {
  const o = rec(v);
  assert.ok(['allow_once', 'allow_always', 'deny'].includes(o['type'] as string));
}

function validateSettingsDestination(v: unknown): void {
  assert.ok(['user', 'project', 'local'].includes(v as string), `unknown WritableScopeDto "${String(v)}"`);
}

function validateConfigurationAdminCommand(v: unknown): void {
  const command = rec(v);
  assert.ok(isString(command['action']));
  if ('operation_id' in command) assert.ok(isNumber(command['operation_id']));
  for (const key of ['target', 'scope', 'revision', 'payload_json']) {
    if (key in command) assert.ok(isString(command[key]));
  }
}

function validatePermissionBehavior(v: unknown): void {
  assert.ok(['allow', 'deny', 'ask'].includes(v as string), `unknown PermissionBehaviorDto "${String(v)}"`);
}

function validateMcpScope(v: unknown): void {
  assert.ok(['user', 'local', 'project'].includes(v as string), `unknown WritableScopeDto "${String(v)}"`);
}

function validateStringArray(v: unknown): void {
  assert.ok(Array.isArray(v));
  for (const item of v as unknown[]) assert.ok(isString(item));
}

function validateTaskStatus(v: unknown): void {
  const o = rec(v);
  assert.ok(
    ['pending', 'running', 'paused', 'completed', 'failed', 'cancelled'].includes(
      o['type'] as string,
    ),
  );
}

function validateTaskRow(v: unknown): void {
  const task = rec(v);
  assert.ok(
    isString(task['task_id']) &&
      isString(task['task_type']) &&
      isString(task['description']),
  );
  validateTaskStatus(task['status']);
  if ('can_resume' in task) assert.ok(isBool(task['can_resume']));
  if ('started_at_ms' in task) assert.ok(isNumber(task['started_at_ms']));
  if ('error' in task) assert.ok(isString(task['error']));
  if ('stage' in task) assert.ok(isString(task['stage']));
  if ('awaiting_plan_approval' in task) assert.equal(typeof task['awaiting_plan_approval'], 'boolean');
}

// Exercise an optional field omitted by some golden rows. The DTO itself is
// generated from the Rust struct.
test('validateTaskRow accepts a string stage value', () => {
  const withStage: TaskRowDto = {
    task_id: 'f00000001',
    task_type: 'local_fusion',
    status: { type: 'running' },
    description: '/fusion compare two approaches',
    stage: 'Running panels 2/3',
  };
  validateTaskRow(withStage);
  assert.equal(withStage.stage, 'Running panels 2/3');
});

// ── tool_display.rs — the pre-derived render model ────────────────────────────

const TOOL_VERBS = [
  'update', 'create', 'read', 'search', 'shell', 'output',
  'kill', 'fetch', 'task', 'todo', 'skill', 'generic',
];

const TOOL_ICONS = [
  'read', 'search', 'list', 'edit', 'terminal', 'globe', 'workflow',
  'list_checks', 'sparkles', 'plug', 'output', 'stop', 'wrench',
];

const SYNTAX_CLASSES = [
  'plain', 'keyword', 'type_name', 'function', 'string_lit', 'number',
  'comment', 'punctuation', 'operator', 'variable', 'constant', 'attribute',
];

const HEADLINE_KINDS = [
  'added', 'removed', 'added_removed', 'lines_read', 'lines_read_partial',
  'files_found', 'files_found_truncated', 'lines_found', 'matches_found',
  'interrupted', 'no_content', 'failed', 'plain',
];

const PLAN_TASK_STATES = ['pending', 'in_progress', 'completed'];

function validateToolHeader(v: unknown): void {
  const o = rec(v);
  assert.ok(TOOL_VERBS.includes(o['verb'] as string), `unknown ToolVerbDto "${String(o['verb'])}"`);
  if ('icon' in o) {
    assert.ok(TOOL_ICONS.includes(o['icon'] as string), `unknown ToolIconDto "${String(o['icon'])}"`);
  }
  assert.ok(isString(o['label']) && isString(o['title']));
  for (const opt of ['primary', 'qualifier']) {
    if (opt in o) assert.ok(isString(o[opt]));
  }
  if ('count' in o) assert.ok(isNumber(o['count']));
  if ('sub_line' in o) {
    const sub = rec(o['sub_line']);
    assert.ok(isString(sub['prefix']) && isString(sub['text']));
  }
}

function validateSessionAgent(v: unknown): void {
  const a = rec(v);
  assert.ok(
    isString(a['agent_id']) &&
      isString(a['name']) &&
      isString(a['agent_type']) &&
      isString(a['status']),
  );
  if ('model' in a) assert.ok(isString(a['model']));
  if ('model_profile' in a) assert.ok(isString(a['model_profile']));
  if ('latest_activity' in a) assert.ok(isString(a['latest_activity']));
  if ('updated_at_ms' in a) assert.ok(isNumber(a['updated_at_ms']));
}

function validateStructuredDiff(v: unknown): void {
  const o = rec(v);
  for (const opt of ['file_path', 'language']) {
    if (opt in o) assert.ok(isString(o[opt]));
  }
  assert.ok(
    isNumber(o['gutter_width']) &&
      isNumber(o['additions']) &&
      isNumber(o['removals']) &&
      isNumber(o['truncated_rows']),
  );
  assert.ok(Array.isArray(o['rows']));
  for (const row of o['rows'] as unknown[]) {
    const r = rec(row);
    assert.ok(['add', 'remove', 'context'].includes(r['kind'] as string));
    assert.ok(isNumber(r['line_no']) && isNumber(r['hunk']));
    if ('word_diffed' in r) assert.ok(isBool(r['word_diffed']));
    assert.ok(Array.isArray(r['segments']));
    for (const segment of r['segments'] as unknown[]) {
      const s = rec(segment);
      assert.ok(isString(s['text']));
      assert.ok(
        SYNTAX_CLASSES.includes(s['class'] as string),
        `unknown SyntaxClassDto "${String(s['class'])}"`,
      );
      if ('rgb' in s) assert.ok(isNumber(s['rgb']));
      for (const flag of ['bold', 'italic', 'underline', 'emph']) {
        if (flag in s) assert.ok(isBool(s[flag]));
      }
    }
  }
}

function validateToolResultDisplay(v: unknown): void {
  const o = rec(v);
  if ('headline' in o) assert.ok(isString(o['headline']));
  if ('headline_kind' in o) {
    assert.ok(
      HEADLINE_KINDS.includes(o['headline_kind'] as string),
      `unknown HeadlineKindDto "${String(o['headline_kind'])}"`,
    );
  }
  if ('headline_args' in o) {
    assert.ok(Array.isArray(o['headline_args']));
    for (const arg of o['headline_args'] as unknown[]) assert.ok(isNumber(arg));
  }
  if ('diff' in o) validateStructuredDiff(o['diff']);
  if ('body' in o) assert.ok(isString(o['body']));
  assert.ok(isNumber(o['body_lines']));
  for (const flag of ['body_truncated', 'collapsed']) {
    if (flag in o) assert.ok(isBool(o[flag]));
  }
}

function validatePlanTask(v: unknown): void {
  const o = rec(v);
  if ('id' in o) assert.ok(isString(o['id']));
  assert.ok(isString(o['subject']));
  if ('active_form' in o) assert.ok(isString(o['active_form']));
  assert.ok(
    PLAN_TASK_STATES.includes(o['state'] as string),
    `unknown PlanTaskStateDto "${String(o['state'])}"`,
  );
}

function validateMessageBlock(v: unknown): void {
  const o = rec(v);
  switch (o['type']) {
    case 'text':
      assert.ok(isString(o['text']));
      break;
    case 'thinking':
      assert.ok(isString(o['thinking']));
      if ('signature' in o) assert.ok(isString(o['signature']));
      break;
    case 'redacted_thinking':
      assert.ok(isString(o['data']));
      break;
    case 'compact_boundary':
      assert.ok(
        isNumber(o['messages_before']) &&
          isNumber(o['messages_after']) &&
          isString(o['summary']),
      );
      break;
    case 'tool_use':
      exactObjectKeys(
        o,
        ['type', 'id', 'tool', 'input_json', 'header'],
        [],
        'MessageBlockDto.tool_use',
      );
      assert.ok(isString(o['id']) && isString(o['tool']) && isString(o['input_json']));
      validateToolHeader(o['header']);
      break;
    case 'tool_result':
      exactObjectKeys(
        o,
        ['type', 'id', 'tool', 'result_json', 'is_error', 'display'],
        [],
        'MessageBlockDto.tool_result',
      );
      assert.ok(
        isString(o['id']) &&
          isString(o['tool']) &&
          isString(o['result_json']) &&
          isBool(o['is_error']),
      );
      validateToolResultDisplay(o['display']);
      break;
    default:
      assert.fail(`unknown MessageBlockDto type: ${String(o['type'])}`);
  }
}

function validateMessage(v: unknown): void {
  const m = v as MessageDto;
  const o = rec(m);
  assert.ok(isString(o['role']));
  assert.ok(Array.isArray(o['blocks']));
  for (const b of o['blocks'] as unknown[]) validateMessageBlock(b);
}

function validateSessionAgentMessageRow(v: unknown): void {
  const row = rec(v);
  exactObjectKeys(row, ['message_index', 'message_uuid', 'message'], ['api_error_json'], 'session-agent message row');
  assert.ok(Number.isSafeInteger(row['message_index']) && (row['message_index'] as number) >= 0);
  assert.ok(isString(row['message_uuid']));
  validateMessage(row['message']);
  if ('api_error_json' in row) {
    assert.ok(isString(row['api_error_json']));
    const parsed: unknown = JSON.parse(row['api_error_json'] as string);
    assert.ok(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed));
  }
}

function validateCost(v: unknown): void {
  const o = rec(v);
  assert.ok(
    isNumber(o['total_usd']) &&
      isNumber(o['input_tokens']) &&
      isNumber(o['output_tokens']) &&
      isNumber(o['api_calls']) &&
      isNumber(o['session_duration_secs']) &&
      isString(o['formatted']),
  );
}

function validateTurnRecoveryState(v: unknown): void {
  const o = rec(v);
  assert.ok(
    ['running', 'waiting_for_user', 'paused_recoverable', 'completed', 'failed', 'cancelled'].includes(
      o['type'] as string,
    ),
    `unknown TurnRecoveryStateDto "${String(o['type'])}"`,
  );
}

function validatePermissionMode(v: unknown): void {
  assert.ok(
    ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'].includes(
      v as string,
    ),
  );
}

function validateTypescriptLspMode(v: unknown): void {
  assert.ok(['auto', 'off', 'on'].includes(v as string));
}

function validateDisabledReason(v: unknown): void {
  const o = rec(v);
  assert.ok(isString(o['code']));
  if ('message' in o) assert.ok(isString(o['message']));
}

function validateImageRef(value: unknown): void {
  const image = rec(value);
  assert.ok(isString(image['media_type']));
  assert.ok(isString(image['base64']));
}

function validateReasoningSelection(v: unknown): void {
  const o = rec(v);
  switch (o['type']) {
    case 'automatic':
    case 'disabled':
    case 'enabled':
      break;
    case 'level':
      assert.ok(isString(o['id']));
      break;
    case 'token_budget':
      assert.ok(isNumber(o['tokens']));
      break;
    default:
      assert.fail(`unknown ReasoningSelectionDto type "${String(o['type'])}"`);
  }
}

function validateConversationControls(v: unknown): void {
  const o = rec(v);
  assert.ok(isString(o['qualified_model']));

  const permission = rec(o['permission']);
  validatePermissionMode(permission['requested']);
  validatePermissionMode(permission['effective']);
  assert.ok(Array.isArray(permission['options']));
  for (const option of permission['options'] as unknown[]) {
    const item = rec(option);
    validatePermissionMode(item['mode']);
    assert.ok(isBool(item['available']));
    if ('disabled_reason' in item) validateDisabledReason(item['disabled_reason']);
  }

  const reasoning = rec(o['reasoning']);
  validateReasoningSelection(reasoning['requested']);
  validateReasoningSelection(reasoning['effective']);

  const spec = rec(reasoning['spec']);
  assert.ok(Array.isArray(spec['options']));
  for (const option of spec['options'] as unknown[]) {
    const item = rec(option);
    validateReasoningSelection(item['selection']);
    assert.ok(isBool(item['persistable']));
  }
  if ('budget_range' in spec) {
    const range = rec(spec['budget_range']);
    assert.ok(isNumber(range['min_tokens']) && isNumber(range['max_tokens']));
  }
  validateReasoningSelection(spec['provider_default']);
  assert.ok(isBool(spec['forced_reasoning']) && isBool(spec['editable']));
  if ('disabled_reason' in spec) validateDisabledReason(spec['disabled_reason']);

  if ('proactivity' in o) {
    const proactivity = rec(o['proactivity']);
    exactObjectKeys(
      proactivity,
      ['opted_in', 'selector_gate', 'selector_gate_ever_on', 'attachments_enabled', 'opt_in_available', 'level'],
      [],
      'NativeProactivityControlStateDto',
    );
    for (const key of ['opted_in', 'selector_gate', 'selector_gate_ever_on', 'attachments_enabled', 'opt_in_available']) {
      assert.ok(isBool(proactivity[key]));
    }
    assert.ok(['ask', 'default', 'proactive'].includes(proactivity['level'] as string));
  }
}

function validateAskUserQuestionRequest(v: unknown): void {
  const o = rec(v);
  assert.ok(isNumber(o['request_id']));
  if ('timeout_secs' in o) assert.ok(isNumber(o['timeout_secs']));
  assert.ok(Array.isArray(o['questions']));
  for (const q of o['questions'] as unknown[]) {
    const question = rec(q);
    assert.ok(
      isString(question['question']) &&
        isString(question['header']) &&
        isBool(question['multi_select']),
    );
    assert.ok(Array.isArray(question['options']));
    for (const opt of question['options'] as unknown[]) {
      const option = rec(opt);
      assert.ok(isString(option['label']) && isString(option['description']));
      if ('preview' in option) assert.ok(isString(option['preview']));
    }
  }
}

function validateAttachment(v: unknown): void {
  const o = rec(v);
  switch (o['type']) {
    case 'nested_memory':
      assert.ok(isString(o['display_path']));
      break;
    default:
      assert.fail(`unknown AttachmentDto type: ${String(o['type'])}`);
  }
}

// ── AudioService DTO guards ─────────────────────────────────────────────────

function validateAudioIdentity(v: unknown): void {
  const o = rec(v);
  assert.ok(isString(o['id']) && Number.isSafeInteger(o['generation']) && Number.isSafeInteger(o['service_epoch']));
}

function validateAudioOperation(v: unknown): void {
  const o = rec(v);
  switch (o['type']) {
    case 'capture':
      exactObjectKeys(o, ['type', 'sample_rate_hz', 'format']);
      assert.ok(isNumber(o['sample_rate_hz']) && isString(o['format']));
      break;
    case 'start_recording':
      assert.ok(isNumber(o['sample_rate_hz']) && isString(o['format']));
      break;
    case 'play':
      exactObjectKeys(o, ['type', 'pcm_base64', 'sample_rate_hz']);
      assert.ok(isString(o['pcm_base64']) && isNumber(o['sample_rate_hz']));
      break;
    case 'stop_recording':
      assert.ok(isString(o['handle']));
      break;
    case 'listen':
      if ('language' in o) assert.ok(isString(o['language']));
      break;
    case 'synthesize':
    case 'speak':
      assert.ok(isString(o['text']));
      if ('language' in o) assert.ok(isString(o['language']));
      if ('rate' in o) assert.ok(isNumber(o['rate']));
      if ('voice' in o) assert.ok(isString(o['voice']));
      break;
    case 'status':
      if ('handle' in o) assert.ok(isString(o['handle']));
      break;
    case 'end_owner':
      break;
    default:
      assert.fail(`unknown AudioOperationDto type: ${String(o['type'])}`);
  }
}

function validateAudioErrorKind(v: unknown): void {
  assert.ok([
    'permission_denied', 'busy', 'cancelled', 'timeout', 'no_speech', 'not_recording',
    'unavailable', 'unsupported', 'model_missing', 'voice_missing', 'invalid_request',
    'synthesis_failed', 'native_failure', 'media_too_large',
  ].includes(String(v)), `unknown AudioErrorKindDto "${String(v)}"`);
}

function validateAudioResult(v: unknown): void {
  const o = rec(v);
  switch (o['type']) {
    case 'recording_started':
      assert.ok(isString(o['handle']));
      break;
    case 'recording':
      assert.ok(isString(o['audio_base64']) && isString(o['mime_type']));
      break;
    case 'transcript':
      assert.ok(isString(o['text']));
      if ('language' in o) assert.ok(isString(o['language']));
      if ('confidence' in o) assert.ok(isNumber(o['confidence']));
      break;
    case 'synthesized':
      assert.ok(isString(o['pcm_base64']) && isNumber(o['sample_rate_hz']));
      break;
    case 'playback_completed':
      assert.ok(isNumber(o['duration_ms']));
      break;
    case 'status': {
      const status = rec(o['status']);
      assert.ok(isBool(status['recording']) && isBool(status['playing']));
      break;
    }
    case 'owner_ended':
      break;
    case 'failed':
    case 'failed_without_resource': {
      const error = rec(o['error']);
      validateAudioErrorKind(error['kind']);
      assert.ok(isString(error['message']));
      break;
    }
    default:
      assert.fail(`unknown AudioOperationResultDto type: ${String(o['type'])}`);
  }
}

function validateAudioCapabilities(v: unknown): void {
  const o = rec(v);
  assert.ok(Number.isSafeInteger(o['service_epoch']) && (o['service_epoch'] as number) >= 0);
  assert.ok(Number.isSafeInteger(o['support_revision']) && (o['support_revision'] as number) >= 0);
  assert.ok(Number.isSafeInteger(o['max_payload_bytes']) && (o['max_payload_bytes'] as number) >= 0);
  assert.ok(Array.isArray(o['supported_operations']) && Array.isArray(o['readiness']));
  for (const operation of o['supported_operations']) assert.ok(['record', 'listen', 'synthesize', 'speak'].includes(String(operation)));
  for (const entry of o['readiness']) {
    const row = rec(entry);
    assert.ok(['record', 'listen', 'synthesize', 'speak'].includes(String(row['operation'])));
    assert.ok(['ready', 'needs_permission', 'busy', 'missing_model', 'unavailable'].includes(String(row['state'])));
  }
}

// ── ClientCommand ─────────────────────────────────────────────────────────────

function validateCronJob(v: unknown): void {
  const job = rec(v);
  for (const key of ['id', 'cron', 'prompt']) assert.ok(isString(job[key]));
  for (const key of ['recurring', 'durable', 'permanent']) assert.ok(isBool(job[key]));
  assert.ok(isNumber(job['created_at']));
  for (const key of ['last_fired_at', 'expires_at', 'next_run_at']) if (job[key] != null) assert.ok(isNumber(job[key]));
  if (job['automation'] != null) validateCronAutomation(job['automation']);
}
function validateCronAutomation(v: unknown): void {
  const config = rec(v);
  assert.equal(config['version'], 2);
  assert.ok(['active', 'paused', 'completed'].includes(String(config['status'])));
  assert.ok(['new_session', 'selected_session', 'task_session'].includes(String(config['runMode'])));
  assert.ok(['all', 'failed', 'none'].includes(String(config['notificationPolicy'])));
  assert.ok(isString(config['model'])); validateReasoningSelection(config['reasoning']);
  for (const key of [
    'sessionMode', 'sessionScopeKey',
    'targetSessionId', 'targetSessionTranscriptPath', 'targetSessionMode', 'targetSessionScopeKey',
    'ownedSessionId', 'ownedSessionTranscriptPath', 'ownedSessionMode', 'ownedSessionScopeKey',
  ]) if (config[key] != null) assert.ok(isString(config[key]));
  if (config['runs'] != null) {
    assert.ok(Array.isArray(config['runs']));
    for (const value of config['runs'] as unknown[]) {
      const run = rec(value);
      assert.ok(isString(run['id']) && isString(run['taskId']) && isNumber(run['scheduledAt']));
      assert.ok(['queued', 'running', 'succeeded', 'failed', 'cancelled', 'interrupted'].includes(String(run['status'])));
      assert.ok(isString(run['model'])); validateReasoningSelection(run['reasoning']);
      for (const key of ['sessionId', 'sessionTranscriptPath', 'sessionMode', 'sessionScopeKey']) {
        if (run[key] != null) assert.ok(isString(run[key]));
      }
    }
  }
}

function validateCommand(name: string, v: unknown): void {
  const c = v as ClientCommand;
  const o = rec(c);
  switch (o['type']) {
    case 'update_prompt_suggestion_context':
      exactObjectKeys(o, ['type', 'session_id', 'focus', 'input_empty', 'pending_permission', 'elicitation_active']);
      assert.ok(isString(o['session_id']));
      assert.ok(['focused', 'blurred', 'unknown'].includes(o['focus'] as string));
      for (const key of ['input_empty', 'pending_permission', 'elicitation_active']) assert.equal(typeof o[key], 'boolean');
      break;
    case 'prompt_suggestion_feedback':
      exactObjectKeys(o, ['type', 'session_id', 'uuid', 'action']);
      assert.ok(isString(o['session_id']) && isString(o['uuid']));
      assert.ok(['shown', 'accepted', 'dismissed'].includes(o['action'] as string));
      break;
    case 'record_prompt_suggestion_submission':
      exactObjectKeys(o, ['type', 'text']);
      assert.ok(isString(o['text']));
      break;
    case 'side_chat_restore':
      exactObjectKeys(o, ['type', 'side_id', 'checkpoint_json', 'events_json']);
      assert.ok(isString(o['side_id']) && isString(o['checkpoint_json']));
      validateStringArray(o['events_json']);
      break;
    case 'side_chat_create':
      exactObjectKeys(o, ['type', 'request_id'], ['initial_input']);
      assert.ok(isString(o['request_id']));
      if (o['initial_input'] !== undefined) assert.ok(isString(o['initial_input']));
      break;
    case 'side_chat_list':
      exactObjectKeys(o, ['type']);
      break;
    case 'side_chat_get':
    case 'side_chat_end':
      exactObjectKeys(o, ['type', 'side_id']);
      assert.ok(isString(o['side_id']));
      break;
    case 'side_chat_submit':
      exactObjectKeys(o, ['type', 'side_id', 'request_id', 'command_json']);
      assert.ok(isString(o['side_id']) && isString(o['request_id']) && isString(o['command_json']));
      break;
    case 'ui_attach':
      assert.ok(['desktop', 'mobile', 'vscode'].includes(o['surface'] as string));
      assert.ok(isString(o['client_id']));
      break;
    case 'ui_detach':
      assert.ok(isString(o['client_id']));
      break;
    case 'ui_client_module':
      exactObjectKeys(o, ['type', 'request_id', 'plugin']);
      assert.ok(isString(o['request_id']) && isString(o['plugin']));
      break;
    case 'ui_render':
    case 'ui_message':
    case 'ui_client_fault':
    case 'ui_client_press':
    case 'ui_press':
    case 'ui_input':
    case 'ui_select':
      assert.ok(isString(o['request_id']) && isString(o['request_json']));
      rec(JSON.parse(o['request_json'] as string));
      break;
    case 'ui_client_operation':
      assert.ok(isString(o['request_id']) && isString(o['operation_json']));
      rec(JSON.parse(o['operation_json'] as string));
      break;
    case 'send_audio_prompt':
      for (const field of ['session_id', 'profile_id', 'model', 'text', 'wav_base64']) {
        assert.ok(isString(o[field]));
      }
      assert.ok(isNumber(o['turn_id']));
      assert.equal(Buffer.from(o['wav_base64'] as string, 'base64').toString('ascii', 0, 4), 'RIFF');
      break;
    case 'send_prompt':
      assert.ok(isString(o['text']));
      assert.ok(Array.isArray(o['images']));
      for (const img of o['images'] as unknown[]) {
        const i = rec(img);
        assert.ok(isString(i['media_type']) && isString(i['base64']));
      }
      if ('prompt_mode' in o) validatePromptMode(o['prompt_mode']);
      if ('turn_id' in o) assert.ok(isNumber(o['turn_id']));
      break;
    case 'cancel':
      if ('turn_id' in o) assert.ok(isNumber(o['turn_id']));
      break;
    case 'attach_turn':
      assert.ok(isNumber(o['turn_id']));
      if ('after_sequence' in o) assert.ok(isNumber(o['after_sequence']));
      break;
    case 'resume_turn':
      assert.ok(isNumber(o['turn_id']));
      break;
    case 'pause_turn':
      assert.ok(isNumber(o['turn_id']) && isString(o['reason']));
      break;
    case 'approve_permission':
      assert.ok(isNumber(o['request_id']));
      validatePermissionResponse(o['response']);
      break;
    case 'deny_permission':
      assert.ok(isNumber(o['request_id']));
      break;
    case 'approve_computer_access':
      assert.ok(isNumber(o['request_id']));
      {
        const response = rec(o['response']);
        assert.ok(Array.isArray(response['granted_apps']));
        for (const label of response['granted_apps'] as unknown[]) assert.ok(isString(label));
        assert.ok(
          typeof response['clipboard_read'] === 'boolean' &&
            typeof response['clipboard_write'] === 'boolean' &&
            typeof response['system_key_combos'] === 'boolean',
        );
      }
      break;
    case 'deny_computer_access':
      assert.ok(isNumber(o['request_id']));
      break;
    case 'answer_ask_user_question':
      assert.ok(isNumber(o['request_id']));
      {
        const answers = rec(o['answers']);
        for (const [question, answer] of Object.entries(answers)) {
          assert.ok(isString(question) && isString(answer));
        }
      }
      break;
    case 'cancel_ask_user_question':
      assert.ok(isNumber(o['request_id']));
      break;
    case 'provider_accounts':
      assert.ok(isNumber(o['operation_id']) && isString(o['action']) && isString(o['request_json']));
      break;
    case 'set_plan_mode':
      assert.ok(isBool(o['enabled']));
      break;
    case 'set_permission_mode':
      validatePermissionMode(o['mode']);
      break;
    case 'initialize_proactivity':
      if ('proactivity' in o) assert.ok(isBool(o['proactivity']));
      if ('reinitialize' in o) assert.ok(isBool(o['reinitialize']));
      break;
    case 'set_proactivity_level':
      assert.ok(['ask', 'default', 'proactive'].includes(o['level'] as string));
      if ('offer_bypass' in o) assert.ok(isBool(o['offer_bypass']));
      break;
    case 'set_typescript_lsp_mode':
      validateTypescriptLspMode(o['mode']);
      break;
    case 'cron_run_started':
      assert.ok(isString(o['run_id']) && isString(o['session_id'])
        && isString(o['transcript_path']) && isString(o['session_mode']));
      if (o['session_scope_key'] != null) assert.ok(isString(o['session_scope_key']));
      break;
    case 'scheduled_run_turn':
      assert.ok(isString(o['run_id']) && isString(o['prompt']) && isString(o['model']));
      validateReasoningSelection(o['reasoning']);
      break;
    case 'cron_run_completed':
      assert.ok(isString(o['run_id']));
      for (const key of ['session_id', 'summary', 'error']) if (o[key] != null) assert.ok(isString(o[key]));
      break;
    case 'cron_manage': {
      assert.ok(isString(o['request_id']));
      const request = o['request'] as Record<string, unknown>;
      assert.ok(['list', 'create', 'update', 'delete', 'pause', 'resume', 'complete', 'history', 'prune_history'].includes(request['action'] as string));
      if (request['automation'] != null) validateCronAutomation(request['automation']);
      for (const key of ['id', 'cron', 'prompt']) if (key in request) assert.ok(isString(request[key]));
      for (const key of ['recurring', 'durable']) if (key in request) assert.equal(typeof request[key], 'boolean');
      break;
    }
    case 'set_model':
      assert.ok(isString(o['model']));
      break;
    case 'list_models':
      break;
    case 'get_conversation_controls':
      break;
    case 'set_reasoning_selection':
      validateReasoningSelection(o['selection']);
      break;
    case 'set_fast_mode':
      assert.ok(isBool(o['enabled']));
      break;
    case 'run_slash_command':
      assert.ok(isString(o['raw']));
      assert.ok(Array.isArray(o['images']));
      for (const image of o['images'] as unknown[]) validateImageRef(image);
      if ('turn_id' in o) assert.ok(isNumber(o['turn_id']));
      break;
    case 'refresh_listings':
      assert.ok(Array.isArray(o['which']));
      for (const k of o['which'] as unknown[]) validateListingKind(k);
      break;
    case 'list_session_agents':
      break;
    case 'load_session_agent_transcript':
      assert.ok(isString(o['agent_id']));
      break;
    case 'new_session':
      assert.ok(['chat', 'code'].includes(String(o['mode'])));
      if ('cwd' in o) assert.ok(isString(o['cwd']));
      if ('model' in o) assert.ok(isString(o['model']));
      break;
    case 'resume_session':
      assert.ok(['chat', 'code'].includes(String(o['expected_mode'])));
      assert.ok(isString(o['session_id']));
      if ('cwd' in o) assert.ok(isString(o['cwd']));
      break;
    case 'list_sessions':
      if (o['mode'] != null) assert.ok(['chat', 'code'].includes(String(o['mode'])));
      if ('limit' in o) assert.ok(isNumber(o['limit']));
      break;
    case 'prepare_session_handoff':
      exactObjectKeys(o, ['type', 'request_id', 'target_mode']);
      assert.ok(isString(o['request_id']));
      assert.ok(['chat', 'code'].includes(String(o['target_mode'])));
      break;
    case 'cancel_session_handoff':
    case 'retry_session_handoff':
      exactObjectKeys(o, ['type', 'request_id']);
      assert.ok(isString(o['request_id']));
      break;
    case 'get_context_manifest':
      exactObjectKeys(o, ['type']);
      break;
    case 'fork_session':
      assert.ok(
        isString(o['session_id']) &&
          ['chat', 'code'].includes(String(o['target_mode'])),
      );
      break;
    case 'ui_attach':
      exactObjectKeys(o, ['type', 'surface', 'client_id'], [], `command snapshot ${name}`);
      assert.ok(['desktop', 'mobile', 'vscode'].includes(String(o['surface'])));
      assert.ok(isString(o['client_id']));
      break;
    case 'ui_detach':
      exactObjectKeys(o, ['type', 'client_id'], [], `command snapshot ${name}`);
      assert.ok(isString(o['client_id']));
      break;
    case 'ui_client_module':
      exactObjectKeys(o, ['type', 'request_id', 'plugin'], [], `command snapshot ${name}`);
      assert.ok(isString(o['request_id']) && isString(o['plugin']));
      break;
    case 'ui_client_operation':
      exactObjectKeys(o, ['type', 'request_id', 'operation_json'], [], `command snapshot ${name}`);
      assert.ok(isString(o['request_id']) && isString(o['operation_json']));
      break;
    case 'ui_client_fault':
    case 'ui_client_press':
    case 'ui_input':
    case 'ui_message':
    case 'ui_press':
    case 'ui_render':
    case 'ui_select':
      exactObjectKeys(o, ['type', 'request_id', 'request_json'], [], `command snapshot ${name}`);
      assert.ok(isString(o['request_id']) && isString(o['request_json']));
      break;
    case 'force_compact':
    case 'clear_session':
    case 'request_exit':
      break;
    case 'task_list':
      if ('request_id' in o) assert.ok(isString(o['request_id']));
      if ('status_filter' in o) validateTaskStatus(o['status_filter']);
      break;
    case 'task_output':
      assert.ok(isString(o['task_id']) && isNumber(o['offset']));
      break;
    case 'task_stop':
      assert.ok(isString(o['task_id']));
      break;
    case 'task_message':
      assert.ok(isString(o['task_id']) && isString(o['message']));
      break;
    case 'resume_workflow':
      assert.ok(isString(o['task_id']));
      break;
    case 'update_settings':
      validateSettingsDestination(o['destination']);
      assert.ok(isString(o['patch_json']));
      break;
    case 'update_prompt_suggestion_context':
      exactObjectKeys(o, ['type', 'session_id', 'focus', 'input_empty', 'pending_permission', 'elicitation_active'], [], `command snapshot ${name}`);
      assert.ok(isString(o['session_id']) && isString(o['focus']));
      assert.ok(isBool(o['input_empty']) && isBool(o['pending_permission']) && isBool(o['elicitation_active']));
      break;
    case 'prompt_suggestion_feedback':
      exactObjectKeys(o, ['type', 'session_id', 'uuid', 'action'], [], `command snapshot ${name}`);
      assert.ok(isString(o['session_id']) && isString(o['uuid']) && isString(o['action']));
      break;
    case 'record_prompt_suggestion_submission':
      exactObjectKeys(o, ['type', 'text'], [], `command snapshot ${name}`);
      assert.ok(isString(o['text']));
      break;
    case 'update_permission_rules':
      validateSettingsDestination(o['destination']);
      validatePermissionBehavior(o['behavior']);
      validateStringArray(o['add']);
      validateStringArray(o['remove']);
      break;
    case 'set_default_permission_mode':
      validateSettingsDestination(o['destination']);
      assert.ok(isString(o['mode']));
      break;
    case 'update_workspace_directories':
      validateSettingsDestination(o['destination']);
      validateStringArray(o['add']);
      validateStringArray(o['remove']);
      break;
    case 'upsert_mcp_server':
      validateMcpScope(o['scope']);
      assert.ok(isString(o['name']) && isString(o['config_json']));
      break;
    case 'remove_mcp_server':
      validateMcpScope(o['scope']);
      assert.ok(isString(o['name']));
      break;
    case 'update_prompt_suggestion_context':
      assert.ok(isString(o['session_id']));
      assert.ok(['focused', 'blurred', 'unknown'].includes(o['focus'] as string));
      for (const key of ['input_empty', 'pending_permission', 'elicitation_active']) assert.ok(isBool(o[key]));
      break;
    case 'prompt_suggestion_feedback':
      assert.ok(isString(o['session_id']) && isString(o['uuid']));
      assert.ok(['shown', 'accepted', 'dismissed'].includes(o['action'] as string));
      break;
    case 'record_prompt_suggestion_submission':
      assert.ok(isString(o['text']));
      break;
    case 'decision_configuration_changed':
      exactObjectKeys(o, ['type', 'configured']);
      assert.ok(isBool(o['configured']));
      break;
    case 'decision_response':
    case 'data_response':
      exactObjectKeys(o, ['type', 'request_id', 'result_json']);
      assert.ok(isString(o['request_id']) && isString(o['result_json']));
      break;
    case 'skill_admin':
    case 'mcp_admin':
    case 'plugin_admin':
    case 'hook_admin':
    case 'fusion_admin':
      validateConfigurationAdminCommand(o['command']);
      break;
    case 'get_audio_session_context':
      exactObjectKeys(o, ['type', 'request_id']);
      assert.ok(isString(o['request_id']));
      break;
    case 'stop_realtime_audio':
      exactObjectKeys(o, ['type']);
      break;
    case 'start_realtime_audio':
      exactObjectKeys(o, ['type', 'request_json']);
      assert.ok(isString(o['request_json']));
      break;
    case 'realtime_audio_input':
      exactObjectKeys(o, ['type', 'input_json']);
      assert.ok(isString(o['input_json']));
      break;
    case 'audio_response':
      validateAudioIdentity(o['identity']);
      validateAudioResult(o['result']);
      break;
    case 'update_audio_capabilities':
      validateAudioCapabilities(o['capabilities']);
      break;
    case 'refresh_provider_catalog':
      exactObjectKeys(o, ['type', 'trigger'], [], `command snapshot ${name}`);
      assert.ok(isString(o['trigger']));
      break;
    case 'update_media_session_modes': {
      exactObjectKeys(o, ['type', 'modes']);
      assert.ok(Array.isArray(o['modes']) && o['modes'].length <= 3);
      const modes = o['modes'] as unknown[];
      for (const mode of modes) {
        assert.ok(mode === 'audio' || mode === 'video' || mode === 'audio_video');
      }
      assert.equal(new Set(modes).size, modes.length, 'media session modes must be unique');
      break;
    }
    case 'media_service_request':
      exactObjectKeys(o, ['type', 'request'], [], `command snapshot ${name}`);
      assert.deepEqual(validateMediaServiceRequest(o['request']), o['request']);
      break;
    case 'media_connection_response':
      exactObjectKeys(o, ['type', 'response'], [], `command snapshot ${name}`);
      assert.deepEqual(validateMediaConnectionResponse(o['response']), o['response']);
      break;
    case 'media_device_response':
      exactObjectKeys(o, ['type', 'response'], [], `command snapshot ${name}`);
      assert.deepEqual(validateMediaDeviceResponse(o['response']), o['response']);
      break;
    case 'media_control_response':
      exactObjectKeys(o, ['type', 'response'], [], `command snapshot ${name}`);
      assert.deepEqual(validateMediaControlResponse(o['response']), o['response']);
      break;
    case 'side_chat_restore':
      exactObjectKeys(o, ['type', 'side_id', 'checkpoint_json', 'events_json']);
      assert.ok(isString(o['side_id']) && isString(o['checkpoint_json']));
      validateStringArray(o['events_json']);
      break;
    case 'side_chat_create':
      exactObjectKeys(o, ['type', 'request_id'], ['initial_input'], `command snapshot ${name}`);
      assert.ok(isString(o['request_id']));
      if ('initial_input' in o) assert.ok(isString(o['initial_input']));
      break;
    case 'side_chat_list':
      exactObjectKeys(o, ['type'], [], `command snapshot ${name}`);
      break;
    case 'side_chat_get':
    case 'side_chat_end':
      exactObjectKeys(o, ['type', 'side_id'], [], `command snapshot ${name}`);
      assert.ok(isString(o['side_id']));
      break;
    case 'side_chat_submit': {
      exactObjectKeys(o, ['type', 'side_id', 'request_id', 'command_json'], [], `command snapshot ${name}`);
      assert.ok(isString(o['side_id']) && isString(o['request_id']) && isString(o['command_json']));
      const nested = rec(JSON.parse(o['command_json'] as string));
      assert.ok(!String(nested['type']).startsWith('side_chat_'), 'nested command must not recursively manage side chats');
      validateCommand(`${name} nested command`, nested);
      break;
    }
    default:
      assert.fail(`snapshot ${name}: unknown ClientCommand type "${String(o['type'])}"`);
  }
}

// ── ClientEvent ───────────────────────────────────────────────────────────────

function validateEvent(name: string, v: unknown): void {
  const e = v as ClientEvent;
  const o = rec(e);
  switch (o['type']) {
    case 'terminal_api_error':
      exactObjectKeys(o, ['type', 'terminal_reason', 'stop_reason'], ['api_error_status'], `event snapshot ${name}`);
      if ('api_error_status' in o) {
        assert.ok(Number.isSafeInteger(o['api_error_status']) && (o['api_error_status'] as number) >= 0);
      }
      assert.ok(isString(o['terminal_reason']) && isString(o['stop_reason']));
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'query_model_change':
    case 'visualization_block':
    case 'assistant_block_start':
    case 'assistant_block_identity':
    case 'tombstone':
    case 'refusal_continuation':
    case 'user_transcript_row_identity':
    case 'assistant_transcript_row_uuids':
    case 'ui_control_result':
    case 'ui_invalidate':
      assert.equal(validateClientEvent(v).type, o['type']);
      break;
    case 'ui_client_frame':
      // The Rust DTO stores opaque JSON; these serde fixtures exercise that
      // envelope. ui-runtime.test.ts checks valid VM payloads and rejects
      // malformed revisions through the production validator.
      exactObjectKeys(o, ['type', 'runtime_id', 'frame_json']);
      assert.ok(isString(o['runtime_id']) && isString(o['frame_json']));
      rec(JSON.parse(o['frame_json'] as string));
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'error':
      tag(o['kind'], (rec(o['kind'])['type']) as string);
      assert.ok(
        ['transport', 'protocol', 'server', 'max_turns', 'rejected', 'internal'].includes(
          rec(o['kind'])['type'] as string,
        ),
      );
      assert.ok(isString(o['message']));
      break;
    case 'system_notice':
      assert.ok(isString(o['message']) && isBool(o['is_error']));
      break;
    case 'workspace_changed': {
      const state = rec(o['state']);
      assert.ok(isString(state['session_id']) && isString(state['cwd']) && isString(state['project_root']));
      assert.ok(Array.isArray(state['additional_directories']) && state['additional_directories'].every(isString));
      assert.ok(isString(state['transcript_path']));
      break;
    }
    case 'session_storage_state':
      assert.ok(isBool(o['disk_full']));
      break;
    case 'ui_log':
      assert.ok(isString(o['plugin']) && isString(o['text']));
      break;
    case 'ui_toast':
      assert.ok(isString(o['plugin']) && isString(o['text']) && isNumber(o['timeout_ms']));
      break;
    case 'ui_status':
      assert.ok(isString(o['plugin']) && (o['text'] === null || isString(o['text'])));
      break;
    case 'ui_notify':
      assert.ok(isString(o['plugin']) && isString(o['text']));
      break;
    case 'ask_user_question':
      validateAskUserQuestionRequest(o['request']);
      break;
    case 'ask_user_question_resolved':
      assert.ok(isNumber(o['request_id']));
      break;
    case 'permission_request_resolved':
      assert.ok(isNumber(o['request_id']));
      assert.ok(
        ['approved', 'denied', 'cancelled', 'expired'].includes(String(o['resolution'])),
      );
      break;
    case 'attachment':
      validateAttachment(o['attachment']);
      break;
    case 'commands_changed':
      assert.ok(Array.isArray(o['commands']));
      for (const cmd of o['commands'] as unknown[]) {
        const s = rec(cmd);
        assert.ok(isString(s['name']) && isString(s['description']) && isString(s['source']));
      }
      break;
    case 'text_delta':
      assert.ok(isString(o['text']));
      break;
    case 'tool_use_started':
      exactObjectKeys(o, ['type', 'id', 'tool', 'input_json', 'header'], [], `event snapshot ${name}`);
      assert.ok(isString(o['id']) && isString(o['tool']) && isString(o['input_json']));
      validateToolHeader(o['header']);
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'tool_heartbeat':
      assert.ok(isString(o['id']) && isString(o['tool']) && isNumber(o['elapsed_ms']));
      break;
    case 'tool_use_result':
      exactObjectKeys(o, ['type', 'id', 'tool', 'result_json', 'is_error', 'display'], [], `event snapshot ${name}`);
      assert.ok(
        isString(o['id']) &&
          isString(o['tool']) &&
          isString(o['result_json']) &&
          isBool(o['is_error']),
      );
      validateToolResultDisplay(o['display']);
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'plan_updated':
      assert.ok(Array.isArray(o['tasks']));
      for (const task of o['tasks'] as unknown[]) validatePlanTask(task);
      break;
    case 'message_complete':
      if ('stop_reason' in o) assert.ok(isString(o['stop_reason']));
      if ('message' in o) validateMessage(o['message']);
      break;
    case 'turn_started':
      if ('turn_id' in o) assert.ok(isNumber(o['turn_id']));
      break;
    case 'turn_recovery_state': {
      const snapshot = rec(o['snapshot']);
      assert.ok(
        isString(snapshot['session_id']) &&
          isNumber(snapshot['turn_id']) &&
          isNumber(snapshot['first_sequence']) &&
          isNumber(snapshot['last_sequence']) &&
          isBool(snapshot['safe_to_resume']),
      );
      validateTurnRecoveryState(snapshot['state']);
      if ('reason' in snapshot) assert.ok(isString(snapshot['reason']));
      break;
    }
    case 'turn_event_replay':
      assert.ok(
        isString(o['session_id']) &&
          isNumber(o['turn_id']) &&
          isNumber(o['sequence']) &&
          isString(o['event_json']),
      );
      break;
    case 'prompt_suggestion_state':
      exactObjectKeys(o, ['type', 'enabled', 'notice'], [], `event snapshot ${name}`);
      assert.ok(typeof o['enabled'] === 'boolean' && (o['notice'] === null || isString(o['notice'])));
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'prompt_suggestion':
      exactObjectKeys(o, ['type', 'suggestion', 'uuid', 'session_id'], [], `event snapshot ${name}`);
      assert.ok(isString(o['suggestion']) && isString(o['session_id']) && isString(o['uuid']));
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'turn_ended':
      assert.ok(['end_turn', 'max_turns', 'cancelled'].includes(rec(o['outcome'])['type'] as string));
      if ('stop_reason' in o) assert.ok(isString(o['stop_reason']));
      validateCost(o['cost']);
      break;
    case 'cost_update':
      validateCost(o);
      break;
    case 'compaction_status':
      assert.ok(isString(o['phase']));
      if ('error' in o) assert.ok(isString(o['error']));
      break;
    case 'compaction_completed':
      assert.ok(
        isNumber(o['messages_before']) &&
          isNumber(o['messages_after']) &&
          isNumber(o['bytes_saved']) &&
          isString(o['summary']),
      );
      break;
    case 'session_handoff_prepared':
    case 'session_handoff_failed':
    case 'context_manifest':
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'session_started':
      assert.ok(isString(o['session_id']) && ['chat', 'code'].includes(String(o['mode'])));
      break;
    case 'session_resumed':
      assert.ok(isString(o['session_id']) && ['chat', 'code'].includes(String(o['mode'])));
      // `messages` is REQUIRED (Vec<MessageDto>, no skip_serializing_if) — it
      // carries the full restored transcript (oldest-first); may be empty.
      assert.ok(Array.isArray(o['messages']));
      for (const m of o['messages'] as unknown[]) validateMessage(m);
      break;
    case 'session_forked':
      assert.ok(
        isString(o['source_session_id']) &&
          isString(o['session_id']) &&
          ['chat', 'code'].includes(String(o['mode'])),
      );
      break;
    case 'session_ended':
      break;
    case 'session_list':
      assert.ok(Array.isArray(o['sessions']));
      for (const s of o['sessions'] as unknown[]) {
        const r = rec(s);
        assert.ok(
          isString(r['uuid']) &&
            ['chat', 'code'].includes(String(r['mode'])) &&
            isString(r['title']) &&
            isString(r['modified_rfc3339']) &&
            isNumber(r['message_count']) &&
            isString(r['path']),
        );
      }
      break;
    case 'session_agent_list':
      assert.ok(isString(o['session_id']) && Array.isArray(o['agents']));
      for (const a of o['agents'] as unknown[]) validateSessionAgent(a);
      break;
    case 'session_agent_transcript':
      exactObjectKeys(o, [
        'type', 'session_id', 'agent_id', 'messages', 'next_message_index', 'revision',
      ], [], `event snapshot ${name}`);
      assert.ok(
        isString(o['session_id']) &&
          isString(o['agent_id']) &&
          Array.isArray(o['messages']) &&
          isNumber(o['next_message_index']) &&
          isNumber(o['revision']),
      );
      {
        const indexes = new Set<number>();
        const uuids = new Set<string>();
        for (const value of o['messages'] as unknown[]) {
          validateSessionAgentMessageRow(value);
          const row = rec(value);
          const index = row['message_index'] as number;
          const uuid = row['message_uuid'] as string;
          assert.ok(!indexes.has(index), `duplicate session-agent message index ${index}`);
          assert.ok(!uuids.has(uuid), `duplicate session-agent message UUID ${uuid}`);
          indexes.add(index);
          uuids.add(uuid);
        }
      }
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'session_agent_updated':
      assert.ok(isString(o['session_id']));
      validateSessionAgent(o['agent']);
      break;
    case 'session_agent_message':
      exactObjectKeys(o, [
        'type', 'session_id', 'agent_id', 'message_index', 'message_uuid', 'message',
      ], ['api_error_json'], `event snapshot ${name}`);
      assert.ok(
        isString(o['session_id']) &&
          isString(o['agent_id']) &&
          Number.isSafeInteger(o['message_index']) &&
          (o['message_index'] as number) >= 0 &&
          isString(o['message_uuid']),
      );
      validateSessionAgentMessageRow({
        message_index: o['message_index'],
        message_uuid: o['message_uuid'],
        message: o['message'],
        ...(o['api_error_json'] === undefined ? {} : { api_error_json: o['api_error_json'] }),
      });
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'session_agent_tombstone':
      exactObjectKeys(o, ['type', 'session_id', 'agent_id', 'message_uuid', 'display_only'], [], `event snapshot ${name}`);
      assert.ok(isString(o['session_id']) && isString(o['agent_id']) && isString(o['message_uuid']) && isBool(o['display_only']));
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'model_list':
      assert.ok(Array.isArray(o['models']) && isString(o['current']));
      if (o['details'] !== undefined) assert.ok(Array.isArray(o['details']));
      break;
    case 'provider_model_catalog':
      assert.ok(Array.isArray(o['providers']));
      for (const provider of o['providers'] as unknown[]) {
        const entry = rec(provider);
        assert.ok(
          isString(entry['provider_id']) &&
            isString(entry['provider_label']) &&
            Array.isArray(entry['models']),
        );
      }
      break;
    case 'model_changed':
      assert.ok(isString(o['model']));
      break;
    case 'provider_accounts_updated':
      assert.ok(isNumber(o['operation_id']) && isString(o['snapshot_json']));
      break;
    case 'provider_account_routing':
      assert.ok(isString(o['event_json']));
      break;
    case 'provider_account_refresh_requested':
      assert.ok(isString(o['account_id']) && isNumber(o['identity_generation']) && isNumber(o['credential_revision']));
      break;
    case 'permission_mode_changed':
      validatePermissionMode(o['mode']);
      break;
    case 'typescript_lsp_mode_changed':
      validateTypescriptLspMode(o['requested']);
      validateTypescriptLspMode(o['effective']);
      assert.ok(isBool(o['available']));
      break;
    case 'conversation_controls_changed':
      validateConversationControls(o['controls']);
      break;
    case 'fast_mode_changed':
      assert.ok(isBool(o['enabled']));
      break;
    case 'mcp_servers':
      assert.ok(Array.isArray(o['servers']));
      for (const s of o['servers'] as unknown[]) {
        const r = rec(s);
        assert.ok(isString(r['name']) && isString(r['transport']));
        const status = rec(r['status']);
        assert.ok(['connected', 'disconnected', 'error'].includes(status['type'] as string));
        if (status['type'] === 'error') assert.ok(isString(status['reason']));
      }
      break;
    case 'skills':
      assert.ok(Array.isArray(o['skills']));
      for (const s of o['skills'] as unknown[]) {
        const r = rec(s);
        assert.ok(isString(r['name']) && isString(r['source_dir']));
      }
      break;
    case 'hooks':
      assert.ok(Array.isArray(o['hooks']));
      for (const h of o['hooks'] as unknown[]) {
        const r = rec(h);
        assert.ok(isString(r['name']) && isString(r['event']) && isNumber(r['timeout_ms']));
        if ('matcher' in r) assert.ok(isString(r['matcher']));
      }
      break;
    case 'agents':
      assert.ok(Array.isArray(o['agents']));
      for (const a of o['agents'] as unknown[]) {
        const r = rec(a);
        assert.ok(isString(r['name']) && isString(r['description']) && Array.isArray(r['tools_allowed']));
      }
      break;
    case 'slash_command_catalog':
      assert.ok(Array.isArray(o['commands']));
      for (const cmd of o['commands'] as unknown[]) {
        const r = rec(cmd);
        assert.ok(isString(r['name']) && isString(r['description']) && isString(r['source']));
        if ('aliases' in r) assert.ok(Array.isArray(r['aliases']) && r['aliases'].every(isString));
        if ('argument_hint' in r) assert.ok(isString(r['argument_hint']));
        if ('menu_description' in r) assert.ok(isString(r['menu_description']));
        if ('hidden' in r) assert.ok(isBool(r['hidden']));
      }
      break;
    case 'slash_command_result':
      if ('turn_id' in o) assert.ok(isNumber(o['turn_id']));
      assert.ok(isString(o['display']));
      if ('is_error' in o) assert.ok(isBool(o['is_error']));
      break;
    case 'memory_entries':
      assert.ok(Array.isArray(o['entries']));
      for (const m of o['entries'] as unknown[]) {
        const r = rec(m);
        assert.ok(
          isString(r['path']) &&
            isString(r['body']) &&
            isNumber(r['age_days']) &&
            isNumber(r['size_bytes']),
        );
        assert.ok(['session', 'project', 'team', 'user'].includes(rec(r['tier'])['type'] as string));
      }
      break;
    case 'status_snapshot': {
      const s = rec(o['snapshot']);
      assert.ok(
        isString(s['session_id']) &&
          isString(s['model']) &&
          isNumber(s['n_messages']) &&
          isNumber(s['total_cost_usd']) &&
          isNumber(s['input_tokens']) &&
          isNumber(s['output_tokens']) &&
          isNumber(s['n_mcp_connected']) &&
          isNumber(s['n_mcp_total']) &&
          isNumber(s['n_hooks']) &&
          isNumber(s['n_agents']) &&
          isString(s['started_at']) &&
          isString(s['cwd']),
      );
      if ('status_line' in s) assert.ok(isString(s['status_line']));
      break;
    }
    case 'settings_snapshot':
      assert.ok(isString(o['effective_json']) && isString(o['provenance_json']));
      if ('files_json' in o) assert.ok(isString(o['files_json']));
      if ('active_json' in o) assert.ok(isString(o['active_json']));
      if ('locked' in o) validateStringArray(o['locked']);
      if ('layers_json' in o) assert.ok(isString(o['layers_json']));
      break;
    case 'doctor_report': {
      const r = rec(o['report']);
      assert.ok(Array.isArray(r['checks']));
      for (const c of r['checks'] as unknown[]) {
        const ch = rec(c);
        assert.ok(isString(ch['name']));
        assert.ok(['pass', 'warn', 'fail'].includes(rec(ch['status'])['type'] as string));
        if ('detail' in ch) assert.ok(isString(ch['detail']));
      }
      const sum = rec(r['summary']);
      assert.ok(isNumber(sum['passed']) && isNumber(sum['warnings']) && isNumber(sum['failed']));
      break;
    }
    case 'task_list_complete':
      assert.ok(isString(o['request_id']));
      assert.ok(Number.isSafeInteger(o['active_count']) && (o['active_count'] as number) >= 0);
      if ('error' in o) assert.ok(isString(o['error']));
      break;
    case 'task_row': {
      validateTaskRow(o['task']);
      break;
    }
    case 'message_identity':
    case 'message_retracted':
      assert.ok(isString(o['message_id']));
      break;
    case 'loop_wakeup':
      // `companion` rides only on a collapsed streak, so it stays optional
      // while the counters are always present.
      assert.ok(isString(o['message']) && isNumber(o['streak']) && isNumber(o['since_ms']));
      if ('companion' in o) assert.ok(isString(o['companion']));
      break;
    case 'task_lifecycle':
      // The engine forwards the SDK record already serialized, so the wire
      // guarantee here is the envelope: exactly one JSON string payload.
      assert.ok(isString(o['event_json']));
      break;
    case 'task_output_chunk':
      assert.ok(
        isString(o['task_id']) &&
          isString(o['content']) &&
          isNumber(o['total_lines']) &&
          isBool(o['truncated']),
      );
      break;
    case 'task_status_changed':
      assert.ok(isString(o['task_id']));
      validateTaskStatus(o['status']);
      if ('origin_session_id' in o) assert.ok(isString(o['origin_session_id']));
      break;
    case 'workflow_resumed':
      assert.ok(
        isString(o['previous_task_id']) &&
          isString(o['run_id']),
      );
      validateTaskRow(o['task']);
      if ('origin_session_id' in o) assert.ok(isString(o['origin_session_id']));
      break;
    case 'coordinator_status':
      assert.ok(isNumber(o['active_workers']));
      if ('team' in o) assert.ok(isString(o['team']));
      break;
    case 'coordinator_worker': {
      const w = rec(o['worker']);
      assert.ok(
        isString(w['agent_id']) &&
          isString(w['name']) &&
          isString(w['agent_type']) &&
          isString(w['status']),
      );
      break;
    }
    case 'thinking_delta':
      assert.ok(isString(o['thinking']));
      if ('signature' in o) assert.ok(isString(o['signature']));
      break;
    case 'usage_update':
      assert.ok(
        isNumber(o['input_tokens']) &&
          isNumber(o['output_tokens']) &&
          isNumber(o['cache_read_tokens']) &&
          isNumber(o['cache_creation_tokens']),
      );
      break;
    case 'api_retry':
      assert.ok(
        isString(o['message']) &&
          isNumber(o['attempt']) &&
          isNumber(o['max_retries']) &&
          isNumber(o['delay_ms']),
      );
      break;
    case 'audio_session_context':
      exactObjectKeys(o, ['type', 'request_id'], ['session_id', 'profile_id', 'account_scope', 'media_owner']);
      assert.ok(isString(o['request_id']));
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'realtime_audio_event':
      exactObjectKeys(o, ['type', 'session_id', 'event_json']);
      assert.ok(isString(o['session_id']) && isString(o['event_json']));
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'audio_request':
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'decision_request':
      exactObjectKeys(o, ['type', 'request_id', 'input_json', 'timeout_ms']);
      assert.ok(isString(o['request_id']) && isString(o['input_json']));
      assert.ok(Number.isSafeInteger(o['timeout_ms']) && (o['timeout_ms'] as number) >= 0);
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'data_request':
      exactObjectKeys(o, ['type', 'request_id', 'call_json', 'timeout_ms']);
      assert.ok(isString(o['request_id']) && isString(o['call_json']));
      assert.ok(Number.isSafeInteger(o['timeout_ms']) && (o['timeout_ms'] as number) >= 0);
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'decision_cancel':
    case 'data_cancel':
      exactObjectKeys(o, ['type', 'request_id']);
      assert.ok(isString(o['request_id']));
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'audio_cancel':
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'audio_capabilities_changed':
      validateAudioCapabilities(o['capabilities']);
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'media_connection_request':
    case 'media_device_request':
    case 'media_control_request':
      exactObjectKeys(o, ['type', 'request'], [], `event snapshot ${name}`);
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'media_service_response':
      exactObjectKeys(o, ['type', 'response'], [], `event snapshot ${name}`);
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'side_chat_created':
      exactObjectKeys(o, ['type', 'request_id', 'side_id'], [], `event snapshot ${name}`);
      assert.ok(isString(o['request_id']) && isString(o['side_id']));
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'side_chat_list':
      exactObjectKeys(o, ['type', 'side_ids'], [], `event snapshot ${name}`);
      validateStringArray(o['side_ids']);
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'side_chat_checkpoint':
      exactObjectKeys(o, ['type', 'side_id', 'checkpoint_json', 'events_json']);
      assert.ok(isString(o['side_id']) && isString(o['checkpoint_json']));
      validateStringArray(o['events_json']);
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'side_chat_snapshot':
      exactObjectKeys(o, ['type', 'side_id', 'events_json'], [], `event snapshot ${name}`);
      assert.ok(isString(o['side_id']));
      validateStringArray(o['events_json']);
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'side_chat_event':
      exactObjectKeys(o, ['type', 'side_id', 'event_json'], [], `event snapshot ${name}`);
      assert.ok(isString(o['side_id']) && isString(o['event_json']));
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'side_chat_permission':
      exactObjectKeys(o, ['type', 'side_id', 'request'], [], `event snapshot ${name}`);
      assert.ok(isString(o['side_id']));
      validatePermissionRequest(o['request']);
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'side_chat_submitted':
      exactObjectKeys(o, ['type', 'side_id', 'request_id'], [], `event snapshot ${name}`);
      assert.ok(isString(o['side_id']) && isString(o['request_id']));
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'side_chat_ended':
      exactObjectKeys(o, ['type', 'side_id'], [], `event snapshot ${name}`);
      assert.ok(isString(o['side_id']));
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'side_chat_error':
      exactObjectKeys(o, ['type', 'message'], ['request_id', 'side_id'], `event snapshot ${name}`);
      assert.ok(isString(o['message']));
      if ('request_id' in o) assert.ok(isString(o['request_id']));
      if ('side_id' in o) assert.ok(isString(o['side_id']));
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'cron_run_bound':
    case 'scheduled_run_finished':
      assert.ok(isString(o['run_id']));
      for (const key of ['summary', 'error']) if (o[key] != null) assert.ok(isString(o[key]));
      break;
    case 'cron_run_requested':
      assert.ok(isString(o['run_id'])); validateCronJob(o['task']);
      break;
    case 'scheduled_task_fire':
      assert.ok(isString(o['message']));
      break;
    case 'cron_result':
      assert.ok(isString(o['request_id']));
      assert.ok(Array.isArray(o['jobs']));
      for (const job of o['jobs'] as Record<string, unknown>[]) {
        for (const key of ['id', 'cron', 'prompt']) assert.ok(isString(job[key]));
        for (const key of ['recurring', 'durable', 'permanent']) assert.equal(typeof job[key], 'boolean');
        assert.ok(isNumber(job['created_at']));
        if ('last_fired_at' in job) assert.ok(isNumber(job['last_fired_at']));
      }
      if ('error' in o) assert.ok(isString(o['error']));
      break;
    case 'configuration_operation':
      assert.ok(['skill', 'mcp', 'plugin', 'hook', 'fusion'].includes(o['domain'] as string));
      assert.ok(isNumber(o['operation_id']));
      assert.ok(['started', 'progress', 'succeeded', 'failed'].includes(o['status'] as string));
      assert.ok(['applied', 'restart_required', 'not_applicable'].includes(o['effect'] as string));
      if ('message' in o) assert.ok(isString(o['message']));
      if ('details_json' in o) assert.ok(isString(o['details_json']));
      break;
    case 'fusion_strategy_resolved':
      assert.ok(isNumber(o['operation_id']));
      if ('selection_json' in o) assert.ok(isString(o['selection_json']));
      if ('error' in o) assert.ok(isString(o['error']));
      break;
    case 'fusion_catalog':
    case 'skill_catalog':
      assert.ok(isString(o['catalog_json']));
      break;
    case 'skill_document':
      assert.ok(isString(o['document_json']));
      break;
    case 'mcp_configuration_snapshot':
      assert.ok(isString(o['snapshot_json']));
      break;
    case 'plugin_catalog':
      assert.ok(isString(o['catalog_json']));
      break;
    case 'assistant_block_start':
      exactObjectKeys(o, ['type', 'block_key'], [], `event snapshot ${name}`);
      assert.ok(Number.isSafeInteger(o['block_key']) && (o['block_key'] as number) >= 0);
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'assistant_block_identity':
      exactObjectKeys(o, ['type', 'block_key', 'message_uuid'], [], `event snapshot ${name}`);
      assert.ok(Number.isSafeInteger(o['block_key']) && (o['block_key'] as number) >= 0);
      assert.ok(isString(o['message_uuid']));
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'assistant_transcript_row_uuids':
      exactObjectKeys(o, ['type', 'message_id', 'uuids'], [], `event snapshot ${name}`);
      assert.ok(isString(o['message_id']) && Array.isArray(o['uuids']));
      for (const uuid of o['uuids'] as unknown[]) assert.ok(uuid === null || isString(uuid));
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'query_model_change':
      exactObjectKeys(o, ['type', 'to_model'], [], `event snapshot ${name}`);
      assert.ok(isString(o['to_model']));
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'refusal_continuation':
      exactObjectKeys(o, ['type', 'phase', 'salvage_text', 'join', 'replaces_uuids', 'display_salvage_text'], [], `event snapshot ${name}`);
      assert.equal(o['phase'], 'begin');
      assert.ok(isString(o['salvage_text']));
      assert.equal(o['join'], 'exact');
      assert.ok(Array.isArray(o['replaces_uuids']));
      for (const uuid of o['replaces_uuids'] as unknown[]) assert.ok(isString(uuid));
      assert.ok(isBool(o['display_salvage_text']));
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'tombstone': {
      exactObjectKeys(o, ['type', 'message', 'display_only'], [], `event snapshot ${name}`);
      const message = rec(o['message']);
      exactObjectKeys(message, ['uuid', 'type', 'timestamp', 'message'], [
        'request_id', 'request_ref_json', 'is_api_error_message', 'supersedes_uuids',
      ], `tombstone message ${name}`);
      assert.ok(isString(message['uuid']) && isString(message['type']) && isString(message['timestamp']));
      for (const key of ['request_id', 'request_ref_json']) {
        if (key in message) assert.ok(isString(message[key]));
      }
      if ('is_api_error_message' in message) assert.ok(isBool(message['is_api_error_message']));
      if ('supersedes_uuids' in message) {
        assert.ok(Array.isArray(message['supersedes_uuids']));
        for (const uuid of message['supersedes_uuids'] as unknown[]) assert.ok(isString(uuid));
      }
      const provider = rec(message['message']);
      exactObjectKeys(provider, ['content_json'], [
        'id', 'model', 'stop_reason', 'stop_details_json', 'usage_json',
      ], `tombstone provider message ${name}`);
      assert.ok(isString(provider['content_json']));
      for (const key of ['id', 'model', 'stop_reason', 'stop_details_json', 'usage_json']) {
        if (key in provider) assert.ok(isString(provider[key]));
      }
      assert.ok(isBool(o['display_only']));
      assert.deepEqual(validateClientEvent(v), v);
      break;
    }
    case 'user_transcript_row_identity':
      exactObjectKeys(o, ['type', 'row_token', 'uuid'], [], `event snapshot ${name}`);
      assert.ok(isString(o['row_token']) && isString(o['uuid']));
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'visualization_block': {
      exactObjectKeys(o, ['type', 'status'], ['reference'], `event snapshot ${name}`);
      assert.ok(
        ['pending', 'ready', 'unavailable', 'discarded'].includes(o['status'] as string),
        `event snapshot ${name} has an unknown visualization status`,
      );
      assert.equal(o['status'] === 'ready', 'reference' in o,
        `event snapshot ${name} carries a reference exactly when ready`);
      if ('reference' in o) {
        const reference = rec(o['reference']);
        exactObjectKeys(reference, ['id', 'revision'], [], `visualization reference ${name}`);
        assert.ok(isString(reference['id']));
        assert.ok(
          Number.isSafeInteger(reference['revision'])
            && (reference['revision'] as number) >= 1
            && (reference['revision'] as number) <= 0xffff_ffff,
        );
      }
      assert.deepEqual(validateClientEvent(v), v);
      break;
    }
    case 'ui_client_frame':
      exactObjectKeys(o, ['type', 'runtime_id', 'frame_json'], [], `event snapshot ${name}`);
      assert.ok(isString(o['runtime_id']) && isString(o['frame_json']));
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'ui_control_result':
      exactObjectKeys(o, ['type', 'request_id'], ['response_json', 'metadata_json', 'error'], `event snapshot ${name}`);
      assert.ok(isString(o['request_id']));
      for (const key of ['response_json', 'metadata_json', 'error']) {
        if (key in o) assert.ok(isString(o[key]));
      }
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'ui_invalidate':
      exactObjectKeys(o, ['type', 'uuid', 'session_id'], ['instances_json'], `event snapshot ${name}`);
      assert.ok(isString(o['uuid']) && isString(o['session_id']));
      if ('instances_json' in o) assert.ok(isString(o['instances_json']));
      assert.deepEqual(validateClientEvent(v), v);
      break;
    case 'page_block': {
      exactObjectKeys(o, ['type', 'status'], ['reference'], `event snapshot ${name}`);
      assert.ok(
        ['pending', 'ready', 'unavailable', 'discarded'].includes(o['status'] as string),
        `event snapshot ${name} has an unknown page status`,
      );
      assert.equal(o['status'] === 'ready', 'reference' in o,
        `event snapshot ${name} carries a reference exactly when ready`);
      if ('reference' in o) {
        const reference = rec(o['reference']);
        exactObjectKeys(reference, ['id', 'revision'], [], `page reference ${name}`);
        assert.ok(isString(reference['id']));
        assert.ok(
          Number.isSafeInteger(reference['revision'])
            && (reference['revision'] as number) >= 1
            && (reference['revision'] as number) <= 0xffff_ffff,
        );
      }
      assert.deepEqual(validateClientEvent(v), v);
      break;
    }
    default:
      assert.fail(`snapshot ${name}: unknown ClientEvent type "${String(o['type'])}"`);
  }
}

// ── permission.rs snapshots ───────────────────────────────────────────────────

function validatePermissionRequest(v: unknown): void {
  const p = v as PermissionRequest;
  const o = rec(p);
  assert.ok(isNumber(o['request_id']));
  const kind = rec(o['kind']);
  switch (kind['type']) {
    case 'tool_use_confirm':
      assert.ok(
        isString(kind['tool_name']) &&
          isString(kind['tool_input_json']) &&
          isBool(kind['default_allow']),
      );
      break;
    case 'exit_plan_mode':
      assert.ok(isString(kind['plan']));
      break;
    case 'bypass_permissions_mode':
      break;
    default:
      assert.fail(`unknown PermissionKindDto type "${String(kind['type'])}"`);
  }
  if ('worker' in o) {
    const w = rec(o['worker']);
    assert.ok(isString(w['name']) && isString(w['color']));
    if ('team' in w) assert.ok(isString(w['team']));
  }
  if ('owner' in o) {
    const owner = rec(o['owner']);
    if ('session_id' in owner) assert.ok(isString(owner['session_id']));
    if ('turn_id' in owner) assert.ok(isNumber(owner['turn_id']));
    if ('worker_name' in owner) assert.ok(isString(owner['worker_name']));
  }
}

function validatePermissionResolved(v: unknown): void {
  const r = v as PermissionResolved;
  const o = rec(r);
  assert.ok(isNumber(o['request_id']));
  validatePermissionResponse(o['response']);
}

// ── error.rs snapshots ────────────────────────────────────────────────────────

function validateError(v: unknown): void {
  const e = v as ClientError;
  const o = rec(e);
  assert.ok(['transport', 'protocol', 'rejected', 'not_found', 'internal'].includes(o['type'] as string));
  assert.ok(isString(o['message']));
}

// ─────────────────────────────────────────────────────────────────────────────
// Tests
// ─────────────────────────────────────────────────────────────────────────────

test('scheduled run commands and automation preserve the captured source', () => {
  const source = {
    sessionId: 'session-1',
    sessionTranscriptPath: '/project/session.jsonl',
    sessionMode: 'code',
    sessionScopeKey: 'scope-1',
  };
  const automation: CronAutomationDto = {
    version: 2, status: 'active', model: 'provider/model', reasoning: { type: 'automatic' },
    runMode: 'selected_session', notificationPolicy: 'all',
    sessionMode: source.sessionMode, sessionScopeKey: source.sessionScopeKey,
    targetSessionId: source.sessionId, targetSessionTranscriptPath: source.sessionTranscriptPath,
    targetSessionMode: source.sessionMode, targetSessionScopeKey: source.sessionScopeKey,
    ownedSessionId: source.sessionId, ownedSessionTranscriptPath: source.sessionTranscriptPath,
    ownedSessionMode: source.sessionMode, ownedSessionScopeKey: source.sessionScopeKey,
    runs: [{ id: 'run-1', taskId: 'task-1', scheduledAt: 1, status: 'running',
      model: 'provider/model', reasoning: { type: 'automatic' }, ...source }],
  };
  const started: ClientCommand = { type: 'cron_run_started', run_id: 'run-1',
    session_id: source.sessionId, transcript_path: source.sessionTranscriptPath,
    session_mode: source.sessionMode, session_scope_key: source.sessionScopeKey };
  validateCronAutomation(automation);
  validateCommand('cron_run_started', started);
  assert.throws(() => validateCommand('cron_run_started', { ...started, transcript_path: undefined }));
  assert.throws(() => validateCronAutomation({ ...automation, targetSessionMode: 7 }));
  assert.throws(() => validateCronAutomation({ ...automation, runs: [{ ...automation.runs![0], sessionScopeKey: 7 }] }));
});

test('every command snapshot parses as ClientCommand', () => {
  const files = listSnapshots('command');
  assertSnapshotCoverage('command', files);
  for (const file of files) {
    validateCommand(file, loadSnapshot('command', file));
  }
});

test('current worker model metadata and paused task status pass while obsolete app creation is rejected', () => {
  validateTaskStatus({ type: 'paused' });
  assert.throws(() => validateCommand('obsolete_create_app.json', { type: 'create_app', name: 'Demo', mode: 'shell' }), /unknown ClientCommand type/);
  validateSessionAgent({
    agent_id: 'design',
    name: 'design',
    agent_type: 'design',
    model: 'deepseek-flash',
    model_profile: 'deepseek',
    status: 'running',
  });
});

test('every event snapshot parses as ClientEvent', () => {
  const files = listSnapshots('event');
  assertSnapshotCoverage('event', files);
  for (const file of files) {
    validateEvent(file, loadSnapshot('event', file));
  }
});

// Compare the generated variant inventories with the independent Rust golden
// snapshots, including their on-wire tag values rather than filenames.
test('ALL_CLIENT_COMMAND_TYPES matches the locked runtime exactly', () => {
  assert.deepEqual(Object.keys(ALL_CLIENT_COMMAND_TYPES).sort(), [...typeTagsOnDisk('command')].sort());
});

test('ALL_CLIENT_EVENT_TYPES matches the locked runtime exactly', () => {
  assert.deepEqual(Object.keys(ALL_CLIENT_EVENT_TYPES).sort(), [...typeTagsOnDisk('event')].sort());
});

test('ServerHello validates explicit native media modes and rejects malformed inventories', () => {
  const base = {
    protocol_version: '0.2.0',
    server_name: 'lingxi-bridge-server/test',
    capabilities: {
      supports_streaming: true,
      supports_tools: true,
      supports_skills: true,
      supports_commands: true,
      client_protocol_version: '25.0.0',
      media_session_modes: ['audio'],
    },
  };
  assert.deepEqual(
    validateServerHello(base).capabilities.media_session_modes,
    ['audio'],
  );
  assert.deepEqual(
    validateServerHello({ ...base, capabilities: { ...base.capabilities, media_session_modes: [] } })
      .capabilities.media_session_modes,
    [],
  );
  assert.throws(() => validateServerHello({
    ...base,
    capabilities: { ...base.capabilities, media_session_modes: ['audio', 'audio'] },
  }), /duplicate media session mode/);
  assert.throws(() => validateServerHello({
    ...base,
    capabilities: { ...base.capabilities, media_session_modes: ['video', 'audio', 'audio_video', 'audio'] },
  }), /invalid media session modes/);
});

test('terminal_api_error validates its required terminal facts and optional HTTP status', () => {
  const apiFailure = {
    type: 'terminal_api_error',
    api_error_status: 400,
    terminal_reason: 'api_error',
    stop_reason: 'stop_sequence',
  };
  const refusal = {
    type: 'terminal_api_error',
    terminal_reason: 'api_error',
    stop_reason: 'refusal',
  };
  assert.deepEqual(validateClientEvent(apiFailure), apiFailure);
  assert.deepEqual(validateClientEvent(refusal), refusal);
  assert.throws(() => validateClientEvent({ ...refusal, api_error_status: null }), /API error status/);
  assert.throws(() => validateClientEvent({ ...refusal, stop_reason: undefined }), /terminal stop reason/);
  assert.throws(() => validateClientEvent({ ...refusal, legacy_status: 400 }), /unsupported fields/);
  assert.throws(() => validateClientEvent({ ...refusal, api_error_status: 65_536 }), /API error status/);
});

// `turn_recovery_state`'s golden only exercises `paused_recoverable` — this
// test both proves `state` is checked against the real 6-kind
// TurnRecoveryStateDto (until now that field wasn't checked at all: the
// switch case validated every other field but never `state`'s tag) and that
// an unrecognized kind is rejected rather than silently accepted.
test('turn_recovery_state validates its `state` kind, not just the surrounding fields', () => {
  const base = {
    session_id: '11111111-1111-4111-8111-111111111111',
    turn_id: 1,
    first_sequence: 1,
    last_sequence: 7,
    safe_to_resume: true,
  };
  for (const kind of ['running', 'waiting_for_user', 'paused_recoverable', 'completed', 'failed', 'cancelled']) {
    validateEvent(`turn_recovery_state(${kind})`, {
      type: 'turn_recovery_state',
      snapshot: { ...base, state: { type: kind } },
    });
  }
  assert.throws(
    () =>
      validateEvent('turn_recovery_state(bogus-state)', {
        type: 'turn_recovery_state',
        snapshot: { ...base, state: { type: 'bogus_state' } },
      }),
    'an unknown TurnRecoveryStateDto kind must be rejected',
  );
});

// AudioService uses operation identity and structured result/error DTOs;
// these cases pin every variant used by the desktop and native bindings.
const AUDIO_IDENTITY = { id: '00000000-0000-4000-8000-000000000001', generation: 3, service_epoch: 2 };
const AUDIO_OWNER = { type: 'session', session_id: 'session-1' };
const AUDIO_REQUEST = (operation: unknown) => ({
  type: 'audio_request',
  request: {
    identity: AUDIO_IDENTITY,
    owner: AUDIO_OWNER,
    initiator: { agent_id: 'agent-1', tool_use_id: 'tool-1', request_id: 'request-1' },
    timeout_budget_ms: 5_000,
    max_payload_bytes: 1_000_000,
    operation,
  },
});

test('audio_request covers every AudioOperationDto variant and its trusted context', () => {
  const operations = [
    { type: 'start_recording', sample_rate_hz: 16_000, format: 'wav' },
    { type: 'stop_recording', handle: 'recording-1' },
    { type: 'listen' },
    { type: 'listen', language: 'en-US' },
    { type: 'synthesize', text: 'hello' },
    { type: 'synthesize', text: 'hello', language: 'en-US', rate: 1.25, voice: 'system:voice-1' },
    { type: 'speak', text: 'hello', voice: 'system:voice-1' },
    { type: 'status' },
    { type: 'status', handle: 'recording-1' },
    { type: 'end_owner' },
  ];
  for (const [index, operation] of operations.entries()) {
    const event = AUDIO_REQUEST(operation);
    validateEvent(`audio_request(${String((operation as { type: string }).type)}-${index})`, event);
    assert.deepEqual(validateClientEvent(event), event);
  }

  const baseListen = AUDIO_REQUEST({ type: 'listen', language: 'en-US' });
  const hostLocalListen = {
    ...baseListen,
    request: { ...baseListen.request, route_policy: 'host_configured_local_only' },
  };
  assert.deepEqual(validateClientEvent(hostLocalListen), hostLocalListen);
  assert.throws(() => validateClientEvent({
    ...hostLocalListen,
    request: { ...hostLocalListen.request, route_policy: 'allow_provider_fallback' },
  }), /audio route policy/);

  assert.throws(() => validateClientEvent({ type: 'audio_request' }), /audio operation request/);
  assert.throws(() => validateClientEvent(AUDIO_REQUEST({ type: 'stop_recording' })), /audio recording handle/);
  assert.throws(() => validateClientEvent({
    ...AUDIO_REQUEST({ type: 'listen' }),
    request: { ...AUDIO_REQUEST({ type: 'listen' }).request, owner: { type: 'session', session_id: 's', agent_id: 'model-claimed' } },
  }), /audio owner/);
  assert.throws(() => validateClientEvent({
    ...AUDIO_REQUEST({ type: 'listen' }),
    request: { ...AUDIO_REQUEST({ type: 'listen' }).request, identity: { ...AUDIO_IDENTITY, generation: -1 } },
  }), /generation/);
});

test('audio cancel and capability updates preserve the shared snapshot contract', () => {
  const capabilities = {
    service_epoch: 2,
    support_revision: 7,
    supported_operations: ['record', 'listen', 'synthesize', 'speak'],
    readiness: [
      { operation: 'record', state: 'needs_permission' },
      { operation: 'listen', state: 'missing_model' },
      { operation: 'synthesize', state: 'ready' },
      { operation: 'speak', state: 'busy' },
    ],
    max_payload_bytes: 1_000_000,
  };
  const cancel = { type: 'audio_cancel', identity: AUDIO_IDENTITY };
  assert.deepEqual(validateClientEvent(cancel), cancel);
  const changed = { type: 'audio_capabilities_changed', capabilities };
  assert.deepEqual(validateClientEvent(changed), changed);
  validateCommand('update_audio_capabilities', { type: 'update_audio_capabilities', capabilities });
  validateAudioCapabilities(capabilities);
  assert.throws(() => validateAudioCapabilities({ ...capabilities, support_revision: -1 }));
});

test('audio_response covers every AudioOperationResultDto and structured error kind', () => {
  const identity = AUDIO_IDENTITY;
  const successes = [
    { type: 'recording_started', handle: 'recording-1' },
    { type: 'recording', audio_base64: 'YWJj', mime_type: 'audio/wav' },
    { type: 'transcript', text: 'hello', language: 'en-US', confidence: 0.9 },
    { type: 'synthesized', pcm_base64: 'AQIDBA==', sample_rate_hz: 24_000 },
    { type: 'playback_completed', duration_ms: 500 },
    { type: 'status', status: { recording: false, playing: true } },
    { type: 'owner_ended' },
  ];
  for (const [index, result] of successes.entries()) {
    validateCommand(`audio_response(success-${index})`, { type: 'audio_response', identity, result });
  }

  const kinds = [
    'permission_denied', 'busy', 'cancelled', 'timeout', 'no_speech', 'not_recording',
    'unavailable', 'unsupported', 'model_missing', 'voice_missing', 'invalid_request',
    'synthesis_failed', 'native_failure', 'media_too_large',
  ];
  for (const kind of kinds) {
    const result = { type: 'failed', error: { kind, message: `${kind} happened` } };
    validateCommand(`audio_response(failed-${kind})`, { type: 'audio_response', identity, result });
    validateAudioResult(result);
    const withoutResource = { type: 'failed_without_resource', error: result.error };
    validateCommand(`audio_response(failed-without-resource-${kind})`, { type: 'audio_response', identity, result: withoutResource });
    validateAudioResult(withoutResource);
  }
  assert.throws(
    () => validateAudioResult({ type: 'failed', error: { kind: 'invented', message: 'nope' } }),
    /unknown AudioErrorKindDto/,
  );
  assert.throws(
    () => validateCommand('audio_response(missing-identity)', { type: 'audio_response', result: { type: 'owner_ended' } }),
  );
});

test('a widened settings_snapshot validates its four new optional fields, and rejects a malformed one', () => {
  validateEvent('settings_snapshot(widened)', {
    type: 'settings_snapshot',
    effective_json: '{"model":"claude-opus-4-7"}',
    provenance_json: '{"model":"user-settings"}',
    files_json: '[{"layer":"user","path":"/home/user/.lingxi/settings.json","exists":true,"parsed":true}]',
    active_json: '{"model":"claude-opus-4-7"}',
    locked: ['model'],
    layers_json: '{"user":{"model":"claude-opus-4-7"}}',
  });
  assert.throws(
    () => validateEvent('settings_snapshot(bad-locked)', {
      type: 'settings_snapshot',
      effective_json: '{}',
      provenance_json: '{}',
      locked: [42],
    }),
    'a non-string entry in `locked` must be rejected',
  );
  assert.throws(
    () => validateEvent('settings_snapshot(bad-files_json)', {
      type: 'settings_snapshot',
      effective_json: '{}',
      provenance_json: '{}',
      files_json: 123,
    }),
    'a non-string `files_json` must be rejected',
  );
  assert.throws(
    () => validateEvent('settings_snapshot(bad-layers_json)', {
      type: 'settings_snapshot',
      effective_json: '{}',
      provenance_json: '{}',
      layers_json: 123,
    }),
    'a non-string `layers_json` must be rejected',
  );
});

test('message block_set snapshot parses as MessageDto', () => {
  validateMessage(loadSnapshot('message', 'block_set.json'));
});

test('tool_result uses only the current display diff carrier', () => {
  const block = {
    type: 'tool_result',
    id: 'tool-1',
    tool: 'Edit',
    result_json: '{"result":"ok"}',
    is_error: false,
    display: {
      diff: {
        file_path: 'src/host.rs',
        language: 'rust',
        gutter_width: 2,
        additions: 1,
        removals: 0,
        truncated_rows: 1,
        rows: [],
      },
      body_lines: 0,
    },
  };
  validateMessageBlock(block);

  for (const retiredField of ['old_string', 'new_string', 'file_path']) {
    assert.throws(
      () => validateMessageBlock({ ...block, [retiredField]: 'retired value' }),
      /unknown key/,
      `${retiredField} is no longer part of MessageBlockDto.tool_result`,
    );
  }
  validateMessageBlock({
    type: 'tool_use',
    id: 'tool-2',
    tool: 'Edit',
    input_json: '{"file_path":"src/host.rs"}',
    header: { verb: 'update', label: 'Update', primary: 'src/host.rs', title: 'Update(src/host.rs)' },
  });
  assert.throws(() => validateMessageBlock({
    type: 'tool_use', id: 'tool-2', tool: 'Edit', input_json: '{}',
  }), /missing required key header/);
  assert.throws(() => validateMessageBlock({
    type: 'tool_result', id: 'tool-3', tool: 'Edit', result_json: '{}', is_error: false,
  }), /missing required key display/);
});

test('tool call carriers are required on transcript and streaming events', () => {
  const header = { verb: 'read', label: 'Read', title: 'Read(file.txt)' };
  const display = { body_lines: 0 };
  const start = { type: 'tool_use_started', id: 'tool-1', tool: 'Read', input_json: '{}', header } as const;
  const result = { type: 'tool_use_result', id: 'tool-1', tool: 'Read', result_json: '"ok"', is_error: false, display } as const;
  assert.deepEqual(validateClientEvent(start), start);
  assert.deepEqual(validateClientEvent(result), result);
  assert.throws(() => validateClientEvent({ ...start, header: undefined }), /tool header/);
  assert.throws(() => validateClientEvent({ ...result, display: undefined }), /tool result display/);
});

test('empty tool output is valid in live and replayed results, but non-string bodies are rejected', () => {
  const result = {
    type: 'tool_use_result', id: 'grep-1', tool: 'Grep', result_json: '{"content":""}',
    is_error: false, display: { body: '', body_lines: 0 },
  };
  assert.deepEqual(validateClientEvent(result), result);
  const replay = {
    type: 'session_agent_message', session_id: 'session', agent_id: 'agent', message_index: 0,
    message_uuid: 'message', message: { role: 'user', images: [], blocks: [{ ...result, type: 'tool_result' }] },
  };
  assert.deepEqual(validateClientEvent(replay), replay);
  for (const body of [null, 0, {}, []]) {
    assert.throws(() => validateClientEvent({ ...result, display: { body, body_lines: 0 } }), /invalid tool result display body/);
  }
});

test('permission snapshots parse as PermissionRequest / PermissionResolved', () => {
  for (const file of listSnapshots('permission')) {
    if (file === 'resolved.json') {
      validatePermissionResolved(loadSnapshot('permission', file));
    } else {
      validatePermissionRequest(loadSnapshot('permission', file));
    }
  }
});

test('every error snapshot parses as ClientError', () => {
  const files = listSnapshots('error');
  assert.equal(files.length, 5);
  for (const file of files) {
    validateError(loadSnapshot('error', file));
  }
});

test('audio bridge guards reject missing fields and stale context/frame properties', () => {
  for (const type of ['start_realtime_audio', 'realtime_audio_input']) assert.throws(() => validateCommand('missing-audio-fields.json', { type }));
  assert.throws(() => validateCommand('stale-audio-context-command.json', { type: 'get_audio_session_context', model: 'guessed/profile' }));
  assert.throws(() => validateEvent('missing-audio-context.json', { type: 'audio_session_context', session_id: 's', profile_id: 'p' }));
  assert.throws(() => validateEvent('missing-realtime-event.json', { type: 'realtime_audio_event', session_id: 's' }));
  assert.throws(() => validateEvent('stale-realtime-event.json', { type: 'realtime_audio_event', session_id: 's', event_json: '{}', audio: 'stale' }));
});
