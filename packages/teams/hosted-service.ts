import { requestDeadline } from './request-deadline.js';
import { TeamsApiError } from './index.js';
import { chatSourceMessage, type ChatReadRequest, type ChatReadResult, type ChatSourceMessage } from './chat-source.js';
import { executionCommand, type LocalPublishableBot, type MemberExecutionPayloads, type PublishLocalBotInput, type SharedHostStatus } from './execution.js';
import { isMemberExecutionCommand } from './execution-validation.js';
import { teamsText } from './i18n.js';

/**
 * A Bot offered to people outside its publisher's Teams (a hosted Bot service). A service is a scope of its own: it is
 * not a Team, its callers are not members of anything, and no client reads its records directly. Everything goes through
 * the API: `/v1/services` for the service itself, and the Team message and task routes with `serviceId` for its sessions.
 */

/** The id space of a service. No Team has such an id, so an id alone says which scope it names. */
export const SERVICE_PREFIX = 's_';
export const isServiceId = (value: unknown): value is string => typeof value === 'string' && /^s_[A-Za-z0-9_-]{6,62}$/u.test(value);
export function newServiceId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return SERVICE_PREFIX + btoa(String.fromCharCode(...bytes)).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=/gu, '');
}

export type ServiceAudience = { mode: 'public' } | { mode: 'users'; uids: string[] };
/** How many requests of one caller, and of everyone, may be under way at once. */
export interface ServiceLimits { userConcurrent: number; serviceConcurrent: number }
/** Why a request would not be answered now, or `available`. */
export type ServiceAvailability = 'withdrawn' | 'disabled' | 'not_ready' | 'host_offline' | 'service_quota_exhausted' | 'user_quota_exhausted' | 'available';
/** What a person who may use a service is told about it. */
export interface ServiceView {
  serviceId: string; name: string; description: string; publisherName: string; sharedBotId: string;
  availability: ServiceAvailability; entered: boolean; generation?: number;
  /** Who pays for the model and the tools, who can read a session, and what the publisher says is kept. */
  cost: 'publisher'; visibility: 'requester_and_publisher'; retention: string;
  limits: { userConcurrent: number; userDaily?: number; userDailyLeft?: number };
}
/** The publisher's own view: everything they set. */
export interface PublishedService {
  serviceId: string; state: 'active' | 'withdrawn'; online: boolean; publisher: string; publisherName: string; sharedBotId: string;
  name: string; description: string; audience: ServiceAudience; limits: ServiceLimits; retention: string;
  cost: 'publisher'; visibility: 'requester_and_publisher'; revision: number; createdAt: number; updatedAt: number;
}
export type ServiceReportReason = 'harmful' | 'deceptive' | 'privacy' | 'spam' | 'other';
export type ServiceCommand =
  | { action: 'createService'; serviceId: string; sharedBotId: string; name: string; description: string; audience: ServiceAudience; limits: ServiceLimits; retention: string }
  | { action: 'updateService'; serviceId: string; expectedRevision: number; name?: string; description?: string; audience?: ServiceAudience; limits?: ServiceLimits; retention?: string }
  | { action: 'setServiceOnline'; serviceId: string; online: boolean }
  | { action: 'withdrawService'; serviceId: string }
  | { action: 'getService'; serviceId: string }
  /** `acknowledged` says the caller was shown who pays, who can read the session and what is kept. */
  | { action: 'enterService'; serviceId: string; acknowledged: true }
  | { action: 'leaveService'; serviceId: string }
  | { action: 'reportService'; serviceId: string; reportId: string; reason: ServiceReportReason; text: string; sessionId?: string }
  | { action: 'listServices' };
export interface ServiceList { published: PublishedService[]; entered: ServiceView[] }

