import { PRESENCE_BATCH_SIZE } from './presence-contract.js';
import { validMessageFormats } from './message-format.js';
import { parseMentionEntities } from './mentions.js';
import { isResourceRef } from './dataset-resource.js';
import { parseVisualization } from './visualization.js';
import type { DocumentData, Firestore, FirestoreError } from 'firebase/firestore';
import type { FirestoreReads } from './firestore-reads.js';
import { ATTACHMENT_TYPES, type MessageAttachment } from './attachments.js';
import { decodeBotScopes } from './bot-scope.js';
import { HUMAN_MENTION_MODES, MAX_REPLIES_LIMIT } from './execution-validation.js';
import { FRIEND_CHAT, type BlockEntry, type FriendCard, type FriendIdentity, type TeamOffer } from './friends.js';
import type { ListApproval, ListApprovalChange, MessageScope, MessageSnapshot, PostStats, TeamConversation, TeamMessage } from './messages.js';
import type { TeamRosterSnapshot } from './index.js';
import { listenWithRetry, retryableFirestoreError } from './firestore-listener.mjs';

/** Each callback replaces a single bounded batch. Never trust local writes or disk cache. */
export function watchFirestorePresence(sdk: Pick<FirestoreReads, 'collection' | 'query' | 'limit' | 'where' | 'documentId' | 'onSnapshot'>,
  db: Firestore, scope: import('./index').PresenceScope, next: (update: import('./index').PresenceUpdate) => void) {
  const { teamId, ids } = scope;
  if (!/^[A-Za-z0-9_-]{8,64}$/u.test(teamId) || !Number.isSafeInteger(scope.generation) || scope.generation < 1 ||
    !Array.isArray(ids) || !ids.length || ids.length > PRESENCE_BATCH_SIZE || ids.some(id => typeof id !== 'string' || !id || id.length > 128 || id.includes('/')))
    throw new Error('INVALID_INPUT');
  const query = sdk.query(sdk.collection(db, 'teams', teamId, 'memberPresence'),
    sdk.where(sdk.documentId(), 'in', ids), sdk.limit(ids.length));
  return sdk.onSnapshot(query, { includeMetadataChanges: true }, snapshot => {
    if (snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites) {
      next({ unverified: true });
      return;
    }
    const rows = snapshot.docs.flatMap(doc => {
      const online = doc.get('online');
      return typeof online === 'boolean' ? [{ uid: doc.id, online }] : [];
    });
    next({ rows });
  }, error => next({ error: retryableFirestoreError(error.code) ? 'temporary' : 'denied' }));
}

/** Membership commands stamp this one document alongside their roster changes. */
export function watchFirestoreTeamRoster(sdk: Pick<FirestoreReads, 'doc' | 'onSnapshot'>, db: Firestore, teamId: string,
  next: (snapshot: TeamRosterSnapshot) => void): () => void {
  let verifiedRevision: string | undefined;
  const ref = sdk.doc(db, 'teams', teamId, 'signals', 'membership');
  return listenWithRetry<import('firebase/firestore').DocumentSnapshot>(
    (onValue, onError) => sdk.onSnapshot(ref, { includeMetadataChanges: true }, onValue, onError), snapshot => {
    if (snapshot.metadata.hasPendingWrites) return;
    const stamp = snapshot.get('updatedAt');
    const revision = stamp ? `${stamp.seconds}:${stamp.nanoseconds}` : '';
    if (snapshot.metadata.fromCache) {
      // Losing connectivity alone does not change an already confirmed stamp.
      if (verifiedRevision !== undefined && verifiedRevision !== revision) {
        verifiedRevision = undefined;
        next({ invalidated: true });
      }
      return;
    }
    verifiedRevision = revision;
    next({ revision });
  }, () => { verifiedRevision = undefined; next({ invalidated: true }); });
}

function timestampDate(value: unknown): Date | undefined {
  if (value && typeof value === 'object' && 'toDate' in value && typeof value.toDate === 'function') return value.toDate();
}
function timestamp(value: unknown): string | null {
  return timestampDate(value)?.toISOString() ?? null;
}

/** A stored document that breaks the contract the rules and the trusted backend enforce; the watcher reports it as `INVALID_DATA`. */
const invalidData = () => new Error('INVALID_DATA');
const record = (value: unknown): Record<string, unknown> => { if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>; throw invalidData(); };
const text = (value: unknown): string => { if (typeof value === 'string' && value) return value; throw invalidData(); };
type Pointer = NonNullable<TeamConversation['lastMessage']>;

function pointerAuthor(value: unknown): Pointer['author'] {
  const by = record(value);
  if (by.kind === 'user') return { kind: 'user', uid: text(by.uid) };
  if (by.kind === 'shared_bot') return { kind: 'shared_bot', sharedBotId: text(by.sharedBotId), displayName: text(by.displayName) };
  if (by.kind === 'task') return { kind: 'task', taskId: text(by.taskId), logicalRun: text(by.logicalRun), displayName: text(by.displayName) };
  throw invalidData();
}

/**
 * Conversation `lastMessage` pointer -> list DTO. `null` is a conversation with no message yet. Any other value must be the whole pointer
 * `{ id, seq, at, author, preview, recalled? }` that the rules and the backend write, or this throws `INVALID_DATA`. `at` is `null` only
 * while the server has not yet stamped a write made on this device.
 */
export function firestoreLastMessage(value: unknown): TeamConversation['lastMessage'] {
  if (value === null) return undefined;
  const { id, seq, at, author, preview, recalled } = record(value);
  const time = at === null ? null : timestamp(at);
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || (at !== null && time === null) || typeof preview !== 'string' || (recalled !== undefined && recalled !== true)) throw invalidData();
  return { id: text(id), seq, at: time, author: pointerAuthor(author), preview, ...(recalled ? { recalled: true } : {}) };
}

const count = (value: unknown): number | undefined => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const nonEmpty = (value: unknown): string | undefined => typeof value === 'string' && value ? value : undefined;
const defined = <T extends object>(fields: T): T => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as T;
function millis(value: unknown): number {
  const ms = timestampDate(value)?.getTime() ?? 0;
  if (!Number.isFinite(ms)) throw invalidData();
  return ms;
}

