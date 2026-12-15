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
  return async <T>(command: ServiceCommand): Promise<T> => {
    const credential = await token();
    const response = await fetcher(`${base}/v1/services`, { method: 'POST',
      headers: { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(command), cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(20000) });
    const value = await response.json();
    if (!response.ok) throw new TeamsApiError(value?.error?.code ?? 'SERVICE_UNAVAILABLE', response.status);
    return value as T;
  };
}

const fail = (code: string): never => { throw new Error(code); };
const counter = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
/** The API gives times as ISO text; the message check takes what Firestore gives. */
const stamp = (value: unknown) => {
  const at = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isSafeInteger(at) && at >= 0 ? { toMillis: () => at } : fail('INVALID_SOURCE_TIME');
};
interface Session { after: number; lastSeq: number; messages: Map<string, ChatSourceMessage>; sequence: string[]; changed: Array<{ messageId: string; edit: boolean }> }

/**
 * Reads a service session's messages for the Bot that answers in it, with the same requests and the same checks as the
 * Team reader (`createChatSourceReader`), but through the API: a service's records cannot be read directly. `request.teamId`
 * is the service's id. A session is followed by its change log from the start and kept in memory, so a later read asks
 * only for what changed since.
 */
export function createServiceChatReader(call: (command: Record<string, unknown>) => Promise<unknown>, sessionLimit = 32) {
  const sessions = new Map<string, Session>(), queues = new Map<string, Promise<unknown>>();
  async function follow(request: ChatReadRequest, key: string): Promise<Session & { lastChangeSeq: number }> {
    const session: Session = sessions.get(key) ?? { after: 0, lastSeq: 0, messages: new Map(), sequence: [], changed: [] };
    for (;;) {
      const page = await call({ action: 'sync', serviceId: request.teamId, generation: request.generation, conversationId: request.conversationId, after: session.after }) as
        { conversation?: { lastSeq?: unknown; lastChangeSeq?: unknown }; changes?: unknown; messages?: unknown; hasMore?: unknown };
      const lastSeq = page?.conversation?.lastSeq, lastChangeSeq = page?.conversation?.lastChangeSeq;
      if (!counter(lastSeq) || !counter(lastChangeSeq) || !Array.isArray(page.changes) || !Array.isArray(page.messages) || page.changes.length > 100) return fail('INVALID_DATA');
      const sent = new Map<string, Record<string, unknown>>();
      for (const item of page.messages as Array<Record<string, unknown> | null>) { if (!item || typeof item.id !== 'string') return fail('INVALID_DATA'); sent.set(item.id, item); }
      for (const [index, change] of (page.changes as Array<{ seq?: unknown; messageId?: unknown } | null>).entries()) {
        if (change?.seq !== session.after + index + 1 || typeof change.messageId !== 'string') return fail('CHANGE_GAP');
        const data = sent.get(change.messageId); if (!data) return fail('MESSAGE_GAP');
        const { id: _id, editedAt, createdAt, ...rest } = data;
        const message = chatSourceMessage(change.messageId, { ...rest, createdAt: stamp(createdAt), ...(editedAt == null ? {} : { editedAt: stamp(editedAt) }) });
        const previous = session.messages.get(change.messageId);
        if ((previous?.seq ?? session.sequence.length + 1) !== message.seq) return fail('MESSAGE_GAP');
        if (!previous) session.sequence.push(change.messageId);
        session.messages.set(change.messageId, message);
        session.changed.push({ messageId: change.messageId, edit: previous !== undefined });
      }
      session.after += page.changes.length; session.lastSeq = lastSeq;
      if (session.after > lastChangeSeq || (!page.changes.length && session.after !== lastChangeSeq)) return fail('CHANGE_GAP');
      if (session.after === lastChangeSeq) {
        sessions.delete(key); sessions.set(key, session);
        for (const oldest of sessions.keys()) { if (sessions.size <= sessionLimit) break; sessions.delete(oldest); }
        return { ...session, lastChangeSeq };
      }
    }
  }
  async function perform(request: ChatReadRequest, key: string): Promise<ChatReadResult> {
    // A read that stopped half way leaves nothing behind: the next one follows the session from its start.
    const session = await follow(request, key).catch((error: unknown) => { sessions.delete(key); throw error; });
    const interval = (from: number, to: number) => session.sequence.slice(from, to).map(id => session.messages.get(id)!);
    let messages: ChatSourceMessage[] = [], hasMore = false;
    if (request.mode === 'changes') {
      const end = request.throughChangeSeq ?? session.lastChangeSeq;
      if (!counter(end) || request.afterChangeSeq > end || end > session.lastChangeSeq || request.throughMessageSeq > session.lastSeq) fail('INVALID_READ_CURSOR');
      hasMore = end < session.lastChangeSeq;
      const ids = new Set(session.changed.slice(request.afterChangeSeq, end)
        .filter(change => !request.editsOnly || change.edit).map(change => change.messageId));
      messages = [...ids].map(id => session.messages.get(id)!).filter(message => message.seq <= request.throughMessageSeq)
        .sort((a,b) => a.seq-b.seq);
    } else if (request.mode === 'byId') {
      const found = session.messages.get(request.messageId); if (found) messages = [found];
    } else if (request.mode === 'before') {
      const size = request.limit ?? 200, end = Math.min(session.lastSeq, request.beforeSeq - 1);
      hasMore = end > size; messages = interval(Math.max(0, end-size), end);
    } else {
      const to = request.mode === 'recent' ? request.throughSeq : request.toSeqInclusive;
      const from = request.mode === 'recent' ? Math.max(0, to - 200) : request.fromSeqExclusive;
      if (to > session.lastSeq || to <= from) fail('INVALID_READ_CURSOR');
      messages = interval(from, to);
      if (messages.length !== to - from || messages.some((message, index) => message.seq !== from + index + 1)) fail('MESSAGE_GAP');
      hasMore = from > 0;
    }
    return { messages, lastSeq: session.lastSeq, lastChangeSeq: session.lastChangeSeq, hasMore };
  }
  return {
    /** One read of a session at a time: each builds on what the one before it followed. */
    read(request: ChatReadRequest): Promise<ChatReadResult> {
      const key = JSON.stringify([request.teamId, request.generation, request.conversationId]);
      const next = (queues.get(key) ?? Promise.resolve()).catch(() => undefined).then(() => perform(request, key));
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
export const SERVICE_READ_ACTIONS = ['list', 'sync', 'history', 'read'] as const;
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
