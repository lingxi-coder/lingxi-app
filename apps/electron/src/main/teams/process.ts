import { providerAccountEnvelope, type ProviderAccountEnvelope, type ProviderAccountLaunch } from '../provider-accounts.js';
import { createHash } from 'node:crypto';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { isAbsolute, join } from 'node:path';
import type { HostChatSchedulePayload, TaskUsage } from '../../../../../packages/teams/execution.js';
import type { TeamDataRef, TeamModelRoute } from './privateStore.js';
import { parseVisualizationArtifact, type VisualizationArtifact } from '../../../../../packages/teams/visualization.js';

export interface BotChatScope { teamId: string; sharedBotId: string; conversationId: string; sessionEpoch: number; sessionPartition?: string }
export interface BotChatCursor { scope: BotChatScope | null; sessionRevision: number; lastMessageSeq: number; lastChangeSeq: number; bootstrapFromSeq: number }
export type TeamChatQuery = { kind: 'before'; before_seq: number; limit: number } | { kind: 'range'; from_seq_exclusive: number; to_seq_inclusive: number } | { kind: 'by_id'; message_id: string };
export interface TeamDatasetOffer { dataset: string; version: number; write: boolean; reportReview?: true }
export interface TeamDataProof {
  teamId: string; generation: number; deploymentId: string; hostId: string; accountEpoch: number;
  taskId: string; permitId: string; expectedLastChangeSeq: number;
}
/** `continue` only. A waiting task continues with the reply to exactly its wait: the answer to its question, or (`approved`) the decision on the change it proposed. */
export interface TeamContinuation { epoch: number; expected_checkpoint_digest: string; answer?: { wait_id: string; message_id: string; text: string; approved?: boolean } }
export interface ScheduleManagement { timeZone?: string }
export interface ScheduledOccurrence { scheduleId: string; scheduledFor: number; prompt: string; postId?: string }
export interface HostScheduledOccurrence extends ScheduledOccurrence { title: string; timeZone: string }
type ScheduleListArguments = { action: 'list'; after?: string; scheduleId?: string };
type ScheduleChangeArguments = Pick<HostChatSchedulePayload, 'scheduleId' | 'expectedRevision' | 'title' | 'prompt' | 'cron' | 'timeZone'>
  & { action: Exclude<HostChatSchedulePayload['action'], 'list'> };
export type TeamScheduleArguments = ScheduleListArguments | ScheduleChangeArguments;
export interface TeamHostBootstrap {
  scheduleManagement?: ScheduleManagement;
  scheduledOccurrence?: ScheduledOccurrence;
  version: 3; type: 'inspect_scope' | 'inspect_result' | 'inspect_task' | 'run' | 'run_private' | 'continue'; storageRoot: string; workerExecutable: string; scope: BotChatScope;
  taskId?: string; invocationId?: string; instructions?: string; inputBatchRef?: TeamDataRef;
  continuation?: TeamContinuation;
  /** Offer the Bot the ask-the-requester tool (`run` and `continue`). */
  askRequester?: boolean;
  /** Offer the Bot its shared list (`run` and `continue`): the title, and what the Bot is told the list is for.
   * With `approval: 'requester'` the Bot can only propose a change and the task waits for the requester's decision; this needs `askRequester`. */
  sharedList?: { title: string; description: string; approval?: 'requester' };
  sharedData?: TeamDatasetOffer[];
  /** Conversation reads and human-reviewed proposals, independent of shared report offers. */
  teamDataset?: true;
  /** The Local Apps of this Desktop the run may use (`run` and `continue`), by id: at most `LOCAL_APPS_OFFERED`, and left out when there are none.
   * Their tools are asked for and called through the `local_app_tools` and `local_app_call` operations, and for no other app. */
  localApps?: Array<{ id: string; name: string; description?: string }>;
  /** The other Bots of the Chat this run may hand part of the request to (`run` and `continue`), by shared Bot id: at most `DELEGATES_OFFERED`, and left out when there are none.
   * A request to one that waits for no reply goes through the `delegate` operation; one that waits is the run's pause (`wait.kind` `delegation`). */
  delegates?: Array<{ id: string; name: string; description?: string }>;
  visualizations?: true;
  /** Nobody asked the Bot for this task (`run` and `continue`): offer it the tool that leaves the message unanswered. */
  mayDecline?: boolean;
  /** With `mayDecline` only: the member wrote this message to the Bot directly (a Bot DM), so the Bot answers unless it plainly needs no answer. */
  addressed?: boolean;
  knowledge?: Array<{ id: string; title: string; text: string }>;
  deadlineAt?: number; model?: Omit<TeamModelRoute, 'credential_id'>; credentials?: ProviderAccountEnvelope;
  limits?: { max_turns: number; context_window_tokens: number; output_tokens_per_request: number; physical_dispatches: number };
}
/** What a paused task is blocked on, as the runtime's durable checkpoint names it: a question, or (`tool_approval`) a proposed list change, whose `question` is that change as JSON,
 * or (`delegation`) a request to another Bot whose reply the task waits for, whose `question` is that call (`target`, `request`, `expectReply`) as JSON. */
