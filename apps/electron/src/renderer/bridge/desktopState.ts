import { availableCatalogEntry, FUSION_AVAILABLE } from '../../shared/fusionAvailability.js';
import type {
  AgentDto,
  ClientEvent,
  CostDto,
  DoctorReportDto,
  ConversationControlsDto,
  HookDto,
  ModelDetailsDto,
  ProviderModelCatalogEntryDto,
  SlashCommandDto,
  PermissionModeId,
  SessionRowDto,
  StatusSnapshotDto,
  TaskRowDto,
} from '@lingxi/bridge-client';
import { isPermissionModeId } from '../../shared/permission';

export interface TaskOutputState {
  readonly content: string;
  readonly totalLines: number;
  readonly truncated: boolean;
  readonly nextOffset?: number;
}

// The task API counts lines (including an unterminated last line) but omits
// the final delimiter. Re-read one line so a partial last line can grow.
const TASK_OUTPUT_CHARS = 256 * 1024;
const MAX_TASK_OFFSET = 10_000_000; // IPC validation limit

function mergeTaskOutput(previous: TaskOutputState | undefined,
  event: Extract<ClientEvent, { type: 'task_output_chunk' }>): TaskOutputState {
  const totalLines = event.total_lines;
  let content = event.content;
  let truncated = event.truncated;
  let nextOffset = truncated ? 0 : Math.min(MAX_TASK_OFFSET, Math.max(0, totalLines - 1));
  // The wire carries the total line count but no request ID. Derive the
  // first returned line from the received text, not the last request sent.
  if (totalLines > 1 && !event.truncated) {
    let start = totalLines - 1;
    for (let i = content.indexOf('\n'); i >= 0 && start; i = content.indexOf('\n', i + 1)) start--;
    if (start > 0) {
      if (previous && start === previous.totalLines - 1 && start === previous.nextOffset) {
        const prefix = previous.content.lastIndexOf('\n') + 1;
        truncated = previous.truncated;
        if (previous.totalLines === totalLines && previous.content.slice(prefix) === content) return previous;
        content = previous.content.slice(0, prefix) + content;
      } else {
        // A reset, rotation or out-of-order chunk left a gap. Never join
        // unrelated output. Request a complete snapshot on the next tick.
        truncated = true;
        nextOffset = 0;
      }
    }
  }
  if (content.length > TASK_OUTPUT_CHARS) {
    let cut = content.length - TASK_OUTPUT_CHARS;
    if (content.charCodeAt(cut) >= 0xdc00 && content.charCodeAt(cut) <= 0xdfff) cut++;
    content = content.slice(cut);
    truncated = true;
  }
  if (previous && previous.content === content && previous.totalLines === totalLines
      && previous.truncated === truncated && previous.nextOffset === nextOffset) return previous;
  return { content, totalLines, truncated, nextOffset };
}

export interface DesktopState {
  readonly sessions: SessionRowDto[];
  readonly activeSessionId: string | null;
  readonly sessionMode: { sessionId: string; active: SessionRowDto['mode'] } | null;
  readonly models: string[];
  readonly modelDetails: ModelDetailsDto[];
  readonly providerModelCatalog: ProviderModelCatalogEntryDto[];
  readonly currentModel: string | null;
  readonly currentModelSource: string | null;
  readonly conversationControls: ConversationControlsDto | null;
  readonly fastMode: boolean;
  readonly planActive: boolean;
  readonly permissionMode: PermissionModeId;
  readonly slashCommands: SlashCommandDto[];
  readonly tasks: Readonly<Record<string, TaskRowDto>>;
  readonly taskOutput: Readonly<Record<string, TaskOutputState>>;
  readonly status: StatusSnapshotDto | null;
  readonly doctor: DoctorReportDto | null;
  readonly hooks: HookDto[];
  readonly agents: AgentDto[];
  readonly lastCost: CostDto | null;
  readonly lastCompaction: Extract<ClientEvent, { type: 'compaction_completed' }> | null;
  readonly lastPermissionResolution: Extract<ClientEvent, { type: 'permission_request_resolved' }> | null;
  readonly lastApiRetry: Extract<ClientEvent, { type: 'api_retry' }> | null;
  /**
   * The retry the engine is waiting out RIGHT NOW, or null.
   *
   * Distinct from {@link lastApiRetry}, which is a sticky record for the
   * Diagnostics page and deliberately survives the turn. A waiting indicator
   * must not: left sticky it would re-announce a retry from a previous turn.
   * Cleared by the next thing the turn does — the retry is over the moment any
   * other signal arrives.
   */
  readonly apiRetry: Extract<ClientEvent, { type: 'api_retry' }> | null;
  readonly storagePaused: boolean;
}

