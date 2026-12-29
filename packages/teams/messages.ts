import type { ChannelCommand, ChannelPosting } from './channel-settings.js';
import type { MentionEntity } from './mentions.js';
import type { ResourceRef } from './dataset-resource.js';
import type { TeamVisualization } from './visualization.js';
import { validMessageFormats, type MessageFormat } from './message-format.js';
import { isMemberExecutionCommand, isTeamTimeZone } from './execution-validation.js';
import { executionCommand, type HumanMentionMode, type MemberExecutionCommand } from './execution.js';
import { ATTACHMENT_MESSAGE_FILES, type MessageAttachment } from './attachments.js';
import { sameBotScopes, type BotScopeEntry } from './bot-scope.js';
export type MessageAuthor = { kind: 'user'; uid: string; displayName?: string } | { kind: 'shared_bot'; sharedBotId: string; displayName: string }
  | { kind: 'task'; taskId: string; logicalRun: string; displayName: string };
export function authorIdentity(author: MessageAuthor): string {
  switch (author.kind) {
    case 'user': return 'user:' + author.uid;
    case 'shared_bot': return 'shared_bot:' + author.sharedBotId;
    case 'task': return 'task:' + author.taskId;
  }
}
/** The source read cursor and, when available, the recipient's versioned Inbox projection. */
export interface ConversationReadState {
  lastReadSeq: number;
  unreadCount?: number;
  /** The server confirmed that this conversation has no personal projection. */
  personalMissing?: boolean;
  personalConfirmed?: boolean;
  manualUnread?: boolean;
  manualUnreadRevision?: number;
  pendingActionRevision?: number;
  failureRevision?: number;
  unreadSourceRevision?: number;
  unreadSourceCursor?: number;
  confirmedReadSeq?: number;
  unreadStateRevision?: number;
}
export interface TeamConversation extends ConversationReadState {
  id: string; kind: 'dm' | 'group' | 'channel' | 'bot_dm'; title: string; participants: string[];
  /** Who can read it, as written when it was made: its people and the maintainers its Bots had then. Absent when the source does not say. */
  readers?: string[];
  description?: string;
  posting?: ChannelPosting;
  channelGrants?: Record<string, import('./channel-settings').ChannelGrant>;
  channelMemberGenerations?: Record<string, number>;
  inviteRevision?: number;
  applicationRevision?: number;
  visibility?: import('./channel-settings').ChannelAccess['visibility'];
  admission?: import('./channel-settings').ChannelAccess['admission'];
  lastSeq: number; lastChangeSeq: number;
  /** Newest message for conversation lists. Absent until the conversation has a message; then always the full pointer. */
  lastMessage?: { id: string; seq: number; at: string | null; author: MessageAuthor; preview: string; recalled?: true };
  /** The Bots that judge for themselves whether to answer this Chat's messages. Absent until a member first sets it. `maxReplies` and `humanMentions` are absent until set: 1 Bot answers a message nobody asked them about, and a message that mentions only people is for them (`quiet`). */
  autoReply?: { revision: number; targets: string[]; maxReplies?: number; humanMentions?: HumanMentionMode };
  /** What this Chat narrowed each of its Bots to use here, by shared Bot id, within what the Bot published (`effectiveBotScope`). A Bot with no entry is not narrowed. */
  botScopes?: Record<string, BotScopeEntry>;
}
/** One change a Bot asks to make to its list. `item` is the text of the item it touches as it read when the Bot asked, `null` if it was gone. */
export interface ListApprovalChange { op: 'add' | 'update' | 'remove'; text?: string; itemId?: string; done?: boolean; item?: string | null }
export interface ListApproval { title: string; changes: ListApprovalChange[] }
export interface PostStats { replies: number; likes: number; views: number; revision: number }
export interface PostInteraction { stats: PostStats; liked: boolean }
export interface TeamMessage {
  id: string; seq: number; author: MessageAuthor;
  channelPost?: true; postId?: string; postStats?: PostStats;
  kind: string; text: string; replyTo?: string; createdAt: string | null; editedAt?: string | null;
  recalled?: boolean; changeSeq: number; changeId: string;
  taskId?: string; taskIds?: string[]; artifactId?: string;
  /** The schedule linked by this Bot's result. */
  chatScheduleId?: string;
  /** Set on a Bot's question and on the human answer to it. */
  waitId?: string;
  /** On a Bot's request to approve a list change: the list and exactly the changes the approval is for. */
  approval?: ListApproval;
  /** On the requester's reply to such a request. */
  decision?: 'approve' | 'deny';
  mentions?: string[];
  mentionEntities?: MentionEntity[];
  formats?: MessageFormat[];
  /** Files the message carries, in the order they were added. */
  attachments?: MessageAttachment[];
  voiceReply?: { state: 'pending' | 'failed' | 'ready' | 'revoked'; expiresAt?: number; retryUntil?: number };
  resourceRef?: ResourceRef;
  resourceGrant?: string;
  visualization?: TeamVisualization;
  /** On a Bot's reply: the files of this conversation its model was given, as the service checked them. */
  readFiles?: { attachmentId: string; name: string }[];
}
export interface MessageScope { teamId: string; generation: number }
export const supportsChatSchedules = (conversation: TeamConversation) => conversation.kind === 'channel' || conversation.kind === 'bot_dm';
export type MessageMutation = MessageScope & { action: 'mutate'; conversationId: string; messageId: string; changeId: string;
  operation: 'create' | 'edit' | 'recall'; channelGeneration?: number; channelMode?: ChannelPosting['mode']; text: string; replyTo?: string; mentionEntities?: MentionEntity[]; formats?: MessageFormat[] };
export function channelWriteScope(conversation: TeamConversation, uid: string): { channelGeneration?: number } {
  if (conversation.kind !== 'channel') return {};
  const principal = 'user:' + uid;
  const generation = conversation.channelMemberGenerations?.[principal];
  if (!conversation.participants.includes(principal) || generation === undefined || !Number.isSafeInteger(generation) || generation < 1)
    throw new Error('STALE_CHANNEL_MEMBERSHIP');
  return { channelGeneration: generation };
}
export function canEditMessage(message: TeamMessage, uid: string): boolean {
  return message.author.kind === 'user' && message.author.uid === uid && !message.recalled
    && !message.decision && message.kind !== 'visualization' && !(message.waitId && message.artifactId);
}
export type MessageCommand = MessageMutation | MemberExecutionCommand | ChannelCommand
  | MessageScope & { action: 'create'; conversationId: string; kind: TeamConversation['kind']; title: string; participantUids: string[];  }
  | MessageScope & { action:'history';conversationId:string;before?:number }
  | MessageScope & { action: 'noticeMessage'; conversationId: string; seq: number; messageId?: string; taskId?: string }
  | MessageScope & { action: 'postHistory'; conversationId: string; postId: string; before?: number }
  | MessageScope & { action: 'postInteraction'; conversationId: string; postId: string; liked?: boolean }
  | MessageScope & { action: 'readStates'; conversationIds: string[] }
  | MessageScope & { action: 'read'; conversationId: string; lastReadSeq: number };
export interface BotHostHint { computer?: import("./execution").BotComputer; health?: 'maintenance' | 'ready' | 'offline' | 'unverified'; healthUntil?: number; id: string; revision: number; hostUntil: number; readyUntil: number; stamp: number }
export interface MessageSignal { botRecovered?: boolean; presenceOnly?: boolean; botHints?: BotHostHint[]; botChannelsDown?: number; botFeedDown?: boolean; bots?: boolean; botIds?: string[]; initialBotStamp?: number; botTeam?: string; botGeneration?: number; conversationId?: string }
export interface MessageApi {
  messages<T>(command: MessageCommand, signal?: AbortSignal): Promise<T>;
  historyPage?(scope: MessageScope, conversationId: string, beforeSeq:number):Promise<TeamMessage[]>;
  peerReceipt?(scope:MessageScope,id:string):Promise<{readThrough:number|null}>;
  readVisible?(scope:MessageScope,conversationId:string,through:number,manualUnreadRevision:number,observedPendingActionRevision?:number,observedFailureRevision?:number):Promise<unknown>;
  onMessagesChanged(callback: (signal?: MessageSignal) => void): () => void;
  watchMessages(scope: MessageScope, conversationId: string, next: (snapshot: MessageSnapshot) => void, postId?: string): () => void;
  prefetchMessages?(scope: MessageScope, conversationId: string): () => void;
}
export type MessageSnapshot = MessageScope & { uid: string; fromCache: boolean } & (
  | { kind: 'postStats'; conversationId: string; postId: string; stats?: PostStats; reaction?: { liked: boolean; revision: number } }
  | { kind: 'directory'; conversations: TeamConversation[] }
  | { kind: 'messages'; conversationId: string; messages: TeamMessage[]; removed?: string[]; replace?: boolean; older?:boolean; rebase?:boolean; updatedIds?:string[] }
  | (ConversationReadState & { kind: 'read'; conversationId: string })
  | { kind: 'readInvalidation'; shards: string[]; revisions?: Record<string, number> }
  | { kind: 'signal'; signal?: MessageSignal }
  | { kind: 'error'; error: string; retryable?: boolean; conversationId?: string; initialMemberMissing?: boolean }
);
type TranscriptSnapshot = Extract<MessageSnapshot, { kind: 'messages' }>;
export type TranscriptChanges = Map<string, TeamMessage | null>;