export interface TeamTaskWait { waitId: string; kind: 'human_input' | 'tool_approval' | 'delegation'; logicalStepId: string; question: string; requestDigest: string }
export interface TeamRunResult {
  /** `declined`: the Bot chose not to answer; `text` is empty and there is no document. */
  status: 'inspected' | 'not_found' | 'completed' | 'failed' | 'waiting' | 'declined'; cursor: BotChatCursor; text?: string; finishedAt?: number;
  visualization?: VisualizationArtifact;
  document?: { operationId: string; deliveryId: string; title: string; markdown: string; sha256: string };
  /** `dispatchedRequests` counts every attempt of the task, `attemptDispatchedRequests` this process only. */
  dispatchedRequests?: number; attemptDispatchedRequests?: number; deniedTools?: number; usage?: TaskUsage;
  /** `waiting` only: the worker has exited and the task continues from this checkpoint with the answer. */
  wait?: TeamTaskWait; checkpointDigest?: string; pausedAt?: number;
}
/** `inspect_task`: what the durable session says about one task. Always inspect again before the next attempt. */
export interface TeamTaskCheckpoint {
  status: 'task_checkpoint'; taskId: string; phase: 'absent' | 'admitted' | 'in_flight' | 'result_recorded';
  cursor: { sessionRevision: number; lastMessageSeq: number; lastChangeSeq: number };
  attempts: number; dispatchesObserved: number; continuable: boolean; reason?: string; wait?: TeamTaskWait; checkpointDigest: string;
}
export type TeamHostResult = TeamRunResult | TeamTaskCheckpoint;
/** The result of every bootstrap except `inspect_task`. */
export function runResult(result: TeamHostResult): TeamRunResult { if (result.status === 'task_checkpoint') throw new Error('TEAM_HOST_PROTOCOL'); return result; }
const DIGEST = /^[a-f0-9]{64}$/u, count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const WAIT_ID = /^wait_[a-f0-9]{40}$/u;
function wait(value: unknown): value is TeamTaskWait {
  if (!object(value)) return false;
  exact(value, ['waitId', 'kind', 'logicalStepId', 'question', 'requestDigest']);
  return typeof value.waitId === 'string' && WAIT_ID.test(value.waitId) && typeof value.logicalStepId === 'string' && value.logicalStepId.length <= 256
    && (value.kind === 'human_input' || value.kind === 'tool_approval' || value.kind === 'delegation')
    && typeof value.question === 'string' && !!value.question.trim() && Buffer.byteLength(value.question) <= (value.kind === 'human_input' ? 2000 : OPERATION_BYTES) && typeof value.requestDigest === 'string' && DIGEST.test(value.requestDigest);
}
/** One request of the running Bot to its shared list. A write names the durable step it belongs to, which is its identity in the operation ledger,
 * and on a list whose changes the requester approves also the wait in which they approved it. */
export type TeamOperation = { tool: 'list_read' }
  | { tool: 'chat_schedule'; logicalStepId?: never; arguments: ScheduleListArguments }
  | { tool: 'chat_schedule'; logicalStepId: string; arguments: ScheduleChangeArguments }
  | { tool: 'list_write'; logicalStepId: string; approvalRef?: string; arguments: Record<string, unknown> }
  | { tool: 'team_dataset'; arguments: Record<string, unknown>; logicalStepId?: string }
  | { tool: 'data_read'; offer: TeamDatasetOffer; arguments: Record<string, unknown> }
  | { tool: 'data_write'; offer: TeamDatasetOffer; logicalStepId: string; arguments: Record<string, unknown> }
  /** The tools of one offered Local App, as its MCP server lists them now. */
  | { tool: 'local_app_tools'; arguments: { app: string } }
  /** One call of a tool of an offered Local App. Its step is its identity: a process that continues the task sends the same step again and is given the recorded result, not a second call. */
  | { tool: 'local_app_call'; logicalStepId: string; arguments: { app: string; tool: string; arguments: Record<string, unknown> } }
  /** A request to one offered Bot that does not wait for its reply. Its step is its identity: a process that continues the task sends the same step again and is given the recorded result. */
  | { tool: 'delegate'; logicalStepId: string; arguments: { target: string; request: string } };
/** `established: false` says nobody knows whether the write happened: the worker then stops with the call unfinished instead of telling the model a guess. */
export interface TeamOperationOutcome { established: boolean; succeeded: boolean; result: Record<string, unknown> }
/** What one operation's result may carry back to the worker, as JSON. */
export const OPERATION_BYTES = 64 * 1024;
/** The most Local Apps one run is offered. */
export const LOCAL_APPS_OFFERED = 16;
/** The most Bots one run is offered to delegate to, and the most a request to one may say. */
export const DELEGATES_OFFERED = 20;
export const DELEGATION_REQUEST_BYTES = 2000;
export class TeamHostFailure extends Error { constructor(readonly code: string) { super('TEAM_HOST_FAILED'); } }

// A handler can also be called directly by another host runner. Keep the check
// inside it and mark which authorizer it runs, never a previous check's result.
const frameAuthorizer = Symbol('frameAuthorizer');
type Authorize = () => Promise<void>;
type FrameHandler<T, R> = ((input: T) => Promise<R>) & { [frameAuthorizer]?: Authorize };
export function authorizedHostFrame<T, R>(authorize: Authorize, handle: (input: T) => Promise<R>): FrameHandler<T, R> {
  return Object.assign(async (input: T) => {
    await authorize();
    return handle(input);
  }, { [frameAuthorizer]: authorize });
}