/**
 * `users/{uid}/friends/{other}` -> card with plain values, or `undefined` for a document that breaks the contract: one bad card
 * never fails the list. A `lastMessage` that is not the whole pointer counts as absent; a counter that is not a count, as missing.
 */
export function firestoreFriendCard(uid: string, value: DocumentData): FriendCard | undefined {
  if (!['friends', 'incoming', 'outgoing'].includes(value.state) || typeof value.displayName !== 'string') return undefined;
  let lastMessage: TeamConversation['lastMessage'];
  try { lastMessage = firestoreLastMessage(value.lastMessage ?? null); } catch { /* Not the whole pointer: the card has no message. */ }
  return defined({ uid, state: value.state, displayName: value.displayName, handle: nonEmpty(value.handle), note: nonEmpty(value.note), since: millis(value.since), version: nonEmpty(value.version),
    teamId: nonEmpty(value.teamId), generation: count(value.generation) || undefined, lastSeq: count(value.lastSeq), lastReadSeq: count(value.lastReadSeq),
    lastChangeSeq: count(value.lastChangeSeq),
    // Older counts may have come from a Bot DM. The chat's own sequence and read mark are the fallback.
    unreadCount: value.unreadConversationId === FRIEND_CHAT ? count(value.unreadCount) : undefined,
    manualUnread: value.unreadConversationId === FRIEND_CHAT && value.manualUnread === true ? true : undefined, lastMessage });
}

/** `users/{uid}/blocks/{other}` -> entry. The name may be missing on an entry made before names were kept. */
export function firestoreBlock(uid: string, value: DocumentData): BlockEntry {
  return defined({ uid, at: millis(value.at), displayName: typeof value.displayName === 'string' ? value.displayName : '', handle: nonEmpty(value.handle) });
}

/**
 * `users/{uid}/teamOffers/{teamId}` -> offer with `expiresAt` in epoch milliseconds, or `undefined` for a document without the four
 * strings or a readable `expiresAt` (D27): one bad offer never fails the list. The document id is the team id.
 */
export function firestoreTeamOffer(id: string, value: DocumentData): TeamOffer | undefined {
  const { teamId, teamName, fromUid, fromName } = value, expires = timestamp(value.expiresAt);
  if (![teamId, teamName, fromUid, fromName].every(field => typeof field === 'string') || !expires) return undefined;
  return defined<TeamOffer>({ teamId: id, teamName, fromUid, fromName, role: 'member', expiresAt: Date.parse(expires), version: nonEmpty(value.version) });
}

/** `profiles/{uid}` -> the identity fields a friend can change (D10), or `null` when the profile cannot be read. */
export function firestoreFriendName(value: DocumentData | undefined): FriendIdentity | null {
  return value ? defined({ displayName: typeof value.displayName === 'string' ? value.displayName : undefined,
    handle: nonEmpty(value.handle), avatar: value.avatar === null ? null : nonEmpty(value.avatar) }) : null;
}

export function firestoreMessage(id: string, value: DocumentData): TeamMessage {
  const formats = !value.recalled && validMessageFormats(value.text, value.formats) ? value.formats : [];
  const mentionEntities = value.recalled ? [] : parseMentionEntities(value.text, value.mentionEntities);
  const resourceRef = !value.recalled && isResourceRef(value.resourceRef) ? value.resourceRef : undefined;
  const visualization = value.kind === 'visualization' && !value.recalled ? parseVisualization(value.visualization, id) : undefined;
  const attachments = value.recalled || (value.restrictedReply && value.author?.kind === 'shared_bot')
    ? [] : attachmentsOf(value.attachments);
  const postStats = value.channelPost === true ? decodePostStats(value.postStats) : undefined;
  const voice = value.voiceReply;
  const voiceReply = !value.recalled && value.author?.kind === 'shared_bot' && value.taskId && !value.restrictedReply
    && ['pending', 'failed', 'ready', 'revoked'].includes(voice?.state)
    ? { state: voice.state, ...(Number.isSafeInteger(voice.expiresAt) ? { expiresAt: voice.expiresAt } : {}),
      ...(Number.isSafeInteger(voice.retryUntil) ? { retryUntil: voice.retryUntil } : {}) } : undefined;
  return { id, seq: value.seq, author: pointerAuthor(value.author), kind: value.kind, text: value.text, changeSeq: value.changeSeq, changeId: value.changeId,
    createdAt: timestamp(value.createdAt), editedAt: timestamp(value.editedAt), ...(value.replyTo ? { replyTo: value.replyTo } : {}),
    ...(value.channelPost === true ? { channelPost: true as const } : {}), ...(typeof value.postId === 'string' ? { postId: value.postId } : {}),
    ...(postStats ? { postStats } : {}),
    ...(value.recalled ? { recalled: true } : {}), ...(value.mentions ? { mentions: value.mentions } : {}), ...(mentionEntities.length ? { mentionEntities } : {}),
    ...(formats.length ? { formats } : {}),
    ...(value.taskId ? { taskId: value.taskId } : {}), ...(value.taskIds ? { taskIds: value.taskIds } : {}), ...(value.artifactId ? { artifactId: value.artifactId } : {}),
    ...(!value.recalled && value.author?.kind === 'shared_bot' && typeof value.chatScheduleId === 'string'
      && /^[A-Za-z0-9_-]{8,64}$/u.test(value.chatScheduleId) ? { chatScheduleId: value.chatScheduleId } : {}),
    ...(value.waitId ? { waitId: value.waitId } : {}),
    ...(approvalOf(value.approval) ? { approval: approvalOf(value.approval)! } : {}),
    ...(value.decision === 'approve' || value.decision === 'deny' ? { decision: value.decision } : {}),
    ...(attachments.length ? { attachments } : {}), ...(voiceReply ? { voiceReply } : {}),
    ...(resourceRef ? { resourceRef, resourceGrant: nonEmpty(value.resourceGrant) } : {}),
    ...(visualization ? { visualization } : {}),
    ...(readFilesOf(value.readFiles).length ? { readFiles: readFilesOf(value.readFiles) } : {}) };
}
function readFilesOf(value: unknown): { attachmentId: string; name: string }[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(item => item && typeof item === 'object' && typeof item.attachmentId === 'string' && typeof item.name === 'string' && item.name
    ? [{ attachmentId: item.attachmentId, name: item.name }] : []);
}
/** The files of a message. An entry that does not read as a file is left out; the others stand. */
function attachmentsOf(value: unknown): MessageAttachment[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(item => item && typeof item === 'object' && typeof item.attachmentId === 'string' && typeof item.name === 'string'
    && (ATTACHMENT_TYPES as readonly string[]).includes(item.mime) && Number.isSafeInteger(item.byteLength) && item.byteLength > 0 && typeof item.sha256 === 'string'
    ? [{ attachmentId: item.attachmentId, name: item.name, mime: item.mime, byteLength: item.byteLength, sha256: item.sha256, ...(item.revoked === true ? { revoked: true } : {}) }] : []);
}
/** The approval request on a Bot's message. A request that does not read as one is not shown as one. */
function approvalOf(value: unknown): ListApproval | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { title, changes, privateReview } = value as { title?: unknown; changes?: unknown; privateReview?: unknown };
  if (typeof title !== 'string' || !Array.isArray(changes) || (!changes.length && privateReview !== true)) return undefined;
  const read: ListApprovalChange[] = [];
  for (const change of changes as Array<Record<string, unknown>>) {
    if (!change || typeof change !== 'object' || !['add', 'update', 'remove'].includes(change.op as string)) return undefined;
    if (change.op === 'add' && typeof change.text !== 'string') return undefined;
    read.push({ op: change.op as ListApprovalChange['op'], ...(typeof change.text === 'string' ? { text: change.text } : {}), ...(typeof change.itemId === 'string' ? { itemId: change.itemId } : {}),
      ...(typeof change.done === 'boolean' ? { done: change.done } : {}), ...(change.op === 'add' ? {} : { item: typeof change.item === 'string' ? change.item : null }) });
  }
  return { title, changes: read };
}