export function rememberTranscriptChanges(changes: TranscriptChanges, snapshot: TranscriptSnapshot) {
  for (const message of snapshot.messages) {
    const previous = changes.get(message.id);
    if (previous !== null && (!previous || previous.changeSeq <= message.changeSeq)) changes.set(message.id, message);
  }
  for (const id of snapshot.removed ?? []) changes.set(id, null);
}

export function reconcileMessage(message: TeamMessage, changes: TranscriptChanges): TeamMessage | undefined {
  const newer = changes.get(message.id);
  if (newer === null) return;
  return newer && newer.changeSeq >= message.changeSeq ? newer : message;
}

function reconcileHistory(messages: TeamMessage[], changes: TranscriptChanges): TeamMessage[] {
  return changes.size ? messages.flatMap(message => reconcileMessage(message, changes) ?? []) : messages;
}
interface CommandMetadata {
  error?: string; leaseUntil?: number; leaseId?: string; attempted?: boolean; retryDelay?: number; enqueuedAt?: string;
  /** The committed head observed when composing, and the last preceding send accepted from this queue. */
  enqueuedAfterSeq?: number;
  previousLocalSend?: { messageId: string; changeSeq: number };
}
type CreationCommand = Extract<MessageCommand, { action: 'create' | 'createConversation' }>;
type OutboxCommand = MessageMutation | Extract<MemberExecutionCommand, { action: 'submit' | 'answerWait' }>;
export interface PendingCommand<C> extends CommandMetadata { command: C }
interface AcceptedSend {
  changeId: string;
  conversationId: string;
  acceptedAt: number;
  position?: CommandMetadata['previousLocalSend'];
}
export interface PendingCommands {
  version: 2; uid: string; teamId: string; generation: number;
  creation?: PendingCommand<CreationCommand>;
  outbox: PendingCommand<OutboxCommand>[];
  accepted?: AcceptedSend[];
  /** Cancellation is committed with discard, so a crash or lost response cannot strand the upload. */
  cancellations?: { uploadId: string; commandId: string; retryAt?: number }[];
}
export type VisiblePendingMessage = PendingCommand<OutboxCommand> & { acknowledged?: true };
export function pendingPayload<C extends MessageCommand>(value: PendingCommand<C>): C extends { payload: infer P } ? P : C {
  return ('payload' in value.command ? value.command.payload : value.command) as C extends { payload: infer P } ? P : C;
}
export const createsMessage = (intent: PendingCommands['outbox'][number]) =>
  intent.command.action !== 'mutate' || intent.command.operation === 'create';
const EMPTY_PENDING: VisiblePendingMessage[] = [];
/** The projection is ephemeral. Firestore owns all durable message/read caches. */
export interface MessageProjection extends PendingCommands {
  conversations: TeamConversation[]; threads: Record<string, { messages: TeamMessage[] }>;
}
export interface CommandStorage {
  onChanged?(key: string, callback: () => void): () => void;
  onAccountChanged?(uid: string, callback: (key: string) => void, disconnected?: () => void): () => void;
  pendingScopes?(uid: string): Promise<MessageScope[]>;
  close?(): void;
  load(key: string): Promise<PendingCommands | undefined>;
  /** Only command identities/payloads commit atomically, including across tabs. */
  update(key: string, reduce: (old: PendingCommands | undefined) => PendingCommands): Promise<PendingCommands>;
}
const RECENT_ACCEPTANCE_MS = 60_000;
export function pendingCommands(value: PendingCommands): PendingCommands {
  const { version, uid, teamId, generation, creation, outbox } = value;
  const accepted = value.accepted?.filter(receipt => receipt.acceptedAt > Date.now() - RECENT_ACCEPTANCE_MS).slice(-200);
  return { version, uid, teamId, generation, creation, outbox, ...(accepted?.length ? { accepted } : {}),
    ...(value.cancellations?.length ? { cancellations: value.cancellations } : {}) };
}
export const projectionKey = (uid: string, scope: MessageScope) => JSON.stringify([uid, scope.teamId, scope.generation]);
export const emptyProjection = (uid: string, scope: MessageScope): MessageProjection => ({ version: 2, uid, ...scope, conversations: [], threads: {}, outbox: [] });
const sameLastMessage = (a: TeamConversation['lastMessage'], b: TeamConversation['lastMessage']) => a === b || (!!a && !!b && a.id === b.id && a.seq === b.seq && a.at === b.at
  && a.preview === b.preview && a.recalled === b.recalled && a.author.displayName === b.author.displayName && authorIdentity(a.author) === authorIdentity(b.author));
export const sameReadState = (a: ConversationReadState, b: ConversationReadState) =>
  a.confirmedReadSeq === b.confirmedReadSeq && a.unreadSourceCursor === b.unreadSourceCursor &&
  a.lastReadSeq === b.lastReadSeq && a.unreadCount === b.unreadCount && a.personalMissing === b.personalMissing && a.manualUnread === b.manualUnread &&
  a.personalConfirmed === b.personalConfirmed && a.manualUnreadRevision === b.manualUnreadRevision && a.pendingActionRevision === b.pendingActionRevision &&
  a.failureRevision === b.failureRevision && a.unreadSourceRevision === b.unreadSourceRevision && a.unreadStateRevision === b.unreadStateRevision;