async function dispatchHostFrame<T, R>(authorize: Authorize | undefined, handler: FrameHandler<T, R>, input: T) {
  if (authorize && handler[frameAuthorizer] !== authorize) await authorize();
  return handler(input);
}

export interface TeamHostProcessOptions {
  executable: string; home: string; tmp: string; bootstrap: TeamHostBootstrap; signal: AbortSignal;
  assertCurrent(): void;
  accountCredentials?: (request: { accountId: string; identityGeneration: number; credentialRevision: number }) => Promise<ProviderAccountLaunch>;
  readChat?: (query: TeamChatQuery) => Promise<TeamDataRef>;
  operate?: (operation: TeamOperation) => Promise<TeamOperationOutcome>;
  authorize?: () => Promise<void>;
  spawnProcess?: (executable: string, args: string[], options: Parameters<typeof spawn>[2]) => ChildProcessWithoutNullStreams;
  timeoutMs?: number;
}

/** Packaged paths are fixed. Source checkout overrides require an explicit validation switch. */
export async function resolveTeamBinaries(options: { isPackaged: boolean; resourcesPath?: string; environment?: NodeJS.ProcessEnv }): Promise<{ host: string; worker: string }> {
  const environment = options.environment ?? process.env;
  async function binary(name: 'host' | 'worker'): Promise<string> {
    let path: string | undefined;
    if (options.isPackaged) path = join(options.resourcesPath ?? process.resourcesPath, 'bin', `harness-team-${name}`);
    else if (environment.LINGXI_TEAM_RUNTIME_VALIDATION === '1') path = environment[`LINGXI_TEAM_${name.toUpperCase()}_BIN`];
    if (!path || !isAbsolute(path)) throw new Error('TEAM_RUNTIME_UNAVAILABLE');
    const info = await lstat(path).catch(() => undefined);
    if (!info?.isFile() || (info.mode & 0o111) === 0) throw new Error('TEAM_RUNTIME_UNAVAILABLE'); return path;
  }
  const [host, worker] = await Promise.all([binary('host'), binary('worker')]);
  return { host, worker };
}
const probeBinary = promisify(execFile);
export async function cleanScheduledWork(host: string, occurrence: string): Promise<void> {
  await probeBinary(host, ['--clean-scheduled-work', occurrence], {
    timeout: 20_000, killSignal: 'SIGKILL', maxBuffer: 1024, env: { PATH: '/usr/bin:/bin', LANG: 'C' },
  });
}

export type ChatScheduleCapability = boolean | 'unknown';
const capabilityCache = new Map<string, { identity: string; result: Promise<ChatScheduleCapability>; retryAt: number; failures: number }>();

async function probeChatScheduleBinary(path: string): Promise<ChatScheduleCapability> {
  try {
    const { stdout } = await probeBinary(path, ['--chat-schedules-capability'], {
      encoding: 'buffer', timeout: 2000, killSignal: 'SIGKILL', maxBuffer: 1024, env: { PATH: '/usr/bin:/bin', LANG: 'C' },
    });
    return stdout.toString('utf8').trim() === 'chat-schedules-v3';
  } catch (failure) {
    const { code, signal, killed } = failure as { code?: number; signal?: string; killed?: boolean };
    return !killed && !signal && typeof code === 'number' ? false : 'unknown';
  }
}

/** Check the actual pair. Development overrides and partial binary upgrades can differ from the product pin. */
export async function supportsChatSchedules(binaries: { host: string; worker: string }): Promise<ChatScheduleCapability> {
  const supports = async (role: 'host' | 'worker'): Promise<ChatScheduleCapability> => {
    const path = binaries[role];
    const info = await lstat(path, { bigint: true }).catch(() => undefined);
    if (!info?.isFile()) return 'unknown';
    // Windows has no execute bits. Probe native executables only, without a shell.
    if (process.platform === 'win32' ? !isAbsolute(path) || !/\.exe$/iu.test(path) : (info.mode & 0o111n) === 0n) return 'unknown';
    const identity = [info.dev, info.ino, info.size, info.ctimeNs].join('/');
    const cached = capabilityCache.get(path);
    if (cached?.identity === identity && cached.retryAt > performance.now()) return cached.result;
    const entry = { identity, retryAt: Infinity, failures: cached?.identity === identity ? cached.failures : 0,
      result: probeChatScheduleBinary(path).then(result => {
        if (result === 'unknown') {
          entry.retryAt = performance.now() + Math.min(30_000, 1000 * 2 ** entry.failures);
          entry.failures = Math.min(5, entry.failures + 1);
        }
        return result;
      }) };
    capabilityCache.set(path, entry);
    return entry.result;
  };
  const results = await Promise.all([supports('host'), supports('worker')]);
  return results.includes(false) ? false : results.includes('unknown') ? 'unknown' : true;
}

