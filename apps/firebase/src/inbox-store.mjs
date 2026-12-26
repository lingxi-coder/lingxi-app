import { messageMentionRecipients } from './team-mentions.mjs';
import { membershipReadBaseline } from './inbox-membership-baseline.mjs';
import { forEachRead, startReadBatch, readBatchStatus } from './inbox-batch.mjs';
import { InboxCandidates } from './inbox-candidates.mjs';
import { batchDocumentReads } from './firestore-document-reads.mjs';
import { pooled } from './async-work.mjs';
import { FieldValue, Filter } from 'firebase-admin/firestore';
import { isDeepStrictEqual } from 'node:util';
import { serviceScope } from './hosted-bot-service.mjs';
import { authorizedTargets, inspectNotice } from './inbox-delivery.mjs';
import { PAIR_CONVERSATION_ID } from './team-conversations.mjs';
import { messagePreview } from './team-message-preview.mjs';
import {
  runNotificationTransaction, isNotification, markNotificationSeen, notificationCount, notificationId, notifications,
  notificationVersion, prepareNotifications, prepareObservedMessages, retireNotification, taskNotificationEvent
} from './notifications.mjs';
import { taskAllowed, taskFailureVersion } from './inbox-tasks.mjs';
import { pendingInvitationOffer } from './invitation-offers.mjs';
import {
  DAY,
  attention,
  unread,
  badge,
  inboxCategory,
  isPrivateChatRow,
  shard,
  deny,
  digest,
  emptyRow,
  makeKey,
  splitKey,
  millis,
  inboxMembershipStart,
  capped,
  applyRead,
  isBotInboxResult,
  isChannelPublication,
  isHumanInboxMessage,
  messageEvent,
  command,
  deliveryTime,
  searchTitle,
  prefixEnd
} from './inbox-model.mjs';

const rowVersion = doc => doc.updateTime && String(doc.updateTime.seconds) + '.' + doc.updateTime.nanoseconds;
const rowVersions = (docs, items) => Object.fromEntries(docs.flatMap((doc, index) =>
  items[index] && doc.updateTime ? [[doc.id, rowVersion(doc)]] : []));

export const owner = (db, uid) => db.collection('users').doc(uid);
export const source = (db, uid, ref) =>
  ref.kind === 'assistant'
    ? owner(db, uid).collection('inboxSources').doc(ref.sourceId)
    : db.collection(ref.kind === 'team' ? 'teams' : 'services').doc(ref.sourceId);

// Only notice lookups in this transaction share decoded snapshots. Dispatch
// transactions use their own reads, including the final pre-send recheck.
const noticeCache = Symbol('noticeCache');
function noticeReader(tx) {
  return { ...batchDocumentReads(tx), [noticeCache]: { sources: new Map(), decoded: new WeakMap() } };
}

export function noticeData(tx, doc) {
  const decoded = tx[noticeCache]?.decoded;
  if (!decoded) return doc.data();
  if (!decoded.has(doc)) decoded.set(doc, doc.data());
  return decoded.get(doc);
}

export function noticeSource(tx, db, uid, ref) {
  const sources = tx[noticeCache]?.sources;
  if (!sources) return access(tx, db, uid, ref);
  const key = JSON.stringify([uid, makeKey(ref)]);
  if (!sources.has(key)) sources.set(key, access(tx, db, uid, ref));
  return sources.get(key);
}

export async function access(tx, db, uid, ref) {
  const root = source(db, uid, ref);
  if (ref.kind === 'assistant') {
    const [bindingDoc, checkpoint] = await tx.getAll(root, root.collection('checkpoints').doc(ref.conversationId));
    const binding = bindingDoc.data(),
      state = checkpoint.data();
    return binding?.enabled && !state?.removed
      ? { generation: binding.generation, conversationConsentRevision: state?.conversationConsentRevision ?? 0, root }
      : null;
  }
  const thread = root.collection('conversations').doc(ref.conversationId);
  const [s, m, c] = await tx.getAll(root, root.collection('members').doc(uid), thread);
  return chatAccess(root, thread, uid, ref.kind, s, m, c);
}
function chatAccess(root, thread, uid, kind, s, m, c) {
  const scope = s.data(),
    member = m.data(),
    chat = c.data();
  if (scope?.state !== 'active' || !member || !chat?.memberUids?.includes(uid)) return null;
  if (kind === 'service') {
    try {
      serviceScope.check(scope, member, uid);
    } catch {
      return null;
    }
  }
  return { generation: member.generation, root, thread, scope, member, chat };
}
const match = (access, generation) => {
  if (!access) deny(403, 'SOURCE_ACCESS_REQUIRED');
  if (generation !== undefined && access.generation !== generation) deny(409, 'STALE_MEMBERSHIP');
};
// Opt-out deletes the cloud summary, but the owner's scalars must not return
// to an earlier CAS version when this same canonical key becomes visible again.
// Persist only these personal values, never text, host routes or action metadata.
function personalAfterPrivacyChange(row, floor = 0) {
  const manualUnreadRevision = Math.max(row?.manualUnreadRevision ?? 0, floor) + 1;
  return {
    pinOrder: row?.pinOrder ?? null,
    notificationMode: row?.notificationMode ?? 'mentions',
    ...(row?.notificationModeBeforeMute ? { notificationModeBeforeMute: row.notificationModeBeforeMute } : {}),
    archived: row?.archived ?? false,
    manualUnread: row?.manualUnread ?? false,
    manualUnreadRevision,
    readRevisionFloor: manualUnreadRevision,
    preferencesRevision: Math.max(row?.preferencesRevision ?? 0, floor) + 1,
    stateRevision: Math.max(row?.stateRevision ?? 0, floor) + 1,
    actualReadRevision: row?.actualReadRevision ?? 0,
    lastActualReadAt: row?.lastActualReadAt ?? 0,
    pendingReadRevision: row?.pendingReadRevision ?? 0,
    pendingReadThrough: row?.pendingReadThrough ?? 0,
    failureReadRevision: row?.failureReadRevision ?? 0
  };
}
function publicRow(row) {
  const {
    isUnread,
    needsAttention,
    pinRank,
    titleSort,
    baseline,
    unreadBaseline,
    lastPreferenceOperation,
    lastActualReadAt,
    actualReadRevision,
    readRevisionFloor,
    pendingReadRevision,
    pendingReadThrough,
    failureReadRevision,
    completionAt,
    completionId,
    assistantActionAdmissionFloor,
    assistantPendingActions,
    assistantPendingActionsSourceRevision,
    countProjectionVersion,
    messageUnreadContribution,
    privateChatUnreadContribution,
    ...result
  } = row;
  return result;
}
function isFriendConversation(acl) {
  if (acl?.scope?.kind !== 'pair' || acl.thread?.id !== PAIR_CONVERSATION_ID || acl.chat?.kind !== 'dm') return false;
  const { memberUids, participants } = acl.chat;
  return memberUids?.length === 2 && memberUids[0] !== memberUids[1] && participants?.length === 2 &&
    memberUids.every(uid => participants.includes('user:' + uid));
}
const visibleUnread = row => row && !row.archived ? row.unreadCount ?? 0 : 0;
const messageUnread = row => isPrivateChatRow(row) ? visibleUnread(row) : 0;

// Each shard retains the most recent write for up to sixteen distinct keys.
const signalHistorySize = 16;
export async function prepareInboxRow(tx, account, doc, before, next, now) {
  if (next)
    next = {
      ...next,
      titleSort: searchTitle(next.title),
      pinRank: next.pinOrder ?? Number.MAX_SAFE_INTEGER,
      isUnread: unread(next),
      needsAttention: attention(next)
    };
  const contribution = messageUnread(next);
  if (contribution) next.privateChatUnreadContribution = contribution;
  else if (next) delete next.privateChatUnreadContribution;
  if ((!before && !next) || isDeepStrictEqual(before, next)) return () => null;
  const index = shard(doc.id),
    change = Number(badge(next)) - Number(badge(before)),
    messageChange = contribution - (before?.privateChatUnreadContribution ?? 0);
  const signal = account.collection('inboxSignals').doc(index);
  const previous = (await tx.get(signal)).data();
  const priorRevision = previous?.revision ?? 0;
  const revision = priorRevision + 1;
  const changes = (previous?.changes ?? []).filter(change => change.key !== doc.id);
  const dropped = changes.length === signalHistorySize ? changes.shift() : undefined;
  changes.push({ key: doc.id, revision });
  const teamBefore = before?.category === 'team' ? before : null;
  const teamAfter = next?.category === 'team' ? next : null;
  const teamChanged = teamBefore?.ref.generation !== teamAfter?.ref.generation ||
    visibleUnread(teamBefore) !== visibleUnread(teamAfter) ||
    Boolean(teamBefore && !teamBefore.archived && teamBefore.manualUnread) !==
      Boolean(teamAfter && !teamAfter.archived && teamAfter.manualUnread);
  return () => {
    if (change || messageChange)
      tx.set(account.collection('inboxBadges').doc(index), {
        ...(change ? { count: FieldValue.increment(change) } : {}),
        ...(messageChange ? { privateChatUnreadCount: FieldValue.increment(messageChange) } : {})
      }, { merge: true });
    tx.set(signal, {
      revision, changes,
      historyFloor: Math.max(previous?.historyFloor ?? priorRevision, dropped?.revision ?? 0),
      ...(doc.id.startsWith('assistant:') ? { assistantRevision: FieldValue.increment(1) } : {}),
      ...(teamChanged ? {
        teamUnreadRevision: FieldValue.increment(1), teamSourceId: (teamAfter ?? teamBefore).ref.sourceId
      } : {})
    }, { merge: true });
    if (next) tx.set(doc, next);
    else if (before) {
      tx.delete(doc);
      if (before.ref.kind !== 'assistant')
        tx.set(doc.collection('metadata').doc('checkpoint'), {
          generation: before.ref.generation,
          sourceRevision: before.sourceRevision,
          sourceCursor: before.sourceCursor,
          readThrough: before.readThrough
        }, { merge: true });
      tx.set(account.collection('inboxTombstones').doc(doc.id), {
        generation: before.ref.generation,
        expiresAt: new Date(now + 30 * DAY)
      });
    }
    return { rowWrites: 1, signalReads: 1, signalWrites: 1, badgeWrites: Number(Boolean(change || messageChange)) };
  };
}
const inboxCheckpoint = doc => doc.collection('metadata').doc('checkpoint');
// Clients can project one personal version per queued operation before acknowledgement.
const offlinePersonalRevisionRange = 10_001;

export function admissionRow(ref, admission) {
  const row = emptyRow(ref);
  if (!admission || admission.generation !== ref.generation) return row;
  const { floor, baseline, sourceRevision } = admission;
  return {
    ...row,
    readThrough: baseline,
    sourceCursor: baseline,
    sourceRevision,
    unreadBaseline: baseline,
    readRevisionFloor: floor,
    manualUnreadRevision: floor,
    preferencesRevision: floor,
    stateRevision: floor
  };
}

export async function initialChatInboxRow(tx, doc, ref, chat) {
  if (chat?.kind !== 'channel') return emptyRow(ref);
  return admissionRow(ref, (await tx.get(inboxCheckpoint(doc))).data()?.channelAdmission);
}