function mergeReadState(old: TeamConversation, next: ConversationReadState, source = old): ConversationReadState {
  // The read document and the Inbox projection arrive independently. Only the Inbox knows which
  // messages counted for this recipient. Source folds and user actions each have their own revision.
  const stale = (next.unreadSourceRevision ?? -1) < (old.unreadSourceRevision ?? -1)
    || (next.unreadStateRevision ?? -1) < (old.unreadStateRevision ?? -1)
    || (next.manualUnreadRevision ?? -1) < (old.manualUnreadRevision ?? -1)
    || (next.unreadSourceRevision === undefined && next.unreadStateRevision === undefined &&
      (old.personalMissing || next.lastReadSeq < old.lastReadSeq));
  const personal = next.personalMissing || (next.unreadCount !== undefined && !stale) ? next : old;
  // A queue admission is not a receipt. Only a confirmed source read can supersede
  // the entire counted range. For partial reads only the recipient projection knows the count.
  const confirmedReadSeq = Math.max(old.confirmedReadSeq ?? 0, next.confirmedReadSeq ?? 0) || undefined;
  // Edits and recalls advance the change revision without advancing message sequence numbers.
  // A legacy projection without a cursor can only be bounded by a directory at least as new.
  const upper = personal.unreadSourceCursor ?? ((personal.unreadSourceRevision ?? 0) <= Math.max(old.lastChangeSeq, source.lastChangeSeq)
    ? Math.max(old.lastSeq, source.lastSeq) : undefined);
  const covered = old.kind === 'bot_dm' && confirmedReadSeq !== undefined && personal.unreadCount !== undefined &&
    upper !== undefined && confirmedReadSeq >= upper;
  return {
    confirmedReadSeq,
    unreadSourceCursor: personal.unreadSourceCursor,
    lastReadSeq: Math.max(old.lastReadSeq, next.lastReadSeq),
    unreadCount: covered ? 0 : personal.unreadCount,
    personalMissing: personal.personalMissing,
    personalConfirmed: personal.personalConfirmed,
    manualUnread: personal.manualUnread,
    manualUnreadRevision: personal.manualUnreadRevision,
    pendingActionRevision: personal.pendingActionRevision,
    failureRevision: personal.failureRevision,
    unreadSourceRevision: personal.unreadSourceRevision,
    unreadStateRevision: personal.unreadStateRevision,
  };
}
export function mergeConversationRead(row: TeamConversation, read: ConversationReadState): TeamConversation {
  const next = mergeReadState(row, row.kind === 'bot_dm' && 'fromCache' in read && read.fromCache === false
    ? { ...read, confirmedReadSeq: read.lastReadSeq } : read);
  return sameReadState(row, next) ? row : { ...row, ...next };
}
export function mergeConversation(old: TeamConversation | undefined, value: TeamConversation): TeamConversation {
  if (!old || old === value) return value;
  const previous = old.lastMessage, incoming = value.lastMessage;
  const keepPrevious = previous && (!incoming || previous.seq > incoming.seq || (previous.seq === incoming.seq &&
    (old.lastChangeSeq > value.lastChangeSeq || (previous.recalled && !incoming.recalled))));
  const lastMessage = keepPrevious ? previous : incoming;
  const lastSeq = Math.max(old.lastSeq, value.lastSeq);
  const merged = { ...value, ...mergeReadState(old, value), lastSeq, lastChangeSeq: Math.max(old.lastChangeSeq, value.lastChangeSeq),
    ...(lastMessage ? { lastMessage } : {}) };
  if (old.kind === merged.kind && old.title === merged.title
    && sameReadState(old, merged) && old.lastSeq === merged.lastSeq && old.lastChangeSeq === merged.lastChangeSeq
    && sameLastMessage(old.lastMessage, merged.lastMessage)
    && old.participants.length === merged.participants.length && old.participants.every((value, index) => value === merged.participants[index])
    && (old.readers ?? []).join('\n') === (merged.readers ?? []).join('\n')
    && old.autoReply?.revision === merged.autoReply?.revision && (old.autoReply?.targets ?? []).join('\n') === (merged.autoReply?.targets ?? []).join('\n')
    && old.autoReply?.maxReplies === merged.autoReply?.maxReplies && old.autoReply?.humanMentions === merged.autoReply?.humanMentions
    && old.description === merged.description && JSON.stringify(old.posting) === JSON.stringify(merged.posting)
    && old.visibility === merged.visibility && old.admission === merged.admission
    && JSON.stringify(old.channelGrants) === JSON.stringify(merged.channelGrants)
    && JSON.stringify(old.channelMemberGenerations) === JSON.stringify(merged.channelMemberGenerations)
    && old.inviteRevision === merged.inviteRevision && old.applicationRevision === merged.applicationRevision && sameBotScopes(old.botScopes, merged.botScopes)) return old;
  return merged;
}
export function mergeDirectory(state: MessageProjection, incoming: TeamConversation[], replace: boolean): MessageProjection {
  const old = new Map(state.conversations.map(value => [value.id, value]));
  const values = replace ? new Map<string, TeamConversation>() : new Map(old);
  for (const value of incoming) {
    const previous = old.get(value.id);
    const principal = 'user:' + state.uid;
    const changed = previous?.channelMemberGenerations?.[principal] !== value.channelMemberGenerations?.[principal];
    values.set(value.id, mergeConversation(changed ? undefined : previous, value));
  }
  const conversations = [...values.values()].sort((a, b) => a.id.localeCompare(b.id, 'en'));
  if (conversations.length === state.conversations.length && conversations.every((value, index) => value === state.conversations[index])) return state;
  return { ...state, conversations };
}
/** Only the visible UI keeps a projection; SDK metadata-only events reuse its rows. */
export function applyMessageSnapshot(state: MessageProjection, snapshot: Extract<MessageSnapshot, { kind: 'messages' }>): MessageProjection {
  const old = state.threads[snapshot.conversationId];
  if (snapshot.replace === false && !snapshot.messages.length && !snapshot.removed?.length && old) return state;
  let messages = snapshot.messages;
  if (snapshot.replace === false) {
    const records = new Map((old?.messages ?? []).map(value => [value.id, value]));
    for (const id of snapshot.removed ?? []) records.delete(id);
    const updates = new Set(snapshot.updatedIds);
    for (const value of snapshot.messages) {
      const prior = records.get(value.id);
      if (updates.has(value.id) && !prior) continue;
      if (!prior || prior.changeSeq <= value.changeSeq) records.set(value.id, value);
    }
    messages = [...records.values()].sort((a, b) => a.seq - b.seq);
  }
  messages = snapshot.older ? messages.slice(0,200) : messages.slice(-200);
  return { ...state, threads: { ...state.threads, [snapshot.conversationId]: { messages } } };
}
function failedCommand<T extends CommandMetadata>(intent: T, error: unknown, permanent: boolean): T {
  if (permanent) return { ...intent, leaseUntil: undefined, error: error instanceof Error ? error.message : 'SERVICE_UNAVAILABLE' };
  const retryDelay = Math.min(30000, Math.max(500, intent.retryDelay ?? 500) * 2);
  return { ...intent, leaseUntil: Date.now() + retryDelay, retryDelay };
}
/** Server verdicts that end an answer to a Bot's question for good: the wait is over, is not the viewer's, or the task lost its authority. */
export const ANSWER_REFUSED = ['AI_CONSENT_REQUIRED', 'CONTENT_BLOCKED', 'WAIT_CLOSED', 'WAIT_RECIPIENT_REQUIRED', 'WAIT_REQUIRED', 'TASK_REVOKED'];
const isRevokedAccessError = (error: unknown) => error instanceof Error && ['MEMBERSHIP_REQUIRED', 'STALE_MEMBERSHIP', 'INVALID_SESSION', 'SIGN_IN_REQUIRED'].includes(error.message);
const isMissingConversation = (error: unknown) => error instanceof Error && error.message === 'CONVERSATION_REQUIRED';
export const canRetryBotHostError = (code?: string) => code === 'HOST_UNAVAILABLE' || code === 'CHAT_SCHEDULE_HOST_UNSUPPORTED';
const isPermanentMessageError = (error: unknown) => error instanceof Error && (canRetryBotHostError(error.message) || ['MESSAGE_ID_CONFLICT', 'MESSAGE_IMMUTABLE', 'DATA_REFERENCE_UNAVAILABLE', 'DATA_ACCESS_REQUIRED', 'DATA_NOT_FOUND', 'MESSAGE_RECALLED', 'MESSAGE_AUTHOR_REQUIRED', 'REPLY_REQUIRED', 'CHANNEL_POSTING_DENIED', 'CHANNEL_POST_REQUIRED', 'CHANNEL_MODE_CHANGED', 'STALE_CHANNEL_MEMBERSHIP', 'ATTACHMENT_REQUIRED', 'ATTACHMENT_LIMIT', 'ATTACHMENT_TYPE', 'UPLOAD_EXPIRED', 'MENTION_TARGET_REQUIRED', 'INVALID_INPUT', 'BOT_USE_REQUIRED', 'BOT_PARTICIPANT_REQUIRED', 'INVALID_BOT_TARGET', 'BOT_MAINTAINER_CHANGED', 'REQUEST_QUOTA_EXCEEDED', 'CONVERSATION_POLICY_REQUIRED', 'INPUT_GRANT_REQUIRED', 'BOT_RETIRED', 'COMMAND_ID_CONFLICT', ...ANSWER_REFUSED].includes(error.message));
const PREFETCH_HOVER_MS = 80;
const PREFETCH_TIMEOUT_MS = 1500;
const PREFETCH_MIN_INTERVAL_MS = 750;
const PREFETCH_COOLDOWN_MS = 30_000;
const CREATION_ECHO_MS = 30_000;
/** Retry failed admissions only. Transport after durable admission belongs to the Inbox outbox. */
export function botReadDelivery(report: (failed: boolean) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let version = 0, pending = 0;
  function cancel() {
    version++;
    clearTimeout(timer);
    pending = 0;
  }
  return {
    cancel,
    acknowledge(through: number) {
      if (pending && through >= pending) { cancel(); report(false); }
    },
    submit(through: number, send: () => Promise<unknown>) {
      cancel();
      const ticket = version;
      pending = through;
      let delay = 1000;
      const attempt = async () => {
        try {
          await send();
          if (ticket === version) { pending = 0; report(false); }
        } catch (error) {
          if (ticket !== version) return;
          report(true);
          if (isRevokedAccessError(error) || isMissingConversation(error) || isPermanentMessageError(error) ||
              error instanceof Error && ['SOURCE_ACCESS_REQUIRED', 'INVALID_READ_CURSOR'].includes(error.message)) return;
          timer = setTimeout(attempt, delay);
          delay = Math.min(30000, delay * 2);
        }
      };
      void attempt();
    },
  };
}