const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
function exact(v: Record<string, unknown>, required: string[], optional: string[] = []): void {
  if (required.some(k => !(k in v)) || Object.keys(v).some(k => !required.includes(k) && !optional.includes(k))) throw new Error('TEAM_HOST_PROTOCOL');
}
const datasetId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(value);
const fieldId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/u.test(value)
  && !['__proto__', 'prototype', 'constructor', '_record', '_revision', '_schemaVersion', '_partition', '_archived'].includes(value);
const datasetLabel = (value: unknown): boolean => typeof value === 'string' && !!value.trim()
  && value.length <= 120 && !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value);

function datasetRow(value: unknown, fields?: Map<string, string>): void {
  if (!object(value) || !Object.keys(value).length || Object.keys(value).length > 32 || Buffer.byteLength(JSON.stringify(value)) > 8192)
    throw new Error('TEAM_HOST_PROTOCOL');
  if (fields && fields.size !== Object.keys(value).length) throw new Error('TEAM_HOST_PROTOCOL');
  for (const [id, item] of Object.entries(value)) {
    const type = fields?.get(id);
    if (!fieldId(id) || !['string', 'number', 'boolean'].includes(typeof item)
      || typeof item === 'number' && !Number.isFinite(item)
      || fields && !(type === 'integer' ? Number.isSafeInteger(item) : type === typeof item))
      throw new Error('TEAM_HOST_PROTOCOL');
  }
}

/** Validate only conversation inputs. The service derives the principal, conversation and approval recipient. */
function teamDatasetOperation(args: Record<string, unknown>, step?: string): TeamOperation {
  if (Buffer.byteLength(JSON.stringify(args)) > OPERATION_BYTES) throw new Error('TEAM_HOST_PROTOCOL');
  switch (args.action) {
    case 'list':
      exact(args, ['action'], ['after', 'limit']);
      if (step !== undefined || ('after' in args && !datasetId(args.after))
        || ('limit' in args && (!Number.isSafeInteger(args.limit) || Number(args.limit) < 1 || Number(args.limit) > 20))) {
        throw new Error('TEAM_HOST_PROTOCOL');
      }
      break;
    case 'describe':
      exact(args, ['action', 'dataset']);
      if (step !== undefined || !datasetId(args.dataset)) throw new Error('TEAM_HOST_PROTOCOL');
      break;
    case 'query': {
      exact(args, ['action', 'dataset', 'query']);
      const q = args.query;
      if (step !== undefined || !datasetId(args.dataset) || !object(q)) throw new Error('TEAM_HOST_PROTOCOL');
      exact(q, [], ['select', 'where', 'orderBy', 'groupBy', 'aggregates', 'limit', 'after']);
      if ('limit' in q && (!Number.isSafeInteger(q.limit) || Number(q.limit) < 1 || Number(q.limit) > 50)
        || 'select' in q && (!Array.isArray(q.select) || q.select.length > 64 || !q.select.every(fieldId))
        || 'groupBy' in q && (!Array.isArray(q.groupBy) || !q.groupBy.every(fieldId))
        || 'orderBy' in q && !Array.isArray(q.orderBy) || 'aggregates' in q && !Array.isArray(q.aggregates)
        || Buffer.byteLength(JSON.stringify(q)) > 8192
        || 'after' in q && !Array.isArray(q.after)) throw new Error('TEAM_HOST_PROTOCOL');
      break;
    }
    case 'create': {
      exact(args, ['action', 'title', 'fields'], ['value']);
      if (!step || !datasetLabel(args.title) || !Array.isArray(args.fields) || !args.fields.length || args.fields.length > 32)
        throw new Error('TEAM_HOST_PROTOCOL');
      const fields = new Map<string, string>();
      for (const f of args.fields) {
        if (!object(f)) throw new Error('TEAM_HOST_PROTOCOL');
        exact(f, ['id', 'label', 'type']);
        if (!fieldId(f.id) || fields.has(f.id) || !datasetLabel(f.label)
          || typeof f.type !== 'string' || !['string', 'number', 'integer', 'boolean'].includes(f.type)) throw new Error('TEAM_HOST_PROTOCOL');
        fields.set(f.id, f.type);
      }
      if ('value' in args) datasetRow(args.value, fields);
      break;
    }
    case 'insert':
      exact(args, ['action', 'dataset', 'value']);
      if (!step || !datasetId(args.dataset)) throw new Error('TEAM_HOST_PROTOCOL');
      datasetRow(args.value);
      break;
    case 'patch':
      exact(args, ['action', 'dataset', 'record', 'changes']);
      if (!step || !datasetId(args.dataset) || !datasetId(args.record)) throw new Error('TEAM_HOST_PROTOCOL');
      datasetRow(args.changes);
      break;
    default: throw new Error('TEAM_HOST_PROTOCOL');
  }
  return { tool: 'team_dataset', arguments: args, ...(step ? { logicalStepId: step } : {}) };
}

function cursor(value: unknown): value is BotChatCursor {
  if (!object(value)) return false;
  exact(value, ['scope', 'sessionRevision', 'lastMessageSeq', 'lastChangeSeq', 'bootstrapFromSeq']);
  return ['sessionRevision', 'lastMessageSeq', 'lastChangeSeq', 'bootstrapFromSeq'].every(k => Number.isSafeInteger(value[k]) && (value[k] as number) >= 0);
}
export const validScheduleCursor = (value: unknown): value is string => typeof value === 'string'
  && /^[0-9]{1,16}:[A-Za-z0-9_-]{8,64}$/u.test(value) && Number.isSafeInteger(Number(value.split(':', 1)[0]));