export async function channelNotificationAdmission(tx, account, key, acl) {
  if (acl?.chat?.kind !== 'channel') return null;
  const checkpoint = await tx.get(inboxCheckpoint(account.collection('inbox').doc(key)));
  const admission = noticeData(tx, checkpoint)?.channelAdmission;
  return admission?.generation === acl.generation ? admission : null;
}

export async function noticeAdmissionMatches(tx, account, acl, event) {
  const admission = await channelNotificationAdmission(tx, account, event.key, acl);
  return admission
    ? (event.channelAdmissionRevision ?? 0) === admission.floor && event.through > admission.baseline
    : !event.channelAdmissionRevision;
}

// Freeze the personal version fence in the membership transaction. A quick
// remove/rejoin must not depend on a fold happening while the reader is absent.
export async function prepareChannelInboxChange(tx, channel, uid, chat, now, generation) {
  const account = channel.firestore.collection('users').doc(uid);
  const sourceId = channel.parent.parent.id, conversationId = channel.id;
  const ref = { kind: 'team', sourceId, conversationId, generation };
  const doc = account.collection('inbox').doc(makeKey(ref)), checkpoint = inboxCheckpoint(doc);
  const [snapshot, saved] = await tx.getAll(doc, checkpoint);
  const before = snapshot.data();
  const previousFloor = Math.max(saved.data()?.channelAdmission?.floor ?? 0, before?.manualUnreadRevision ?? 0,
    before?.preferencesRevision ?? 0, before?.stateRevision ?? 0);
  const floor = generation === undefined || before ? previousFloor + offlinePersonalRevisionRange : previousFloor;
  if (generation === undefined) {
    const write = await prepareInboxRow(tx, account, doc, before, null, now);
    return () => {
      write();
      tx.set(checkpoint, { channelAdmission: { floor } }, { mergeFields: ['channelAdmission'] });
    };
  }
  const admission = { generation, floor, baseline: chat.lastSeq, sourceRevision: chat.lastChangeSeq };
  const row = admissionRow(ref, admission);
  row.title = messagePreview(chat.title) || 'Chat';
  row.sourceLabel = messagePreview(chat.sourceLabel) || row.title;
  row.conversationKind = 'channel';
  row.preview = chat.lastMessage?.recalled ? '' : messagePreview(chat.lastMessage?.preview);
  if (chat.lastMessage?.recalled) row.previewRecalled = true;
  row.lastActivityAt = millis(chat.lastMessage?.at);
  const write = await prepareInboxRow(tx, account, doc, before, row, now);
  return () => {
    tx.set(checkpoint, { channelAdmission: admission }, { mergeFields: ['channelAdmission'] });
    tx.set(channel.collection('reads').doc(uid), { generation, lastReadSeq: admission.baseline });
    write();
  };
}

// This index is shared by every reader of the source. Only the cold/read/recall
// path needs queries; the ordinary create path uses the ordered page itself.
async function counts(tx, thread, uid, joinedAt, through, upper) {
  if (through >= upper) return { unreadCount: 0, mentionCount: 0 };
  const base = thread
    .collection('inboxCountEvents')
    .where('seq', '>', through)
    .where('seq', '<=', upper)
    .where('at', '>=', millis(joinedAt));
  const all = base
    .where('actor', '!=', 'user:' + uid)
    .orderBy('seq')
    .orderBy('actor')
    .orderBy('at');
  const mentions = base.where('mentions', 'array-contains', uid).orderBy('seq').orderBy('at');
  const [unread, mentioned] = await Promise.all([all, mentions].map(query => tx.get(query.limit(100).count())));
  return { unreadCount: unread.data().count, mentionCount: mentioned.data().count };
}
async function friendCard(tx, account, row, acl) {
  let peer = row.category === 'friend' ? row.peerUid : undefined;
  if (acl) {
    if (acl.scope?.kind !== 'pair' || row.ref.conversationId !== PAIR_CONVERSATION_ID) return null;
    // A command can arrive before the first inbox fold has set the pair's category and peer.
    peer = acl.chat.memberUids.find(uid => uid !== account.id);
  }
  if (!peer) return null;
  const snapshot = await tx.get(account.collection('friends').doc(peer));
  const data = snapshot.data();
  return data?.state === 'friends' && data.teamId === row.ref.sourceId && data.generation === row.ref.generation
    ? snapshot
    : null;
}
function writeFriendCount(tx, card, row) {
  if (!card || row.ref.conversationId !== PAIR_CONVERSATION_ID) return;
  const { unreadCount, unreadConversationId, manualUnread } = card.data();
  const manualChanged = (manualUnread === true) !== (row.manualUnread === true);
  if (unreadCount === row.unreadCount && unreadConversationId === PAIR_CONVERSATION_ID && !manualChanged) return;
  tx.update(card.ref, { unreadCount: row.unreadCount, unreadConversationId: PAIR_CONVERSATION_ID,
    ...(manualChanged ? { manualUnread: row.manualUnread === true } : {}) });
}
const sourcePageSize = 40;
const sourceWindowSize = 2 * sourcePageSize;
const notificationPrunePageSize = 100;
// Receipt pages and session summaries only need authorization and contribution fields.
const notificationAccessFields = ['notificationVersion', 'key', 'kind', 'generation', 'lastActivityAt',
  'retainUntil', 'seenAt', 'result', 'conversationConsentRevision', 'channelAdmissionRevision', 'through',
  'taskId', 'messageId', 'waitId', 'heldReply', 'offerId', 'offerVersion'];

async function readSourceEntries(tx, thread, after, through, limit) {
  const changes = await tx.get(
    thread.collection('changes').where('seq', '>', after).where('seq', '<=', through).orderBy('seq').limit(limit)
  );
  return changes.docs.map(d => ({ ...d.data(), id: d.id }));
}

function hasSourceGap(entries, after) {
  return entries.some((entry, index) => entry.seq !== after + index + 1);
}

async function hydrateSourceEntries(tx, thread, entries) {
  const ids = [...new Set(entries.map(e => e.messageId))];
  const messages = ids.length ? await tx.getAll(...ids.map(id => thread.collection('messages').doc(id))) : [];
  const byId = new Map(messages.map(d => [d.id, d.data()]));
  const replies = [
    ...new Set(
      [...byId.values()]
        .map(message => message?.replyTo)
        .filter(v => typeof v === 'string' && /^[A-Za-z0-9_-]{8,64}$/u.test(v) && !byId.has(v))
    )
  ];
  // Out-of-window parents only identify the recipient of a reply.
  if (replies.length)
    for (const d of await tx.getAll(...replies.map(id => thread.collection('messages').doc(id)), { fieldMask: ['author'] }))
      byId.set(d.id, d.data());
  const mentions = new Map();
  for (const [id, message] of byId)
    if (isHumanInboxMessage(message)) mentions.set(id, new Set(messageMentionRecipients(message)));
  return { byId, mentions, sourceReads: entries.length + messages.length + replies.length };
}

function emptySourcePage(revision) {
  return { entries: [], byId: new Map(), head: revision, after: revision };
}

async function sourcePage(tx, thread, after, head) {
  if (after > head) deny(503, 'SOURCE_WATERMARK_REGRESSED');
  if (after === head) return emptySourcePage(after);
  const entries = await readSourceEntries(tx, thread, after, head, sourcePageSize);
  if (!entries.length || hasSourceGap(entries, after)) deny(503, 'CHANGE_GAP');
  return { entries, ...await hydrateSourceEntries(tx, thread, entries), head, after };
}

function mergeSourceWindows(revisions, head) {
  const windows = [];
  for (const after of revisions) {
    const through = Math.min(after + sourcePageSize, head);
    const window = windows.at(-1);
    if (window && after <= window.through && through - window.after <= sourceWindowSize) {
      window.through = through;
      window.revisions.push(after);
    } else {
      windows.push({ after, through, revisions: [after] });
    }
  }
  return windows;
}

async function readSourceWindow(tx, thread, window, head) {
  const { after, through, revisions } = window;
  let reads = 0;
  if (revisions.length > 1) {
    const width = through - after;
    const entries = await readSourceEntries(tx, thread, after, through, width);
    if (entries.length === width && !hasSourceGap(entries, after)) {
      const { byId, mentions, sourceReads } = await hydrateSourceEntries(tx, thread, entries);
      const pages = revisions.map(revision => {
        const offset = revision - after;
        return { entries: entries.slice(offset, offset + sourcePageSize), byId, mentions, head, after: revision };
      });
      return { pages, sourceReads };
    }
    // The individual query can see later changes past the shared window when a sequence is missing.
    // Preserve its gap detection and partial tail behavior for sparse sources.
    reads = entries.length;
  }
  const pages = [];
  for (const revision of revisions) {
    const page = await sourcePage(tx, thread, revision, head);
    reads += page.sourceReads;
    pages.push(page);
  }
  return { pages, sourceReads: reads };
}