const AUTHORITY_LEASE_MS=5*60_000;
const MESSAGE_IDS_PER_QUERY = 30;
const DIRECTORY_LIMIT = 50;

function decodeChange({ seq, at, messageId, operation }: DocumentData) {
  return { seq, at: millis(at), messageId, operation };
}
function expiredChange(at: number) {
  return at > 0 && Date.now() - at > 30 * 86400000;
}
function membershipLease(uid:string,scope:MessageScope,verifiedAt?:number) {
  const key='lingxi.membershipLease.'+JSON.stringify([uid,scope.teamId,scope.generation]);
  try{
    if(verifiedAt!==undefined){if(verifiedAt)globalThis.localStorage?.setItem(key,String(verifiedAt));else globalThis.localStorage?.removeItem(key);}
    return Number(globalThis.localStorage?.getItem(key)??0);
  }catch{return 0;}
}

/** One history read. beforeSeq is exclusive; change-log snapshots independently handle edits to returned rows. */
export async function readFirestoreMessagePage(sdk:FirestoreReads,db:Firestore,scope:MessageScope,conversationId:string,beforeSeq:number,uid?:string):Promise<TeamMessage[]> {
  if(![scope.teamId,conversationId].every(id=>/^[A-Za-z0-9_-]{1,128}$/u.test(id)) || !Number.isSafeInteger(beforeSeq) || beforeSeq<=0) throw invalidData();
  const member=uid?sdk.doc(db,'teams',scope.teamId,'members',uid):undefined;
  const confirm=async()=>{
    if(!member || !uid)return;
    const snap=await sdk.getDoc(member);
    if(snap.data()?.generation!==scope.generation)throw new Error('STALE_MEMBERSHIP');
    if(snap.metadata.fromCache && Date.now()-membershipLease(uid,scope)>AUTHORITY_LEASE_MS)throw new Error('OFFLINE_AUTH_EXPIRED');
    if(!snap.metadata.fromCache)membershipLease(uid,scope,Date.now());
  };
  await confirm();
  const page=await sdk.getDocs(sdk.query(sdk.collection(db,'teams',scope.teamId,'conversations',conversationId,'messages'),
    sdk.where('seq','<',beforeSeq),sdk.orderBy('seq','desc'),sdk.limit(50)));
  await confirm();
  return page.docs.map(doc=>firestoreMessage(doc.id,doc.data())).reverse();
}

function recentMessagesQuery(sdk: FirestoreReads, db: Firestore, scope: MessageScope, id: string) {
  return sdk.query(sdk.collection(db, 'teams', scope.teamId, 'conversations', id, 'messages'), sdk.orderBy('seq', 'desc'), sdk.limit(50));
}

function decodePostStats(value: unknown): PostStats | undefined {
  if (!value || typeof value !== 'object') return;
  const stats = value as PostStats;
  if ([stats.replies, stats.likes, stats.views, stats.revision].every(n => Number.isSafeInteger(n) && n >= 0))
    return { replies: stats.replies, likes: stats.likes, views: stats.views, revision: stats.revision };
}

/** Visible posts listen to aggregate changes independently of the chat edit and unread cursors. */
function watchPostStats(sdk: FirestoreReads, db: Firestore, uid: string, scope: MessageScope,
  conversationId: string, postId: string, next: (snapshot: MessageSnapshot) => void, isCurrent: () => boolean): () => void {
  let stopPost: (() => void) | undefined, stopViewer: (() => void) | undefined, active = true;
  let stats: PostStats | undefined, reaction: { liked: boolean; revision: number } | undefined;
  const root = ['teams', scope.teamId] as const;
  const emit = () => {
    if (active && isCurrent()) next({ ...scope, uid, kind: 'postStats', conversationId, postId, fromCache: false, stats, reaction });
  };
  const clear = () => { stopPost?.(); stopViewer?.(); stopPost = stopViewer = undefined; stats = reaction = undefined; emit(); };
  const stopMember = sdk.onSnapshot(sdk.doc(db, ...root, 'members', uid), { includeMetadataChanges: true }, member => {
    if (!active || !isCurrent()) return;
    if (member.metadata.fromCache || member.data()?.generation !== scope.generation) { clear(); return; }
    if (stopPost) return;
    const ref = sdk.doc(db, ...root, 'conversations', conversationId, 'messages', postId);
    stopPost = sdk.onSnapshot(ref, { includeMetadataChanges: true }, snap => {
      if (snap.metadata.fromCache) return;
      const post = snap.data();
      stats = post?.channelPost && !post.recalled ? decodePostStats(post.postStats) : undefined;
      emit();
    }, clear);
    stopViewer = sdk.onSnapshot(sdk.doc(ref, 'postViewers', uid), { includeMetadataChanges: true }, snap => {
      if (snap.metadata.fromCache) return;
      const own = snap.data();
      reaction = { liked: own?.liked === true, revision: count(own?.revision) ?? 0 };
      emit();
    }, clear);
  }, clear);
  return () => { active = false; clear(); stopMember(); };
}