function scheduleArguments(args: Record<string, unknown>): TeamScheduleArguments {
  const fields = ['title', 'prompt', 'cron', 'timeZone'];
  switch (args.action) {
    case 'list':
      exact(args, ['action'], ['after', 'scheduleId']);
      if ('after' in args && (!validScheduleCursor(args.after) || 'scheduleId' in args)) throw new Error('TEAM_HOST_PROTOCOL');
      break;
    case 'create': exact(args, ['action', 'title', 'prompt', 'cron'], ['timeZone']); break;
    case 'update':
      exact(args, ['action', 'scheduleId', 'expectedRevision'], fields);
      if (!fields.some(key => key in args)) throw new Error('TEAM_HOST_PROTOCOL');
      break;
    case 'pause': case 'resume': case 'cancel': exact(args, ['action', 'scheduleId', 'expectedRevision']); break;
    default: throw new Error('TEAM_HOST_PROTOCOL');
  }
  if (typeof args.title === 'string' && args.title.length > 120 || typeof args.cron === 'string' && args.cron.length > 160
    || typeof args.prompt === 'string' && Buffer.byteLength(args.prompt) > 8192 || typeof args.timeZone === 'string' && args.timeZone.length > 128
    || fields.some(key => key in args && (typeof args[key] !== 'string' || !args[key].trim() || args[key].includes('\0')))
    || 'scheduleId' in args && (typeof args.scheduleId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/u.test(args.scheduleId))
    || 'expectedRevision' in args && (!Number.isSafeInteger(args.expectedRevision) || (args.expectedRevision as number) < 1))
    throw new Error('TEAM_HOST_PROTOCOL');
  return args as unknown as TeamScheduleArguments;
}