async function advanceSharedIndex(db, thread, stats) {
  let writes = 0, reads = 0, retries = -1;
  const checkpoint = thread.collection('inboxMetadata').doc('countIndex');
  const result = await db.runTransaction(async tx => {
    retries++;
    writes = 0;
    reads = 1;
    const [chat, saved] = await tx.getAll(thread, checkpoint);
    if (!chat.exists) return { head: 0, visualizationsAfter: 0 };
    const conversation = chat.data();
    const head = conversation.lastChangeSeq,
      after = saved.data()?.revision ?? 0;
    // Older count indexes omitted visualization messages. A lagging reader must start counting them
    // at the same boundary as the shared index, including after a partial read or a recall.
    const visualizationsAfter = saved.data()?.visualizationsAfter ?? after;
    if (after === head) return { head, visualizationsAfter };
    const page = await sourcePage(tx, thread, after, head);
    reads += page.sourceReads ?? 0;
    for (const e of page.entries) {
      if (e.operation === 'edit') continue;
      const m = page.byId.get(e.messageId);
      if (!m) deny(503, 'MESSAGE_GAP');
      const doc = thread.collection('inboxCountEvents').doc(e.messageId);
      if (m.recalled || e.operation === 'recall') {
        tx.delete(doc);
        writes++;
        continue;
      }
      const human = isHumanInboxMessage(m);
      if (!human && !isBotInboxResult(m) && !isChannelPublication(m, conversation)) continue;
      writes++;
      tx.set(doc, {
        seq: m.seq,
        at: millis(m.createdAt),
        actor: human ? 'user:' + m.author.uid : 'assistant',
        mentions: human ? [...page.mentions.get(e.messageId)] : []
      });
    }
    const revision = page.entries.at(-1).seq;
    tx.set(checkpoint, { revision, visualizationsAfter });
    return { head: revision, visualizationsAfter };
  });
  if (stats) {
    stats.transactionRetries += retries;
    stats.normalizedEventWrites += writes;
    stats.logicalCanonicalReads += reads;
  }
  return result;
}
export async function mirrorHttpRead(tx, db, uid, ref, through, now, joinedAt, chat) {
  const account = owner(db, uid),
    doc = account.collection('inbox').doc(makeKey(ref));
  const before = (await tx.get(doc)).data();
  const confirmed = before?.ref.generation === ref.generation ? before : null;
  const current = confirmed ?? await initialChatInboxRow(tx, doc, ref, chat);
  if ((confirmed || current.unreadBaseline !== undefined) && through <= current.readThrough) return;
  const row = applyRead(current, through, undefined);
  row.sourceCursor = Math.max(row.sourceCursor, through);
  Object.assign(
    row,
    await counts(
      tx,
      source(db, uid, ref).collection('conversations').doc(ref.conversationId),
      uid,
      joinedAt,
      row.readThrough,
      current.sourceCursor
    ),
    {
      lastActualReadAt: now,
      actualReadRevision: (current.actualReadRevision ?? 0) + 1
    }
  );
  const [card, write] = await Promise.all([
    friendCard(tx, account, row), prepareInboxRow(tx, account, doc, before, row, now)
  ]);
  writeFriendCount(tx, card, row);
  write();
}
export async function captureTiming(tx, account, now, metrics) {
  const present = await tx.get(
    account
      .collection('inboxPresence')
      .where('foreground', '==', true)
      .where('expiresAt', '>', new Date(now))
      .orderBy('expiresAt', 'desc')
      .limit(2)
  );
  if (metrics) metrics.notificationPresenceReads += present.size;
  return { primary: present.docs[0]?.id ?? null, multiple: present.size > 1 };
}
export function conversationNotice(account, row, event, admission) {
  const id = notificationId(account, row.key, row.ref.generation, row.conversationConsentRevision ?? 0,
    event.id, admission?.floor);
  if (event.kind === 'completion' && event.at >= (row.completionAt ?? 0)) {
    row.completionAt = event.at;
    row.completionId = id;
  }
  return {
    id,
    key: row.key,
    title: row.title || 'Conversation',
    sourceLabel: row.sourceLabel || '',
    generation: row.ref.generation,
    through: event.cursor,
    sourceRevision: row.sourceRevision,
    kind: event.kind,
    sourceEventId: event.id,
    conversationConsentRevision: row.conversationConsentRevision ?? 0,
    ...(admission ? { channelAdmissionRevision: admission.floor } : {}),
    ...(event.timing ? { timing: event.timing } : {}),
    ...(event.failureRevision !== undefined ? { failureRevision: event.failureRevision } : {}),
    ...(event.taskFailureVersion ? { taskFailureVersion: event.taskFailureVersion } : {}),
    lastActivityAt: event.at,
    ...(['input', 'approval'].includes(event.kind) ? { result: 'pending' } : {}),
    ...(['input', 'approval'].includes(event.kind) ? { pendingActionRevision: row.pendingActionRevision } : {}),
    retainUntil: new Date(event.at + 30 * DAY),
    deliverUntil: new Date(event.at + 3600000),
    ...(event.messageId
      ? { messageId: event.messageId, ...(event.createChangeId ? { createChangeId: event.createChangeId } : {}) }
      : {}),
    ...(event.taskId ? { taskId: event.taskId, waitId: event.waitId ?? null } : {}),
    ...(event.assistantActionId ? { assistantActionId: event.assistantActionId } : {})
  };
}
const assistantActionEventId = id => 'action:' + id;
function exactAssistantActions(p) {
  const actions = p.pendingActions;
  if (p.pendingActionCount === 0) {
    if (actions?.length) deny(400, 'INVALID_PENDING_ACTIONS');
    return [];
  }
  return actions?.length === p.pendingActionCount && new Set(actions.map(action => action.id)).size === actions.length
    ? actions
    : null;
}

// Keep every page and its authority checks on the same Firestore snapshot.
// The caller must project the order fields used by the document cursor.
async function* transactionPages(tx, query, size = 50) {
  const page = query.limit(size);
  let after;
  for (;;) {
    const { docs } = await tx.get(after ? page.startAfter(after) : page);
    if (docs.length) yield docs;
    if (docs.length < size) return;
    after = docs.at(-1);
  }
}