/** Persist command identities before transport; Firestore owns message history. */
export class TeamMessaging {
  state: MessageProjection;
  selected = '';
  offline = true;
  connecting = true;
  error = '';
  private directoryCached = true;
  private messagesCached = true;
  private closed = false;
  private revoked = false;
  private watching = true;
  private deliveryEnabled = true;
  private delivery?: Promise<void>;
  private stopSignals?: () => void;
  private readonly lifetime = new AbortController();
  private pageRevision=0;
  private pageChanges?: TranscriptChanges;
  private pageBusy=false;
  private historicalWindow=false;
  private running?: Promise<void>;
  private again = false;
  private stops: (() => void)[] = [];
  private callbacks = new Set<() => void>();
  private transcriptCallbacks = new Set<(snapshot: TranscriptSnapshot) => void>();
  private key: string;
  private retry?: ReturnType<typeof setTimeout>;
  private retryDelay = 1000;
  private stopWatch?: () => void;
  private watchVersion = 0;
  private watchRetry?: ReturnType<typeof setTimeout>;
  private watchRetryDelay = 1000;
  private recoverHistoryFor = '';
  private prefetch?: { id: string; timer: ReturnType<typeof setTimeout>; stop?: () => void };
  private prefetchedAt = new Map<string, number>();
  private nextPrefetchAt = 0;
  private connectionTimeout?: ReturnType<typeof setTimeout>;
  private creationEcho?: { id: string; channelGeneration?: number; timer: ReturnType<typeof setTimeout> };
  private readonly awaitingEcho = new Map<string, VisiblePendingMessage[]>();
  private readonly acceptedChanges = new Map<string, AcceptedSend>();
  private pendingView?: {
    selected: string; messages?: TeamMessage[]; outbox: PendingCommands['outbox'];
    awaitingEcho: VisiblePendingMessage[]; value: VisiblePendingMessage[];
  };
  constructor(private api: MessageApi, private storage: CommandStorage, readonly uid: string, readonly scope: MessageScope,
    private readonly refreshDelivery?: () => Promise<void>) {
    this.state = emptyProjection(uid, scope); this.key = projectionKey(uid, scope);
  }
  get isClosed() { return this.closed; }
  setDeliveryEnabled(enabled: boolean) {
    if (this.deliveryEnabled === enabled || this.closed) return;
    this.deliveryEnabled = enabled;
    if (enabled) void this.refresh();
    else { clearTimeout(this.retry); this.retry = undefined; }
  }
  onChanged(callback: () => void) { this.callbacks.add(callback); return () => { this.callbacks.delete(callback); }; }
  onTranscriptChanged(callback: (snapshot: TranscriptSnapshot) => void) {
    this.transcriptCallbacks.add(callback);
    return () => { this.transcriptCallbacks.delete(callback); };
  }
  get visiblePending(): VisiblePendingMessage[] {
    const { selected } = this;
    const awaitingEcho = this.awaitingEcho.get(selected) ?? EMPTY_PENDING;
    const { outbox, threads } = this.state;
    if (!selected || (!outbox.length && !awaitingEcho.length)) return EMPTY_PENDING;
    const messages = threads[selected]?.messages;
    const previous = this.pendingView;
    if (previous?.selected === selected && previous.messages === messages
      && previous.outbox === outbox && previous.awaitingEcho === awaitingEcho) return previous.value;
    const accepted = new Set(awaitingEcho.map(intent => pendingPayload(intent).changeId));
    const confirmed = new Set(messages?.filter(row => row.author.kind === 'user' && row.author.uid === this.uid).map(row => row.id));
    const value = [...awaitingEcho, ...outbox.filter(intent => !accepted.has(pendingPayload(intent).changeId))].filter(intent => {
      const payload = pendingPayload(intent);
      return payload.conversationId === selected && (intent.error || !createsMessage(intent) || !confirmed.has(payload.messageId));
    });
    this.pendingView = { selected, messages, outbox, awaitingEcho, value };
    return value;
  }
  private emit() { if (!this.closed) for (const callback of this.callbacks) callback(); }
  private async commit(reduce: (old: MessageProjection) => MessageProjection): Promise<void> {
    const value = await this.storage.update(this.key, old => pendingCommands(this.revoked ? emptyProjection(this.uid, this.scope) : reduce({ conversations: this.state.conversations, threads: this.state.threads, ...this.validPending(old) })));
    this.applyPending(value);
    this.emit();
  }
  private applyPending(value: PendingCommands): void {
    if (this.closed) return;
    const previousCreation = this.state.creation;
    if (value.accepted?.length && this.state.outbox.length) {
      const accepted = new Map(value.accepted.map(receipt => [receipt.changeId, receipt]));
      for (const intent of this.state.outbox) {
        const receipt = accepted.get(pendingPayload(intent).changeId);
        if (receipt) this.showAccepted(intent, receipt);
      }
    }
    this.state = { ...this.state, ...value, accepted: value.accepted, cancellations: value.cancellations };
    if (previousCreation && pendingPayload(previousCreation).conversationId === this.selected
      && (!value.creation || pendingPayload(value.creation).conversationId !== this.selected)) {
      // The command may settle in another window. Replace the watch to ignore directory results queued before settlement.
      this.watch('replace');
    }
  }
  private showAccepted(intent: PendingCommands['outbox'][number], receipt: AcceptedSend) {
    if (!createsMessage(intent)) return;
    const { conversationId, position } = receipt;
    const waiting = this.awaitingEcho.get(conversationId) ?? EMPTY_PENDING;
    const { messageId } = pendingPayload(intent);
    if (waiting.some(row => pendingPayload(row).messageId === messageId) ||
        this.state.threads[conversationId]?.messages.some(row => row.id === messageId && row.author.kind === 'user' && row.author.uid === this.uid)) return;
    this.awaitingEcho.set(conversationId, [...waiting, { ...intent, acknowledged: true, previousLocalSend: position }]);
  }
  private validPending(value: PendingCommands | undefined): PendingCommands {
    if (!value || value.version !== 2 || value.uid !== this.uid || value.teamId !== this.scope.teamId || value.generation !== this.scope.generation)
      return pendingCommands(emptyProjection(this.uid, this.scope));
    if (!Array.isArray(value.outbox) || !value.outbox.every(item => this.validCommand(item, 'outbox'))
      || value.creation && !this.validCommand(value.creation, 'creation')) throw new Error('STORAGE_INVALID_DATA');
    return pendingCommands(value);
  }
  private validCommand(value: PendingCommand<MessageCommand>, kind: 'outbox' | 'creation'): boolean {
    if (!value || !value.command) return false;
    const command = value.command;
    if (command.teamId !== this.scope.teamId || command.generation !== this.scope.generation) return false;
    if ('schemaVersion' in command) return isMemberExecutionCommand(command)
      && (kind === 'creation' ? command.action === 'createConversation' : command.action === 'submit' || command.action === 'answerWait');
    // Human-message commands retain the existing transport; no execution targets are accepted here.
    const fields = kind === 'creation' ? ['action', 'teamId', 'generation', 'conversationId', 'kind', 'title', 'participantUids']
      : ['action', 'teamId', 'generation', 'conversationId', 'messageId', 'changeId', 'operation', 'text', 'replyTo', 'mentionEntities', 'channelGeneration', 'channelMode', 'formats'];
    return command.action === (kind === 'creation' ? 'create' : 'mutate') && Object.keys(command).every(key => fields.includes(key))
      && (command.action !== 'mutate' || ((command.formats === undefined || validMessageFormats(command.text, command.formats))
        && (command.channelGeneration === undefined || (Number.isSafeInteger(command.channelGeneration) && command.channelGeneration > 0))));
  }
  private async reload(): Promise<void> {
    const value = await this.storage.load(this.key);
    if (!this.closed) this.applyPending(this.validPending(value));
  }
  private watch(mode: 'overlap' | 'replace' = 'overlap'): void {
    if (!this.watching || this.closed) return;
    clearTimeout(this.watchRetry);
    this.watchRetry = undefined;
    const previous = this.stopWatch;
    this.stopWatch = undefined;
    const version = ++this.watchVersion;
    clearTimeout(this.connectionTimeout);
    this.connecting = true;
    // A cached SDK snapshot does not establish that the server is unreachable.
    // Bound the initial confirmation period so an unavailable network still
    // settles to offline even when the SDK only produces cached snapshots.
    this.connectionTimeout = setTimeout(() => { this.connecting = false; this.emit(); }, 10000);
    try {
      if (mode === 'replace') previous?.();
      const stop = this.api.watchMessages(this.scope, this.selected, snapshot => {
        if (version === this.watchVersion) this.receive(snapshot);
      });
      if (this.closed || version !== this.watchVersion) stop();
      else this.stopWatch = stop;
    } finally {
      if (mode === 'overlap') previous?.();
    }
  }
  private retryLiveWatch(retryable: boolean): void {
    const version = ++this.watchVersion;
    const previous = this.stopWatch;
    this.stopWatch = undefined;
    previous?.();
    this.recoverHistoryFor = this.selected;
    this.directoryCached = true;
    this.messagesCached = true;
    if (!retryable) return;
    this.watchRetry = setTimeout(() => {
      if (this.closed || version !== this.watchVersion) return;
      this.watch();
      this.emit();
    }, this.watchRetryDelay);
    this.watchRetryDelay = Math.min(30000, this.watchRetryDelay * 2);
  }
  private finishConnecting(): void { clearTimeout(this.connectionTimeout); this.connectionTimeout = undefined; this.connecting = false; }
  private receive(snapshot: MessageSnapshot): void {
    if (this.closed || snapshot.uid !== this.uid || snapshot.teamId !== this.scope.teamId || snapshot.generation !== this.scope.generation) return;
    if (snapshot.kind === 'error') {
      if (snapshot.error === 'CONVERSATION_REQUIRED') {
        const id = snapshot.conversationId ?? this.selected;
        const echo = this.creationEcho;
        if (echo && id === echo.id && echo.channelGeneration !== undefined) return;
        if (id) void this.rejectConversation(id).catch(() => this.scheduleRetry());
        return;
      }
      this.cancelPrefetch();
      this.finishConnecting();
      this.error = snapshot.error;
      this.offline = true;
      if (snapshot.error === 'MESSAGE_LISTENER_FAILED') this.retryLiveWatch(snapshot.retryable !== false);
      void this.deny(new Error(snapshot.error));
      this.emit();
      return;
    }
    if (snapshot.kind === 'postStats' || snapshot.kind === 'readInvalidation') return;
    if (snapshot.kind === 'read') {
      const id = snapshot.conversationId;
      const index = this.state.conversations.findIndex(row => row.id === id);
      if (index < 0) return;
      const previous = this.state.conversations[index]!;
      const next = mergeConversationRead(previous, snapshot);
      if (previous !== next) {
        const conversations = this.state.conversations.slice();
        conversations[index] = next;
        this.state = { ...this.state, conversations };
        this.emit();
      }
      return;
    }
    const wasOffline = this.offline;
    if (snapshot.kind === 'directory') {
      const echo = this.creationEcho;
      const conversations = echo?.channelGeneration === undefined ? snapshot.conversations : snapshot.conversations.filter(row =>
        row.id !== echo.id || (!snapshot.fromCache && row.channelMemberGenerations?.['user:' + this.uid] === echo.channelGeneration));
      this.state = mergeDirectory(this.state, conversations, true);
      const allowed = new Set(conversations.map(value => value.id));
      if (!snapshot.fromCache && echo && allowed.has(echo.id)) {
        this.clearCreationEcho();
        // An earlier generation's cache may already have produced a head we ignored.
        if (echo.channelGeneration !== undefined) this.watch('replace');
      }
      if (!snapshot.fromCache) for (const id of this.awaitingEcho.keys()) {
        if (!allowed.has(id) && !this.isAwaitingCreation(id)) this.awaitingEcho.delete(id);
      }
      if (this.prefetch && !allowed.has(this.prefetch.id)) this.cancelPrefetch();
      const threads = this.state.threads;
      if (Object.keys(threads).some(id => !allowed.has(id))) {
        this.state = { ...this.state, threads: Object.fromEntries(Object.entries(threads).filter(([id]) => allowed.has(id))) };
      }
      if (!snapshot.fromCache && this.selected && !allowed.has(this.selected) && !this.isAwaitingCreation(this.selected)) {
        this.select('');
      }
      this.directoryCached = snapshot.fromCache;
    } else if (snapshot.kind === 'messages') {
      if (snapshot.conversationId !== this.selected) return;
      if (this.creationEcho?.id === snapshot.conversationId && this.creationEcho.channelGeneration !== undefined) return;
      // A replacement watch starts at the current directory watermark. Its authoritative
      // head covers recent rows, but older edits during the outage can precede that watermark.
      if (!snapshot.fromCache && snapshot.replace && snapshot.conversationId === this.recoverHistoryFor) {
        this.recoverHistoryFor = '';
        snapshot = { ...snapshot, rebase: true };
      }
      if (!snapshot.fromCache) {
        if (this.pageChanges) rememberTranscriptChanges(this.pageChanges, snapshot);
        if (snapshot.rebase || snapshot.messages.length || snapshot.removed?.length)
          for (const callback of this.transcriptCallbacks) callback(snapshot);
      }
      const previous=this.state.threads[this.selected]?.messages;
      if(snapshot.rebase && previous?.length && this.historicalWindow) {
        void this.reloadWindow(previous[previous.length-1]!.seq+1,previous.length);
      } else {
        const through=this.historicalWindow ? previous?.[previous.length-1]?.seq : undefined;
        this.state = applyMessageSnapshot(this.state, through===undefined ? snapshot : {...snapshot,replace:false,messages:snapshot.messages.filter(row=>row.seq<=through)});
      }
      const waiting = this.awaitingEcho.get(snapshot.conversationId);
      if (!snapshot.fromCache && waiting?.length) {
        const visible = new Set(this.state.threads[snapshot.conversationId]?.messages.map(row => row.id));
        const confirmed = new Set(snapshot.messages.filter(row => row.author.kind === 'user' && row.author.uid === this.uid).map(row => row.id));
        const remaining = waiting.filter(intent => {
          const { messageId } = pendingPayload(intent);
          return !confirmed.has(messageId) || !visible.has(messageId);
        });
        if (!remaining.length) this.awaitingEcho.delete(snapshot.conversationId);
        else if (remaining.length !== waiting.length) this.awaitingEcho.set(snapshot.conversationId, remaining);
      }
      this.messagesCached = snapshot.fromCache;
      if (!snapshot.fromCache && snapshot.replace) this.cancelPrefetch(snapshot.conversationId);
    }
    this.offline = this.directoryCached || (!!this.selected && this.messagesCached);
    if (!this.offline) {
      this.finishConnecting();
      this.watchRetryDelay = 1000;
    }
    if (!snapshot.fromCache) {
      this.error = '';
      this.retryDelay = 1000;
      // Command storage has its own change subscription. Normal transcript and directory updates
      // can arrive for every message or receipt and don't change the durable queue.
      if ((snapshot.kind === 'signal' && !snapshot.signal?.botTeam) || (wasOffline && !this.offline)) void this.refresh();
    }
    this.emit();
  }
  private scheduleRetry(): void {
    clearTimeout(this.retry); this.retry = undefined;
    if (this.closed || !this.deliveryEnabled) return;
    const pending = [this.state.creation, ...this.state.outbox].filter(value => value && !value.error);
    const nextCancellation = Math.min(...(this.state.cancellations ?? []).map(job => Math.max(1000, (job.retryAt ?? 0) - Date.now())));
    if (!pending.length && !Number.isFinite(nextCancellation)) { this.retryDelay = 1000; return; }
    const lease = Math.min(...pending.map(value => Math.max(0, (value!.leaseUntil ?? 0) - Date.now())));
    this.retry = setTimeout(() => { this.retry = undefined; void this.refresh(); }, Math.min(nextCancellation, Math.max(lease, this.retryDelay)));
    this.retryDelay = Math.min(30000, this.retryDelay * 2);
  }
  async start() {
    if (this.closed) return;
    this.watching = true;
    this.stopSignals ??= this.api.onMessagesChanged(signal => { if (!signal?.botTeam) void this.refresh(); });
    if (!this.stopWatch) this.watch();
    return this.startOutbox();
  }
  startOutbox() {
    if (this.closed) return Promise.resolve();
    return this.delivery ??= this.initializeOutbox();
  }
  private async initializeOutbox() {
    const stopCommands = this.storage.onChanged?.(this.key, () => void this.refresh());
    if (stopCommands) this.stops.push(stopCommands);
    try { await this.reload(); }
    catch { this.finishConnecting(); this.error = 'STORAGE_FAILED'; this.emit(); return; }
    if (!this.closed) void this.refresh();
  }
  suspendView() {
    this.watching = false;
    this.recoverHistoryFor = '';
    this.watchVersion++;
    this.pageRevision++;
    this.pageBusy = false;
    this.pageChanges = undefined;
    this.historicalWindow = false;
    this.selected = '';
    this.directoryCached = this.messagesCached = true;
    this.offline = true;
    this.state = { ...this.state, conversations: [], threads: {} };
    this.clearCreationEcho();
    this.cancelPrefetch();
    this.finishConnecting();
    clearTimeout(this.watchRetry);
    this.watchRetry = undefined;
    this.stopWatch?.();
    this.stopWatch = undefined;
    this.stopSignals?.();
    this.stopSignals = undefined;
  }
  reconnect(): void {
    if (this.closed) return;
    this.error = '';
    this.recoverHistoryFor = this.selected;
    this.watch();
    this.emit();
    void this.refresh();
  }
  private canPrefetch(id: string): boolean {
    return !this.closed && !this.offline && !this.error && id !== this.selected
      && !!this.api.prefetchMessages && this.state.conversations.some(row => row.id === id && row.lastSeq > 0);
  }
  prefetchConversation(id: string): void {
    if (!this.canPrefetch(id) || this.prefetch?.id === id) return;
    this.cancelPrefetch();
    const now = Date.now();
    for (const [key, at] of this.prefetchedAt) if (now - at >= PREFETCH_COOLDOWN_MS) this.prefetchedAt.delete(key);
    if (this.prefetchedAt.has(id)) return;
    this.prefetch = { id, timer: setTimeout(() => {
      const startedAt = Date.now();
      if (startedAt < this.nextPrefetchAt || !this.canPrefetch(id)) { this.cancelPrefetch(id); return; }
      try {
        const stop = this.api.prefetchMessages!(this.scope, id);
        this.prefetchedAt.set(id, startedAt);
        this.nextPrefetchAt = startedAt + PREFETCH_MIN_INTERVAL_MS;
        this.prefetch = { id, stop, timer: setTimeout(() => this.cancelPrefetch(id), PREFETCH_TIMEOUT_MS) };
      } catch { this.cancelPrefetch(id); }
    }, PREFETCH_HOVER_MS) };
  }
  cancelPrefetch(id?: string): void {
    const active = this.prefetch;
    if (!active || (id !== undefined && active.id !== id)) return;
    this.prefetch = undefined;
    clearTimeout(active.timer);
    active.stop?.();
  }
  select(id: string, awaitingAdmission = false, channelGeneration?: number) {
    if (id !== this.selected) this.recoverHistoryFor = '';
    if (this.creationEcho && this.creationEcho.id !== id) this.clearCreationEcho();
    // An in-flight prefetch for the selected channel can share its SDK query with the new watch.
    if (this.prefetch?.id !== id || !this.prefetch.stop) this.cancelPrefetch();
    this.pageRevision++;
    this.pageBusy = false;
    this.pageChanges = undefined;
    this.historicalWindow = false;
    this.selected = id;
    this.messagesCached = true;
    this.offline = this.directoryCached || !!id;
    const thread = this.state.threads[id];
    this.state = { ...this.state, threads: thread ? { [id]: thread } : {} };
    if (awaitingAdmission) this.awaitCreationEcho(id, channelGeneration);
    this.watch();
    this.error = '';
    this.emit();
    void this.refresh();
  }
  private isAwaitingCreation(id: string): boolean {
    return this.creationEcho?.id === id || (!!this.state.creation && pendingPayload(this.state.creation).conversationId === id);
  }
  private clearCreationEcho(): void {
    clearTimeout(this.creationEcho?.timer);
    this.creationEcho = undefined;
  }
  private awaitCreationEcho(id: string, channelGeneration?: number): void {
    if (!this.directoryCached && this.state.conversations.some(row =>
      row.id === id && (channelGeneration === undefined || row.channelMemberGenerations?.['user:' + this.uid] === channelGeneration))) return;
    this.clearCreationEcho();
    if (channelGeneration !== undefined) {
      this.state = { ...this.state, threads: {}, conversations: this.state.conversations.filter(row => row.id !== id) };
    }
    this.creationEcho = { id, channelGeneration, timer: setTimeout(() => {
      this.creationEcho = undefined;
      if (this.selected === id && !this.directoryCached && !this.isAwaitingCreation(id) &&
          !this.state.conversations.some(row => row.id === id)) this.select('');
    }, CREATION_ECHO_MS) };
  }
  async older(beforePrepend?: (firstId: string) => void):Promise<string|undefined> {
    const thread=this.state.threads[this.selected]?.messages, before=thread?.[0]?.seq;
    if(!this.api.historyPage || this.pageBusy || !before || before<=1 || this.closed) return;
    const id=this.selected, revision=this.pageRevision;
    this.pageBusy=true;
    const changes = this.pageChanges = new Map<string, TeamMessage | null>();
    try {
      const page=await this.api.historyPage(this.scope,id,before);
      if(this.closed || revision!==this.pageRevision) return;
      const messages = reconcileHistory(page, changes);
      if(!messages.length) return;
      beforePrepend?.(messages[0].id);
      this.historicalWindow=this.historicalWindow || (thread?.length??0)+messages.length>200;
      this.state=applyMessageSnapshot(this.state,{kind:'messages',uid:this.uid,...this.scope,conversationId:id,fromCache:false,messages,replace:false,older:true});
      this.emit();
      return messages[0]?.id;
    } finally {
      if (revision===this.pageRevision) { this.pageBusy=false; this.pageChanges=undefined; }
    }
  }
  private async reloadWindow(before:number,count:number) {
    if(!this.api.historyPage)return;
    const revision=++this.pageRevision,id=this.selected;
    this.pageBusy=true;
    const changes = this.pageChanges = new Map<string, TeamMessage | null>();
    try {
      const messages:TeamMessage[]=[];
      while(messages.length<count) {
        const page=await this.api.historyPage(this.scope,id,before);
        if(this.closed || revision!==this.pageRevision) return;
        messages.unshift(...page);
        if(page.length<50 || !page[0] || page[0].seq>=before) break;
        before=page[0].seq;
      }
      this.state=applyMessageSnapshot(this.state,{kind:'messages',uid:this.uid,...this.scope,conversationId:id,fromCache:false,messages:reconcileHistory(messages,changes),replace:true});
      this.emit();
    } catch(error) {if(revision===this.pageRevision){this.error=error instanceof Error?error.message:'MESSAGE_LISTENER_FAILED';this.emit();}}
    finally {if (revision===this.pageRevision) { this.pageBusy=false; this.pageChanges=undefined; }}
  }
  /** Seek directly to the unread boundary, including when it is far outside the live head. */
  async openBotUnread(id: string, through: number, signal: AbortSignal) {
    const row = this.state.conversations.find(value => value.id === id);
    if (signal.aborted || this.closed || this.selected !== id || row?.kind !== 'bot_dm' || !this.api.historyPage ||
        through !== row.lastReadSeq || through >= row.lastSeq) return;
    if (this.pageBusy) throw new Error('MESSAGE_LISTENER_FAILED');
    const revision = ++this.pageRevision;
    const changes = this.pageChanges = new Map<string, TeamMessage | null>();
    this.pageBusy = true;
    // The bridge cannot abort a history query. Release its slot immediately and ignore its late result.
    const release = () => {
      if (revision !== this.pageRevision) return;
      this.pageRevision++;
      this.pageBusy = false;
      this.pageChanges = undefined;
    };
    signal.addEventListener('abort', release, { once: true });
    try {
      const before = Math.min(row.lastSeq, through + 50) + 1;
      const page = await this.api.historyPage(this.scope, id, before);
      if (this.closed || this.pageRevision !== revision) return;
      const current = this.state.conversations.find(value => value.id === id);
      if (!current || current.lastReadSeq !== through) return;
      const messages = reconcileHistory(page, changes);
      const unread = messages.filter(message => message.seq > through);
      if (unread.length !== before - through - 1 || unread.some((message, i) => message.seq !== through + i + 1))
        throw new Error('MESSAGE_GAP');
      const previous = this.state.threads[id]?.messages;
      const first = previous?.[0]?.seq;
      const prepend = first !== undefined && first <= before && first > through;
      const append = previous?.at(-1)?.seq === through;
      this.state = applyMessageSnapshot(this.state, { kind: 'messages', uid: this.uid, ...this.scope,
        conversationId: id, fromCache: false, messages, replace: !prepend && !append, older: prepend });
      this.historicalWindow = (this.state.threads[id]?.messages.at(-1)?.seq ?? 0) < current.lastSeq;
      release();
      this.emit();
    } finally {
      signal.removeEventListener('abort', release);
      release();
    }
  }
  async visibleRead(id:string,through:number,revision:number,pendingRevision?:number,failureRevision?:number) {
    if(this.closed || this.selected!==id)return;
    if(this.api.readVisible) return this.api.readVisible(this.scope,id,through,revision,pendingRevision,failureRevision);
    await this.markRead(through);
  }
  async create(kind: TeamConversation['kind'], title: string, participantUids: string[], sharedBotIds: string[] = []) {
    if (this.closed) throw new Error('INVALID_SESSION');
    if (kind === 'dm') throw new Error('FRIEND_REQUIRED');
    if (sharedBotIds.length > 8 || new Set(sharedBotIds).size !== sharedBotIds.length
      || (kind === 'bot_dm' && (sharedBotIds.length !== 1 || participantUids.length !== 1))) throw new Error('INVALID_BOT_TARGET');
    const conversationId = crypto.randomUUID();
    const command: CreationCommand = sharedBotIds.length
      ? executionCommand(this.scope, 'createConversation', { conversationId, kind, title, participantUids: [...participantUids], sharedBotIds: [...sharedBotIds] })
      : { action: 'create', ...this.scope, conversationId, kind, title, participantUids: [...participantUids] };
    await this.commit(old => { if (old.creation) throw new Error('CREATION_PENDING'); return { ...old, creation: { command } }; });
    this.select(conversationId); await this.refresh();
    return conversationId;
  }
  private newMessagePosition(conversation?: TeamConversation): CommandMetadata {
    const tail = this.state.threads[this.selected]?.messages.at(-1);
    return {
      enqueuedAt: new Date().toISOString(),
      enqueuedAfterSeq: Math.max(conversation?.lastSeq ?? 0, tail?.seq ?? 0),
      previousLocalSend: this.awaitingEcho.get(this.selected)?.at(-1)?.previousLocalSend,
    };
  }
  /** `attachments`: checked uploads of this sender for the open conversation. A new message may be files alone. */
  async queue(operation: MessageMutation['operation'], text: string, messageId: string = crypto.randomUUID(), replyTo?: string, targets: string[] = [], attachments: string[] = [], mentionEntities?: MentionEntity[], formats?: MessageFormat[]) {
    if (this.closed || !this.selected || (operation !== 'recall' && ((!text.trim() && !attachments.length) || new TextEncoder().encode(text).length > 8192))) throw new Error('INVALID_INPUT');
    const edited = operation === 'edit' && this.state.threads[this.selected]?.messages.find(row => row.id === messageId);
    if (edited && !canEditMessage(edited, this.uid)) throw new Error('MESSAGE_IMMUTABLE');
    if (operation !== 'create' && (targets.length || attachments.length)) throw new Error('INVALID_BOT_TARGET');
    if (attachments.length > ATTACHMENT_MESSAGE_FILES || new Set(attachments).size !== attachments.length) throw new Error('ATTACHMENT_LIMIT');
    if (targets.length > 8 || new Set(targets).size !== targets.length) throw new Error('INVALID_BOT_TARGET');
    const conversation = this.state.conversations.find(value => value.id === this.selected);
    if (!conversation) throw new Error('CONVERSATION_REQUIRED');
    const selectedTargets = targets.length ? targets : operation === 'create' && conversation?.kind === 'bot_dm'
      ? conversation.participants.filter(value => value.startsWith('shared_bot:')).map(value => value.slice(11)) : [];
    if (formats !== undefined && !validMessageFormats(text, formats)) throw new Error('INVALID_INPUT');
    const changeId = crypto.randomUUID();
    const channelMode = conversation?.kind === 'channel' && operation === 'create' ? conversation.posting?.mode ?? 'chat' : undefined;
    const channel = { ...channelWriteScope(conversation, this.uid), ...(channelMode ? { channelMode } : {}) };
    // The zone is only a hint for a schedule the Bot may create: one the service would refuse is left out, not the message.
    const zone = selectedTargets.length && supportsChatSchedules(conversation)
      ? new Intl.DateTimeFormat().resolvedOptions().timeZone : undefined;
    const timeZone = isTeamTimeZone(zone) ? zone : undefined;
    // Files alone carry no text: surrounding spaces are not a message.
    const command: OutboxCommand = operation === 'create' && (selectedTargets.length || attachments.length)
      ? executionCommand(this.scope, 'submit', { conversationId: this.selected, messageId, changeId, text: text.trim() ? text : '', targets: [...selectedTargets], ...channel,
        ...(timeZone ? { timeZone } : {}),
        ...(replyTo ? { replyTo } : {}), ...(attachments.length ? { attachments: [...attachments] } : {}),
        ...(mentionEntities?.length ? { mentionEntities } : {}), ...(text.trim() && formats?.length ? { formats } : {}) })
      : { action: 'mutate', ...this.scope, conversationId: this.selected, messageId, changeId, operation, text, ...channel, ...(replyTo ? { replyTo } : {}), ...(mentionEntities !== undefined ? { mentionEntities } : {}), ...(formats !== undefined ? { formats } : {}) };
    const intent = { command, ...(operation === 'create' ? this.newMessagePosition(conversation) : {}) };
    await this.commit(old => ({ ...old, outbox: [...old.outbox, intent] }));
    void this.refresh();
  }
  /**
   * Answer a Bot's question. The command (with its fresh message and change ids) is stored before it is sent, so a retry after a
   * lost response repeats the same ids. A refused answer is dropped from the queue and thrown, so the caller keeps the text;
   * any other failure stays queued and is retried like a message.
   */
  async answer(waitId: string, text: string, formats?: MessageFormat[]): Promise<{ status: 'accepted' | 'queued'; changeId: string }> {
    if (this.closed || !this.selected || !text.trim() || new TextEncoder().encode(text).length > 8192) throw new Error('INVALID_INPUT');
    const changeId = crypto.randomUUID();
    if (formats !== undefined && !validMessageFormats(text, formats)) throw new Error('INVALID_INPUT');
    const conversation = this.state.conversations.find(row => row.id === this.selected);
    if (!conversation) throw new Error('CONVERSATION_REQUIRED');
    const command = executionCommand(this.scope, 'answerWait', { conversationId: conversation.id, ...channelWriteScope(conversation, this.uid),
      waitId, messageId: crypto.randomUUID(), changeId, text, ...(formats?.length ? { formats } : {}) });
    const intent = { command, ...this.newMessagePosition(conversation) };
    await this.commit(old => {
      if (old.outbox.some(item => !item.error && item.command.action === 'answerWait'
          && item.command.payload.waitId === waitId && item.command.payload.conversationId === conversation.id)) throw new Error('MESSAGE_IN_FLIGHT');
      return { ...old, outbox: [...old.outbox, intent] };
    });
    if (this.refreshDelivery) {
      await this.refreshDelivery();
      await this.reload();
    } else await this.refresh();
    if (this.closed) throw new Error('INVALID_SESSION');
    const outcome = this.sendOutcome(changeId);
    if ('error' in outcome) {
      if (ANSWER_REFUSED.includes(outcome.error)) {
        await this.discard(changeId);
        throw new Error(outcome.error);
      }
      if (outcome.error === 'STALE_CHANNEL_MEMBERSHIP') throw new Error(outcome.error);
      return { status: 'queued', changeId };
    }
    return { ...outcome, changeId };
  }
  sendOutcome(changeId: string): { status: 'accepted' | 'queued' } | { error: string } {
    const failed = this.state.outbox.find(item => pendingPayload(item).changeId === changeId)?.error;
    if (failed) return { error: failed };
    const accepted = this.acceptedChanges.has(changeId) || this.state.accepted?.some(receipt => receipt.changeId === changeId)
      || this.awaitingEcho.get(this.selected)?.some(intent => pendingPayload(intent).changeId === changeId)
      || this.state.threads[this.selected]?.messages.some(row => row.author.kind === 'user' && row.author.uid === this.uid && row.changeId === changeId);
    return { status: accepted ? 'accepted' : 'queued' };
  }
  async discard(changeId: string) {
    await this.commit(old => {
      const intent = old.outbox.find(item => pendingPayload(item).changeId === changeId);
      if (!intent) return old;
      if ((intent.attempted && !intent.error) || (intent.leaseUntil ?? 0) > Date.now()) throw new Error('MESSAGE_IN_FLIGHT');
      const outbox = old.outbox.filter(row => row !== intent);
      const cancellations = [...(old.cancellations ?? [])];
      const held = new Set(outbox.flatMap(row => row.command.action === 'submit' ? row.command.payload.attachments ?? [] : []));
      if (intent.command.action === 'submit') for (const uploadId of intent.command.payload.attachments ?? []) {
        if (!held.has(uploadId) && !cancellations.some(job => job.uploadId === uploadId))
          cancellations.push({ uploadId, commandId: crypto.randomUUID() });
      }
      return { ...old, outbox, cancellations };
    });
    if (this.state.cancellations?.length) void this.refresh();
  }
  private async releaseDiscardedUploads() {
    for (const job of this.state.cancellations ?? []) {
      if (this.closed || !this.deliveryEnabled) return;
      if ((job.retryAt ?? 0) > Date.now()) continue;
      let retry = false;
      try {
        await this.api.messages(executionCommand(this.scope, 'cancelUpload', { uploadId: job.uploadId }, job.commandId), this.lifetime.signal);
      } catch (error) {
        if (this.closed || isRevokedAccessError(error)) throw error;
        // A sealed file must remain attached, even if the sender missed its receipt.
        retry = !(error instanceof Error && ['UPLOAD_SEALED', 'UPLOAD_REQUIRED', 'UPLOAD_EXPIRED', 'INVALID_INPUT'].includes(error.message));
      }
      await this.commit(old => ({ ...old, cancellations: old.cancellations?.flatMap(row =>
        row.commandId !== job.commandId ? [row] : retry ? [{ ...row, retryAt: Date.now() + 5000 }] : []) }));
    }
  }
  /** Retry an explicit Bot host verdict with the original idempotent command. */
  async retryHostUnavailable(changeId: string) {
    if (this.closed) throw new Error('INVALID_SESSION');
    await this.commit(old => ({ ...old, outbox: old.outbox.map(item => {
      if (pendingPayload(item).changeId !== changeId || !canRetryBotHostError(item.error) || (item.leaseUntil ?? 0) > Date.now()) return item;
      const { error: _error, leaseUntil: _lease, retryDelay: _delay, ...retry } = item;
      return retry;
    }) }));
    if (!this.closed) void this.refresh();
  }
  async discardCreation() { await this.commit(old => { if ((old.creation?.attempted && !old.creation.error) || (old.creation?.leaseUntil ?? 0) > Date.now()) throw new Error('MESSAGE_IN_FLIGHT'); return { ...old, creation: undefined }; }); }
  async markRead(through?: number, id = this.selected) {
    const thread = this.state.threads[id];
    if (this.closed || (this.offline && !this.api.readVisible)) return;
    const conversation = this.state.conversations.find(row => row.id === id);
    if (!conversation && !thread) return;
    const seq = through ?? conversation?.lastSeq ?? thread?.messages.at(-1)?.seq ?? 0;
    if (conversation && seq <= conversation.lastReadSeq && !conversation.manualUnread && !conversation.unreadCount
      && !conversation.pendingActionRevision && !conversation.failureRevision) return;
    if (this.api.readVisible) {
      await this.api.readVisible(this.scope, id, seq, conversation?.manualUnreadRevision ?? 0,
        conversation?.pendingActionRevision, conversation?.failureRevision);
      return;
    }
    let value: { lastReadSeq: number };
    try {
      value = await this.api.messages<{ lastReadSeq: number }>({ action: 'read', ...this.scope, conversationId: id, lastReadSeq: seq });
    } catch (error) {
      if (isMissingConversation(error)) await this.rejectConversation(id);
      else await this.deny(error);
      throw error;
    }
    if (this.closed) return;
    this.receive({ ...this.scope, uid: this.uid, kind: 'read', conversationId: id, lastReadSeq: value.lastReadSeq, fromCache: false });
  }
  refresh(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.running) { this.again = true; return this.running; }
    this.running = (async () => {
      try {
        do { this.again = false; await this.cycle(); } while (this.again && !this.closed);
      } finally {
        // Release in the same microtask as the final check. A new refresh must either join a
        // loop that will run again or start its own cycle and wait for that cycle's work.
        this.running = undefined;
      }
    })();
    return this.running;
  }
  private async deny(error: unknown) {
    if (!isRevokedAccessError(error)) return;
    this.offline = true; this.error = (error as Error).message;
    this.revoked = this.error === 'STALE_MEMBERSHIP' || this.error === 'MEMBERSHIP_REQUIRED';
    this.state = emptyProjection(this.uid, this.scope); this.selected = ''; this.emit(); this.close();
    if (this.revoked) {
      try { await this.storage.update(this.key, () => emptyProjection(this.uid, this.scope)); } catch { /* The view is cleared even if durable storage has failed. */ }
    }
  }
  private async rejectConversation(id: string) {
    const channel = this.state.conversations.some(row => row.id === id && row.kind === 'channel');
    this.awaitingEcho.delete(id);
    const threads = { ...this.state.threads };
    delete threads[id];
    this.state = { ...this.state, threads, conversations: this.state.conversations.filter(row => row.id !== id) };
    if (this.selected === id) this.select('');
    await this.commit(old => ({
      ...old,
      outbox: old.outbox.flatMap(item => {
        const payload = pendingPayload(item);
        if (payload.conversationId !== id) return [item];
        return channel || payload.channelGeneration !== undefined || ('channelMode' in payload && payload.channelMode !== undefined)
          ? [{ ...item, error: 'STALE_CHANNEL_MEMBERSHIP', leaseUntil: undefined }] : [];
      }),
    }));
  }
  private async retireAccepted(receipt: AcceptedSend) {
    const { changeId, conversationId, position } = receipt;
    await this.commit(old => {
      const outbox: PendingCommands['outbox'] = [];
      let retired = false;
      for (const item of old.outbox) {
        const next = pendingPayload(item);
        if (next.changeId === changeId) { retired = true; continue; }
        const follows = retired && position && item.enqueuedAfterSeq !== undefined && createsMessage(item)
          && next.conversationId === conversationId && (item.previousLocalSend?.changeSeq ?? 0) < position.changeSeq;
        outbox.push(follows ? { ...item, previousLocalSend: position } : item);
      }
      return retired ? { ...old, outbox, accepted: [...(old.accepted ?? []), receipt] } : old;
    });
    this.acceptedChanges.delete(changeId);
  }
  private async cycle() {
    try {
      await this.reload();
      if (!this.deliveryEnabled || this.closed) { this.emit(); return; }
      let creation: MessageProjection['creation'];
      const hadCreation = !!this.state.creation;
      if (hadCreation) await this.commit(old => {
        if (!old.creation || old.creation.error || (old.creation.leaseUntil ?? 0) > Date.now()) return old;
        creation = { ...old.creation, leaseId: crypto.randomUUID(), leaseUntil: Date.now() + 30000, attempted: true }; return { ...old, creation };
      });
      if (creation) {
        const command = creation.command;
        const conversationId = pendingPayload(creation).conversationId;
        const leaseId = creation.leaseId;
        const unselectedWatchVersion = this.watching && !this.selected ? this.watchVersion : undefined;
        try {
          const ack = await this.api.messages<{ conversationId?: string }>(command, this.lifetime.signal);
          if (command.action === 'create' && command.kind === 'dm' && ack?.conversationId !== conversationId)
            throw new Error('CONVERSATION_REJECTED');
          if (this.closed) return;
          // The successful write can reach us before an older directory snapshot.
          if (this.selected === conversationId || unselectedWatchVersion === this.watchVersion) this.awaitCreationEcho(conversationId);
          await this.commit(old => old.creation && pendingPayload(old.creation).conversationId === conversationId
            ? { ...old, creation: undefined } : old);
          if (!this.closed && unselectedWatchVersion === this.watchVersion) this.select(conversationId);
        } catch (error) {
          if (this.closed) return;
          if (isRevokedAccessError(error)) throw error;
          const isPermanent = isMissingConversation(error) || isPermanentMessageError(error) || error instanceof Error && ['CONVERSATION_REJECTED', 'PARTICIPANT_REQUIRED'].includes(error.message);
          await this.commit(old => old.creation?.leaseId === leaseId && old.creation
            ? { ...old, creation: failedCommand(old.creation, error, isPermanent) } : old);
          if (!isPermanent) throw error;
        }
      }
      // Another window can append to the queue while this one is creating a conversation.
      if (hadCreation) await this.reload();
      const blockedConversations = new Set<string>();
      let deliveryError: unknown;
      for (const pending of this.state.outbox) {
        if (this.closed || !this.deliveryEnabled) return;
        const { changeId, conversationId } = pendingPayload(pending);
        const accepted = this.acceptedChanges.get(changeId);
        if (accepted) {
          await this.retireAccepted(accepted);
          continue;
        }
        if (pending.error || blockedConversations.has(conversationId)) continue;
        let intent: MessageProjection['outbox'][number] | undefined;
        await this.commit(old => ({ ...old, outbox: old.outbox.map(item => {
          if (pendingPayload(item).changeId !== changeId || item.error || (item.leaseUntil ?? 0) > Date.now()) return item;
          intent = { ...item, leaseId: crypto.randomUUID(), leaseUntil: Date.now() + 30000, attempted: true };
          return intent;
        }) }));
        if (!intent || this.closed) { blockedConversations.add(conversationId); continue; }
        const leaseId = intent.leaseId;
        let receipt: { changeSeq?: number } | undefined;
        try {
          receipt = await this.api.messages<{ changeSeq?: number }>(intent.command, this.lifetime.signal);
        } catch (error) {
          if (this.closed) return;
          if (isMissingConversation(error)) {
            await this.rejectConversation(conversationId);
            blockedConversations.add(conversationId);
            continue;
          }
          await this.commit(old => ({ ...old, outbox: old.outbox.map(item => pendingPayload(item).changeId === changeId && item.leaseId === leaseId
            ? failedCommand(item, error, isPermanentMessageError(error)) : item) }));
          if (!isPermanentMessageError(error)) {
            if (isRevokedAccessError(error)) throw error;
            deliveryError ??= error;
            blockedConversations.add(conversationId);
          }
          continue;
        }
        const { messageId } = pendingPayload(intent);
        const position = createsMessage(intent) && typeof receipt?.changeSeq === 'number' && Number.isSafeInteger(receipt.changeSeq)
          ? { messageId, changeSeq: receipt.changeSeq } : undefined;
        if (!this.closed) {
          const accepted = { changeId, conversationId, position, acceptedAt: Date.now() };
          this.acceptedChanges.set(changeId, accepted);
          this.showAccepted(intent, accepted);
          this.emit();
          await this.retireAccepted(accepted);
        }
      }
      if (this.state.cancellations?.length) await this.releaseDiscardedUploads();
      if (deliveryError) throw deliveryError;
    } catch (error) {
      if (this.closed) return;
      this.again = false;
      this.finishConnecting();
      this.offline = true; this.error = error instanceof Error ? error.message : 'SERVICE_UNAVAILABLE';
      await this.deny(error);
    }
    this.scheduleRetry(); this.emit();
  }
  close() {
    this.closed = true;
    this.lifetime.abort();
    this.stopSignals?.();
    this.stopSignals = undefined;
    this.cancelPrefetch();
    this.prefetchedAt.clear();
    this.awaitingEcho.clear();
    this.acceptedChanges.clear();
    this.pendingView = undefined;
    this.clearCreationEcho();
    this.finishConnecting();
    clearTimeout(this.retry);
    clearTimeout(this.watchRetry);
    this.watchRetry = undefined;
    this.stopWatch?.();
    this.stopWatch = undefined;
    this.stops.forEach(stop => stop());
    this.stops = [];
    this.callbacks.clear();
    this.transcriptCallbacks.clear();
  }
}