export function emptyDesktopState(): DesktopState {
  return {
    sessions: [],
    activeSessionId: null,
    sessionMode: null,
    models: [],
    modelDetails: [],
    providerModelCatalog: [],
    currentModel: null,
    currentModelSource: null,
    conversationControls: null,
    fastMode: false,
    planActive: false,
    permissionMode: 'default',
    slashCommands: [],
    tasks: {},
    taskOutput: {},
    status: null,
    doctor: null,
    hooks: [],
    agents: [],
    lastCost: null,
    lastCompaction: null,
    lastPermissionResolution: null,
    lastApiRetry: null,
    apiRetry: null,
    storagePaused: false,
  };
}

export function beginTaskRefresh(state: DesktopState): DesktopState {
  if (Object.keys(state.tasks).length === 0 && Object.keys(state.taskOutput).length === 0) return state;
  return { ...state, tasks: {}, taskOutput: {} };
}

function mergeSessionCatalog(
  previous: readonly SessionRowDto[],
  incoming: readonly SessionRowDto[],
): SessionRowDto[] {
  const durableIds = new Set(incoming.map((session) => session.uuid));
  const provisional = previous.filter((session) => session.path === '' && !durableIds.has(session.uuid));
  return [...provisional, ...incoming];
}

function startSession(
  state: DesktopState,
  sessionId: string,
  mode: SessionRowDto['mode'],
): DesktopState {
  const existing = state.sessions.find((session) => session.uuid === sessionId);
  const sessions = existing
      ? state.sessions
      : [{
        uuid: sessionId,
        title: 'New chat',
        modified_rfc3339: new Date().toISOString(),
        message_count: 0,
        mode,
        // Empty path marks a renderer-side row that SessionList replaces once
        // the first turn creates the durable JSONL transcript.
        path: '',
      }, ...state.sessions];
  return { ...state, sessions, planActive: false, activeSessionId: sessionId,
    sessionMode: { sessionId, active: mode },
    conversationControls: null, currentModelSource: null };
}