export class InboxStore {
  #candidates = new InboxCandidates();
  constructor(db, clock = Date.now, enqueue = null, observe = null, notificationsStartAt = 0) {
    this.observe = observe;
    this.enqueue = enqueue;
    this.db = db;
    this.clock = clock;
    this.notificationsStartAt = notificationsStartAt;
  }
  async execute(uid, raw) {
    const p = command.parse(raw),
      account = owner(this.db, uid),
      now = this.clock();
    if (p.action === 'notice')
      return this.db.runTransaction(
        async tx => {
          const d = await tx.get(notifications(account).doc(p.id));
          const reader = noticeReader(tx);
          const item = await this.noticeItem(reader, uid, d, true, p.deviceId);
          if (!item) deny(404, 'NOTICE_MISSING');
          if (p.includeRoute && !item.offerId) {
            const doc = await reader.get(account.collection('inbox').doc(item.key));
            const ref = { ...splitKey(item.key), generation: item.generation };
            const stored = doc.data();
            const row = stored?.ref.generation === ref.generation ? stored : emptyRow(ref);
            item.route = { key: item.key, ref, category: row.category,
              ...(row.peerUid ? { peerUid: row.peerUid } : {}),
              ...(row.remoteHostId ? { remoteHostId: row.remoteHostId } : {}) };
          }
          return { item };
        },
        { readOnly: true }
      );
    if (p.action === 'notificationCount')
      return this.db.runTransaction(tx => p.includeSessions
        ? this.notificationSessions(tx, uid, account)
        : notificationCount(tx, account).then(count => ({ count })), { readOnly: true });
    if (p.action === 'inboxItems')
      return this.db.runTransaction(async tx => {
        const docs = await tx.getAll(...[...new Set(p.keys)].map(key => account.collection('inbox').doc(key)));
        const reader = batchDocumentReads(tx);
        const items = await Promise.all(docs.map(doc => this.inboxItem(reader, uid, doc)));
        if (!p.known) return { items: items.filter(Boolean) };
        const versions = rowVersions(docs, items), unchanged = [];
        const changed = items.filter(item => {
          if (!item) return false;
          const version = versions[item.key];
          if (!version || version !== p.known[item.key]) return true;
          unchanged.push(item.key);
          delete versions[item.key];
          return false;
        });
        return { items: changed, unchanged, versions };
      }, { readOnly: true });
    if (p.action === 'notificationItems')
      return this.db.runTransaction(async tx => {
        const docs = await tx.getAll(...[...new Set(p.ids)].map(id => notifications(account).doc(id)));
        const reader = noticeReader(tx);
        const items = await Promise.all(docs.map(doc =>
          this.noticeItem(reader, uid, doc, p.deviceId !== undefined, p.deviceId)));
        return { items: items.filter(Boolean) };
      }, { readOnly: true });
    if (p.action === 'notificationReceiptPage') {
      return this.db.runTransaction(async tx => {
        // Keep the document-ID cursor stable as earlier pages are acknowledged.
        // Newer, expired or inaccessible notices can still leave a page empty.
        const query = notifications(account).where('key', '==', p.key).where('generation', '==', p.generation)
          .where('seenAt', '==', null).orderBy('__name__').select(...notificationAccessFields).limit(50);
        const { docs } = await tx.get(p.after ? query.startAfter(p.after) : query);
        const candidates = docs.map(doc => ({ id: doc.id, row: doc.data() })).filter(({ id, row }) =>
          row.lastActivityAt < p.through.lastActivityAt ||
          (row.lastActivityAt === p.through.lastActivityAt && id >= p.through.key));
        const reader = noticeReader(tx);
        const allowed = await Promise.all(candidates.map(({ row }) => this.notificationAccess(reader, uid, row)));
        return { ids: candidates.filter((_, i) => allowed[i]).map(doc => doc.id),
          next: docs.length === 50 ? docs.at(-1).id : null };
      }, { readOnly: true });
    }
    if (p.action === 'notificationSeen')
      return runNotificationTransaction(this.db, async tx => {
        const docs = await tx.getAll(...[...new Set(p.ids)].map(id => notifications(account).doc(id)));
        const reader = noticeReader(tx);
        const accessible = await Promise.all(docs.map(doc => this.notificationAccess(reader, uid, doc.data())));
        const seen = docs.flatMap((doc, i) => {
          if (!accessible[i]) return [];
          const seenAt = markNotificationSeen(tx, account, doc, now);
          return seenAt == null ? [] : [{ id: doc.id, seenAt }];
        });
        return { ok: true, seen };
      });
    if (p.action === 'notificationObserved') return this.observeMessages(uid, p, now);
    if (p.action === 'markAllReadSnapshot') return startReadBatch(this, uid, p);
    if (p.action === 'readBatchStatus') return readBatchStatus(this, uid, p.jobId);
    if (['list', 'notices', 'notificationCandidates'].includes(p.action)) return this.list(uid, p);
    if (p.action === 'teamUnread') return this.teamUnread(uid, account, p.teamIds);
    if (p.action === 'assistantSource') return this.bind(uid, p);
    if (p.action === 'assistantPublish' || p.action === 'assistantRemove') return this.publish(uid, p);
    if (p.action === 'markAllRead') {
      const results = new Array(p.entries.length);
      await forEachRead(p.entries, async (entry, index) => {
        try {
          await this.mutate(uid, { ...entry, action: 'markRead' });
          results[index] = { key: entry.key, ok: true };
        } catch (e) {
          if (![403, 409].includes(e.status)) throw e;
          results[index] = { key: entry.key, ok: false, code: e.code };
        }
      });
      return { results };
    }
    if (p.action === 'accountPreferences') {
      const doc = account.collection('inboxSettings').doc('personal');
      const preferences = snapshot => ({
        dmReceipts: snapshot.data()?.dmReceipts === true,
        dmReceiptsRevision: snapshot.data()?.dmReceiptsRevision ?? 0
      });
      if (p.dmReceipts === undefined) return preferences(await doc.get());
      return this.db.runTransaction(async tx => {
        const receipt = p.operationId && account.collection('inboxOperations').doc(digest('dmReceipts', p.operationId));
        const [settings, replay] = receipt ? await tx.getAll(doc, receipt) : [await tx.get(doc)];
        const current = preferences(settings);
        const saved = replay?.data();
        if (saved && millis(saved.expiresAt) > now) {
          if (saved.dmReceipts !== p.dmReceipts || saved.expected !== (p.expectedDMReceiptsRevision ?? null))
            deny(409, 'OPERATION_CONFLICT');
          return { dmReceipts: saved.dmReceipts, dmReceiptsRevision: saved.dmReceiptsRevision };
        }
        // Older clients can turn sharing off. Opting in requires the decision
        // the user actually saw, even if another device currently chose the same value.
        const changes = current.dmReceipts !== p.dmReceipts;
        if (p.expectedDMReceiptsRevision === undefined && p.dmReceipts && changes)
          deny(409, 'DM_RECEIPTS_REVISION_REQUIRED');
        if (p.expectedDMReceiptsRevision !== undefined && p.expectedDMReceiptsRevision !== current.dmReceiptsRevision)
          deny(409, 'DM_RECEIPTS_REVISION_CONFLICT');
        const next = { dmReceipts: p.dmReceipts, dmReceiptsRevision: current.dmReceiptsRevision + Number(changes) };
        if (changes) tx.set(doc, next, { merge: true });
        if (receipt) tx.set(receipt, { ...next, expected: p.expectedDMReceiptsRevision ?? null, expiresAt: new Date(now + 7 * DAY) });
        return next;
      });
    }
    if (p.action === 'presence') {
      return this.db.runTransaction(async tx => {
        if (p.key) {
          if (!p.generation) deny(400, 'GENERATION_REQUIRED');
          match(await access(tx, this.db, uid, splitKey(p.key)), p.generation);
        }
        tx.set(account.collection('inboxPresence').doc(p.deviceId), {
          key: p.key,
          generation: p.generation ?? 0,
          foreground: p.foreground,
          expiresAt: new Date(now + 45000)
        });
        return { ok: true };
      });
    }
    return this.mutate(uid, p);
  }
  async observeMessages(uid, p, now) {
    const ref = splitKey(p.key), account = owner(this.db, uid);
    if (ref.kind === 'assistant') deny(400, 'INVALID_INPUT');
    return runNotificationTransaction(this.db, async tx => {
      const reader = batchDocumentReads(tx);
      const acl = await access(reader, this.db, uid, ref);
      match(acl, p.generation);
      const [admission, docs] = await Promise.all([
        channelNotificationAdmission(reader, account, p.key, acl),
        reader.getAll(...[...new Set(p.messageIds)].map(id => acl.thread.collection('messages').doc(id)))
      ]);
      const membershipStart = millis(inboxMembershipStart(ref.kind, acl.member));
      const events = await Promise.all(docs.map(async doc => {
        const message = doc.data(), at = millis(message?.createdAt);
        if (!message || message.recalled || at < membershipStart || message.seq <= (admission?.baseline ?? 0))
          return null;
        let event;
        if (isChannelPublication(message, acl.chat) || (isHumanInboxMessage(message) && message.author.uid !== uid)) {
          event = { eventId: doc.id, at };
        }
        else if (message.author?.kind === 'shared_bot' && message.taskId)
          event = await this.observedBotEvent(reader, acl, doc, uid, admission);
        if (!event) return null;
        return {
          id: notificationId(account, p.key, p.generation, 0, event.eventId, admission?.floor),
          at: event.at,
          admissible: event.at >= Math.max(this.notificationsStartAt, now - 30 * DAY) && event.at <= now + 60_000
        };
      }));
      const write = await prepareObservedMessages(tx, account, events.filter(Boolean), now);
      return { ok: true, seen: write() };
    });
  }
  async observedBotEvent(tx, acl, doc, uid, admission) {
    const message = doc.data();
    const task = (await tx.get(acl.root.collection('tasks').doc(message.taskId))).data();
    if (!task || task.conversationId !== acl.thread.id || task.sharedBotId !== message.author.sharedBotId ||
        (admission && task.messageSeq <= admission.baseline) || !(await taskAllowed(tx, this.db, acl, task, uid)))
      return null;
    if (message.waitId) {
      const wait = (await tx.get(acl.root.collection('waits').doc(message.waitId))).data();
      if (wait?.messageId !== doc.id || wait.taskId !== message.taskId || wait.conversationId !== acl.thread.id ||
          wait.recipient?.uid !== uid || wait.recipient.generation !== acl.generation || wait.kind === 'delegation')
        return null;
      return { eventId: taskNotificationEvent(message.taskId, message.waitId), at: millis(wait.createdAt) };
    }
    if (task.replyId !== doc.id) return null;
    const failure = taskFailureVersion(task);
    if (!failure && task.state !== 'completed') return null;
    return {
      eventId: taskNotificationEvent(message.taskId, failure ?? 'completion'),
      at: millis(failure ? task.finishedAt ?? task.createdAt : task.deliveredAt ?? task.finishedAt ?? task.createdAt)
    };
  }
  async notificationSessions(tx, uid, account) {
    // The OR query returns an unseen pending notice once. Keep only the fields
    // used for authorization, retention and summary contributions.
    const fields = notificationAccessFields;
    const candidates = notifications(account).where('notificationVersion', '==', notificationVersion)
      .where(Filter.or(Filter.where('seenAt', '==', null), Filter.where('result', '==', 'pending')))
      .orderBy('__name__').select(...fields);
    const failures = account.collection('inbox').where('attentionKind', '==', 'failure')
      .where('ref.kind', '==', 'assistant').orderBy('__name__').select('key', 'ref');
    const reader = noticeReader(tx);
    const sessions = new Map();
    const sessionFor = key => {
      if (!sessions.has(key)) sessions.set(key, { unread: false, pending: new Set() });
      return sessions.get(key);
    };
    const contributes = notice => {
      const session = sessions.get(notice.key);
      return (notice.seenAt === null && !session?.unread) ||
        (notice.result === 'pending' && !session?.pending.has(notice.kind));
    };
    const collect = async notices => {
      const allowed = await Promise.all(notices.map(notice => this.notificationAccess(reader, uid, notice)));
      notices.forEach((notice, i) => {
        if (!allowed[i]) return;
        const session = sessionFor(notice.key);
        if (notice.seenAt === null) session.unread = true;
        if (notice.result === 'pending') session.pending.add(notice.kind);
      });
    };
    for await (const notices of this.#candidates.pages(tx, account, {
      scope: 'notices', signals: 'notificationBadges', fields, pageSize: 50,
      accepts: row => isNotification(row) && (row.seenAt === null || row.result === 'pending'),
      read: () => transactionPages(tx, candidates)
    })) {
      // Probe one target per session first. If revoked, expired or missing, check
      // the remaining alternatives in one batch. Only granted targets contribute.
      const first = new Map(), rest = [];
      for (const notice of notices) {
        if (notice.lastActivityAt === undefined || !contributes(notice)) continue;
        if (first.has(notice.key)) rest.push(notice);
        else first.set(notice.key, notice);
      }
      await collect([...first.values()]);
      await collect(rest.filter(contributes));
    }
    for await (const page of this.#candidates.pages(tx, account, {
      scope: 'failures', signals: 'inboxSignals', fields: ['key', 'ref', 'attentionKind'], pageSize: 50,
      accepts: row => row.ref?.kind === 'assistant' && row.attentionKind === 'failure',
      read: () => transactionPages(tx, failures)
    })) {
      const rows = page.filter(row => !sessions.get(row.key)?.pending.has('failure'));
      const allowed = await Promise.all(rows.map(row => access(reader, this.db, uid, row.ref)));
      rows.forEach((row, i) => {
        if (allowed[i]?.generation === row.ref.generation) sessionFor(row.key).pending.add('failure');
      });
    }
    let count = 0;
    const sessionSummaries = Object.fromEntries(Array.from(sessions, ([key, session]) => {
      if (session.unread) count++;
      return [key, { unread: session.unread, pending: [...session.pending] }];
    }));
    return { count, sessionSummaries };
  }

  async notificationAccess(tx, uid, v, pruning = false) {
    if (!isNotification(v) || millis(v.retainUntil) <= this.clock()) return null;
    if (v.kind === 'invite') {
      if (v.result !== 'pending') return {};
      return await pendingInvitationOffer(tx, this.db, uid, v, this.clock()) ? {} : null;
    }
    const ref = splitKey(v.key),
      acl = await noticeSource(tx, this.db, uid, ref);
    if (
      acl?.generation !== v.generation ||
      (ref.kind === 'assistant' && (acl.conversationConsentRevision ?? 0) !== (v.conversationConsentRevision ?? 0)) ||
      !(await noticeAdmissionMatches(tx, owner(this.db, uid), acl, v))
    )
      return null;
    if (v.taskId || v.messageId) {
      const targets = await authorizedTargets(tx, this.db, uid, acl,
        pruning && v.taskId && v.result === 'pending' ? { ...v, result: undefined } : v, this.clock());
      if (v.taskId ? !targets.taskId : !targets.messageId) return null;
      return targets;
    }
    return {};
  }
  async noticeItem(tx, uid, d, delivery = false, deviceId) {
    const v = d.data();
    const targets = await this.notificationAccess(tx, uid, v);
    if (!targets) return null;
    return {
      id: d.id,
      key: v.key,
      generation: v.generation,
      through: v.through,
      kind: v.kind,
      title: v.title,
      sourceLabel: v.sourceLabel,
      seenAt: v.seenAt,
      ...(v.result ? { result: v.result } : {}),
      ...(v.offerId ? { offerId: v.offerId } : {}),
      ...(v.failureRevision !== undefined ? { failureRevision: v.failureRevision } : {}),
      ...(v.pendingActionRevision !== undefined ? { pendingActionRevision: v.pendingActionRevision } : {}),
      ...targets,
      lastActivityAt: v.lastActivityAt,
      ...(delivery ? {
        deliverAfter: deliveryTime(v, deviceId), deliverable: await inspectNotice(tx, this.db, uid, v, this.clock())
      } : {})
    };
  }
  async teamUnread(uid, account, teamIds) {
    if (teamIds?.length === 0) return { byTeam: {} };
    return this.db.runTransaction(async tx => {
      let query = account.collection('inbox').where('category', '==', 'team')
        .where('isUnread', '==', true).where('archived', '==', false);
      if (teamIds) query = query.where('ref.sourceId', 'in', [...new Set(teamIds)]).orderBy('__name__');
      else query = query.orderBy('pinRank').orderBy('lastActivityAt', 'desc').orderBy('__name__');
      query = query.select('ref', 'unreadCount', 'manualUnread', ...(teamIds ? [] : ['pinRank', 'lastActivityAt']));
      const byTeam = new Map(), memberships = new Map();
      const teams = teamIds ? new Set(teamIds) : undefined;
      for await (const docs of this.#candidates.pages(tx, account, {
        scope: ['teams', teams ? [...teams].sort() : null], signals: 'inboxSignals', pageSize: 200,
        fields: ['ref', 'unreadCount', 'manualUnread', 'category', 'isUnread', 'archived', 'pinRank', 'lastActivityAt'],
        accepts: row => row.category === 'team' && row.isUnread === true && row.archived === false &&
          (teams ? teams.has(row.ref?.sourceId) : row.pinRank !== undefined && row.lastActivityAt !== undefined),
        read: () => transactionPages(tx, query, 200)
      })) {
        // Only team and member snapshots are shared across pages. Conversation
        // membership is checked live, without retaining whole threads or messages.
        const reader = batchDocumentReads({
          getAll: (...refs) => tx.getAll(...refs, { fieldMask: ['state', 'generation', 'memberUids'] })
        });
        await Promise.all(docs.map(async ({ ref, unreadCount, manualUnread }) => {
          if (ref.kind !== 'team') return;
          const root = source(this.db, uid, ref), thread = root.collection('conversations').doc(ref.conversationId);
          if (!memberships.has(ref.sourceId))
            memberships.set(ref.sourceId, reader.getAll(root, root.collection('members').doc(uid)));
          const [[team, member], chat] = await Promise.all([memberships.get(ref.sourceId), reader.get(thread)]);
          if (chatAccess(root, thread, uid, ref.kind, team, member, chat)?.generation !== ref.generation) return;
          const total = byTeam.get(ref.sourceId) ?? { count: 0, manualCount: 0, badge: 0 };
          total.count += unreadCount ?? 0;
          total.manualCount += Number(manualUnread === true);
          total.badge += Math.max(unreadCount ?? 0, Number(manualUnread === true));
          byTeam.set(ref.sourceId, total);
        }));
      }
      return { byTeam: Object.fromEntries(byTeam) };
    }, { readOnly: true });
  }

  async inboxItem(reader, uid, doc, privateOnly = false) {
    const row = doc.data();
    if (!row || privateOnly && !isPrivateChatRow(row)) return null;
    const acl = await access(reader, this.db, uid, row.ref);
    return acl?.generation === row.ref.generation && (!privateOnly || isFriendConversation(acl)) ? publicRow(row) : null;
  }

  async list(uid, p) {
    const candidates = p.action === 'notificationCandidates', notices = p.action === 'notices' || candidates,
      account = owner(this.db, uid);
    return this.db.runTransaction(
      async tx => {
        let q = notices
          ? notifications(account).where('notificationVersion', '==', notificationVersion)
          : account.collection('inbox');
        if (candidates) q = q.where('seenAt', '==', null).where('lastActivityAt', '>=', this.clock() - 3600_000);
        const prefix = searchTitle(p.searchPrefix ?? '');
        if (!notices) {
          if (p.category) q = q.where('category', '==', inboxCategory(p.category));
          if (p.filter === 'unread') q = q.where('isUnread', '==', true);
          if (p.filter === 'attention') q = q.where('needsAttention', '==', true);
          if (p.archived === true || !['unread', 'attention'].includes(p.filter))
            q = q.where('archived', '==', p.archived ?? false);
          if (prefix) {
            q = q.where('titleSort', '>=', prefix).orderBy('titleSort', 'asc');
            const end = prefixEnd(prefix);
            if (end) q = q.where('titleSort', '<', end);
          } else q = q.orderBy('pinRank', 'asc');
        }
        if (!prefix) q = q.orderBy('lastActivityAt', 'desc');
        q = q.orderBy('__name__', 'asc');
        if (p.after) {
          if (prefix) {
            const anchor =
              p.after.titleSort ?? (await tx.get(account.collection('inbox').doc(p.after.key))).data()?.titleSort;
            if (typeof anchor !== 'string') deny(409, 'SEARCH_CURSOR_EXPIRED');
            q = q.startAfter(anchor, p.after.key);
          } else if (notices) q = q.startAfter(p.after.lastActivityAt, p.after.key);
          else {
            const pin =
              p.after.pinOrder === undefined
                ? (await tx.get(account.collection('inbox').doc(p.after.key))).data()?.pinOrder
                : p.after.pinOrder;
            q = q.startAfter(pin ?? Number.MAX_SAFE_INTEGER, p.after.lastActivityAt, p.after.key);
          }
        }
        const [page, signalDocs] = await Promise.all([
          tx.get(q.limit(51)),
          p.action === 'list' && p.includeSignals
            ? tx.get(account.collection('inboxSignals').limit(16).select('revision'))
            : undefined
        ]);
        const docs = page.docs, slice = docs.slice(0, 50), reader = notices ? noticeReader(tx) : batchDocumentReads(tx);
        const items = await Promise.all(slice.map(doc => notices
          ? this.noticeItem(reader, uid, doc, candidates, p.deviceId)
          : this.inboxItem(reader, uid, doc, p.category === 'messages')));
        return {
          items: items.filter(item => item && (!candidates || item.deliverable)),
          ...(p.includeVersions && !notices ? { versions: rowVersions(slice, items) } : {}),
          ...(signalDocs ? { signals: Object.fromEntries(signalDocs.docs.map(doc => [doc.id, doc.data().revision])) } : {}),
          next:
            docs.length > 50
              ? {
                  lastActivityAt: slice.at(-1).data().lastActivityAt,
                  key: slice.at(-1).id,
                  ...(prefix
                    ? { titleSort: slice.at(-1).data().titleSort }
                    : notices
                      ? {}
                      : { pinOrder: slice.at(-1).data().pinOrder })
                }
              : null
        };
      },
      { readOnly: true }
    );
  }
  async mutate(uid, p) {
    const ref = splitKey(p.key),
      account = owner(this.db, uid),
      doc = account.collection('inbox').doc(p.key),
      now = this.clock();
    const readReceipt = p.action === 'peerReceipt';
    return this.db.runTransaction(async tx => {
      const acl = await access(tx, this.db, uid, ref);
      match(acl, p.generation);
      const before = readReceipt && ref.kind !== 'assistant' ? undefined : (await tx.get(doc)).data();
      const current = before?.ref.generation === acl.generation ? before : null;
      if (!current && (p.action === 'get' || ref.kind === 'assistant')) deny(404, 'INBOX_ITEM_MISSING');
      if (readReceipt) return this.receipt(tx, uid, acl);
      let row = current ? { ...current } : await initialChatInboxRow(tx, doc, { ...ref, generation: acl.generation }, acl.chat);
      if (p.action === 'get') return { item: publicRow(row) };
      let card, readUpdate, preferenceReceipt;
      if (p.action === 'preferences') {
        if (p.operationId) {
          preferenceReceipt = account.collection('inboxOperations').doc(digest('preferences', p.key, acl.generation, p.operationId));
          // Keep the latest receipt on the row so an offline client can resume even after TTL cleanup.
          // Earlier operations are independently replayable for the same retention period as receipt-sharing decisions.
          const latest = row.lastPreferenceOperation;
          const saved = latest?.id === p.operationId ? latest : (await tx.get(preferenceReceipt)).data();
          if (saved && (saved === latest || millis(saved.expiresAt) > now)) {
            if (saved.expected !== p.expectedPreferencesRevision || !isDeepStrictEqual(saved.patch, p.patch)) deny(409, 'OPERATION_CONFLICT');
            if (saved.floor !== (row.readRevisionFloor ?? 0)) deny(409, 'PREFERENCE_REVISION_CONFLICT');
            return { item: publicRow(row) };
          }
        }
        if (p.expectedPreferencesRevision !== (row.preferencesRevision ?? 0))
          deny(409, 'PREFERENCE_REVISION_CONFLICT');
        row = {
          ...row,
          ...p.patch,
          ...(p.patch.notificationMode === 'none' && row.notificationMode !== 'none'
            ? { notificationModeBeforeMute: row.notificationMode ?? 'mentions' }
            : {}),
          preferencesRevision: (row.preferencesRevision ?? 0) + 1,
          stateRevision: row.stateRevision + 1
        };
        if (preferenceReceipt) row.lastPreferenceOperation = {
          id: p.operationId, expected: p.expectedPreferencesRevision, patch: p.patch, floor: row.readRevisionFloor ?? 0
        };
        else delete row.lastPreferenceOperation;
      } else if (p.action === 'markUnread') {
        if (p.expectedManualUnreadRevision < row.manualUnreadRevision) return { item: publicRow(row) };
        if (p.expectedManualUnreadRevision !== row.manualUnreadRevision) deny(409, 'MANUAL_REVISION_CONFLICT');
        row = {
          ...row,
          manualUnread: true,
          manualUnreadRevision: row.manualUnreadRevision + 1,
          stateRevision: row.stateRevision + 1
        };
        card = await friendCard(tx, account, row, acl);
      } else if (p.action === 'markRead') {
        if (p.manualUnreadRevision < (row.readRevisionFloor ?? 0)) return { item: publicRow(row) };
        if (p.through > (acl.chat?.lastSeq ?? row.sourceCursor)) deny(409, 'INVALID_READ_CURSOR');
        let through = p.through,
          readRef,
          previousRead;
        if (acl.thread) {
          readRef = acl.thread.collection('reads').doc(uid);
          previousRead = (await tx.get(readRef)).data();
          if (previousRead?.generation === acl.generation) through = Math.max(through, previousRead.lastReadSeq);
        }
        // An offline request proves observation only up to the cursor it carried.
        // A larger canonical cursor from another device cannot extend that proof.
        const advancing = p.through > row.readThrough;
        const acknowledgesPending =
          p.observedPendingActionRevision > 0 &&
          p.observedPendingActionRevision === row.pendingActionRevision &&
          row.pendingActionCount > 0 &&
          p.through >= Math.max(row.sourceCursor, row.readThrough);
        if (acknowledgesPending) {
          row.pendingReadRevision = p.observedPendingActionRevision;
          row.pendingReadThrough = p.through;
        }
        if (
          p.observedFailureRevision > 0 &&
          p.observedFailureRevision === row.failureRevision &&
          row.state === 'failed' &&
          p.through >= Math.max(row.sourceCursor, row.readThrough)
        )
          row.failureReadRevision = p.observedFailureRevision;
        const refreshCount = through > row.readThrough;
        row = applyRead(row, through, p.preserveManualUnread ? null : p.manualUnreadRevision);
        row.sourceCursor = Math.max(through, row.sourceCursor);
        if (refreshCount)
          Object.assign(
            row,
            acl.thread
              ? await counts(tx, acl.thread, uid, inboxMembershipStart(ref.kind, acl.member), row.readThrough, row.sourceCursor)
              : { unreadCount: capped(row.sourceCursor - Math.max(row.baseline, row.readThrough)) }
          );
        if (advancing) {
          row.lastActualReadAt = now;
          row.actualReadRevision = (row.actualReadRevision ?? 0) + 1;
        }
        card = await friendCard(tx, account, row, acl);
        if (readRef && (previousRead?.generation !== acl.generation || previousRead.lastReadSeq !== row.readThrough))
          readUpdate = readRef;
      }
      const write = await prepareInboxRow(tx, account, doc, before, row, now);
      if (preferenceReceipt) tx.set(preferenceReceipt, { ...row.lastPreferenceOperation, expiresAt: new Date(now + 7 * DAY) });
      if (readUpdate) tx.set(readUpdate, { lastReadSeq: row.readThrough, generation: acl.generation });
      writeFriendCount(tx, card, row);
      write();
      return { item: publicRow(row) };
    }, p.action === 'get' || readReceipt ? { readOnly: true } : undefined);
  }
  async receipt(tx, uid, acl) {
    if (!isFriendConversation(acl)) return { readThrough: null };
    const peer = acl.chat.memberUids.find(u => u !== uid);
    if (!peer) return { readThrough: null };
    const [a, b, m, r] = await tx.getAll(
      ...[uid, peer].map(u => owner(this.db, u).collection('inboxSettings').doc('personal')),
      acl.root.collection('members').doc(peer),
      acl.thread.collection('reads').doc(peer)
    );
    const allowed =
      a.data()?.dmReceipts === true &&
      b.data()?.dmReceipts === true &&
      m.exists &&
      r.data()?.generation === m.data().generation;
    return { readThrough: allowed ? r.data().lastReadSeq : null };
  }
  async bind(uid, p) {
    const account = owner(this.db, uid),
      doc = account.collection('inboxSources').doc(p.sourceId),
      hash = digest(uid, p.sourceId, p.sourceSecret);
    const { binding: result, pruneGeneration } = await this.db.runTransaction(async tx => {
      const prev = (await tx.get(doc)).data();
      if (prev && prev.secretDigest !== hash) deny(403, 'SOURCE_ACCESS_REQUIRED');
      if (prev?.consentRevision) {
        if (p.consentRevision === undefined && prev.enabled !== p.enabled) deny(409, 'CONSENT_REVISION_REQUIRED');
        if (
          p.consentRevision < prev.consentRevision ||
          (p.consentRevision === undefined && prev.enabled === p.enabled)
        ) {
          return {
            binding: { enabled: prev.enabled, generation: prev.generation, consentRevision: prev.consentRevision },
            pruneGeneration: prev.notificationPruneGeneration
          };
        }
        if (p.consentRevision === prev.consentRevision && prev.enabled !== p.enabled)
          deny(409, 'CONSENT_REVISION_CONFLICT');
      }
      if (!prev && !p.enabled && !p.consentRevision) deny(404, 'SOURCE_NOT_FOUND');
      const generation = (prev?.generation ?? 0) + Number(prev?.enabled !== p.enabled);
      const binding = {
        enabled: p.enabled,
        generation,
        ...(p.consentRevision ? { consentRevision: p.consentRevision } : {})
      };
      const pruneGeneration = prev && prev.enabled !== p.enabled ? generation : prev?.notificationPruneGeneration;
      tx.set(doc, { secretDigest: hash, ...binding,
        ...(pruneGeneration ? { notificationPruneGeneration: pruneGeneration } : {}) });
      return { binding, pruneGeneration };
    });
    if (!result.enabled) await this.reconcileOwner(uid, 'assistant', p.sourceId);
    else if (pruneGeneration) await this.pruneNotificationScope(uid, 'assistant', p.sourceId);
    if (pruneGeneration) await this.db.runTransaction(async tx => {
      if ((await tx.get(doc)).data()?.notificationPruneGeneration === pruneGeneration)
        tx.update(doc, { notificationPruneGeneration: FieldValue.delete() });
    });
    return result;
  }
  async publish(uid, p) {
    const account = owner(this.db, uid),
      ref = { kind: 'assistant', sourceId: p.sourceId, conversationId: p.conversationId, generation: p.generation };
    const doc = account.collection('inbox').doc(makeKey(ref)),
      now = this.clock();
    let pruneConsent;
    const result = await runNotificationTransaction(this.db, async tx => {
      const root = source(this.db, uid, ref),
        watermark = root.collection('checkpoints').doc(p.conversationId);
      const [binding, snapshot, checkpoint] = await tx.getAll(root, doc, watermark);
      const b = binding.data(),
        before = snapshot.data();
      if (!b?.enabled || b.secretDigest !== digest(uid, p.sourceId, p.sourceSecret))
        deny(403, 'SOURCE_ACCESS_REQUIRED');
      if (p.generation !== b.generation) deny(409, 'STALE_MEMBERSHIP');
      const current = before?.ref.generation === p.generation ? before : null;
      const saved = checkpoint.data();
      const oldConsent = saved?.conversationConsentRevision ?? 0;
      const newConsent = p.conversationConsentRevision ?? 0;
      pruneConsent = saved?.notificationPruneConsentRevision;
      if (oldConsent && newConsent < oldConsent) deny(409, 'STALE_CONVERSATION_CONSENT');
      const restoring = saved?.removed && saved.generation === p.generation;
      // Older experimental tombstones have only a read cursor. Give those a
      // fresh server-time version range instead of reusing zero-based revisions.
      const restarted = !current && (before || (saved && saved.generation !== p.generation));
      const restoredPersonal = restarted && before
        ? personalAfterPrivacyChange(before)
        : restoring || restarted
          ? (saved?.personal ?? personalAfterPrivacyChange(null, millis(checkpoint.updateTime)))
          : null;
      if (p.action === 'assistantRemove') {
        if (p.sourceRevision < (saved?.sourceRevision ?? 0) && newConsent <= oldConsent)
          deny(409, 'STALE_SOURCE_REVISION');
        if (saved?.removed && saved.generation === p.generation && oldConsent === newConsent &&
            p.sourceRevision === saved.sourceRevision)
          return { removed: true, sourceRevision: saved.sourceRevision };
        pruneConsent = newConsent;
        const write = await prepareInboxRow(tx, account, doc, before, null, now);
        tx.set(watermark, {
          generation: p.generation,
          sourceRevision: Math.max(p.sourceRevision, saved?.sourceRevision ?? 0),
          sourceCursor: saved?.sourceCursor ?? 0,
          removed: true,
          personal: restoredPersonal ?? personalAfterPrivacyChange(current),
          conversationConsentRevision: newConsent,
          notificationPruneConsentRevision: pruneConsent,
          readThrough: Math.max(before?.readThrough ?? 0, saved?.readThrough ?? 0)
        });
        write();
        return { removed: true, sourceRevision: Math.max(p.sourceRevision, saved?.sourceRevision ?? 0) };
      }
      if (saved?.removed && (oldConsent || saved.generation === p.generation) && newConsent <= oldConsent)
        deny(410, 'SOURCE_REMOVED');
      const advancedConsent = current && newConsent > oldConsent;
      const exactActions = exactAssistantActions(p);
      const canRepairExactActions = current && exactActions &&
        current.sourceRevision === p.sourceRevision && current.sourceCursor === p.sourceCursor &&
        current.assistantPendingActionsSourceRevision !== p.sourceRevision &&
        current.pendingActionCount === capped(p.pendingActionCount) && current.state === p.state &&
        (p.pendingActionRevision === undefined || current.pendingActionRevision === p.pendingActionRevision);
      // An enable can arrive before the intervening offline disable. Commit its
      // newer consent and fences even when the semantic snapshot is unchanged.
      if (advancedConsent && (p.sourceRevision <= current.sourceRevision || p.sourceCursor < current.sourceCursor)) {
        pruneConsent = newConsent;
        const row = { ...current, ...personalAfterPrivacyChange(current), conversationConsentRevision: newConsent,
          assistantActionAdmissionFloor: current.sourceRevision };
        const writeActions = canRepairExactActions
          ? await this.prepareAssistantActions(tx, account, p, current, row, exactActions, now, false)
          : null;
        const write = await prepareInboxRow(tx, account, doc, before, row, now);
        tx.set(watermark, { conversationConsentRevision: newConsent,
          notificationPruneConsentRevision: pruneConsent }, { merge: true });
        writeActions?.();
        write();
        return { sourceRevision: current.sourceRevision, sourceCursor: current.sourceCursor };
      }
      if (saved && (p.sourceRevision < saved.sourceRevision || p.sourceCursor < saved.sourceCursor)) {
        if (!current) deny(409, 'STALE_SOURCE_REVISION');
        return { sourceRevision: saved.sourceRevision, sourceCursor: saved.sourceCursor };
      }
      if (current && p.sourceRevision <= current.sourceRevision) {
        if (canRepairExactActions) {
          const row = { ...current };
          const writeActions = await this.prepareAssistantActions(tx, account, p, current, row, exactActions, now,
            row.sourceRevision > (row.assistantActionAdmissionFloor ?? -1));
          const write = await prepareInboxRow(tx, account, doc, before, row, now);
          writeActions();
          write();
        }
        return { sourceRevision: current.sourceRevision, sourceCursor: current.sourceCursor };
      }
      if (
        p.baseline > p.sourceCursor ||
        p.sourceCursor < (current?.sourceCursor ?? 0) ||
        (current && current.baseline !== p.baseline) ||
        p.lastActivityAt > now + 60000 ||
        (p.failureAt ?? 0) > now + 60000 ||
        (p.failureRevision !== undefined && p.failureRevision < (current?.failureRevision ?? 0)) ||
        (p.pendingActionAt ?? 0) > now + 60000 ||
        (p.pendingActionRevision !== undefined && p.pendingActionRevision < (current?.pendingActionRevision ?? 0))
      )
        deny(409, 'INVALID_SOURCE_CURSOR');
      const row = {
        ...(current ?? emptyRow(ref)),
        ...(advancedConsent ? personalAfterPrivacyChange(current) : restoredPersonal),
        title: p.title ?? 'Assistant',
        preview: { reply: 'Reply', taskResult: 'Task completed', failure: 'Task failed' }[p.previewKind] ?? '',
        baseline: p.baseline,
        readThrough: Math.min(p.sourceCursor, Math.max(p.baseline, before?.readThrough ?? 0, saved?.readThrough ?? 0)),
        sourceRevision: p.sourceRevision,
        sourceCursor: p.sourceCursor,
        lastActivityAt: Math.max(current?.lastActivityAt ?? 0, p.lastActivityAt),
        state: p.state,
        pendingActionCount: capped(p.pendingActionCount),
        offline: p.state === 'offline',
        conversationConsentRevision: newConsent
      };
      if (saved?.removed || restarted)
        row.assistantActionAdmissionFloor = saved?.sourceRevision ?? before?.sourceRevision ?? 0;
      delete row.attentionKind;
      delete row.remoteHostId;
      delete row.sourceLabel;
      if (p.remoteHostId) row.remoteHostId = p.remoteHostId;
      if (p.sourceLabel) row.sourceLabel = p.sourceLabel;
      if (p.state === 'failed') row.attentionKind = 'failure';
      row.unreadCount = capped(row.sourceCursor - row.readThrough);
      const pending = row.pendingActionCount > 0 && ['waiting_for_input', 'waiting_for_approval'].includes(p.state);
      const previousPending = (current?.pendingActionCount ?? 0) > 0;
      const priorIds = new Set(current?.assistantPendingActions?.map(action => action.id));
      const exactIdsChanged = p.pendingActionRevision === undefined && exactActions &&
        (priorIds.size !== exactActions.length || exactActions.some(action => !priorIds.has(action.id)));
      const actionChanged =
        pending !== previousPending || exactIdsChanged ||
        ((pending || previousPending) &&
          (current?.state !== p.state || (current?.pendingActionCount ?? 0) !== row.pendingActionCount));
      const actionRevision = p.pendingActionRevision ?? (current?.pendingActionRevision ?? 0) + Number(actionChanged);
      const newAction = actionRevision !== (current?.pendingActionRevision ?? 0) || actionChanged;
      row.pendingActionRevision = actionRevision;
      row.pendingActionAt = p.pendingActionAt || (newAction ? now : (current?.pendingActionAt ?? 0));
      const changedFailure = (current?.state === 'failed') !== (p.state === 'failed');
      const failureRevision = p.failureRevision ?? (current?.failureRevision ?? 0) + Number(changedFailure);
      row.failureRevision = failureRevision;
      row.failureAt = p.failureAt || (changedFailure ? now : (current?.failureAt ?? 0));
      const admitNew = p.sourceRevision > (row.assistantActionAdmissionFloor ?? -1);
      const writeActions = await this.prepareAssistantActions(tx, account, p, current, row, exactActions, now, admitNew);
      let kind;
      if (p.state === 'failed' && (changedFailure || failureRevision !== current?.failureRevision))
        kind = 'failure';
      else if (!(pending && newAction) &&
          row.sourceCursor > Math.max(p.baseline, before?.sourceCursor ?? 0, saved?.sourceCursor ?? 0))
        kind = p.previewKind === 'failure' ? 'failure' : 'completion';
      let writeNotice;
      if (kind && admitNew) {
        const statusFailure = kind === 'failure' && row.state === 'failed';
        const privateVersions = p.privateNoticeVersions;
        const privateNotice = privateVersions && (statusFailure
          ? privateVersions.failureRevision === failureRevision
          : privateVersions.through === row.sourceCursor);
        const notice = conversationNotice(account, row, {
            kind,
            cursor: row.sourceCursor,
            timing: privateNotice ? undefined : await captureTiming(tx, account, now),
            id: statusFailure ? 'failure:' + failureRevision : 'assistant:' + p.sourceRevision,
            at: statusFailure ? row.failureAt : p.lastActivityAt,
            ...(statusFailure ? { failureRevision } : {})
          });
        if (!privateNotice) writeNotice = await prepareNotifications(tx, account, [notice], now, this.notificationsStartAt);
      }
      const write = await prepareInboxRow(tx, account, doc, before, row, now);
      writeActions();
      writeNotice?.();
      if (newConsent > oldConsent && saved) pruneConsent = newConsent;
      tx.set(watermark, {
        generation: p.generation,
        sourceRevision: p.sourceRevision,
        sourceCursor: p.sourceCursor,
        readThrough: row.readThrough,
        removed: false,
        conversationConsentRevision: newConsent,
        ...(pruneConsent === undefined ? {} : { notificationPruneConsentRevision: pruneConsent })
      });
      write();
      return { sourceRevision: row.sourceRevision, sourceCursor: row.sourceCursor };
    });
    if (pruneConsent !== undefined) await this.pruneAssistantConsent(uid, ref, pruneConsent);
    return result;
  }
  async prepareAssistantActions(tx, account, p, current, row, actions, now, admitNew) {
    if (!actions) return () => {};
    const previous = new Map((current?.assistantPendingActions ?? []).map(action => [action.id, action.kind]));
    if (actions.some(action => previous.has(action.id) && previous.get(action.id) !== action.kind)) return () => {};
    const active = new Set(actions.map(action => action.id));
    const privateIds = new Set(p.privateNoticeVersions?.pendingActionIds);
    const added = admitNew ? actions.filter(action => !previous.has(action.id)) : [];
    const oldConsent = current?.conversationConsentRevision ?? 0;
    const removed = (row.conversationConsentRevision ?? 0) === oldConsent
      ? [...previous.keys()].filter(id => !active.has(id))
      : [];
    row.assistantPendingActions = actions;
    row.assistantPendingActionsSourceRevision = row.sourceRevision;
    const [retired, timing] = await Promise.all([
      removed.length ? tx.getAll(...removed.map(id => notifications(account).doc(
        notificationId(account, row.key, row.ref.generation, oldConsent, assistantActionEventId(id))))) : [],
      added.some(action => !privateIds.has(action.id)) ? captureTiming(tx, account, now) : null
    ]);
    const writeNew = await prepareNotifications(tx, account, added.map(action => ({
      ...conversationNotice(account, row, {
        kind: action.kind,
        cursor: row.sourceCursor,
        timing,
        assistantActionId: action.id,
        id: assistantActionEventId(action.id),
        at: row.pendingActionAt || now
      }),
      privateNotice: privateIds.has(action.id)
    })), now, this.notificationsStartAt);
    return () => {
      for (const doc of retired) if (doc.data()?.result === 'pending')
        markNotificationSeen(tx, account, doc, now, 'processed');
      writeNew();
    };
  }
  async pruneAssistantConsent(uid, ref, consentRevision) {
    await this.pruneNotificationSource(uid, ref);
    await this.finishAssistantConsentPrune(uid, ref, consentRevision);
  }
  async finishAssistantConsentPrune(uid, ref, consentRevision) {
    const watermark = source(this.db, uid, ref).collection('checkpoints').doc(ref.conversationId);
    await this.db.runTransaction(async tx => {
      const state = (await tx.get(watermark)).data();
      if (state?.generation === ref.generation && state.notificationPruneConsentRevision === consentRevision)
        tx.update(watermark, { notificationPruneConsentRevision: FieldValue.delete() });
    });
  }
  async pruneNotificationSource(uid, ref) {
    const account = owner(this.db, uid);
    await this.pruneNotificationQuery(uid, account, notifications(account).where('key', '==', makeKey(ref)));
  }
  async pruneNotificationSourcePage(uid, ref, after) {
    const account = owner(this.db, uid);
    const query = notifications(account).where('key', '==', makeKey(ref));
    const page = await this.notificationPrunePage(uid, account, query, after);
    return page.length === notificationPrunePageSize ? page.at(-1).id : null;
  }
  async pruneNotificationScope(uid, kind, sourceId) {
    const account = owner(this.db, uid), start = kind + ':' + sourceId + ':';
    const query = notifications(account)
      .where('key', '>=', start).where('key', '<', prefixEnd(start)).orderBy('key');
    await this.pruneNotificationQuery(uid, account, query);
  }
  async pruneBotNotificationPage({ kind, sourceId, botId, noticeAfter }) {
    const root = source(this.db, '_', { kind, sourceId }), start = kind + ':' + sourceId + ':';
    const pageSize = 32;
    // A second orderBy limits the scan to actual task notices, including
    // history created before this worker was introduced.
    let query = this.db.collectionGroup('inboxNotices').where('key', '>=', start).where('key', '<', prefixEnd(start))
      .orderBy('key').orderBy('taskId').orderBy('__name__').limit(pageSize);
    if (noticeAfter) query = query.startAfter(noticeAfter.key, noticeAfter.taskId, this.db.doc(noticeAfter.path));
    const page = await runNotificationTransaction(this.db, async tx => {
      const docs = (await tx.get(query)).docs, reader = batchDocumentReads(tx);
      const removals = await Promise.all(docs.map(async doc => {
        const account = doc.ref.parent.parent, event = doc.data();
        if (account?.parent.path !== 'users' || !isNotification(event) ||
            typeof event.taskId !== 'string' || !event.taskId || event.taskId.includes('/')) return null;
        const task = (await reader.get(root.collection('tasks').doc(event.taskId))).data();
        if (task && task.sharedBotId !== botId) return null;
        return await this.notificationAccess(reader, account.id, event, true) ? null : account;
      }));
      docs.forEach((doc, index) => {
        if (removals[index]) retireNotification(tx, removals[index], doc);
      });
      return docs;
    });
    if (page.length !== pageSize) return null;
    const last = page.at(-1);
    return { key: last.get('key'), taskId: last.get('taskId'), path: last.ref.path };
  }
  async removeRevokedConversation(uid, ref) {
    const account = owner(this.db, uid), doc = account.collection('inbox').doc(makeKey(ref));
    await this.db.runTransaction(async tx => {
      const [acl, snapshot] = await Promise.all([access(tx, this.db, uid, ref), tx.get(doc)]);
      const row = snapshot.data();
      if (!row || row.ref.generation === acl?.generation) return;
      const remove = await prepareInboxRow(tx, account, doc, row, null, this.clock());
      remove();
    });
  }
  async pruneNotificationQuery(uid, account, selection) {
    let after;
    for (;;) {
      const docs = await this.notificationPrunePage(uid, account, selection, after);
      if (docs.length < notificationPrunePageSize) return;
      after = docs.at(-1);
    }
  }
  async notificationPrunePage(uid, account, selection, after) {
    const query = selection.orderBy('__name__').limit(notificationPrunePageSize);
    return runNotificationTransaction(this.db, async tx => {
      const page = (await tx.get(after ? query.startAfter(after) : query)).docs;
      const reader = batchDocumentReads(tx);
      const allowed = await Promise.all(page.map(doc => this.notificationAccess(reader, uid, doc.data(), true)));
      page.forEach((doc, i) => {
        if (!allowed[i]) retireNotification(tx, account, doc);
      });
      return page;
    });
  }
  async foldRead(uid, ref, mark) {
    if (Number.isSafeInteger(mark?.lastReadSeq) && Number.isSafeInteger(mark.generation)) {
      const item = owner(this.db, uid).collection('inbox').doc(makeKey(ref));
      const conversation = source(this.db, uid, ref).collection('conversations').doc(ref.conversationId);
      const [projection, head] = await this.db.getAll(item, conversation, {
        fieldMask: ['ref.generation', 'sourceRevision', 'readThrough', 'lastChangeSeq']
      });
      const row = projection.data(), lastChangeSeq = head.data()?.lastChangeSeq;
      if (lastChangeSeq !== undefined && row?.ref?.generation === mark.generation &&
          row.readThrough >= mark.lastReadSeq && row.sourceRevision >= lastChangeSeq) return false;
    }
    return this.fold(uid, ref);
  }
  // Consume the immutable source change log in sequence. Eventarc is only the wake-up:
  // concurrent folds serialize on the recipient row, and a redelivery resumes at its watermark.
  async fold(uid, ref, prepared, stats) {
    const account = owner(this.db, uid),
      doc = account.collection('inbox').doc(makeKey(ref)),
      now = this.clock();
    const { head: indexed, visualizationsAfter } = prepared ?? (ref.kind === 'assistant'
      ? { head: 0, visualizationsAfter: 0 }
      : await advanceSharedIndex(this.db, source(this.db, uid, ref).collection('conversations').doc(ref.conversationId)));
    let cost, revoke;
    const result = await runNotificationTransaction(this.db, async (tx, metrics) => {
      cost = {
        logicalCanonicalReads: ref.kind === 'assistant' ? 0 : 4,
        rowWrites: 0,
        signalReads: 0,
        signalWrites: 0,
        badgeWrites: 0,
        recountQueries: 0
      };
      let acl, snapshot, read, checkpoint;
      if (ref.kind === 'assistant') {
        [acl, snapshot] = await Promise.all([access(tx, this.db, uid, ref), tx.get(doc)]);
      } else {
        const root = source(this.db, uid, ref),
          thread = root.collection('conversations').doc(ref.conversationId);
        const docs = await tx.getAll(
          root,
          root.collection('members').doc(uid),
          thread,
          doc,
          thread.collection('reads').doc(uid),
          inboxCheckpoint(doc)
        );
        acl = chatAccess(root, thread, uid, ref.kind, ...docs.slice(0, 3));
        [snapshot, read, checkpoint] = docs.slice(3);
      }
      const before = snapshot.data();
      revoke = !acl || (before && before.ref.generation !== acl.generation);
      if (ref.kind === 'assistant') {
        if (before && before.ref.generation !== acl?.generation) {
          const write = await prepareInboxRow(tx, account, doc, before, null, now);
          tx.set(source(this.db, uid, ref).collection('checkpoints').doc(ref.conversationId), {
            readThrough: before.readThrough,
            personal: personalAfterPrivacyChange(before)
          }, { merge: true });
          Object.assign(cost, write());
        }
        return false;
      }
      if (!acl) {
        if (before) Object.assign(cost, (await prepareInboxRow(tx, account, doc, before, null, now))());
        return false;
      }
      const current = before?.ref.generation === acl.generation ? before : null;
      const saved = checkpoint?.data(), chat = acl.chat;
      const admission = chat.kind === 'channel' && saved?.channelAdmission?.generation === acl.generation
        ? saved.channelAdmission : null;
      const row = current ? { ...current } : admissionRow({ ...ref, generation: acl.generation }, saved?.channelAdmission);
      const resume =
        saved?.generation === acl.generation && (!current || current.sourceRevision < saved.sourceRevision);
      if (resume)
        Object.assign(row, {
          sourceRevision: Math.max(row.sourceRevision, saved.sourceRevision),
          sourceCursor: Math.max(row.sourceCursor, saved.sourceCursor),
          readThrough: Math.max(row.readThrough, saved.readThrough)
        });
      const head = Math.max(row.sourceRevision, Math.min(indexed, chat.lastChangeSeq));
      const page = prepared?.head === head && prepared.after === row.sourceRevision
        ? prepared
        : await sourcePage(tx, acl.thread, row.sourceRevision, head);
      if (page !== prepared) cost.logicalCanonicalReads += page.sourceReads ?? 0;
      const { entries, byId } = page;
      const seen = read.data(), membershipStart = inboxMembershipStart(ref.kind, acl.member);
      const rejoinedHumanChat = ref.kind === 'team' && acl.scope.kind !== 'pair' && acl.generation > 1 &&
        (chat.kind === 'dm' || chat.kind === 'group');
      if (row.unreadBaseline === undefined && (ref.kind === 'service' || chat.kind === 'channel' || rejoinedHumanChat)) {
        row.unreadBaseline = await membershipReadBaseline(tx, acl.thread, chat.lastSeq, membershipStart, cost);
        if (row.unreadBaseline > row.readThrough) {
          row.readThrough = row.unreadBaseline;
          row.sourceCursor = Math.max(row.sourceCursor, row.readThrough);
          row.stateRevision++;
        }
      }
      if (seen?.generation === acl.generation && seen.lastReadSeq > row.readThrough) {
        row.readThrough = seen.lastReadSeq;
        row.stateRevision++;
        row.actualReadRevision = (row.actualReadRevision ?? 0) + 1;
        row.lastActualReadAt = now;
      }
      const added = [], notices = [];
      const recalled = new Set();
      for (const e of entries) {
        const m = byId.get(e.messageId);
        if (!m) deny(503, 'MESSAGE_GAP');
        row.sourceRevision = e.seq;
        if (e.operation === 'recall') {
          recalled.add(e.messageId);
          continue;
        }
        if (e.operation !== 'create') continue;
        row.sourceCursor = Math.max(row.sourceCursor, m.seq);
        if (millis(m.createdAt) < millis(membershipStart)) continue;
        const semanticResult = isBotInboxResult(m);
        if (!semanticResult && m.kind === 'visualization' && e.seq <= visualizationsAfter) continue;
        const event = semanticResult
          ? { cursor: m.seq, kind: 'completion', mention: false }
          : messageEvent(m, uid, chat, byId.get(m.replyTo), page.mentions?.get(e.messageId));
        if (!event) continue;
        if (m.seq > row.readThrough) added.push(event);
        if (!semanticResult && m.seq > (admission?.baseline ?? 0))
          notices.push({
            ...event,
            id: e.messageId,
            at: millis(m.createdAt),
            messageId: e.messageId,
            createChangeId: e.id
          });
      }
      const needsCountMigration = current && current.countProjectionVersion !== 2 &&
        (ref.kind === 'service' || visualizationsAfter > 0);
      if (resume || needsCountMigration || (current && (row.readThrough !== current.readThrough || recalled.size))) {
        if (row.readThrough < row.sourceCursor) cost.recountQueries += 2;
        Object.assign(row, await counts(tx, acl.thread, uid, membershipStart, row.readThrough, row.sourceCursor));
      } else {
        row.unreadCount = capped(row.unreadCount + added.length);
        row.mentionCount = capped(row.mentionCount + added.filter(e => e.mention).length);
      }
      row.countProjectionVersion = 2;
      row.category = acl.scope.kind === 'pair' ? 'friend' : ref.kind;
      // Clients group Bot DMs apart from people's chats; rows folded before this field fill it in on their next fold.
      if (['dm', 'group', 'channel', 'bot_dm'].includes(chat.kind)) row.conversationKind = chat.kind;
      row.title = messagePreview(chat.title) || 'Chat';
      row.sourceLabel = messagePreview(acl.scope.name) || row.title;
      let card;
      if (row.category === 'friend') {
        const peer = chat.memberUids.find(other => other !== uid);
        if (peer) {
          row.peerUid = peer;
          card = await friendCard(tx, account, row);
          row.title = messagePreview(card?.data().displayName) || row.title;
        }
      }
      const caughtUp = row.sourceRevision === chat.lastChangeSeq;
      if (caughtUp) {
        row.sourceCursor = chat.lastSeq;
        if (chat.lastMessage?.recalled === true) {
          row.preview = '';
          row.previewRecalled = true;
        } else {
          row.preview = messagePreview(chat.lastMessage?.preview);
          delete row.previewRecalled;
        }
        row.lastActivityAt = millis(chat.lastMessage?.at ?? acl.scope.createdAt);
      }
      const notificationMode = row.notificationMode === 'none' ? row.notificationModeBeforeMute : row.notificationMode;
      const admitted = notices.filter(e => e.at >= this.notificationsStartAt && !recalled.has(e.messageId)
        && (e.kind !== 'message' || notificationMode === 'all'));
      const timing = admitted.length ? await captureTiming(tx, account, now, metrics) : null;
      const withdrawals = recalled.size ? await tx.getAll(...[...recalled].map(id =>
        notifications(account).doc(notificationId(account, row.key, acl.generation, 0, id, admission?.floor)))) : [];
      metrics.notificationReads += withdrawals.length;
      const [writeNotices, write] = await Promise.all([
        prepareNotifications(tx, account,
          admitted.map(e => conversationNotice(account, row, { ...e, timing }, admission)), now, this.notificationsStartAt, metrics),
        prepareInboxRow(tx, account, doc, before, row, now)
      ]);
      for (const doc of withdrawals) if (retireNotification(tx, account, doc)) metrics.notificationWrites++;
      if ((row.unreadBaseline ?? 0) > (seen?.generation === acl.generation ? seen.lastReadSeq : 0))
        tx.set(read.ref, { generation: acl.generation, lastReadSeq: row.unreadBaseline });
      writeFriendCount(tx, card, row);
      writeNotices();
      Object.assign(cost, write());
      return !caughtUp;
    }, undefined, metrics => Object.assign(cost, metrics));
    if (revoke) await this.pruneNotificationSource(uid, ref);
    if (stats) for (const k of Object.keys(cost)) stats[k] += cost[k];
    return result;
  }
  async reconcileOwner(uid, kind, sourceId, after, eventId) {
    const q = owner(this.db, uid).collection('inbox').where('ref.sourceId', '==', sourceId).orderBy('__name__');
    const page = await (after ? q.startAfter(after) : q).limit(64).select('ref').get();
    const entries = page.docs.map(d => ({ key: d.id, ref: d.data().ref })).filter(row => row.ref.kind === kind);
    // Removing multiple conversations can read and then update the same inboxSignals document.
    // Serialize that shard just as for mark-all-read, keeping other shards concurrent.
    await forEachRead(entries, async ({ ref }) => {
      if (await this.fold(uid, ref) && this.enqueue) await this.enqueue({ type: 'fold', ref });
    });
    // Retry from the durable history even after an earlier attempt removed
    // the last Messages row before retiring its notices.
    if (!after) await this.pruneNotificationScope(uid, kind, sourceId);
    if (page.size === 64) {
      const next = page.docs.at(-1).id;
      if (this.enqueue) await this.enqueue({ type: 'reconcile', uid, kind, sourceId, after: next, ...(eventId ? { eventId } : {}) },
        eventId ? digest('reconcile', kind, sourceId, uid, eventId, next) : undefined);
      else await this.reconcileOwner(uid, kind, sourceId, next);
    }
  }
  async fanout(ref, previous = [], headSnapshot) {
    const started = Date.now(),
      stats = {
        sourceKind: ref.kind,
        sourceHash: digest(makeKey(ref)),
        recipientCount: 0,
        logicalCanonicalReads: headSnapshot ? 0 : 1,
        normalizedEventWrites: 0,
        notificationReads: 0, notificationWrites: 0, notificationReceiptReads: 0,
        notificationReceiptWrites: 0, notificationBadgeWrites: 0, notificationPresenceReads: 0, transactionRetries: 0,
        rowWrites: 0,
        signalReads: 0,
        signalWrites: 0,
        badgeWrites: 0,
        recountQueries: 0
      };
    const root = source(this.db, '_', ref),
      thread = root.collection('conversations').doc(ref.conversationId);
    const conversation = headSnapshot ?? await thread.get();
    const conv = conversation.data();
    if ((conv?.memberUids?.length ?? 0) > 200) deny(503, 'RECIPIENT_LIMIT');
    const uids = [...new Set([...(conv?.memberUids ?? []), ...previous])];
    stats.recipientCount = uids.length;
    if (!uids.length) return false;
    // Recipients can overlap on the same source changes even at different watermarks.
    // Each recipient transaction still rechecks both ACL and source head.
    // Wait for the index transaction to finish even if the cursor prefetch fails.
    const [cursors, index] = await Promise.allSettled([
      this.db.getAll(
        ...uids.map(uid => owner(this.db, uid).collection('inbox').doc(makeKey(ref))),
        { fieldMask: ['sourceRevision'] }
      ),
      conv ? advanceSharedIndex(this.db, thread, stats) : null
    ]);
    if (cursors.status === 'rejected') throw cursors.reason;
    if (index.status === 'rejected') throw index.reason;
    const after = cursors.value.map(d => d.data()?.sourceRevision ?? 0),
      pages = new Map();
    if (index.value) {
      const { head, visualizationsAfter } = index.value;
      const pending = [];
      for (const revision of [...new Set(after)].sort((a, b) => a - b)) {
        if (revision < head) pending.push(revision);
        else pages.set(revision, { ...emptySourcePage(revision), visualizationsAfter });
      }
      await pooled(mergeSourceWindows(pending, head), async window => {
        const shared = await this.db.runTransaction(
          tx => readSourceWindow(tx, thread, window, head), { readOnly: true }
        );
        stats.logicalCanonicalReads += shared.sourceReads;
        for (const page of shared.pages) pages.set(page.after, { ...page, visualizationsAfter });
      });
    }
    const priority = new Set(), seenChanges = new Set();
    for (const page of pages.values()) {
      for (const change of page.entries) {
        if (change.operation !== 'create' || seenChanges.has(change.messageId)) continue;
        seenChanges.add(change.messageId);
        const message = page.byId.get(change.messageId);
        if (!isHumanInboxMessage(message) || message.recalled) continue;
        for (const uid of page.mentions.get(change.messageId) ?? []) priority.add(uid);
        const replyAuthor = page.byId.get(message.replyTo)?.author;
        if (replyAuthor?.kind === 'user' && replyAuthor.uid !== message.author.uid) priority.add(replyAuthor.uid);
      }
    }
    const recipients = uids.map((uid, i) => ({ uid, page: pages.get(after[i]) }));
    recipients.sort((a, b) => Number(priority.has(b.uid)) - Number(priority.has(a.uid)));
    let more = false;
    await pooled(
      recipients,
      async ({ uid, page }) => {
        if (await this.fold(uid, ref, page, stats)) more = true;
      }
    );
    const sourceCommitAt = conversation.updateTime?.toMillis();
    this.observe?.({ ...stats, durationMs: Date.now() - started, more,
      ...(sourceCommitAt === undefined ? {} : { sourceAgeMs: Math.max(0, Date.now() - sourceCommitAt) }) });
    return more;
  }
}