/** `teamsTransport` for `/v1/services`: every action is `services(command)`. */
export function servicesTransport(base: string, token: () => Promise<string>, fetcher: typeof fetch = fetch) {
  return <T>(command: ServiceCommand): Promise<T> => requestDeadline(async active => {
    const credential = await token();
    active.throwIfAborted();
    const response = await fetcher(`${base}/v1/services`, { method: 'POST',
      headers: { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(command), cache: 'no-store', redirect: 'error', signal: active });
    const value = await response.json();
    if (!response.ok) throw new TeamsApiError(value?.error?.code ?? 'SERVICE_UNAVAILABLE', response.status);
    return value as T;
  });
}

const fail = (code: string): never => { throw new Error(code); };
const counter = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
/** The API gives times as ISO text; the message check takes what Firestore gives. */
const stamp = (value: unknown) => {
  const at = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isSafeInteger(at) && at >= 0 ? { toMillis: () => at } : fail('INVALID_SOURCE_TIME');
};
type Watermark = Pick<ChatReadResult, 'lastSeq' | 'lastChangeSeq'>;
type HistoryWindow = Watermark & { rows: ChatSourceMessage[]; bytes: number };

function readWatermark(data?: Partial<Watermark>): Watermark {
  if (!counter(data?.lastSeq) || !counter(data?.lastChangeSeq) || data.lastSeq > data.lastChangeSeq) return fail('INVALID_DATA');
  return { lastSeq: data.lastSeq, lastChangeSeq: data.lastChangeSeq };
}

function sourceRow(data: Record<string, unknown>, mark: Watermark): ChatSourceMessage {
  if (!data || typeof data.id !== 'string') return fail('INVALID_DATA');
  const { id, editedAt, createdAt, ...rest } = data;
  const row = chatSourceMessage(id, { ...rest, createdAt: stamp(createdAt), ...(editedAt == null ? {} : { editedAt: stamp(editedAt) }) });
  if (row.seq > mark.lastSeq || row.changeSeq > mark.lastChangeSeq || row.changeSeq < row.seq) return fail('MESSAGE_GAP');
  return row;
}

/** An append cannot affect an older page. An edit or recall can, so never
 * mix pages from opposite sides of that change. */
function sameHistory(mark: Watermark, next: Watermark) {
  return next.lastSeq >= mark.lastSeq && next.lastSeq - mark.lastSeq === next.lastChangeSeq - mark.lastChangeSeq;
}

const changedDuringRead = new Error('HISTORY_CHANGED');

/** Read only the requested slice through the service API. A fresh server
 * response authorizes every read before any previous page may be used. */
export function createServiceChatReader(call: (command: Record<string, unknown>) => Promise<unknown>, sessionLimit = 32, byteLimit = 4 * 1024 * 1024) {
  const windows = new Map<string, HistoryWindow>();
  const queues = new Map<string, Promise<unknown>>();
  let bytes = 0;
  function forget(key: string) {
    bytes -= windows.get(key)?.bytes ?? 0;
    windows.delete(key);
  }
  function remember(key: string, mark: Watermark, rows: ChatSourceMessage[]) {
    if (!rows.length || sessionLimit < 1 || byteLimit < 1) return;
    // At most four history pages per session, even for a large archive read.
    const window = rows.slice(-200);
    const size = new TextEncoder().encode(JSON.stringify(window)).byteLength;
    if (size > byteLimit) return;
    forget(key);
    while (windows.size && (windows.size >= sessionLimit || bytes + size > byteLimit)) forget(windows.keys().next().value!);
    windows.set(key, { ...mark, rows: window, bytes: size });
    bytes += size;
  }

  async function perform(request: ChatReadRequest, key: string): Promise<ChatReadResult> {
    const scope = { serviceId: request.teamId, generation: request.generation, conversationId: request.conversationId };
    let mark: Watermark | undefined;
    if (request.mode === 'changes') {
      let after = request.afterChangeSeq;
      const requested = request.throughChangeSeq;
      if (!counter(after) || !counter(request.throughMessageSeq) || (requested !== undefined && (!counter(requested) || requested < after))) return fail('INVALID_READ_CURSOR');
      const messages = new Map<string, ChatSourceMessage>();
      for (;;) {
        const limit = Math.min(100, Math.max(1, (requested ?? mark?.lastChangeSeq ?? Infinity) - after));
        const page = await call({ ...scope, action: 'sync', after, limit }) as {
          conversation?: Watermark; changes?: { seq: number; messageId: string; operation?: string }[]; messages?: Record<string, unknown>[];
        };
        const current = readWatermark(page?.conversation);
        mark ??= current;
        if (!sameHistory(mark, current)) throw changedDuringRead;
        const end = requested ?? mark.lastChangeSeq;
        if (after > end || end > mark.lastChangeSeq || request.throughMessageSeq > mark.lastSeq) return fail('INVALID_READ_CURSOR');
        if (!Array.isArray(page.changes) || !Array.isArray(page.messages) || page.messages.length > limit) return fail('INVALID_DATA');
        if (page.changes.length !== Math.min(limit, current.lastChangeSeq - after)) return fail('CHANGE_GAP');
        const sent = new Map(page.messages.map(data => {
          const row = sourceRow(data, current);
          return [row.messageId, row];
        }));
        for (const change of page.changes) {
          if (change?.seq !== ++after || typeof change.messageId !== 'string') return fail('CHANGE_GAP');
          const message = sent.get(change.messageId);
          if (!message || message.changeSeq < change.seq) return fail('MESSAGE_GAP');
          if (request.editsOnly && !['create', 'edit', 'recall'].includes(change.operation ?? '')) return fail('INVALID_DATA');
          if (change.seq <= end && (!request.editsOnly || change.operation !== 'create') && message.seq <= request.throughMessageSeq) {
            messages.set(change.messageId, message);
          }
        }
        if (after >= end) return { ...mark, messages: [...messages.values()].sort((a, b) => a.seq - b.seq), hasMore: end < mark.lastChangeSeq };
      }
    }

    const through = request.mode === 'recent' ? request.throughSeq : request.mode === 'range' ? request.toSeqInclusive
      : request.mode === 'before' ? request.beforeSeq - 1 : undefined;
    if ((through !== undefined && (!counter(through) || (!through && request.mode !== 'before')))
        || (request.mode === 'range' && (!counter(request.fromSeqExclusive) || request.fromSeqExclusive >= request.toSeqInclusive))
        || (request.mode === 'before' && request.limit !== undefined && (!counter(request.limit) || !request.limit || request.limit > 200))) return fail('INVALID_READ_CURSOR');
    let before = through === undefined || through === Number.MAX_SAFE_INTEGER ? undefined : through + 1;
    const reverse: ChatSourceMessage[] = [];
    const seen = new Set<string>();
    for (;;) {
      const page = await call({ ...scope, action: 'history', ...(before === undefined ? {} : { before }) }) as
        Watermark & { messages?: Record<string, unknown>[]; next?: number | null };
      const current = readWatermark(page);
      mark ??= current;
      if (!sameHistory(mark, current)) throw changedDuringRead;
      if ((request.mode === 'recent' || request.mode === 'range') && through! > mark.lastSeq) return fail('INVALID_READ_CURSOR');
      const end = Math.min(mark.lastSeq, (before ?? Infinity) - 1);
      const from = request.mode === 'range' ? request.fromSeqExclusive : request.mode === 'byId' ? 0 :
        Math.max(0, Math.min(through!, mark.lastSeq) - (request.mode === 'before' ? request.limit ?? 200 : 200));
      if (!Array.isArray(page.messages) || page.messages.length !== Math.min(50, end)) return fail('MESSAGE_GAP');
      const first = end - page.messages.length + 1;
      if (page.next !== (first > 1 ? first : null)) return fail('MESSAGE_GAP');
      const rows = page.messages.map((data, index) => {
        const row = sourceRow(data, current);
        if (row.seq !== first + index) return fail('MESSAGE_GAP');
        return row;
      });
      if (request.mode === 'byId') {
        const found = rows.find(row => row.messageId === request.messageId);
        if (found || !page.next) return { ...mark, messages: found ? [found] : [], hasMore: false };
      } else {
        for (let i = rows.length - 1; i >= 0 && rows[i]!.seq > from; --i) {
          const row = rows[i]!;
          if (seen.has(row.messageId)) return fail('MESSAGE_GAP');
          seen.add(row.messageId);
          reverse.push(row);
        }
        // A matching watermark proves the cached rows have not changed.
        const cached = windows.get(key);
        if (first > from + 1 && cached && cached.lastChangeSeq === mark.lastChangeSeq && cached.lastSeq === mark.lastSeq
            && cached.rows[0]!.seq <= from + 1 && cached.rows.at(-1)!.seq >= first - 1) {
          for (let seq = first - 1; seq > from; --seq) reverse.push(cached.rows[seq - cached.rows[0]!.seq]!);
        }
        if (reverse.length === Math.min(mark.lastSeq, through!) - from) {
          const messages = reverse.reverse();
          remember(key, mark, messages);
          return { ...mark, messages, hasMore: from > 0 };
        }
      }
      if (!page.next) return fail('MESSAGE_GAP');
      before = page.next;
    }
  }

  return {
    read(request: ChatReadRequest): Promise<ChatReadResult> {
      const key = JSON.stringify([request.teamId, request.generation, request.conversationId]);
      const next = (queues.get(key) ?? Promise.resolve()).catch(() => undefined).then(async () => {
        try { return await perform(request, key); }
        catch (error) {
          forget(key);
          if (error === changedDuringRead) return perform(request, key);
          throw error;
        }
      });
      queues.set(key, next);
      void next.catch(() => undefined).finally(() => { if (queues.get(key) === next) queues.delete(key); });
      return next;
    },
  };
}

/** A caller's entitlement in a service: what every session and task command names. */
export interface ServiceScope { serviceId: string; generation: number }
/** A session of a service as the API lists it. */
export interface ServiceSession { id: string; kind: 'bot_dm'; title: string; lastSeq: number; lastChangeSeq: number; lastReadSeq: number }
/** A message of a session as the API's `sync` gives it. Times are ISO text. */
export interface ServiceMessage {
  id: string; seq: number; changeSeq: number; text: string; createdAt: string | null; recalled?: boolean; waitId?: string; artifactId?: string;
  author: { kind: 'user'; uid: string; displayName?: string } | { kind: 'shared_bot'; sharedBotId: string; displayName?: string };
}
export interface ServiceSync { conversation: ServiceSession; changes: Array<{ seq: number; messageId: string }>; messages: ServiceMessage[]; hasMore: boolean }
/** What a client needs to use services. The last three exist only where Bots are hosted (Desktop), for the publisher. */
export interface HostedServicesApi {
  readVisible?(scope:ServiceScope,id:string,through:number,manualUnreadRevision:number):Promise<unknown>;
  services<T>(command: ServiceCommand): Promise<T>;
  /** A session or task command in a service's scope: the Team message route with `serviceId`. */
  serviceMessages<T>(command: Record<string, unknown> & { serviceId: string; generation: number; action: string }): Promise<T>;
  localBots?(): Promise<LocalPublishableBot[]>;
  publishLocalBot?(input: PublishLocalBotInput): Promise<{ sharedBotId: string; revision: number }>;
  hostStatus?(): Promise<SharedHostStatus>;
}

export interface HostedPublication {
  version: 1;
  create: Extract<ServiceCommand, { action: 'createService' }>;
  publicationId: string;
  instanceId: string;
  role: string;
  quotas: { team: number; member: number; bot: number };
}

const publicationStorageKey = (uid: string) => `lingxi.hosted-publication.v1.${uid}`;

export function readHostedPublication(storage: Pick<Storage, 'getItem'>, uid: string): HostedPublication | undefined {
  const text = storage.getItem(publicationStorageKey(uid));
  if (!text) return undefined;
  const draft = JSON.parse(text) as Partial<HostedPublication> | null;
  if (!draft || draft.version !== 1 || draft.create?.action !== 'createService' || !isServiceId(draft.create.serviceId)
    || typeof draft.create.sharedBotId !== 'string' || typeof draft.publicationId !== 'string' || typeof draft.instanceId !== 'string'
    || typeof draft.role !== 'string' || !draft.quotas) throw new Error('INVALID_DATA');
  return draft as HostedPublication;
}

export function storeHostedPublication(storage: Pick<Storage, 'setItem' | 'removeItem'>, uid: string, draft?: HostedPublication): void {
  const key = publicationStorageKey(uid);
  if (draft) storage.setItem(key, JSON.stringify(draft));
  else storage.removeItem(key);
}

/** The server refused creation or the publisher already withdrew this service. */
export class HostedPublicationClosed extends Error {}

export async function finishHostedPublication(api: HostedServicesApi, draft: HostedPublication): Promise<void> {
  if (!api.publishLocalBot) throw new Error('SERVICE_UNAVAILABLE');
  const { create, publicationId, instanceId, role, quotas } = draft;
  const service = await api.services<PublishedService>(create).catch((error: unknown) => {
    if (error instanceof TeamsApiError && (error.status === 400 || error.code === 'SERVICE_LIMIT' || error.code === 'SERVICE_ID_CONFLICT'))
      throw new HostedPublicationClosed(error.code);
    throw error;
  });
  if (service.state === 'withdrawn') throw new HostedPublicationClosed('SERVICE_WITHDRAWN');
  if (service.serviceId !== create.serviceId || service.sharedBotId !== create.sharedBotId) throw new Error('INVALID_DATA');
  const published = await api.publishLocalBot({ teamId: create.serviceId, generation: 1, publicationId, sharedBotId: create.sharedBotId,
    instanceId, expectedRevision: 0, usePolicy: { mode: 'all' }, fileTokens: [], quotas, role });
  if (published.sharedBotId !== create.sharedBotId || published.revision < 1) throw new Error('INVALID_DATA');
}
/** The caller's actions in a service's scope; the service refuses every other one. */
export const SERVICE_READ_ACTIONS = ['list', 'sync', 'history', 'noticeMessage', 'read'] as const;
export const SERVICE_TASK_ACTIONS = ['createConversation', 'submit', 'answerWait', 'decideWait', 'cancelTask', 'getTask', 'listTasks', 'readArtifact'] as const;
/** Whether a value is a command a caller may send in a service's scope. Hosts check this before sending what a page asked for. */
export function isServiceMessageCommand(value: unknown): value is Record<string, unknown> & { serviceId: string; generation: number; action: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const command = value as Record<string, unknown>;
  if (!isServiceId(command.serviceId) || 'teamId' in command || !Number.isSafeInteger(command.generation) || (command.generation as number) < 1) return false;
  if (!('schemaVersion' in command)) return (SERVICE_READ_ACTIONS as readonly unknown[]).includes(command.action);
  // The same shape as its Team counterpart, with the scope named differently.
  const { serviceId, ...rest } = command;
  return (SERVICE_TASK_ACTIONS as readonly unknown[]).includes(command.action) && isMemberExecutionCommand({ ...rest, teamId: serviceId });
}
/** A task command in a service's scope, checked like its Team counterpart. */
export function serviceCommand<A extends typeof SERVICE_TASK_ACTIONS[number]>(scope: ServiceScope, action: A, payload: MemberExecutionPayloads[A]) {
  const { teamId, ...command } = executionCommand({ teamId: scope.serviceId, generation: scope.generation }, action, payload) as
    { teamId: string; schemaVersion: 1; commandId: string; generation: number; action: A; payload: MemberExecutionPayloads[A] };
  return { ...command, serviceId: teamId };
}
type ServiceSend = ReturnType<typeof serviceCommand<'submit'>> | ReturnType<typeof serviceCommand<'answerWait'>>;
/** Persist the exact request before transport. A caller retrying an unknown outcome must
 * recover the receipt for the original message, even if the Bot has moved to another wait. */
export function serviceSendJournal(uid: string, scope: ServiceScope, conversationId: string) {
  const key = 'lingxi.serviceSend.v1.' + JSON.stringify([uid, scope.serviceId, scope.generation, conversationId]);
  const pending = (): ServiceSend | undefined => {
    const source = globalThis.localStorage.getItem(key);
    if (!source) return;
    const command: ServiceSend = JSON.parse(source);
    if (isServiceMessageCommand(command) && (command.action === 'submit' || command.action === 'answerWait')
      && command.serviceId === scope.serviceId && command.generation === scope.generation
      && command.payload.conversationId === conversationId) return command;
    throw new Error('INVALID_DATA');
  };
  return {
    restore() {
      try {
        const command = pending();
        if (command) return { text: command.payload.text, waitId: command.action === 'answerWait' ? command.payload.waitId : undefined };
      } catch { /* Retain unreadable state. Sending will report the storage error before transport. */ }
    },
    prepare(text: string, botId: string, waitId?: string): ServiceSend {
      const previous = pending();
      if (previous?.payload.text === text) return previous;
      const ids = { conversationId, messageId: crypto.randomUUID(), changeId: crypto.randomUUID(), text };
      const command = waitId ? serviceCommand(scope, 'answerWait', { ...ids, waitId })
        : serviceCommand(scope, 'submit', { ...ids, targets: [botId] });
      if (!isServiceMessageCommand(command)) throw new Error('INVALID_INPUT');
      globalThis.localStorage.setItem(key, JSON.stringify(command));
      return command;
    },
    confirm(commandId: string) {
      if (pending()?.commandId === commandId) globalThis.localStorage.removeItem(key);
    },
  };
}

/** The service a link or a pasted id names: `…/services/<id>` or the id itself. */
export function serviceIdFrom(input: string): string | null {
  const value = input.trim();
  if (isServiceId(value)) return value;
  try { const found = /^\/services\/([^/]+)\/?$/u.exec(new URL(value).pathname)?.[1]; return isServiceId(found) ? found : null; } catch { return null; }
}
export const serviceLink = (origin: string, serviceId: string): string => `${origin}/services/${serviceId}`;

/** Why a service would not answer now, in words. */
export function availabilityText(availability: ServiceAvailability, locale: string): string {
  const t = teamsText(locale);
  switch (availability) {
    case 'available': return t('services_state_available');
    case 'disabled': return t('services_state_disabled');
    case 'not_ready': return t('services_state_not_ready');
    case 'host_offline': return t('services_state_host_offline');
    case 'service_quota_exhausted': return t('services_state_service_quota');
    case 'user_quota_exhausted': return t('services_state_user_quota');
    case 'withdrawn': return t('services_state_withdrawn');
  }
}
/** What a refusal means to the person who met it. Unknown codes are shown as they are. */
export function serviceErrorText(code: string, locale: string): string {
  const t = teamsText(locale);
  const known: Record<string, string> = {
    AI_CONSENT_REQUIRED: t('teams_error_ai_consent_required'),
    CONTENT_BLOCKED: t('teams_error_content_blocked'),
    NOT_FOUND: t('services_error_not_found'),
    SERVICE_ENTRY_REQUIRED: t('services_error_entry_required'),
    SERVICE_ACCESS_REQUIRED: t('services_error_access_required'),
    STALE_MEMBERSHIP: t('services_error_stale'),
    SERVICE_WITHDRAWN: t('services_error_withdrawn'),
    SERVICE_DISABLED: t('services_error_disabled'),
    SERVICE_USER_BUSY: t('services_error_user_busy'),
    SERVICE_BUSY: t('services_error_busy'),
    REQUEST_QUOTA_EXCEEDED: t('services_error_quota'),
    HOST_UNAVAILABLE: t('services_error_host_unavailable'),
    SERVICE_SESSION_LIMIT: t('services_error_session_limit'),
    REPORT_LIMIT: t('services_error_report_limit'),
    SERVICE_LIMIT: t('tw_service_error_limit'),
    PUBLISHER_REQUIRED: t('tw_service_error_publisher'),
    SIGN_IN_REQUIRED: t('tw_service_error_sign_in'),
    TEAM_MODEL_UNAVAILABLE: t('tw_service_error_model'),
    RESOURCE_BINDING_REQUIRED: t('tw_service_error_files'),
    ARTIFACT_READ_REQUIRED: t('tw_error_doc_access'),
    SERVICE_UNAVAILABLE: t('services_error_unavailable'),
  };
  return known[code] ?? code;
}