/** Warm only the SDK cache. The selected conversation watcher still owns message and read snapshots. */
export function prefetchFirestoreMessages(sdk: FirestoreReads, db: Firestore, scope: MessageScope, id: string): () => void {
  // The short-lived listener also lets a click reuse the same live query while it is still subscribed.
  return sdk.onSnapshot(recentMessagesQuery(sdk, db, scope, id), () => {}, () => {});
}

type BotSignal = import('./messages').MessageSignal;
type SignalFeed = {
  listeners: Set<(value: BotSignal) => boolean>;
  stops: Array<() => void>;
  failed: Set<number>;
  release?: ReturnType<typeof setTimeout>;
  missed?: Set<string> | 'all';
  stateChanged?: boolean;
  recovered?: boolean;
};
const signalFeeds = new WeakMap<Firestore, Map<string, SignalFeed>>();

// Message watches are conversation-scoped. Keep the two signal channels
// alive across synchronous handovers within this exact membership.
export function releaseIdleBotSignals(db: Firestore) {
  const group = signalFeeds.get(db);
  if (!group) return;
  for (const [key, feed] of group) if (!feed.listeners.size) {
    clearTimeout(feed.release);
    group.delete(key);
    for (const stop of feed.stops) stop();
  }
}

function subscribeBotSignals(sdk: FirestoreReads, db: Firestore, uid: string, scope: MessageScope,
  listen: (value: BotSignal) => boolean) {
  const key = JSON.stringify([uid, scope.teamId, scope.generation]);
  const group = signalFeeds.get(db) ?? new Map<string, SignalFeed>();
  signalFeeds.set(db, group);
  const previous = group.get(key);
  const feed: SignalFeed = previous ?? { listeners: new Set(), stops: [], failed: new Set() };
  clearTimeout(feed.release);
  feed.listeners.add(listen);
  const base = { bots: true, botTeam: scope.teamId, botGeneration: scope.generation };
  const publish = (extra: BotSignal) => {
    const signal = { ...base, ...extra };
    let delivered = false;
    for (const receive of feed.listeners) if (receive(signal)) delivered = true;
    // A listener awaiting membership is not yet a delivery receipt. Keep
    // the bounded invalidation in the shared feed across rapid handovers.
    if (delivered) return;
    if (extra.botFeedDown !== undefined) {
      feed.stateChanged = true;
      feed.recovered ||= extra.botRecovered;
    } else if (!extra.botIds) feed.missed = 'all';
    else if (feed.missed !== 'all') {
      const ids = feed.missed ?? new Set<string>();
      feed.missed = ids;
      for (const id of extra.botIds) ids.add(id);
      if (ids.size > 100) feed.missed = 'all';
    }
  };
  const channelState = () => ({ botFeedDown: feed.failed.size > 0,
    botChannelsDown: Number(feed.failed.has(0)) + 2 * Number(feed.failed.has(1)) });
  if (!previous) {
    group.set(key, feed);
    const root = ['teams', scope.teamId] as const;
    const paths = [sdk.collection(db, ...root, 'signals'),
      sdk.collection(db, ...root, 'members', uid, 'botViews', String(scope.generation), 'changes')];
    let confirmed = 0;
    paths.forEach((target, channel) => {
      const sequences = new Map<string, number>();
      let stopped = false, failures = 0, attempt = 0;
      let detach: (() => void) | undefined, timer: ReturnType<typeof setTimeout>;
      const connect = () => {
        if (stopped) return;
        const version = ++attempt;
        let initial = true, cached = false;
        const failed = () => {
          if (stopped || attempt !== version) return;
          ++attempt;
          feed.failed.add(channel);
          if (failures === 0) publish(channelState());
          // Publishing can synchronously close the last invalid session.
          if (stopped) return;
          timer = setTimeout(connect, Math.min(60000, 1000 * 2 ** Math.min(6, failures++)) * (0.8 + Math.random() * 0.2));
        };
        try {
          const unsubscribe = sdk.onSnapshot(target, { includeMetadataChanges: true }, snapshot => {
            if (stopped || attempt !== version) return;
            const changes = snapshot.docChanges();
            if (snapshot.metadata.fromCache) { cached ||= changes.length > 0; return; }
            const first = initial;
            initial = false;
            failures = 0;
            const recovered = feed.failed.delete(channel);
            if (first) {
              sequences.clear();
              for (const doc of snapshot.docs ?? []) {
                const seq = doc.data?.().sequence;
                if (Number.isSafeInteger(seq)) sequences.set(doc.id, seq);
              }
            }
            // A new feed has no record of a previous outage. Confirm both
            // server channels even when neither initial page contains data.
            const wasComplete = confirmed === 3;
            confirmed |= 1 << channel;
            if (recovered) { cached = false; publish({ ...channelState(), botRecovered: true }); return; }
            if (!wasComplete && confirmed === 3 && !feed.failed.size) {
              publish({ ...channelState(), botRecovered: false });
              if (stopped) return;
            }
            if (!changes.length && !cached) return;
            let full = cached || changes.some(({ doc }) => doc.id === 'membership' || doc.data?.().hostChanged === true);
            let stamp = 0;
            if (first) {
              for (const doc of cached ? snapshot.docs ?? [] : changes.map(c => c.doc)) {
                const ms = doc.data?.().updatedAt?.toMillis?.();
                if (!Number.isFinite(ms)) { stamp = 0; break; }
                stamp = Math.max(stamp, ms);
              }
            }
            cached = false;
            const presenceOnly = !full && changes.every(c => c.doc.data?.().presenceOnly === true);
            const ids = new Set<string>();
            const hints = new Map<string, import('./messages').BotHostHint>();
            const dirty = new Set<string>();
            for (const { doc, type } of changes) {
              const data = doc.data?.();
              if (type === 'removed') sequences.delete(doc.id);
              if (type === 'removed' && data?.presenceOnly) continue;
              if (Number.isSafeInteger(data?.sequence)) {
                const last = sequences.get(doc.id) ?? 0;
                if (!first && data.sequence > last + 1) full = true;
                sequences.set(doc.id, data.sequence);
              }
              if (full) continue;
              const indexed = new Map<string, import('./messages').BotHostHint>();
              if (!first && type !== 'removed' && data?.presenceOnly && Array.isArray(data.hints))
                for (const hint of data.hints) if (hint?.id) indexed.set(hint.id, hint);
              const list = Array.isArray(data?.botIds) ? data.botIds : [doc.id];
              const at = data?.updatedAt?.toMillis?.();
              for (const id of list) if (typeof id === 'string' && /^[A-Za-z0-9_-]{8,64}$/u.test(id)) {
                ids.add(id);
                const value = indexed.get(id);
                if (!value || !Number.isFinite(at) || first || type === 'removed') dirty.add(id);
                else if ((hints.get(id)?.stamp ?? 0) < at) hints.set(id, { ...value, stamp: at });
              }
            }
            for (const id of dirty) hints.delete(id);
            if (full || ids.size) publish({ ...(presenceOnly && !full ? { presenceOnly: true } : {}), ...(!full && hints.size ? { botHints: [...hints.values()] } : {}), ...(stamp ? { initialBotStamp: stamp } : {}), ...(full ? {} : { botIds: [...ids] }) });
          }, failed);
          if (stopped || version !== attempt) unsubscribe();
          else detach = unsubscribe;
        } catch { failed(); }
      };
      feed.stops.push(() => { stopped = true; clearTimeout(timer); detach?.(); });
      connect();
    });
  } else {
    if (feed.failed.size || feed.stateChanged) listen({ ...base, ...channelState(), ...(feed.recovered ? { botRecovered: true } : {}) });
    if (feed.missed) listen({ ...base, ...(feed.missed === 'all' ? {} : { botIds: [...feed.missed] }) });
  }
  const acknowledge = () => {
    feed.stateChanged = feed.recovered = false;
    feed.missed = undefined;
  };
  const stop = (immediate: boolean) => {
    feed.listeners.delete(listen);
    const release = () => {
      if (feed.listeners.size || group.get(key) !== feed) return;
      group.delete(key);
      for (const stop of feed.stops) stop();
    };
    if (immediate) release();
    else if (!feed.listeners.size) feed.release = setTimeout(release, 250);
  };
  return { acknowledge, stop };
}