export function reduceDesktopEvent(state: DesktopState, event: ClientEvent): DesktopState {
  switch (event.type) {
    case 'session_list':
      return { ...state, sessions: mergeSessionCatalog(state.sessions, event.sessions) };
    case 'session_started':
      return startSession({ ...state, lastCost: null, status: null, apiRetry: null, storagePaused: false }, event.session_id, event.mode);
    case 'session_resumed':
      return { ...state, planActive: false, activeSessionId: event.session_id,
        sessionMode: { sessionId: event.session_id, active: event.mode },
        conversationControls: null, lastCost: null, status: null, currentModelSource: null, apiRetry: null, storagePaused: false };
    case 'session_ended':
      return { ...state, planActive: false, activeSessionId: null, sessionMode: null, conversationControls: null, lastCost: null, status: null, currentModelSource: null, apiRetry: null, storagePaused: false };
    case 'session_storage_state':
      return { ...state, storagePaused: event.disk_full };
    case 'model_list':
      return { ...state, models: [...event.models], modelDetails: [...(event.details ?? [])], currentModel: event.current, currentModelSource: event.current_model_source ?? null };
    case 'provider_model_catalog':
      return { ...state, providerModelCatalog: [...event.providers] };
    case 'model_changed':
      return { ...state, currentModel: event.model, currentModelSource: event.model_source ?? null };
    case 'conversation_controls_changed':
      return {
        ...state,
        conversationControls: event.controls,
        planActive: event.controls.plan_active ?? false,
        permissionMode: isPermissionModeId(event.controls.permission.effective)
          ? event.controls.permission.effective : state.permissionMode,
      };
    case 'permission_request_resolved':
      return { ...state, lastPermissionResolution: event };
    case 'fast_mode_changed':
      return { ...state, fastMode: event.enabled };
    case 'permission_mode_changed':
      return isPermissionModeId(event.mode) ? { ...state, permissionMode: event.mode } : state;
    case 'turn_ended':
      // Both events carry authoritative session totals, never per-turn deltas.
      return { ...state, lastCost: event.cost, apiRetry: null };
    case 'cost_update':
      return {
        ...state,
        lastCost: {
          total_usd: event.total_usd,
          input_tokens: event.input_tokens,
          output_tokens: event.output_tokens,
          api_calls: event.api_calls,
          session_duration_secs: event.session_duration_secs,
          formatted: event.formatted,
          by_account: event.by_account,
        },
      };
    case 'compaction_completed':
      return { ...state, lastCompaction: event };
    case 'task_row':
      if (!FUSION_AVAILABLE && event.task.task_type === 'local_fusion') return state;
      return { ...state, tasks: { ...state.tasks, [event.task.task_id]: event.task } };
    case 'task_status_changed': {
      const task = state.tasks[event.task_id];
      if (!task) return state;
      return {
        ...state,
        tasks: { ...state.tasks, [event.task_id]: { ...task, status: event.status } },
      };
    }
    case 'task_output_chunk': {
      const previous = state.taskOutput[event.task_id];
      const output = mergeTaskOutput(previous, event);
      if (output === previous) return state;
      return { ...state, taskOutput: { ...state.taskOutput, [event.task_id]: output } };
    }
    case 'status_snapshot':
      // Status carries an unqualified display model, not the selected route.
      return { ...state, status: event.snapshot };
    case 'doctor_report':
      return { ...state, doctor: event.report };
    case 'hooks':
      return { ...state, hooks: [...event.hooks] };
    case 'agents':
      return { ...state, agents: event.agents.filter(availableCatalogEntry) };
    case 'slash_command_catalog':
    case 'commands_changed':
      return { ...state, slashCommands: event.commands.filter(availableCatalogEntry) };
    case 'api_retry':
      return { ...state, lastApiRetry: event, apiRetry: event };
    // Anything the turn emits means the wait ended. `turn_ended` is NOT enough
    // on its own: a retry that succeeds streams content for the rest of the
    // turn, and the notice has to go the moment the first token lands.
    case 'turn_started':
    case 'text_delta':
    case 'thinking_delta':
    case 'tool_use_started':
    case 'message_complete':
    case 'error':
      return state.apiRetry ? { ...state, apiRetry: null } : state;
    default:
      return state;
  }
}

export function reduceDesktopEvents(state: DesktopState, events: readonly ClientEvent[]): DesktopState {
  return events.reduce(reduceDesktopEvent, state);
}

export function orderedTasks(state: DesktopState): TaskRowDto[] {
  const priority = new Map([
    ['running', 0],
    ['pending', 1],
    ['failed', 2],
    ['completed', 3],
    ['cancelled', 4],
  ]);
  return Object.values(state.tasks).sort((left, right) => {
    const leftRank = priority.get(left.status.type) ?? 99;
    const rightRank = priority.get(right.status.type) ?? 99;
    return leftRank - rightRank || left.task_id.localeCompare(right.task_id);
  });
}