/** Private major 3 only; no credential, prompt, provider output or stderr is logged. */
export async function runTeamHost(options: TeamHostProcessOptions): Promise<TeamHostResult> {
  options.assertCurrent(); if (options.signal.aborted || options.bootstrap.version !== 3) throw new Error('INVALID_SESSION');
  const bootstrap = JSON.stringify(options.bootstrap);
  if (Buffer.byteLength(bootstrap) > 4 * 1024 * 1024) throw new Error('INVALID_TEAM_SNAPSHOT');
  const child = (options.spawnProcess ?? spawn)(options.executable, [], {
    cwd: options.home, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    env: { HOME: options.home, LINGXI_CONFIG_DIR: options.home, TMPDIR: options.tmp, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'C', LC_ALL: 'C',
      CFFIXED_USER_HOME: options.home, __CF_USER_TEXT_ENCODING: `0x${(process.getuid?.() ?? 0).toString(16).toUpperCase()}:0x8000100:0x0` },
  }) as ChildProcessWithoutNullStreams;
  const controller = new AbortController();
  return new Promise<TeamHostResult>((resolve, reject) => {
    let completed = false, result: TeamHostResult | undefined, buffered = Buffer.alloc(0), bytes = 0, sequence = 0n;
    const requests = new Set<Promise<void>>(); let chain = Promise.resolve();
    const stop = () => {
      controller.abort(); child.stdin.destroy();
      if (child.exitCode === null) { child.kill('SIGTERM'); const kill = setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 2000); kill.unref(); child.once('close', () => clearTimeout(kill)); }
    };
    const finish = (error?: Error) => {
      if (completed) return; completed = true; clearTimeout(timer); options.signal.removeEventListener('abort', abort); stop();
      if (error) reject(error); else if (result) resolve(result); else reject(new Error('TEAM_HOST_INTERRUPTED'));
    };
    const abort = () => finish(new Error('INVALID_SESSION'));
    const timer = setTimeout(() => finish(new Error('TEAM_HOST_INTERRUPTED')), options.timeoutMs ?? 310_000);
    const send = (value: unknown) => { if (completed || controller.signal.aborted) throw new Error('INVALID_SESSION'); options.assertCurrent(); child.stdin.write(`${JSON.stringify(value)}\n`); };
    const frame = (line: Buffer) => {
      options.assertCurrent(); const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line));
      if (!object(value) || value.version !== 3 || result) throw new Error('TEAM_HOST_PROTOCOL');
      if (options.bootstrap.type === 'run_private' && (value.type === 'read_chat' || value.type === 'operation')) throw new Error('TEAM_HOST_PROTOCOL');
      if (['provider_account_refresh', 'read_chat', 'authorize', 'operation'].includes(value.type as string)) {
        if (value.type === 'operation') exact(value, ['version','type','id','tool','arguments'], ['logicalStepId','approvalRef']);
        else exact(value, value.type === 'provider_account_refresh' ? ['version','type','id','account_id','identity_generation','credential_revision'] : value.type === 'read_chat' ? ['version','type','id','query'] : ['version','type','id']);
        if (typeof value.id !== 'string') throw new Error('TEAM_HOST_PROTOCOL');
        const match = /^(provider_account_refresh|read_chat|authorize|operation)-([1-9][0-9]{0,19})$/u.exec(value.id);
        if (!match || match[1] !== value.type || BigInt(match[2]!) <= sequence || BigInt(match[2]!) > 18446744073709551615n || requests.size >= 8) throw new Error('TEAM_HOST_PROTOCOL'); sequence = BigInt(match[2]!);
        const request = (async () => {
          if (value.type === 'provider_account_refresh') {
            if (!options.accountCredentials || !options.bootstrap.credentials || typeof value.account_id !== 'string' || !/^[a-f0-9-]{36}$/.test(value.account_id)
              || !Number.isSafeInteger(value.identity_generation) || !Number.isSafeInteger(value.credential_revision) || (value.identity_generation as number) < 1 || (value.credential_revision as number) < 0) throw new Error('TEAM_HOST_PROTOCOL');
            const accounts = await dispatchHostFrame(options.authorize, options.accountCredentials, {
              accountId: value.account_id, identityGeneration: value.identity_generation as number, credentialRevision: value.credential_revision as number,
            });
            send({ version: 3, type: 'provider_accounts_updated', id: value.id, credentials: providerAccountEnvelope(accounts, options.bootstrap.credentials.provider_account_profiles) });
          } else if (value.type === 'read_chat') {
            if (!options.readChat || !object(value.query)) throw new Error('TEAM_HOST_PROTOCOL');
            const q = value.query;
            if (q.kind === 'before') exact(q, ['kind', 'before_seq', 'limit']); else if (q.kind === 'range') exact(q, ['kind', 'from_seq_exclusive', 'to_seq_inclusive']); else if (q.kind === 'by_id') exact(q, ['kind', 'message_id']); else throw new Error('TEAM_HOST_PROTOCOL');
            const reference = await dispatchHostFrame(options.authorize, options.readChat, q as unknown as TeamChatQuery);
            send({ version: 3, type: 'chat_read', id: value.id, reference });
          } else if (value.type === 'operation') {
            const { tool, arguments: args, logicalStepId: step, approvalRef: approval } = value;
            const { taskId, sharedList, sharedData } = options.bootstrap;
            if (!options.operate || !taskId || !object(args)) throw new Error('TEAM_HOST_PROTOCOL');
            const stableStep = typeof step === 'string' && step.startsWith(`${taskId}/t`)
              && /^\/t[0-9]{1,10}\/c[0-9]{1,10}$/u.test(step.slice(taskId.length)) ? step : undefined;
            let operation: TeamOperation;
            if (tool === 'chat_schedule') {
              if (!options.authorize || !options.bootstrap.scheduleManagement || options.bootstrap.scheduledOccurrence || approval !== undefined
                || options.bootstrap.mayDecline && !options.bootstrap.addressed
                || !['run', 'continue'].includes(options.bootstrap.type)) throw new Error('TEAM_HOST_PROTOCOL');
              const arguments_ = scheduleArguments(args);
              if (arguments_.action === 'list') {
                if (step !== undefined) throw new Error('TEAM_HOST_PROTOCOL');
                operation = { tool, arguments: arguments_ };
              } else {
                if (!stableStep) throw new Error('TEAM_HOST_PROTOCOL');
                operation = { tool, logicalStepId: stableStep, arguments: arguments_ };
              }
            } else if (tool === 'team_dataset') {
              if (!options.authorize || options.bootstrap.teamDataset !== true || options.bootstrap.scheduledOccurrence
                || options.bootstrap.mayDecline && !options.bootstrap.addressed || approval !== undefined
                || !['run', 'continue'].includes(options.bootstrap.type) || step !== undefined && !stableStep)
                throw new Error('TEAM_HOST_PROTOCOL');
              operation = teamDatasetOperation(args, stableStep);
            } else if (tool === 'data_read' || tool === 'data_write') {
              // teamsApi's Bot data operations: data_read reads a shared report, data_write opens a review case on one.
              const offer = sharedData?.find(entry => entry.dataset === args.dataset);
              if (!offer || approval !== undefined) throw new Error('TEAM_HOST_PROTOCOL');
              if (tool === 'data_write' && stableStep && offer.write && offer.reportReview && args.action === 'openReportReview') {
                exact(args, ['action', 'dataset', 'release', 'group']); operation = { tool, offer, arguments: args, logicalStepId: stableStep };
              } else if (tool === 'data_read' && step === undefined && args.action === 'getReport') {
                exact(args, ['action', 'dataset', 'release'], ['after', 'limit']); operation = { tool, offer, arguments: args };
              } else throw new Error('TEAM_HOST_PROTOCOL');
            } else if (tool === 'local_app_tools' || tool === 'local_app_call') {
              // Only the apps this run was offered. A request for another one is a violation of the protocol, not a refusal the model is shown.
              const app = args.app;
              if (approval !== undefined || typeof app !== 'string' || !options.bootstrap.localApps?.some(offered => offered.id === app)) throw new Error('TEAM_HOST_PROTOCOL');
              if (tool === 'local_app_tools' && step === undefined) {
                exact(args, ['app']); operation = { tool, arguments: { app } };
              } else if (tool === 'local_app_call' && stableStep) {
                exact(args, ['app', 'tool', 'arguments']);
                const named = args.tool, given = args.arguments;
                if (typeof named !== 'string' || !named || named.length > 200 || !object(given)) throw new Error('TEAM_HOST_PROTOCOL');
                operation = { tool, logicalStepId: stableStep, arguments: { app, tool: named, arguments: given } };
              } else throw new Error('TEAM_HOST_PROTOCOL');
            } else if (tool === 'delegate') {
              // Only the Bots this run was offered, and only a request that waits for no reply: the other kind is the run's pause.
              exact(args, ['target', 'request']);
              const { target, request: text } = args;
              if (!stableStep || approval !== undefined || typeof target !== 'string' || !options.bootstrap.delegates?.some(offered => offered.id === target)
                || typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > DELEGATION_REQUEST_BYTES || text.includes('\0')) throw new Error('TEAM_HOST_PROTOCOL');
              operation = { tool, logicalStepId: stableStep, arguments: { target, request: text } };
            } else if (tool === 'list_write' && sharedList && stableStep
              && (sharedList.approval === 'requester' ? typeof approval === 'string' && WAIT_ID.test(approval) : approval === undefined)) {
              operation = { tool, logicalStepId: stableStep, ...(typeof approval === 'string' ? { approvalRef: approval } : {}), arguments: args };
            } else if (tool === 'list_read' && sharedList && step === undefined && approval === undefined && !Object.keys(args).length) {
              operation = { tool };
            } else throw new Error('TEAM_HOST_PROTOCOL');
            await options.authorize?.();
            const outcome = await options.operate(operation);
            if (!object(outcome.result) || Buffer.byteLength(JSON.stringify(outcome.result)) > OPERATION_BYTES) throw new Error('TEAM_HOST_PROTOCOL');
            send({ version: 3, type: 'operation_result', id: value.id, established: outcome.established, succeeded: outcome.established && outcome.succeeded, result: outcome.established ? outcome.result : {} });
          } else { if (!options.authorize) throw new Error('TEAM_HOST_PROTOCOL'); await options.authorize(); send({ version: 3, type: 'authorized', id: value.id }); }
        })();
        requests.add(request); void request.catch(() => finish(new Error('TEAM_HOST_PROTOCOL'))).finally(() => requests.delete(request));
      } else if (value.type === 'result') {
        const kind = options.bootstrap.type, allowed = kind === 'inspect_scope' ? ['inspected'] : kind === 'inspect_result' ? ['not_found','completed','failed','declined'] : kind === 'inspect_task' ? ['task_checkpoint']
          : [...(options.bootstrap.askRequester === true ? ['completed','failed','waiting'] : ['completed','failed']), ...(options.bootstrap.mayDecline === true ? ['declined'] : [])];
        if (typeof value.status !== 'string' || !allowed.includes(value.status)
          || (kind === 'run_private' && value.document !== undefined)) throw new Error('TEAM_HOST_PROTOCOL');
        if (value.status === 'task_checkpoint') {
          exact(value,['version','type','status','taskId','phase','cursor','attempts','dispatchesObserved','pendingToolCalls','continuable','checkpointDigest'],['reason','wait']);
          if(!object(value.cursor)||Object.keys(value.cursor).sort().join(',')!=='lastChangeSeq,lastMessageSeq,sessionRevision'
            ||!Object.values(value.cursor).every(count))throw new Error('TEAM_HOST_PROTOCOL');
          if (value.taskId !== options.bootstrap.taskId || !['absent','admitted','in_flight','result_recorded'].includes(value.phase as string) || !count(value.attempts) || !count(value.dispatchesObserved)
            || typeof value.continuable !== 'boolean' || typeof value.checkpointDigest !== 'string' || !DIGEST.test(value.checkpointDigest) || !Array.isArray(value.pendingToolCalls) || !object(value.cursor)
            || value.reason !== undefined && (typeof value.reason !== 'string' || !/^[a-z_]{3,60}$/u.test(value.reason)) || value.wait !== undefined && !wait(value.wait)) throw new Error('TEAM_HOST_PROTOCOL');
          result = { status: 'task_checkpoint', taskId: value.taskId as string, phase: value.phase as TeamTaskCheckpoint['phase'], cursor:value.cursor as TeamTaskCheckpoint['cursor'], attempts: value.attempts, dispatchesObserved: value.dispatchesObserved, continuable: value.continuable,
            checkpointDigest: value.checkpointDigest, ...(value.reason !== undefined ? { reason: value.reason as string } : {}), ...(value.wait !== undefined ? { wait: value.wait as TeamTaskWait } : {}) };
          return;
        }
        if (value.status === 'inspected' || value.status === 'not_found') exact(value,['version','type','status','cursor']);
        else if (value.status === 'waiting') {
          exact(value,['version','type','status','cursor','wait','checkpointDigest','pausedAt','dispatchedRequests','attemptDispatchedRequests','deniedTools','usage']);
          if (!wait(value.wait) || typeof value.checkpointDigest !== 'string' || !DIGEST.test(value.checkpointDigest) || !count(value.pausedAt) || !count(value.dispatchedRequests)) throw new Error('TEAM_HOST_PROTOCOL');
        }
        // A result recorded by an earlier runtime has no per-attempt count.
        else exact(value,['version','type','status','cursor','text','finishedAt','dispatchedRequests','deniedTools','usage'],['document','attemptDispatchedRequests','visualization']);
        if (value.visualization !== undefined && (value.status !== 'completed' || kind === 'run_private')) throw new Error('TEAM_HOST_PROTOCOL');
        const visualization = parseVisualizationArtifact(value.visualization, options.bootstrap.taskId);
        if (!cursor(value.cursor)
          || (['completed','failed','declined'].includes(value.status) && (typeof value.text !== 'string' || Buffer.byteLength(value.text) > 8192 || !Number.isSafeInteger(value.finishedAt)))
          || (value.status === 'declined' && (value.text !== '' || value.document !== undefined))
          || (value.document !== undefined && (!object(value.document) || typeof value.document.markdown !== 'string' || Buffer.byteLength(value.document.markdown) > 256 * 1024))) throw new Error('TEAM_HOST_PROTOCOL');
        if (value.cursor.sessionRevision === 0 ? value.cursor.scope !== null : JSON.stringify(value.cursor.scope) !== JSON.stringify(options.bootstrap.scope)) throw new Error('TEAM_HOST_PROTOCOL');
        if (value.document !== undefined) {
          const d = value.document as Record<string,unknown>; exact(d,['operationId','deliveryId','title','markdown','sha256']);
          if (typeof d.title !== 'string' || !d.title.trim() || d.title.length>120 || typeof d.markdown !== 'string'
            || ![d.operationId,d.deliveryId].every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{8,64}$/u.test(id))
            || d.sha256 !== createHash('sha256').update(d.markdown).digest('hex')) throw new Error('TEAM_HOST_PROTOCOL');
        }
        if (value.usage !== undefined) {
          const usage = value.usage; if (!object(usage)) throw new Error('TEAM_HOST_PROTOCOL');
          if (usage.status === 'missing') exact(usage,['status']);
          else { exact(usage,['status','inputTokens','outputTokens'],['costMicros','currency']);
            if (!['partial','complete'].includes(usage.status as string) || !['inputTokens','outputTokens'].every(k=>Number.isSafeInteger(usage[k]) && (usage[k] as number)>=0)
              || usage.costMicros !== undefined && (!Number.isSafeInteger(usage.costMicros) || (usage.costMicros as number)<0)
              || usage.currency !== undefined && (typeof usage.currency !== 'string' || !/^[A-Z]{3}$/u.test(usage.currency))) throw new Error('TEAM_HOST_PROTOCOL'); }
        }
        result = { status: value.status, cursor: value.cursor, ...(value.usage !== undefined ? { usage: value.usage } : {}), ...(value.text !== undefined ? { text: value.text } : {}), ...(value.document !== undefined ? { document: value.document } : {}), ...(visualization ? { visualization } : {}), ...(value.finishedAt !== undefined ? { finishedAt: value.finishedAt } : {}), ...(value.dispatchedRequests !== undefined ? { dispatchedRequests: value.dispatchedRequests } : {}),
          ...(value.attemptDispatchedRequests !== undefined ? { attemptDispatchedRequests: value.attemptDispatchedRequests } : {}), ...(value.deniedTools !== undefined ? { deniedTools: value.deniedTools } : {}),
          ...(value.status === 'waiting' ? { wait: value.wait, checkpointDigest: value.checkpointDigest, pausedAt: value.pausedAt } : {}) } as TeamRunResult;
      } else if (value.type === 'error') {
        exact(value, ['version','type','code']); if (typeof value.code !== 'string' || !/^[A-Z_]{3,60}$/u.test(value.code)) throw new Error('TEAM_HOST_PROTOCOL'); throw new TeamHostFailure(value.code);
      } else throw new Error('TEAM_HOST_PROTOCOL');
    };
    child.stdout.on('data', (data: Buffer) => {
      bytes += data.length; if (bytes > 4 * 1024 * 1024) { finish(new Error('TEAM_HOST_PROTOCOL')); return; }
      buffered = Buffer.concat([buffered, data]);
      for (;;) { const newline = buffered.indexOf(10); if (newline < 0) break; const line = buffered.subarray(0, newline); buffered = buffered.subarray(newline + 1);
        if (!line.length || line.length > 512 * 1024) { finish(new Error('TEAM_HOST_PROTOCOL')); return; }
        chain = chain.then(() => frame(line)); void chain.catch(error => finish(error instanceof TeamHostFailure ? error : new Error('TEAM_HOST_PROTOCOL'))); }
      if (buffered.length > 512 * 1024) finish(new Error('TEAM_HOST_PROTOCOL'));
    });
    child.stderr.on('data', (data: Buffer) => { bytes += data.length; if (bytes > 4 * 1024 * 1024) finish(new Error('TEAM_HOST_PROTOCOL')); });
    child.once('error', () => finish(new Error('TEAM_HOST_INTERRUPTED'))); child.stdin.on('error', () => finish(new Error('TEAM_HOST_INTERRUPTED')));
    child.once('close', code => { void chain.then(() => { if (buffered.length || code !== 0) finish(new Error('TEAM_HOST_INTERRUPTED')); else finish(); }, () => finish(new Error('TEAM_HOST_PROTOCOL'))); });
    options.signal.addEventListener('abort', abort, { once: true }); try { send(JSON.parse(bootstrap)); } catch { finish(new Error('INVALID_SESSION')); }
  });
}