/** SDK snapshots are the only ordinary-message read path, including offline reads. */
export function watchFirestoreMessages(sdk: FirestoreReads, db: Firestore, uid: string, scope: MessageScope, conversationId: string,
  next: (snapshot: MessageSnapshot) => void, isCurrent: () => boolean, postId?: string, primeDirectory = false): () => void {
  if (postId) return watchPostStats(sdk, db, uid, scope, conversationId, postId, next, isCurrent);
  const { collection, doc, onSnapshot, orderBy, query, where } = sdk;
  let closed = false;
  const stops: (() => void)[] = [];
  const personal = new Map<string, Omit<import('./messages.js').ConversationReadState, 'lastReadSeq'>>();
  const readSeq = new Map<string, number>();
  let authorized = false, serverConfirmed = false;
  let offlineExpiry:ReturnType<typeof setTimeout>|undefined;
  let verifiedAt=membershipLease(uid,scope);
  function expireCachedAuthority(){
    serverConfirmed=false;authorized=false;stopMessages?.();stopMessages=undefined;
    emit({kind:'directory',conversations:[],fromCache:true});
    if(conversationId)emit({kind:'messages',conversationId,fromCache:true,replace:true,messages:[]});
    emit({kind:'error',fromCache:true,error:'OFFLINE_AUTH_EXPIRED'});
  }
  let directory: { conversations: TeamConversation[]; fromCache: boolean } | undefined;
  let stopMessages: (() => void) | undefined;
  let selectedAllowed = false;
  const root = ['teams', scope.teamId] as const;
  const memberConversations = query(collection(db, ...root, 'conversations'), where('memberUids', 'array-contains', uid));
  const selectedPath = [...root, 'conversations', conversationId] as const;
  const head = conversationId ? recentMessagesQuery(sdk, db, scope, conversationId) : undefined;
  // Start the SDK cache read while the membership and directory listeners confirm access.
  // Only watchSelected may publish this result, after both checks have passed.
  let initialCache = head ? sdk.getDocsFromCache(head).catch(() => undefined) : undefined;
  type SnapshotValue = MessageSnapshot extends infer Value ? Value extends MessageSnapshot ? Omit<Value, keyof MessageScope | 'uid'> : never : never;
  function emit(value: SnapshotValue): void {
    if (closed) return;
    const current = isCurrent();
    if (value.kind === 'error' || !current) forceRelease = true;
    if (!current) { next({ uid, ...scope, kind: 'error', fromCache: true, error: 'INVALID_SESSION' }); close(); return; }
    next({ uid, ...scope, ...value } as MessageSnapshot);
  }
  let forceRelease = false;
  function fail(error: FirestoreError): void {
    if (closed) return;
    forceRelease = true;
    const code = error.code === 'permission-denied' ? 'MEMBERSHIP_REQUIRED'
      : error.code === 'unauthenticated' ? 'INVALID_SESSION' : 'MESSAGE_LISTENER_FAILED';
    emit({ kind: 'error', fromCache: true,
      error: code,
      retryable: retryableFirestoreError(error.code) });
    close();
  }
  function publish(): void {
    if (!authorized || closed) return;
    if (directory) emit({ kind: 'directory', ...directory, conversations: directory.conversations.map(value => ({ ...value, ...personal.get(value.id),lastReadSeq: readSeq.get(value.id) ?? 0 })) });
    watchSelected();
  }
  function watchSelected(): void {
    if (!authorized || closed || !selectedAllowed || stopMessages || !head) return;
    let stopped=false, stopChanges:(()=>void)|undefined, version=0;
    const path = selectedPath, recentQuery = head;
    const current=()=>!closed && !stopped && selectedAllowed && isCurrent();
    function failSelected(error: FirestoreError) {
      if (!current()) return;
      if (error.code !== 'permission-denied') { fail(error); return; }
      stopMessages?.();
      stopMessages = undefined;
      emit({ kind: 'error', conversationId, fromCache: false, error: 'CONVERSATION_REQUIRED' });
    }
    const initialWatermark = directory?.conversations.find(row => row.id === conversationId)?.lastChangeSeq ?? 0;
    let watermark = initialWatermark;
    const read=sdk.onSnapshot(doc(db,...path,'reads',uid),{includeMetadataChanges:true},mark=>{
      if(!current()) return;
      const value=mark.data(), lastReadSeq=value?.generation===scope.generation ? value.lastReadSeq : 0;
      readSeq.set(conversationId,lastReadSeq);
      emit({kind:'read',conversationId,lastReadSeq,fromCache:mark.metadata.fromCache});
    },failSelected);
    const own=sdk.onSnapshot(doc(db,'users',uid,'inbox','team:'+scope.teamId+':'+conversationId),{includeMetadataChanges:true},mark=>{
      const row=mark.data();
      if(!current()) return;
      if (row?.ref?.generation !== scope.generation) {
        if (!mark.metadata.fromCache) personal.delete(conversationId);
        return;
      }
      const value={unreadSourceCursor:count(row.sourceCursor),personalConfirmed: !mark.metadata.fromCache, unreadCount:count(row.unreadCount)??0,manualUnread:row.manualUnread===true,
        unreadSourceRevision:count(row.sourceRevision)??0,unreadStateRevision:count(row.stateRevision)??0,
        manualUnreadRevision:count(row.manualUnreadRevision)??0,pendingActionRevision:count(row.pendingActionRevision),failureRevision:count(row.failureRevision)};
      personal.set(conversationId,value);
      emit({kind:'read',conversationId,lastReadSeq:count(row.readThrough)??0,fromCache:mark.metadata.fromCache,...value});
    },()=>{ personal.delete(conversationId); });
    stopMessages=()=>{stopped=true;version++;stopChanges?.();read();own();};
    let messagesFromCache: boolean | undefined;
    let headConfirmed = false;
    function publishMessages(value: Omit<Extract<SnapshotValue, { kind: 'messages' }>, 'kind' | 'conversationId'>) {
      messagesFromCache = value.fromCache;
      emit({ kind: 'messages', conversationId, ...value });
    }
    const recent = async (rebase = false, serverOnly = rebase) => {
      const ticket=++version;
      const pageRequest = serverOnly ? sdk.getDocsFromServer(recentQuery) : sdk.getDocs(recentQuery);
      let publishedPage = false;
      if (!rebase && initialCache) {
        const cachedPage = initialCache;
        initialCache = undefined;
        void cachedPage.then(cached => {
          if (!publishedPage && current() && version === ticket && cached?.size) {
            publishMessages({fromCache:true,replace:true,messages:cached.docs.map(d=>firestoreMessage(d.id,d.data())).reverse()});
          }
        }).catch(error => { if (current() && version === ticket) failSelected(error); });
      }
      const page=await pageRequest;
      publishedPage = true;
      if(!current() || ticket!==version) return;
      headConfirmed = !page.metadata.fromCache;
      publishMessages({fromCache:page.metadata.fromCache,replace:true,rebase,messages:page.docs.map(d=>firestoreMessage(d.id,d.data())).reverse()});
    };
    let chain=Promise.resolve();
    async function consume(page:import('firebase/firestore').QuerySnapshot) {
      if(!current()) return;
      // A server changes snapshot only proves the delta query is current. A
      // cache-only head may be missing rows at or below the directory watermark.
      if (!page.metadata.fromCache && !headConfirmed) {
        await recent(false, true);
        if (!current()) return;
      }
      if (messagesFromCache !== page.metadata.fromCache) {
        publishMessages({fromCache:page.metadata.fromCache,replace:false,messages:[]});
      }
      if(page.empty || page.metadata.fromCache) return;
      // Ignore query removals: a newest-changes window moves on every create and edit.
      // The descending window usually overlaps the previous one. Stop at the first
      // processed change and keep only the new entries in chronological order.
      const pending: ReturnType<typeof decodeChange>[] = [];
      let overlaps = false;
      for (const doc of page.docs) {
        const value = doc.data();
        if (value.seq <= watermark) { overlaps = true; break; }
        if (value.seq - watermark > 1000) { await recent(true); watermark = value.seq; return; }
        pending.push(decodeChange(value));
      }
      if (!pending.length) return;
      pending.reverse();
      const first = pending[0]!, latest = pending[pending.length - 1]!.seq;
      if (expiredChange(first.at)) { await recent(true); watermark = latest; return; }
      let at=watermark;
      while(at<latest && current()){
        let changes = pending;
        if (!overlaps && first.seq > at + 1) {
          const gap = await sdk.getDocs(sdk.query(collection(db,...path,'changes'),where('seq','>',at),where('seq','<=',latest),orderBy('seq'),sdk.limit(50)));
          if (!current()) return;
          changes = gap.docs.map(doc => decodeChange(doc.data()));
        } else if (at >= first.seq) {
          // The last backfill page can extend into this listener window.
          changes = pending.filter(change => change.seq > at);
        }
        if(!changes.length || changes.some((change,i)=>change.seq!==at+i+1 || expiredChange(change.at))) {
          await recent(true);watermark=latest;return;
        }
        const operations=new Map<string,string>();
        for(const {messageId,operation} of changes) {
          if(typeof messageId!=='string') throw invalidData();
          if(operation==='delete' || operations.get(messageId)!=='create') operations.set(messageId,operation);
        }
        const messages: TeamMessage[] = [], removed: string[] = [], updatedIds: string[] = [], ids: string[] = [];
        for (const [id, operation] of operations) (operation === 'delete' ? removed : ids).push(id);
        const messageDocs = collection(db, ...path, 'messages');
        const requests: Array<Promise<import('firebase/firestore').QuerySnapshot>> = [];
        // Each change page has at most 50 IDs, so at most two authorized reads run together.
        for (let offset = 0; offset < ids.length; offset += MESSAGE_IDS_PER_QUERY) {
          requests.push(sdk.getDocsFromServer(query(messageDocs, where(sdk.documentId(), 'in', ids.slice(offset, offset + MESSAGE_IDS_PER_QUERY)))));
        }
        const batches = await Promise.all(requests);
        if (!current()) return;
        for (const batch of batches) {
          for (const saved of batch.docs) {
            messages.push(firestoreMessage(saved.id, saved.data()));
            if (operations.get(saved.id) !== 'create') updatedIds.push(saved.id);
          }
        }
        publishMessages({fromCache:page.metadata.fromCache,replace:false,messages,removed,updatedIds});
        at=changes[changes.length-1]!.seq;watermark=at;
      }
    }
    void recent().then(()=>{
      if(!current()) return;
      // The initial message page already covers this watermark. The fixed
      // lower bound leaves room for later deltas and existing gap recovery.
      stopChanges=onSnapshot(sdk.query(collection(db,...path,'changes'),where('seq','>',initialWatermark),orderBy('seq','desc'),sdk.limit(50)),{includeMetadataChanges:true},page=>{
        chain=chain.then(()=>consume(page)).catch(failSelected);
      },failSelected);
    }).catch(failSelected);
  }
  function close(): void {
    if(closed)return;closed = true; clearTimeout(offlineExpiry);stops.forEach(stop => stop()); stopMessages?.();stopExact?.();stopRecent?.();
  }
  function decode(id:string,value:DocumentData):TeamConversation {
          const lastMessage = firestoreLastMessage(value.lastMessage);
          if (!Array.isArray(value.participants) || !value.participants.every((principal: unknown) => typeof principal === 'string' && /^(user:[^/\u0000-\u001f\u007f]{1,128}|shared_bot:[A-Za-z0-9_-]{8,64})$/u.test(principal))) throw invalidData();
          if (value.kind === 'bot_dm' && value.participants.filter((principal: string) => principal.startsWith('shared_bot:')).length !== 1) throw invalidData();
          const readers = Array.isArray(value.memberUids) && value.memberUids.every((reader: unknown) => typeof reader === 'string') ? { readers: value.memberUids as string[] } : {};
          const auto = value.autoReply, autoReply = auto && Number.isSafeInteger(auto.revision) && Array.isArray(auto.targets) && auto.targets.every((target: unknown) => typeof target === 'string')
            // A setting this version cannot read is left out, never a reason to hide the Chat: the Chat then reads as if it had never been set.
            ? { autoReply: { revision: auto.revision as number, targets: auto.targets as string[],
              ...(Number.isSafeInteger(auto.maxReplies) && auto.maxReplies >= 1 && auto.maxReplies <= MAX_REPLIES_LIMIT ? { maxReplies: auto.maxReplies as number } : {}),
              ...((HUMAN_MENTION_MODES as readonly unknown[]).includes(auto.humanMentions) ? { humanMentions: auto.humanMentions as typeof HUMAN_MENTION_MODES[number] } : {}) } } : {};
          const botScopes = decodeBotScopes(value.botScopes);
          return { id: id, kind: value.kind, title: value.title, participants: value.participants,
            ...(value.kind === 'channel' ? { description: value.description, posting: value.posting, channelGrants: value.channelGrants, channelMemberGenerations: value.channelMemberGenerations,
              inviteRevision: value.inviteRevision, applicationRevision: value.applicationRevision, visibility: value.visibility, admission: value.admission } : {}), ...readers, ...autoReply, ...(botScopes ? { botScopes } : {}), lastSeq: value.lastSeq, lastChangeSeq: value.lastChangeSeq, lastReadSeq: readSeq.get(id) ?? 0, ...(!readSeq.has(id)?{unreadCount:0}:{}), ...(lastMessage ? { lastMessage } : {}) };
  }
  let sourceWindow:TeamConversation[]=[];
  let exact:TeamConversation|undefined, exactReady=!conversationId, stopExact:(()=>void)|undefined, windowCache=true;
  let stopRecent: (() => void) | undefined;
  function updateDirectory() {
    if(!exactReady)return;
    const visible = (row: TeamConversation) => row.kind !== 'dm' || scope.teamId.startsWith('f_') && row.id === 'friend_chat';
    const rows=sourceWindow.filter(row=>visible(row) && (row.id!==conversationId || !stopExact));
    if(exact && visible(exact) && !rows.some(r=>r.id===exact!.id))rows.push(exact);
    const previous = directory?.conversations.find(row => row.id === conversationId);
    const selected = rows.find(row => row.id === conversationId);
    const principal = 'user:' + uid;
    selectedAllowed = !!conversationId && !!selected;
    if (!selectedAllowed || previous?.channelMemberGenerations?.[principal] !== selected?.channelMemberGenerations?.[principal]) {
      stopMessages?.();
      stopMessages = undefined;
      personal.delete(conversationId);
      readSeq.delete(conversationId);
    }
    directory={fromCache:windowCache,conversations:rows};
    publish();
  }
  const membership = doc(db, ...root, 'members', uid);
  const directoryQuery = query(memberConversations, sdk.limit(DIRECTORY_LIMIT));
  // Keep the original signal objects for adapter-level deduplication.
  let pendingState: BotSignal | undefined;
  let signals: ReturnType<typeof subscribeBotSignals> | undefined;
  const pendingSignals = new Set<BotSignal>();
  let missedSignals = false;
  let memberSeen = false;
  function receiveMember(snapshot: import('firebase/firestore').DocumentSnapshot) {
    memberSeen = true;
    if (closed) return;
    clearTimeout(offlineExpiry);
    const member = snapshot.data();
    if (member?.generation === scope.generation) {
      if(!snapshot.metadata.fromCache){verifiedAt=Date.now();membershipLease(uid,scope,verifiedAt);}
      if(snapshot.metadata.fromCache){
        const remaining=verifiedAt+AUTHORITY_LEASE_MS-Date.now();
        if(remaining<=0){expireCachedAuthority();return;}
        offlineExpiry=setTimeout(expireCachedAuthority,remaining);
      }
      authorized=true;publish();
      if (!snapshot.metadata.fromCache) {
        serverConfirmed = true;
        if (pendingState) emit({ kind: 'signal', fromCache: false, signal: pendingState });
        pendingState = undefined;
        if (missedSignals) emit({ kind:'signal', fromCache:false, signal: { bots:true, botTeam:scope.teamId, botGeneration:scope.generation } });
        else for (const signal of pendingSignals) emit({ kind:'signal', fromCache:false, signal });
        pendingSignals.clear();
        missedSignals = false;
        if (!closed) signals?.acknowledge();
      }
    } else if(authorized || !snapshot.metadata.fromCache){
      forceRelease = true;
      membershipLease(uid, scope, 0);
      emit({ kind: 'error', fromCache: snapshot.metadata.fromCache, error: 'STALE_MEMBERSHIP',
        ...(!authorized && !member ? { initialMemberMissing: true } : {}) });
      close();
    }
  }
  type DirectoryPage = import('firebase/firestore').QuerySnapshot;
  let idPage: DirectoryPage | undefined, recentPage: DirectoryPage | undefined;
  let recentIndexAvailable = true;
  function receiveDirectory(snapshot: DirectoryPage) {
    if (closed || !idPage) return;
    // Most teams fit in a single membership query. Only a full ID window needs the
    // activity index. Empty conversations have no nested timestamp and fill the remaining slots.
    windowCache = idPage.metadata.fromCache || (idPage.size === DIRECTORY_LIMIT && recentIndexAvailable
      && (!recentPage || recentPage.metadata.fromCache));
    try {
      const rows = recentPage?.docs.map(doc => decode(doc.id, doc.data())) ?? [];
      if (rows.length < DIRECTORY_LIMIT) {
        const seen = new Set(rows.map(row => row.id));
        for (const doc of idPage.docs) {
          if (seen.has(doc.id)) continue;
          const value = doc.data();
          if (recentPage && !recentPage.metadata.fromCache && value.lastMessage?.at) continue;
          rows.push(decode(doc.id, value));
          if (rows.length === DIRECTORY_LIMIT) break;
        }
      }
      sourceWindow = rows;
    } catch {
      emit({ kind:'error', fromCache:windowCache, error:'INVALID_DATA' }); close(); return;
    }
    if(!conversationId || sourceWindow.some(row=>row.id===conversationId)) {
      stopExact?.();stopExact=undefined;exact=undefined;exactReady=true;
    } else if(!stopExact){
      exactReady=false;
      // The selected channel may be outside the first page or still being created.
      // A membership-filtered query can return an empty result while the create is in flight.
      const selectedQuery = query(memberConversations, orderBy(sdk.documentId()), sdk.startAt(conversationId), sdk.endAt(conversationId));
      stopExact=onSnapshot(selectedQuery,{includeMetadataChanges:true},snap=>{
        if(closed)return;
        if(snap.empty && snap.metadata.fromCache)return;
        try {
          const row = snap.docs[0];
          exact = row ? decode(row.id, row.data()) : undefined;
          exactReady=true;updateDirectory();
        } catch {emit({kind:'error',fromCache:snap.metadata.fromCache,error:'INVALID_DATA'});close();}
      },fail);
    }
    updateDirectory();
    if (authorized && !snapshot.metadata.fromCache && conversationId && snapshot.docChanges().some(change => change.doc.id === conversationId && change.doc.data().participants?.some((value: string) => value.startsWith('shared_bot:')))) {
      emit({ kind: 'signal', fromCache: false, signal: { conversationId } });
    }
  }
  // On Desktop, read IndexedDB before starting the first network listen. Neither result
  // may replace a newer listener event, and the ordinary member lease gates publication.
  if (primeDirectory && verifiedAt > 0 && verifiedAt <= Date.now() && Date.now() - verifiedAt < AUTHORITY_LEASE_MS) {
    void sdk.getDocFromCache(membership).then(snapshot => {
      if (!closed && !memberSeen && snapshot.data()?.generation === scope.generation) receiveMember(snapshot);
    }).catch(() => { /* The live listener handles a cache miss. */ });
    void sdk.getDocsFromCache(directoryQuery).then(page => {
      if (closed || idPage || page.empty) return;
      idPage = page;
      receiveDirectory(page);
    }).catch(() => { /* The live listener handles a cache miss. */ });
  }
  stops.push(onSnapshot(membership, { includeMetadataChanges: true }, receiveMember, fail));
  stops.push(onSnapshot(directoryQuery, { includeMetadataChanges: true }, snapshot => {
    if (closed) return;
    idPage = snapshot;
    if (snapshot.size !== DIRECTORY_LIMIT) {
      stopRecent?.(); stopRecent = undefined; recentPage = undefined;
    } else if (!stopRecent && recentIndexAvailable) {
      stopRecent = onSnapshot(query(memberConversations, orderBy('lastMessage.at', 'desc'), sdk.limit(DIRECTORY_LIMIT)),
        { includeMetadataChanges: true }, page => {
          if (closed) return;
          recentPage = page;
          receiveDirectory(page);
        }, error => {
          if (error.code !== 'failed-precondition') { fail(error); return; }
          // The ID window remains usable while the composite index is building.
          recentIndexAvailable = false;
          recentPage = undefined;
          if (idPage) receiveDirectory(idPage);
        });
    }
    receiveDirectory(snapshot);
  }, fail));
  stops.push(onSnapshot(query(collection(db, 'users', uid, 'inboxSignals'), sdk.limit(16)),
    { includeMetadataChanges: true }, snapshot => {
      if (closed || snapshot.metadata.fromCache) return;
      const revisions: Record<string, number> = {};
      for (const doc of snapshot.docs) revisions[doc.id] = count(doc.data().revision) ?? 0;
      emit({ kind:'readInvalidation', fromCache:false, shards:Object.keys(revisions), revisions });
    }, () => { /* Older installations still provide the selected conversation's source and personal reads. */ }));
  signals = subscribeBotSignals(sdk, db, uid, scope, signal => {
    if (!serverConfirmed || !authorized) {
      if (signal.botFeedDown !== undefined) pendingState = pendingState?.botRecovered && !signal.botRecovered
        ? { ...signal, botRecovered: true } : signal;
      else if (pendingSignals.size < 32) pendingSignals.add(signal);
      else missedSignals = true;
      return false;
    }
    emit({ kind: 'signal', fromCache: false, signal });
    return !closed;
  });
  if (closed) signals.stop(true);
  else {
    if (serverConfirmed) signals.acknowledge();
    stops.push(() => signals?.stop(forceRelease));
  }
  return close;
}
