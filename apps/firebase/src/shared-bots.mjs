import { activeChannelGeneration, channelGrant, requireChannelGeneration } from './team-duties.mjs';
import { mentionFields, mentionMemberRefs } from './team-mentions.mjs';
import { createHash, randomBytes } from 'node:crypto';
import { FieldPath, FieldValue } from 'firebase-admin/firestore';
import { admissionId, memberRef as memberSchema, publishedInputPermits, replyRoundId, sameMember, sharedBotPermits } from './team-execution-contract.mjs';
import { batchDocumentReads } from './firestore-document-reads.mjs';
import { serviceBotCommand, sharedBotCommand } from './shared-bot-commands.mjs';
import { serviceMemberQuotaId, serviceScope } from './hosted-bot-service.mjs';
import { applyChatSchedule, chatScheduleDeadline, claimChatSchedule, deferScheduleQuota, failScheduledPreparation } from './chat-schedules.mjs';
import { confirmShareDelivery } from './dataset-message-grant.mjs';
import { botVisualizationEditEnabled, confirmVisualizationDelivery, fail as visualizationError, supportsVisualization, visualizationChannelEnabled } from './team-visualization-contract.mjs';
import { isMediaType } from './team-media-format.mjs';
import { contentPreview, messagePreview } from './team-message-preview.mjs';
import { channelMessageFields, countPostReply, liveChannelPostRoot, mayPost } from './channel-settings.mjs';
import { PAIR_CONVERSATION_ID, prepareSharedConversation } from './team-conversations.mjs';
import { effectiveScope, emptyScope, scopeSize, withinPublished } from './bot-scope.mjs';
import { attachable, cancelUpload, createUpload, finalizeUpload, putUploadParts, readAttachmentParts, revokeAttachment, taskFiles } from './team-attachments.mjs';
import { approvalMs, approvalOutcome, approveReply, endSuperseded, listHeldReplies, rejectReply, supersedable } from './held-replies.mjs';
import { bidReply, openRound, openRounds, roundState, voidRounds } from './reply-rounds.mjs';
import { addressedBots } from './bot-address.mjs';
import { contentPolicy } from './content-safety.mjs';
import { enqueueVoice, processVoice, retryVoice, voiceJobs } from './bot-voice-replies.mjs';
import { optionalReplyTargets } from './bot-reply-policy.mjs';
import { apply as applyCancel, canCancel, delegate, delegationOffers, detach, handBack, handBackOf, plan as planCancel, waitOutcome } from './delegations.mjs';

const canonical = value => Array.isArray(value) ? value.map(canonical) : value !== null && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
export const hash = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
export const same = (left, right) => hash(left) === hash(right);
const randomId = () => randomBytes(24).toString('base64url');
/** Fixed host/backend contract: epoch separation prevents an old worker's permit from becoming valid again. */
export const deriveGrantPermit = (scopeKind, scopeId, deploymentId, taskId, targetEpoch, nonce) =>
  hash(['lingxi-team-grant-permit-v1', scopeKind, scopeId, deploymentId, taskId, targetEpoch, nonce]);
const blockedReply = '此回复违反内容安全规则，已阻止发布。';
const grantPermit = (command, targetEpoch) => command.payload.permitNonce === undefined ? randomId()
  : deriveGrantPermit(command.teamId === undefined ? 'service' : 'team', command.teamId ?? command.serviceId,
    command.payload.deploymentId, command.payload.taskId, targetEpoch, command.payload.permitNonce);
const nowDay = now => new Date(now).toISOString().slice(0, 10);
const memberIdentity = (uid, member) => ({ uid, generation: member.generation });
// Private to the backend. Never expose the device key or session to directory readers.
const hostKey = (uid, hostId) => hash([uid, hostId]);
const presenceExpiry = () => new Date(Date.now() + 86400000);
const retirementExpiry = () => new Date(Date.now() + 30 * 86400000);

// Reserve the machine's generation before the first heartbeat. A process
// joining additional bindings inherits the same generation.
function sessionNumber(session) {
  const value = /^v2_(\d{1,16})_/.exec(session ?? '');
  return value && Number.isSafeInteger(+value[1]) ? +value[1] : 0;
}

// A binding may still have local health after its machine has changed sessions.
export function currentHost(d, lease, now) {
  if (lease?.phase && d?.order?.phase !== lease.phase) return false;
  if (!d?.hostSession) return !lease?.session || !sessionNumber(lease.session);
  return lease?.session === d.hostSession && lease.generation === d.hostGeneration && lease.until > now;
}

export async function hostGates(tx, db, deployments, now) {
  const keys = deployments.map(d => d?.hostId && d.owner?.uid ? hostKey(d.owner.uid, d.hostId) : undefined);
  const refs = [...new Set(keys.filter(Boolean))].map(key => db.doc('botHostPresence/' + key));
  const leases = new Map((refs.length ? await tx.getAll(...refs) : []).map(doc => [doc.id, doc.data()]));
  return deployments.map((d, i) => currentHost(d, leases.get(keys[i]), now));
}

async function reserveHost(tx, db, uid, hostId, session) {
  const key = hostKey(uid, hostId), ref = db.doc('botHostPresence/' + key);
  const old = (await tx.get(ref)).data();
  if (session && old?.session === session)
    return { presenceKey: key, hostGeneration: old.generation ?? 0, hostSession: session };
  const serial = sessionNumber(session);
  if (sessionNumber(old?.session) && serial <= sessionNumber(old.session)) deny(409, 'HOST_RETIRED');
  const generation = Math.max(old?.generation ?? 0, old?.reserved ?? 0) + 1;
  if (session) {
    if ((await tx.get(ref.collection('retired').doc(session))).exists) deny(409, 'HOST_RETIRED');
    if (old?.session) tx.set(ref.collection('retired').doc(old.session), { generation, expiresAt: retirementExpiry() });
    // One durable invalidation for the entire host, even if no heartbeat follows.
    const revision = randomId();
    tx.set(ref, { reserved: generation, generation, session, phase: 0, revision }, { merge: true });
    tx.set(db.doc('botHostEvents/' + key), { generation, revision, source: [], at: Date.now(), fenced: true, phase: 0,
      ...(Number.isSafeInteger(old?.until) ? { until: old.until } : {}) });
  } else tx.set(ref, { reserved: generation }, { merge: true });
  return { presenceKey: key, hostGeneration: generation, ...(session ? { hostSession: session } : {}) };
}

function queuePresence(targets, team, bot) {
  const { sharedBotId, maintainer, usePolicy } = bot.identity;
  const add = member => {
    const key = JSON.stringify([team.path, member?.uid, member?.generation]);
    let entry = targets.get(key);
    if (!entry) {
      entry = { team, member, ids: new Set() };
      targets.set(key, entry);
    }
    entry.ids.add(sharedBotId);
  };
  if (usePolicy.mode === 'all' || team.parent.id !== 'teams') add();
  else for (const reader of [maintainer, ...usePolicy.members]) add(reader);
}

async function authorizedTargets(tx, targets, known) {
  const privateTargets = [...targets.values()].filter(t => {
    if (!t.member) return false;
    const path = t.team.collection('members').doc(t.member.uid).path;
    if (!known?.has(path)) return true;
    if (known.get(path)?.generation !== t.member.generation) t.ids.clear();
    return false;
  });
  if (privateTargets.length) {
    const members = await tx.getAll(...privateTargets.map(t => t.team.collection('members').doc(t.member.uid)),
      { fieldMask: ['generation'] });
    members.forEach((doc, i) => {
      if (doc.get('generation') !== privateTargets[i].member.generation) privateTargets[i].ids.clear();
    });
  }
  return targets;
}

function sendPresence(tx, targets, hints) {
  for (const { team, member, ids } of targets.values()) {
    if (!ids.size) continue;
    const botIds = [...ids].sort();
    const collection = !member ? team.collection('signals') : team.collection('members').doc(member.uid)
      .collection('botViews').doc(String(member.generation)).collection('changes');
    // Task wakeups must survive an immediately following status update.
    const name = botIds.length === 1
      ? (member ? botIds[0] : 'presence.' + botIds[0])
      : hash(['presence-slot', botIds[0]]);
    const grouped = botIds.length > 1;
    const data = { updatedAt: FieldValue.serverTimestamp(), presenceOnly: true,
      botIds, presenceExpiresAt: presenceExpiry() };
    if (hints?.size) {
      const values = botIds.map(id => hints.get(team.path + '/' + id)).filter(Boolean);
      if (values.length) data.hints = values;
    }
    if (grouped) {
      // Overwrite resets numeric transforms. Preserve only the slot counter,
      // replacing the entire authorized payload on each update.
      tx.set(collection.doc(name), { ...data, sequence: FieldValue.increment(1),
        hints: data.hints ?? FieldValue.delete() }, { merge: true });
    } else tx.set(collection.doc(name), data);
  }
}

function remainingHints(doc, ids) {
  const hints = doc.get('hints');
  const keep = new Set(ids);
  if (!Array.isArray(hints)) return FieldValue.delete();
  const rows = hints.filter(h => keep.has(h?.id) && Number.isSafeInteger(h.revision)
    && Number.isFinite(h.hostUntil) && Number.isFinite(h.readyUntil));
  return rows.length ? rows : FieldValue.delete();
}

// Remove historical private stamps after a policy change. Re-read the
// current policy before deleting so delayed events respect re-grants.
export async function prunePrivateBotSignals(team, before, after) {
  if (before?.usePolicy?.mode === 'all') {
    if (after?.state === 'published' && after.usePolicy.mode === 'all') return;
    const id = before.sharedBotId;
    let again;
    do {
      again = await team.firestore.runTransaction(async tx => {
        const current = (await tx.get(team.collection('sharedBots').doc(id))).get('identity');
        if (current?.state === 'published' && current.usePolicy.mode === 'all') return false;
        const signals = team.collection('signals');
        const page = await tx.get(signals.where('botIds', 'array-contains', id).limit(400));
        for (const doc of page.docs) {
          if (!doc.get('presenceOnly')) continue;
          const botIds = doc.get('botIds').filter(key => key !== id);
          if (!botIds.length) tx.delete(doc.ref);
          else tx.update(doc.ref, { botIds, hints: remainingHints(doc, botIds), sequence: FieldValue.increment(1) });
        }
        return page.size === 400;
      });
    } while (again);
    return;
  }
  if (before?.usePolicy?.mode !== 'listed') return;
  const retained = new Set(after?.state === 'published'
    ? [after.maintainer, ...(after.usePolicy.members ?? [])].map(directoryMember) : []);
  const pending = [before.maintainer, ...before.usePolicy.members].filter(member => !retained.has(directoryMember(member)));
  const id = before.sharedBotId;
  const worker = async () => {
    while (pending.length) {
      const member = pending.pop();
      const changes = team.collection('members').doc(member.uid).collection('botViews').doc(String(member.generation)).collection('changes');
      await team.firestore.runTransaction(async tx => {
        const current = (await tx.get(team.collection('sharedBots').doc(id))).get('identity');
        if (current?.state === 'published' && (same(current.maintainer, member) ||
            current.usePolicy.members?.some(value => same(value, member)))) return;
        const page = await tx.get(changes.where('botIds', 'array-contains', id).limit(400));
        const legacy = await tx.get(changes.doc(id));
        for (const doc of page.docs) {
          const ids = doc.get('botIds').filter(key => key !== id);
          if (ids.length) tx.update(doc.ref, { botIds: ids, hints: remainingHints(doc, ids), sequence: FieldValue.increment(1) });
          else tx.delete(doc.ref);
        }
        if (legacy.exists && !legacy.get('botIds')) tx.delete(legacy.ref);
        if (page.size === 400) pending.push(member);
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, pending.length) }, worker));
}

const hostFields = ['presenceKey', 'enabled', 'owner', 'hostId', 'sharedBotId', 'signalledRevision', 'ready',
  'onlineUntil', 'hostGeneration', 'hostSession', 'order', 'healthUntil', 'healthReason', 'computer'];

async function deliverHostPage(tx, key, event, source, page, pending) {
  const refs = new Map(), bindings = [], obsolete = [];
  for (const doc of page.docs) {
    const d = doc.data(), team = doc.ref.parent.parent;
    if (!d || d.presenceKey !== key) continue;
    if (!d.enabled || team?.parent.id !== 'teams' || hostKey(d.owner.uid, d.hostId) !== key) {
      obsolete.push(doc.ref);
      continue;
    }
    if (source.has(doc.ref.path) || d.signalledRevision === event.revision) continue;
    const owner = team.collection('members').doc(d.owner.uid);
    const card = team.collection('sharedBots').doc(d.sharedBotId);
    for (const ref of [team, owner, card]) refs.set(ref.path, ref);
    bindings.push({ doc, d, team, owner, card });
  }
  const dependencies = refs.size ? await tx.getAll(...refs.values(), { fieldMask: ['state', 'kind', 'generation', 'identity'] }) : [];
  const byPath = new Map(dependencies.map(doc => [doc.ref.path, doc.data()]));
  const targets = new Map();
  const hints = new Map();
  let through, truncated = false, consumed = 0;
  for (const { doc, d, team, owner, card } of bindings) {
    const bot = byPath.get(card.path);
    if (byPath.get(team.path)?.state !== 'active' || byPath.get(owner.path)?.generation !== d.owner.generation
        || bot?.identity.state !== 'published' || bot.identity.activeDeploymentId !== doc.id
        || !same(bot.identity.maintainer, d.owner)) continue;
    const additions = new Map();
    queuePresence(additions, team, bot);
    let count = targets.size;
    for (const id of additions.keys()) if (!targets.has(id)) count++;
    if (count > 440) { truncated = true; break; }
    for (const [id, entry] of additions) {
      const prior = targets.get(id);
      if (prior) prior.ids.add(d.sharedBotId);
      else targets.set(id, entry);
    }
    // Only count authorized bindings actually consumed by this page.
    // Counts affect batching only, never authorization or lease validity.
    if (pending && event.fenced && event.phase && d.hostGeneration === event.generation &&
        d.hostSession && !d.order && bot.identity.usePolicy.mode === 'listed' && bot.identity.usePolicy.members.length >= 100) {
      const slot = hash(team.path);
      pending[slot] = (pending[slot] ?? 0) + 1;
    }
    // Only send the recipient's published Bot status. No device or session identifiers.
    if (Number.isSafeInteger(event.until)) {
      const valid = (d.hostSession ? d.hostGeneration === event.generation : !event.fenced)
        && (!event.phase || d.order?.phase === event.phase);
      hints.set(team.path + '/' + d.sharedBotId, { id: d.sharedBotId, revision: bot.identity.revision,
        ...(byPath.get(team.path)?.kind !== 'pair' && d.computer ? { computer: d.computer } : {}),
        hostUntil: event.until, readyUntil: valid && d.ready ? d.onlineUntil : 0,
        ...(event.until ? { health: !valid ? 'offline' : d.ready ? 'ready' : d.healthReason ? 'maintenance' : 'offline',
          healthUntil: valid ? d.healthUntil ?? 0 : 0 } : {}) });
    }
    through = doc.ref.path;
    consumed = page.docs.indexOf(doc) + 1;
  }
  sendPresence(tx, await authorizedTargets(tx, targets, byPath), hints);
  for (const ref of obsolete) tx.update(ref, { presenceKey: FieldValue.delete() });
  return { truncated, through, consumed, targets };
}

// Wide teams can receive their waves several seconds apart. A completed
// group is released immediately. Missing reports never extend the deadline.
export function hostFollowupDelay(count, wide = false, expected = 0) {
  if (expected > 0 && count >= expected) return 0;
  if (wide && expected > count) return Math.min(9500, 500 + 4500 * Math.ceil((expected - count) / 4));
  return wide && count >= 4 ? 4250 : count > 1 ? 1250 : 350;
}

export function followupComplete(batch) {
  return batch?.expected > 0 && batch.paths?.length >= batch.expected;
}

export async function flushHostFollowups(db, ref, createdAt) {
  let more;
  do {
    more = await db.runTransaction(async tx => {
      const snapshot = await tx.get(ref);
      if (createdAt && !snapshot.createTime?.isEqual(createdAt)) return false;
      const batch = snapshot.data();
      if (!batch?.paths?.length) return false;
      const { key, revision, paths } = batch;
      const [notice, live] = await tx.getAll(db.doc('botHostEvents/' + key), db.doc('botHostPresence/' + key));
      const event = notice.data(), lease = live.data();
      if (event?.revision !== revision || lease?.revision !== revision ||
          lease.generation !== event.generation || lease.phase !== event.phase) {
        tx.delete(ref);
        return false;
      }
      // Steady renewals update only the lease. The original event may be
      // minutes old by the time another team finishes starting up.
      event.until = lease.until;
      const docs = await tx.getAll(...paths.slice(0, 40).map(path => db.doc(path)), {
        fieldMask: hostFields,
      });
      const { truncated, consumed } = await deliverHostPage(tx, key, event, new Set(), { docs });
      const remaining = paths.slice(truncated ? consumed : docs.length);
      if (!remaining.length) tx.delete(ref);
      else tx.update(ref, { paths: remaining });
      return remaining.length > 0;
    });
  } while (more);
}

// Collection group queries sort by path segment, not by a flattened string.
function afterCheckpoint(path, cursor) {
  if (!cursor) return true;
  const segments = cursor.split('/');
  for (const [i, part] of path.split('/').entries()) {
    const cmp = Buffer.compare(Buffer.from(part), Buffer.from(segments[i]));
    if (cmp) return cmp > 0;
  }
  return false;
}

// Every transaction advances a durable watermark together with its writes.
// Concurrent deliveries serialize on the progress document, not on a trigger.
export async function notifyBotHostChange(db, key, event) {
  const source = new Set(event.source);
  const notice = db.doc('botHostEvents/' + key), progress = db.doc('botHostProgress/' + key);
  const query = db.collectionGroup('deployments').where('presenceKey', '==', key).orderBy(FieldPath.documentId())
    .select(...hostFields);
  let more;
  do {
    more = await db.runTransaction(async tx => {
      const [latest, checkpoint] = await tx.getAll(notice, progress);
      if (latest.get('revision') !== event.revision || latest.get('delivered')) return false;
      const saved = checkpoint.get('revision') === event.revision ? checkpoint.data() : undefined;
      if (saved?.done) return false;
      const limit = saved?.limit ?? 40;
      const page = await tx.get((saved?.path ? query.startAfter(db.doc(saved.path)) : query).limit(limit));
      // The lease can advance without another event. Refresh delayed live
      // pages only after the earliest possible silent renewal.
      let projected = event;
      if (event.until > 0 && Date.now() - event.at >= 20000) {
        const live = (await tx.get(db.doc('botHostPresence/' + key))).data();
        if (live?.revision !== event.revision || live.generation !== event.generation || (live.phase ?? 0) !== (event.phase ?? 0)) return false;
        projected = { ...event, until: live.until };
      }
      const pending = { ...saved?.pending };
      const { truncated, through, consumed, targets } = await deliverHostPage(tx, key, projected, source, page, pending);
      const done = !truncated && page.size < limit;
      const path = truncated ? through : page.docs.at(-1)?.ref.path;
      tx.set(progress, { revision: event.revision, done, pending, ...(path ? { path } : {}),
        limit: truncated ? Math.max(1, consumed) : Math.min(40, limit + (targets.size < 200 ? 8 : 0)) });
      return !done;
    });
  } while (more);
}

const directoryMember = member => hash([member.uid, member.generation]);
/** Who the paged directory query finds a Bot for: its maintainer, and everyone or each listed member of its use policy. */
export const directoryReaders = bot => [...new Set([directoryMember(bot.maintainer),
  ...(bot.usePolicy.mode === 'all' ? ['public'] : bot.usePolicy.members.map(directoryMember))])];
const readActions = new Set(['getTask', 'getHostTask', 'listTasks', 'listTriage', 'listHeldReplies', 'readArtifact', 'listArtifactRevisions', 'listSharedBots', 'listHostTasks', 'prepareTask', 'validateTask', 'listOperations', 'readTaskList', 'readList', 'listHistory', 'getTransfer', 'readTransferPart', 'readAttachmentParts']);
/** An offer to hand a Bot over is open for seven days. */
const transferMs = 7 * 24 * 60 * 60 * 1000, openTransfer = state => state === 'offered' || state === 'accepted';
const transferDraftMs = 24 * 60 * 60 * 1000;
const transferPart = (bot, index) => bot.collection('transferParts').doc(String(index));
const revisionLimit = 200;
const byUid = members => [...members].sort((a, b) => a.uid.localeCompare(b.uid));
/** An interrupted operation of these categories may be sent again: the receiver returns the same receipt. */
const replaySafe = new Set(['read', 'store_idempotent', 'provider_idempotent']);
const operationLimit = 64;
/** An operation whose outcome nobody has established: it blocks every further model execution of its task. */
const unverified = operation => !replaySafe.has(operation.category) && (operation.state === 'dispatched' || operation.state === 'unknown');
// A task's operations are its own, whatever family it belongs to: the Desktop derives the id from the task alone (a task another Bot asked for has its own root).
const operationIdOf = (task, logicalStepId, category) => hash([task.taskId, task.taskId, logicalStepId, category]);
const liveReceiptActions = new Set(['recordOperation', 'writeTaskList', 'createUpload', 'hostChatSchedule', 'changeChatSchedule',
  'claimChatSchedule', 'failScheduledPreparation']);
readActions.add('listChatSchedules');
const grantsCapability = action => action === 'startTask' || action === 'continueTask';
const queueMs = 300000, minRunMs = 1000;
/** A task for a Bot whose Desktop is off waits this long for it: a person mentioned the Bot, and the message is not lost to a closed laptop. */
const hostWaitMs = 24 * 60 * 60 * 1000;
export const botId = parts => `bot_${hash(parts).slice(0, 60)}`;
const questionIds = (taskId, waitId) => ({ messageId: botId([taskId, waitId, 'question']), changeId: botId([taskId, waitId, 'question-change']) });
const contains = (audience, identity) => audience.mode === 'team'
  || (audience.mode === 'listed' && audience.members.some(member => same(member, identity)));
const deny = (status, code) => { throw new SharedBotError(status, code); };
export class SharedBotError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}
function identityPermitted(bot, identity) { return bot && sharedBotPermits(bot.identity, identity); }
// Only an individual maintainer's detail view reads persona grants. Keep other grants out of directory pages.
const directoryFields = [
  'identity', 'name', 'description', 'examples', 'quotas', 'lastHandoverRevision', 'transfer', 'sharedList', 'autoReply',
  'scope', 'acceptDelegation', 'acceptFrom', 'delegateTo', 'delegation',
];
export function ownerOf(bot, identity) { return bot && same(bot.identity.maintainer, identity); }
/** The runtime's name of the list write; the ledger entry of a list write must carry it. */
const listWriteTool = 'TeamListWrite', listItemLimit = 500, listBytes = 48 * 1024;
/** How many of a list's latest revisions are kept, and how many one history page carries. */
const listHistoryKept = 200, listHistoryPage = 20;
const listView = list => ({ dataRevision: list.dataRevision, items: list.items.map(({ itemId, text, done }) => ({ itemId, text, done })) });
/** The list after one write, or why nothing is saved. A write is all of its changes or none of them. */
function applyListChanges(list, { expectedDataRevision, changes }, author, now) {
  if (list.dataRevision !== expectedDataRevision) return { error: 'DATA_REVISION_CONFLICT' };
  let items = list.items, nextItem = list.nextItem;
  // What the revision says happened: each change with the item it touched as it was before.
  const log = [];
  for (const change of changes) {
    if (change.op === 'add') {
      const itemId = `item_${String(nextItem).padStart(4, '0')}`;
      items = [...items, { itemId, text: change.text.trim(), done: false, updatedBy: author, updatedAt: now }];
      log.push({ op: 'add', itemId, text: change.text.trim() });
      nextItem += 1;
    } else {
      const before = items.find(item => item.itemId === change.itemId);
      if (!before) return { error: 'LIST_ITEM_REQUIRED' };
      log.push({ op: change.op, itemId: change.itemId, ...(change.text === undefined ? {} : { text: change.text.trim() }),
        ...(change.done === undefined ? {} : { done: change.done }), before: { text: before.text, done: before.done } });
      items = change.op === 'remove' ? items.filter(item => item.itemId !== change.itemId)
        : items.map(item => item.itemId !== change.itemId ? item : { ...item, ...(change.text === undefined ? {} : { text: change.text.trim() }),
          ...(change.done === undefined ? {} : { done: change.done }), updatedBy: author, updatedAt: now });
    }
  }
  // The whole list is one tool result for the Bot, so it is bounded in bytes as well as in items.
  if (items.length > listItemLimit || Buffer.byteLength(JSON.stringify(items.map(({ itemId, text, done }) => ({ itemId, text, done }))), 'utf8') > listBytes) return { error: 'LIST_LIMIT' };
  return { list: { ...list, dataRevision: list.dataRevision + 1, items, nextItem, updatedAt: now }, log };
}
/** Save one applied write as the list's next revision, and let the oldest kept one go. */
function recordListRevision(tx, listRef, list, log, author, operationId, now) {
  const revisions = listRef.collection('revisions'), id = revision => String(revision).padStart(10, '0');
  tx.create(revisions.doc(id(list.dataRevision)), { schemaVersion: 1, dataRevision: list.dataRevision, parentRevision: list.dataRevision - 1,
    operationId, author, changes: log, createdAt: now });
  if (list.dataRevision > listHistoryKept) tx.delete(revisions.doc(id(list.dataRevision - listHistoryKept)));
}
async function recentScheduleMessage(tx, conversation, postId) {
  const messages = conversation.ref.collection('messages');
  const latest = postId ? messages.where('postId', '==', postId).orderBy('seq', 'desc')
    : messages.where('seq', '==', conversation.get('lastSeq'));
  const message = (await tx.get(latest.limit(1))).docs[0] ?? (postId ? await tx.get(messages.doc(postId)) : undefined);
  if (!message?.exists) throw new SharedBotError(503, 'MESSAGE_GAP');
  return message;
}

function scheduleMessageEndpoint(message) {
  return { messageId: message.id, changeId: message.get('changeId'), messageSeq: message.get('seq') };
}

export function taskView(task, now) {
  const deadline = task.deadline;
  const over = deadline <= now;
  // A held reply whose time is up is declined, whether or not the job that ends it has run.
  const state = over && task.state === 'awaiting_approval' ? (task.unverifiedOperations > 0 ? 'needs_reconciliation' : 'declined') : over && ['queued', 'waiting'].includes(task.state) ? 'expired'
    // A run the host never closed: with an operation of unknown outcome it must be checked by a person; a cancelled one
    // ends as cancelled, not interrupted, because nothing can be published after the deadline.
    : over && task.state === 'running' ? (task.unverifiedOperations > 0 ? 'needs_reconciliation' : task.cancelRequestedAt ? 'cancelled' : 'interrupted') : task.state;
  return { taskId: task.taskId, conversationId: task.conversationId, sharedBotId: task.sharedBotId,
    requester: task.requester, state, createdAt: task.createdAt, deadline,
    epoch: task.epoch, activeSpentMs: task.activeSpentMs,
    ...(task.mediaUnsupported ? { mediaUnsupported: true } : {}),
    ...(task.fileInputLimited ? { fileInputLimited: true } : {}),
    ...(task.cancelRequestedAt ? { cancelRequestedAt: task.cancelRequestedAt } : {}),
    ...(task.unverifiedOperations > 0 ? { unverifiedOperations: task.unverifiedOperations } : {}),
    ...(state === 'waiting' ? { wait: { waitId: task.currentWaitId, kind: task.currentWaitKind ?? 'human_input', recipient: task.requester,
      // A wait for another Bot's reply is over for the waiting task when its own time is, while the task itself stays a day (`currentWaitUntil`).
      expiresAt: task.currentWaitUntil ?? task.deadline, messageId: questionIds(task.taskId, task.currentWaitId).messageId,
      ...(task.currentDelegation ? { delegation: task.currentDelegation } : {}) } } : {}),
    // A task another Bot asked for says whose work it is part of: `chain` runs from the Bot the person asked to this one.
    ...(task.delegation ? { delegation: task.delegation } : {}),
    ...(task.replyId ? { replyId: task.replyId } : {}), ...(task.artifactId ? { artifactId: task.artifactId } : {}),
    ...(task.usage ? { usage: task.usage } : {}), ...(task.optional ? { optional: true } : {}),
    // Sent while the Bot's Desktop was off (rule 6): until it first starts, the task waits for the Desktop for a day, and members are told so.
    ...(state === 'queued' && task.hostWait && !task.epoch ? { hostWait: true } : {}) };
}
/** A queued task for one Bot, admitted in the transaction that writes its trigger message. */
/**
 * Who lists a task, stored so `listTasks` can query it: `asked` (anyone asked the Bot: its Chat and its requester list it), `hidden` (an
 * unasked run in a group or channel, listed by nobody) and `shown` (such a run that posted a reply or needs checking: its Chat lists it).
 */
function queuedTask({ sharedBotId, taskId, conversationId, messageId, changeId, seq, requester, channelGeneration, bot, lockUntil, now, optional, visibility, offline, roundId, addressed, coMentioned }) {
  return { schemaVersion: 1, executionVersion: 2, sharedBotId, taskId, conversationId, messageId, changeId, messageSeq: seq,
    requester, ...(channelGeneration === undefined ? {} : { channelGeneration }), botRevision: bot.identity.revision, deploymentId: bot.identity.activeDeploymentId, maintainer: bot.identity.maintainer,
    state: 'queued', createdAt: now, deadline: Math.max(now, lockUntil) + (offline ? hostWaitMs : queueMs), inputGrantIds: bot.grants.map(g => g.grantId),
    epoch: 0, attemptStartedAt: 0, activeBudgetMs: 300000, activeSpentMs: 0, physicalDispatchesSpent: 0,
    rootTaskId: taskId, operationCount: 0, unverifiedOperations: 0, ...(optional ? { optional: true } : {}), visibility, ...(offline ? { hostWait: true } : {}),
    // The round it is a candidate of; whether a person spoke to the Bot in it (a reply to it, its name); the other Bots a message asked beside it.
    ...(roundId ? { roundId } : {}), ...(addressed ? { addressed: true } : {}), ...(coMentioned?.length ? { coMentioned } : {}) };
}
/** A hidden task that now has a reply in its Chat, or an action someone has to check, is listed from then on. */
const shown = (task, replyId, state) => task.visibility === 'hidden' && (replyId || state === 'needs_reconciliation') ? { visibility: 'shown' } : {};
/** An optional task in a group or channel: nobody there asked its Bot, so what the Bot does not say is not shown. */
const unasked = (task, conversation) => task.optional === true && conversation?.kind !== 'bot_dm';

function channelAudienceOf(source) {
  return { readers: source.readers, channelReaders: source.channelReaders };
}
function memberGenerations(readers) {
  const generations = new Map();
  for (const reader of readers) {
    if (!memberSchema.safeParse(reader).success || generations.has(reader.uid)) deny(403, 'TASK_REVOKED');
    generations.set(reader.uid, reader.generation);
  }
  return generations;
}
function intersectMembers(first, second) {
  const generations = memberGenerations(second);
  return first.filter(reader => memberSchema.safeParse(reader).success && generations.get(reader.uid) === reader.generation);
}
function intersectChannelAudiences(first, second) {
  if (!first) return channelAudienceOf(second);
  return {
    readers: intersectMembers(first.readers, second.readers),
    channelReaders: intersectMembers(first.channelReaders, second.channelReaders),
  };
}
function currentChannelReaders(channel, liveReaders, audience) {
  const generations = memberGenerations(audience.channelReaders);
  const participants = new Set(channel.participants);
  return intersectMembers(liveReaders, audience.readers).filter(reader =>
    generations.get(reader.uid) === activeChannelGeneration(channel, reader.uid, participants));
}
function chatSessionRef(team, task) {
  return team.collection('chatSessionPartitions').doc(hash([task.sharedBotId, task.conversationId]));
}

export async function recallProtectedAnswer(tx, team, conversationId, messageId, message, now) {
  if (!message.restrictedReply || !message.waitId || !message.artifactId) return () => {};
  const artifactRef = team.collection('artifacts').doc(message.artifactId);
  const taskRef = team.collection('tasks').doc(message.sourceTaskId);
  const [artifact, taskDoc] = await tx.getAll(artifactRef, taskRef);
  const task = taskDoc.data();
  if (!artifact.get('readOnly') || artifact.get('sourceMessageId') !== messageId
    || artifact.get('conversationId') !== conversationId || artifact.get('taskId') !== taskRef.id || !task)
    deny(409, 'SOURCE_CHANGED');
  const consumed = task.protectedAnswerIds?.includes(artifact.id);
  const ends = consumed && ['queued', 'waiting', 'awaiting_approval'].includes(task.state);
  const lockRef = ends ? team.collection('chatExecutionLocks').doc(hash([task.sharedBotId, conversationId])) : undefined;
  const lock = lockRef ? await tx.get(lockRef) : undefined;
  return () => {
    tx.update(artifactRef, { revokedAt: now });
    if (!consumed) return;
    if (task.state === 'running') tx.update(taskRef, { cancelRequestedAt: now });
    if (ends) {
      tx.update(taskRef, { state: 'cancelled', finishedAt: now, resume: FieldValue.delete() });
      if (lock?.get('taskId') === taskRef.id) tx.delete(lockRef);
      if (task.state === 'awaiting_approval') tx.delete(team.collection('heldReplies').doc(taskRef.id));
    }
    tx.set(team.collection('signals').doc(task.sharedBotId), { updatedAt: FieldValue.serverTimestamp() });
  };
}

// Only the admitted, explicitly addressed human turn can manage plans. A timed run carries its
// own instruction independently of the last real message used as its history watermark.
function scheduleContext(task, deployment) {
  if (task.scheduledOccurrence) return { scheduledOccurrence: task.scheduledOccurrence };
  if (task.scheduleManagement && deployment.chatSchedules === true) return { scheduleManagement: task.scheduleManagement };
  return {};
}

const scheduleCommand = /^\s*\/(?:cron|schedule)(?=\s|$)/iu;
function startsScheduleCommand(text, botName) {
  if (scheduleCommand.test(text)) return true;
  const value = text.trimStart(), mention = '@' + botName;
  return Boolean(botName && value.slice(0, mention.length).toLowerCase() === mention.toLowerCase()
    && /^\s/u.test(value.slice(mention.length)) && scheduleCommand.test(value.slice(mention.length)));
}
// Scheduling language is a hint for optional DM triage. Only slash commands
// identify a schedule request before the human message is committed.
export function explicitScheduleRequest(text) {
  if (scheduleCommand.test(text)) return true;
  if (/(?:创建|建立|新增|查看|列出|暂停|恢复|取消|停止|调整|調整|修改|显示|暫停|恢復).{0,12}(?:周期任务|週期任務|定时任务|定時任務|定时计划|排程)|\b(?:create|show|list|change|pause|resume|cancel|stop)\b.{0,24}\b(?:schedules?|scheduled tasks?|recurring (?:tasks?|reports?|reminders?))\b/iu.test(text)) return true;
  const calendarInstruction = /(?:每(?:个|個)?(?:工作日|星期|天|日|周|週|月|年|隔|小时|小時|分钟|分鐘)|毎(?:日|週|月)|매(?:일|주|월)).{0,80}(?:发送|發送|发给|發給|汇总|彙總|总结|總結|整理|提醒|推送|发.{0,5}(?:日报|周报|进展)|發.{0,5}(?:日報|週報|進展)|送って|送信|報告|まとめて|集計|보내|요약|알려)/iu;
  if (calendarInstruction.test(text)) return true;
  const cadence = /\bevery\s+(?:(?:\d+|other|working)\s+)?(?:minutes?|hours?|days?|weeks?|months?|weekdays?|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b|\b(?:daily|weekly|monthly|hourly|weekdays)\b(?=\s*(?:$|[,.!]|at\b|on\b))/iu;
  return cadence.test(text) && /\b(?:send|post|summari[sz]e|remind|check|publish|run)\b/iu.test(text);
}

async function requestQuota(tx, team, requester, bots, now, delegation) {
  if (!bots.length) return () => {};
  const day = nowDay(now);
  const memberKey = team.parent.id === 'services' ? serviceMemberQuotaId(day, requester.uid)
    : hash([day, 'member', requester.uid, requester.generation]);
  const keys = [hash([day, 'team']), delegation ? hash([day, 'delegation', delegation.quotaOwner])
    : memberKey, ...bots.map(bot => hash([day, 'bot', bot.identity.sharedBotId]))];
  const limits = [Math.min(...bots.map(bot => bot.quotas.team)), delegation?.dailyLimit ?? Math.min(...bots.map(bot => bot.quotas.member)),
    ...bots.map(bot => bot.quotas.bot)];
  const rows = await tx.getAll(...keys.map(key => team.collection('requestQuotas').doc(key)));
  const used = rows.map((row, index) => (row.get('used') ?? 0) + (index < 2 ? bots.length : 1));
  if (used.some((count, index) => count > limits[index])) deny(429, 'REQUEST_QUOTA_EXCEEDED');
  return () => { for (const [index, row] of rows.entries()) tx.set(row.ref, { day, used: used[index], limit: limits[index] }); };
}

async function readableTaskConversations(tx, team, tasks, uid, fields = []) {
  const ids = new Set(tasks.map(task => task.get('conversationId')));
  const chats = new Map();
  if (ids.size) {
    const refs = Array.from(ids, id => team.collection('conversations').doc(id));
    const documents = await tx.getAll(...refs, { fieldMask: ['memberUids', ...fields] });
    for (const doc of documents) {
      if (doc.get('memberUids')?.includes(uid)) chats.set(doc.id, doc.data());
    }
  }
  return chats;
}

/** Execution 2 only. This store reuses the Team membership and message database;
 * all admission/receipt/quota changes commit with their human message. It never
 * interprets old requests or reads old run/trigger collections. */
export class SharedBotsStore {
  constructor(db, clock = Date.now, { validationView } = {}) { this.db = db; this.clock = clock; this.validationView = validationView; }
  async execute(user, raw, datasetShare, pageAuthority, visualizationOutput) {
    // The scope a command works in is a Team or a hosted Bot service. The two never mix: a command names exactly one,
    // and nothing below falls back from one to the other.
    const service = raw?.serviceId !== undefined;
    const command = (service ? serviceBotCommand : sharedBotCommand).parse(raw);
    const { generation, action, payload: p } = command;
    const scheduleRead = action === 'listChatSchedules' || (action === 'hostChatSchedule' && p.action === 'list');
    const directRead = scheduleRead || ['listSharedBots', 'listHostTasks', 'getHostTask', 'checkTask', 'validateTask'].includes(action)
      || (!service && action === 'readAttachmentParts' && (p.metadataOnly || p.previewOnly));
    const scheduleWrite = !scheduleRead && ['hostChatSchedule', 'changeChatSchedule'].includes(action);
    if ((datasetShare || pageAuthority) && (service || action !== 'submit')) deny(400, 'INVALID_INPUT');
    if (visualizationOutput && (service || action !== 'completeTask')) deny(400, 'INVALID_INPUT');
    // A heartbeat renews the same deployment lease. A separate, permanent
    // operation receipt would grow while the host is idle.
    const useReceipt = !directRead && action !== 'heartbeatDeployment' && action !== 'claimReplyVoice';
    const requestDigest = !useReceipt ? undefined : hash(datasetShare ? { command, datasetShare }
      : visualizationOutput ? { command, artifactIntent: visualizationOutput.intent } : command);
    return this.db.runTransaction(async tx => {
      const now = this.clock();
      const team = service ? serviceScope.root(this.db, command.serviceId) : this.db.doc(`teams/${command.teamId}`);
      const receiptRef = !useReceipt ? undefined : team.collection('executionReceipts').doc(hash([user.uid, generation, command.commandId]));
      const [teamDoc, selfDoc, receiptDoc] = await tx.getAll(team, team.collection('members').doc(user.uid), ...(receiptRef ? [receiptRef] : []));
      const self = selfDoc.data(), receipt = receiptDoc?.data();
      if (service) serviceScope.check(teamDoc.data(), self, user.uid);
      else if (teamDoc.data()?.state !== 'active' || !self) deny(403, 'MEMBERSHIP_REQUIRED');
      if (self.generation !== generation) deny(409, 'STALE_MEMBERSHIP');
      const identity = memberIdentity(user.uid, self);
      if (pageAuthority) await pageAuthority(tx);
      if (receipt) {
        if (receipt.requestDigest !== requestDigest) deny(409, 'COMMAND_ID_CONFLICT');
        // A start/continue grant is an unrepeatable capability, never a replayable receipt.
        if (grantsCapability(action) && receipt.granted === true) return { execute: false, taskId: p.taskId };
        // Reads recheck current ACL below; a cached read receipt must not bypass revocation.
        // Reopening an upload reports its current state and committed part indices.
        if (!liveReceiptActions.has(action) && !grantsCapability(action) && !readActions.has(action)) return receipt.response;
      }
      const teamDirectory = !service && teamDoc.data().kind !== 'pair';
      const verified = { root: teamDoc, member: selfDoc };
      // Share the service admission reads with the ledger only inside this transaction attempt.
      const reader = service && (action === 'createConversation' || action === 'submit') ? batchDocumentReads(tx, [teamDoc, selfDoc]) : tx;
      const context = { tx, reader, team, self, identity, user, command, now, service, teamDirectory, datasetShare, fromPage: Boolean(pageAuthority), visualizationOutput, verified,
        replayed: Boolean(receipt), receipt };
      // A service takes only the commands its scope lists and applies its own gates; what it returns runs after the command.
      const leave = service ? await serviceScope.enter({ tx, reader, root: team, service: teamDoc.data(), self, identity, action, payload: p, now,
        liveState: task => taskView(task, now).state }) : undefined;
      let response;
      if (action === 'createConversation') {
        // A friendship's pair team (docs/FRIENDS.md) holds its friend chat and one Bot DM per shared Bot, never a group or channel.
        if (teamDoc.data().kind === 'pair' && p.kind !== 'bot_dm') deny(400, 'PAIR_TEAM');
        const prepared = await prepareSharedConversation(tx, team, identity, p, reader);
        prepared.write(); response = { conversationId: p.conversationId, readers: prepared.record.memberUids };
      }
      else if (action === 'publishSharedBot') response = await this.publish(context);
      else if (action === 'listSharedBots') response = await this.directory(context);
      else if (action === 'deleteSharedBot' && teamDirectory) response = await this.deleteBot(context);
      else if (action === 'pauseSharedBot') response = await this.pause(context);
      else if (action === 'putTransferPart') response = await this.putTransferPart(context);
      else if (action === 'offerTransfer') response = await this.offerTransfer(context);
      else if (action === 'acceptTransfer') response = await this.acceptTransfer(context);
      else if (action === 'readTransferPart') response = await this.readTransferPart(context);
      else if (action === 'completeTransfer') response = await this.completeTransfer(context);
      else if (action === 'endTransfer') response = await this.endTransfer(context);
      else if (action === 'getTransfer') response = await this.getTransfer(context);
      else if (action === 'heartbeatDeployment') response = await this.heartbeat(context);
      else if (action === 'activateDeployment') response = await this.activate(context);
      else if (action === 'publishChannelMessage') response = await this.publishChannelMessage(context);
      else if (action === 'submit') response = await this.submit(context);
      else if (action === 'listChatSchedules' && !service) response = await applyChatSchedule(tx, team,
        { identity, conversationId: p.conversationId, channelGeneration: p.channelGeneration, input: { ...p, action: 'list' }, now, verified });
      else if (action === 'changeChatSchedule' && !service) {
        const { conversationId, channelGeneration, ...input } = p;
        response = await applyChatSchedule(tx, team, { identity, conversationId, channelGeneration, input, commandId: command.commandId, now, verified });
      }
      else if (action === 'hostChatSchedule' && !service) response = await this.hostChatSchedule(context);
      else if (action === 'claimChatSchedule' && !service) {
        const { bot, deployment } = await this.checkHost(tx, team, identity, p);
        if (deployment.chatSchedules !== true) deny(409, 'CHAT_SCHEDULE_HOST_UNSUPPORTED');
        response = receipt ? { ...receipt.response, now }
          : await claimChatSchedule(tx, team, { store: this, bot, deployment, maintainer: selfDoc, payload: p, now, root: teamDoc });
      }
      else if (action === 'failScheduledPreparation' && !service) {
        const { deployment } = await this.checkHost(tx, team, identity, p);
        if (deployment.chatSchedules !== true) deny(409, 'CHAT_SCHEDULE_HOST_UNSUPPORTED');
        const task = await tx.get(team.collection('tasks').doc(p.taskId));
        if (task.get('deploymentId') !== p.deploymentId || !task.get('scheduledOccurrence')) deny(404, 'TASK_REQUIRED');
        context.scheduledReceipt = true;
        response = await failScheduledPreparation(tx, team, task, p.failure, now);
      }
      else if (action === 'listHostTasks') response = await this.hostTasks(context);
      else if (action === 'getHostTask') response = await this.hostTask(context);
      else if (action === 'startTask') response = await this.start(context);
      else if (action === 'continueTask') response = await this.continueRun(context);
      else if (action === 'pauseTask') response = await this.pauseForWait(context);
      else if (action === 'answerWait' || action === 'decideWait') response = await this.answerWait(context);
      else if (action === 'delegateTask') response = await this.delegateTask(context);
      else if (action === 'detachDelegation') response = await detach(this, context);
      else if (action === 'cancelTask') response = await this.cancelTask(context);
      else if (action === 'recordOperation') response = await this.recordOperation(context);
      else if (action === 'settleOperation') response = await this.settleOperation(context);
      else if (action === 'resolveOperation') response = await this.resolveOperation(context);
      else if (action === 'listOperations') response = await this.operations(context);
      else if (action === 'readTaskList') response = await this.taskList(context);
      else if (action === 'writeTaskList') response = await this.writeTaskList(context);
      else if (action === 'readList') response = await this.list(context);
      else if (action === 'writeList') response = await this.writeList(context);
      else if (action === 'listHistory') response = await this.listHistory(context);
      else if (['prepareTask', 'validateTask', 'checkTask'].includes(action)) response = await this.taskContext(context);
      else if (action === 'retryReplyVoice') response = await retryVoice(this, context);
      else if (action === 'claimReplyVoice' || action === 'finishReplyVoice') response = await processVoice(this, context);
      else if (action === 'completeTask') response = await this.complete(context);
      else if (action === 'holdReply') response = await this.complete(context, true);
      else if (action === 'listHeldReplies') response = await listHeldReplies(this, context);
      else if (action === 'approveReply') response = await approveReply(this, context);
      else if (action === 'rejectReply') response = await rejectReply(this, context);
      else if (action === 'getTask' || action === 'listTasks') response = await this.tasks(context);
      else if (action === 'readArtifact') response = await this.artifact(context);
      else if (action === 'listArtifactRevisions') response = await this.artifactRevisions(context);
      else if (action === 'reviseArtifact') response = await this.reviseArtifact(context);
      else if (action === 'setConversationPolicy') response = await this.conversationPolicy(context);
      else if (action === 'setConversationAutoReply') response = await this.conversationAutoReply(context);
      else if (action === 'setConversationBotScope') response = await this.conversationBotScope(context);
      else if (action === 'declineTask') response = await this.decline(context);
      else if (action === 'recordTriage') response = await this.recordTriage(context);
      else if (action === 'bidReply') response = await bidReply(this, context);
      else if (action === 'listTriage') response = await this.triageLog(context);
      else if (action === 'createUpload') response = await createUpload(this, context);
      else if (action === 'putUploadParts') response = await putUploadParts(this, context);
      else if (action === 'finalizeUpload') response = await finalizeUpload(this, context);
      else if (action === 'cancelUpload') response = await cancelUpload(this, context);
      else if (action === 'readAttachmentParts') response = await readAttachmentParts(this, context);
      else if (action === 'revokeAttachment') response = await revokeAttachment(this, context);
      else deny(400, 'INVALID_INPUT');
      leave?.(response);
      if (receiptRef && !readActions.has(action) && !(receipt && (action === 'createUpload' || action === 'claimChatSchedule'
        || action === 'failScheduledPreparation' || scheduleWrite))) {
        const saved = { schemaVersion: 1, requestDigest,
          response: grantsCapability(action) ? { execute: false, taskId: p.taskId }
            : scheduleWrite ? {} : response, at: now,
          // Keep retries through the catch-up and delivery windows. After
          // expiry, the plan version, task epoch and stored result still fence replay.
          ...(action === 'claimChatSchedule' || context.scheduledReceipt ? { expiresAt: new Date(now + 2 * hostWaitMs) } : {}),
          ...(grantsCapability(action) ? { granted: response.execute === true } : {}) };
        // A transient ordering/lock denial pins command identity, but it does
        // not consume the only grant. Only a committed grant does.
        if (receipt) tx.set(receiptRef, saved); else tx.create(receiptRef, saved);
      }
      return response;
    }, directRead || action === 'listHeldReplies' ? { readOnly: true } : { maxAttempts: 20 });
  }
  async publish({ tx, team, identity, command: { payload: p }, now, service, teamDirectory }) {
    // A service's callers do not share Chats with each other: there is nothing to answer unasked.
    if (service && p.autoReply) deny(400, 'AUTO_REPLY_UNSUPPORTED');
    // Nor does a service's Bot reach its publisher's Local Apps or datasets: whoever enters it is not a member of anything of the publisher's.
    if (service && scopeSize(p.scope) > 0) deny(400, 'SCOPE_UNSUPPORTED');
    // Nor does a service's Bot take part in Chats with other Bots: its callers each have a session of their own.
    if (service && (p.delegateTo || (p.acceptDelegation ?? 'none') !== 'none')) deny(400, 'DELEGATION_UNSUPPORTED');
    const ref = team.collection('sharedBots').doc(p.sharedBotId), existing = (await tx.get(ref)).data();
    if (existing && !ownerOf(existing, identity)) deny(403, 'MAINTAINER_REQUIRED');
    if ((existing?.identity.revision ?? 0) !== p.expectedRevision) deny(409, 'BOT_REVISION_CONFLICT');
    if (teamDirectory && !existing && (await tx.get(team.collection('deletedSharedBots').doc(p.sharedBotId))).exists) deny(409, 'BOT_REVISION_CONFLICT');
    // A resource keeps its identity while it stays published: the same revision is the same bytes, changed bytes are the
    // next revision, and a resource that was not in the previous publication starts at 1. Leaving one out revokes it.
    const published = new Map((existing?.grants ?? []).map(grant => [grant.resourceId, grant]));
    const formerPersona = existing?.grants.find(grant => grant.kind === 'persona');
    if (formerPersona && p.inputs.find(input => input.kind === 'persona').resourceId !== formerPersona.resourceId)
      deny(409, 'INPUT_REVISION_CONFLICT');
    for (const input of p.inputs) {
      const before = published.get(input.resourceId);
      if (before ? before.kind !== input.kind || input.revision !== before.revision + (input.digest === before.digest ? 0 : 1)
        : input.revision !== 1) deny(409, 'INPUT_REVISION_CONFLICT');
    }
    const d = p.deployment;
    if (d.sharedBotId !== p.sharedBotId || !same(d.owner, identity) || !d.enabled) deny(400, 'INVALID_DEPLOYMENT');
    const deploymentRef = team.collection('deployments').doc(d.deploymentId);
    const previousDeployment = (await tx.get(deploymentRef)).data();
    if (previousDeployment && (!same(previousDeployment.owner, identity) || previousDeployment.sharedBotId !== p.sharedBotId
      || d.revision <= previousDeployment.revision)) deny(409, 'DEPLOYMENT_REVISION_CONFLICT');
    // A service's Bot is published for whoever holds an entitlement when they ask: its callers are not listed, and are not read here.
    let members = [identity];
    if (!service) {
      const roster = team.collection('members');
      let docs;
      if (p.usePolicy.mode === 'listed') {
        const refs = p.usePolicy.members.map(member => roster.doc(member.uid));
        docs = refs.length ? await tx.getAll(...refs, { fieldMask: ['generation'] }) : [];
      } else {
        docs = (await tx.get(roster.select('generation'))).docs;
      }
      members = docs.filter(doc => doc.exists).map(doc => memberIdentity(doc.id, doc.data()));
    }
    // An offer was made for the revision it names: a new publication ends it.
    const handover = await this.handover(tx, team, existing);
    if (p.usePolicy.mode === 'listed') {
      const generations = new Map(members.map(member => [member.uid, member.generation]));
      if (p.usePolicy.members.some(member => generations.get(member.uid) !== member.generation)) deny(403, 'CURRENT_RECIPIENT_REQUIRED');
    }
    const audience = p.usePolicy.mode === 'all' ? members : p.usePolicy.members;
    // Persona is newly authored for this publication. Named files/Skills retain
    // their narrower source audience; publication cannot declassify private data.
    const grants = p.inputs.map(input => {
      const permitted = input.kind === 'persona' ? audience : audience.filter(member =>
        input.sourceAudience.mode === 'owner' ? same(member, identity) : contains(input.sourceAudience, member));
      return { grantId: hash([p.sharedBotId, p.expectedRevision + 1, input.resourceId]), ...input,
        audience: permitted, usePolicy: p.usePolicy, publisher: identity };
    });
    if (grants.some(grant => audience.some(member => !this.grantPermits(grant, member)))) deny(403, 'INPUT_AUDIENCE_NARROWER');
    const identityRecord = { schemaVersion: 1, sharedBotId: p.sharedBotId, teamId: team.id, maintainer: identity,
      revision: p.expectedRevision + 1, state: 'published', usePolicy: p.usePolicy, activeDeploymentId: d.deploymentId };
    const scope = p.scope ?? emptyScope;
    if (Buffer.byteLength(JSON.stringify({ identity: identityRecord, name: p.name, description: p.description, examples: p.examples ?? [], grants, scope })) > 750000) deny(400, 'PUBLICATION_TOO_LARGE');
    // One data identity per Bot: publishing again never replaces the items.
    const listRef = team.collection('lists').doc(p.sharedBotId), newList = !!p.sharedList && !(await tx.get(listRef)).exists;
    const replaced = existing?.identity.activeDeploymentId;
    const oldRef = replaced && replaced !== d.deploymentId ? team.collection('deployments').doc(replaced) : null;
    const old = oldRef ? (await tx.get(oldRef)).data() : null;
    const reservation = await reserveHost(tx, this.db, identity.uid, d.hostId, p.hostSession);
    if (old?.sharedBotId === p.sharedBotId) tx.update(oldRef, { enabled: false, presenceKey: FieldValue.delete() });
    tx.set(ref, { identity: identityRecord, directoryReaders: directoryReaders(identityRecord),
      name: p.name, description: p.description, examples: p.examples ?? [], grants, quotas: p.quotas,
      ...(existing?.lastHandoverRevision === undefined ? {} : { lastHandoverRevision: existing.lastHandoverRevision }),
      sharedList: p.sharedList ?? null, autoReply: p.autoReply ?? null, scope, publishedAt: now,
      // Which Bots may hand this Bot part of a request, and which it may hand part of one to (Bot v3 B8). Part of the revision, like its scope.
      acceptDelegation: p.acceptDelegation ?? 'none', acceptFrom: p.acceptFrom ?? [], delegateTo: p.delegateTo ?? [], delegation: p.delegation ?? null });
    if (newList) tx.create(listRef, { schemaVersion: 1, listId: p.sharedBotId, dataRevision: 0, items: [], nextItem: 1, updatedAt: now });
    handover.end('cancelled', now, 'republished');
    tx.set(deploymentRef, { ...d, ...reservation, ready: false, onlineUntil: 0 });
    tx.set(team.collection('signals').doc(p.sharedBotId), { updatedAt: FieldValue.serverTimestamp() });
    return { sharedBotId: p.sharedBotId, revision: identityRecord.revision, grantIds: grants.map(g => g.grantId) };
  }
  async directory({ tx, team, identity, now, teamDirectory, command: { payload: p } }) {
    const collection = team.collection('sharedBots'), pageSize = 100;
    let readThrough;
    if (p.hostOnly) {
      const ids = p.sharedBotIds ?? [p.sharedBotId];
      const docs = await tx.getAll(...ids.map(id => collection.doc(id)), {
        fieldMask: ['identity', 'name', 'description', 'lastHandoverRevision'],
      });
      return { bots: docs.flatMap(doc => {
        const b = doc.data();
        if (!b || !ownerOf(b, identity)) return [];
        const { state, revision, maintainer } = b.identity;
        return [{ sharedBotId: doc.id, state, revision, maintainer, restricted: b.identity.usePolicy.mode !== 'all', name: b.name, description: b.description,
          scheduleOwnerSince: b.lastHandoverRevision ?? 0 }];
      }) };
    }
    const visible = [];
    const consider = doc => {
      readThrough ??= doc.readTime?.toMillis();
      if (!doc.exists) return;
      const bot = doc.data(), owned = ownerOf(bot, identity);
      // Paused Bots keep their audience. Drafts and retired Bots are private to the maintainer.
      if (!owned && (!['published', 'paused'].includes(bot.identity.state)
        || (bot.identity.usePolicy.mode !== 'all' && !bot.identity.usePolicy.members.some(value => same(value, identity))))) return;
      const offer = bot.transfer;
      const transfer = offer?.expiresAt > now && (owned || same(offer.to, identity)) ? offer : undefined;
      visible.push({ id: doc.id, bot, owned, transfer });
    };
    if (p.sharedBotId) consider(await tx.get(collection.doc(p.sharedBotId)));
    else if (p.sharedBotIds) (await tx.getAll(...p.sharedBotIds.map(id => collection.doc(id)), { fieldMask: directoryFields })).forEach(consider);
    else {
      const query = collection.where('directoryReaders', 'array-contains-any', ['public', directoryMember(identity)])
        .orderBy('__name__').select(...directoryFields).limit(pageSize + 1);
      // Others' drafts and retired Bots still match the query but are not shown. Read on until a full page is
      // visible or the Bots run out, so a page of hidden Bots never ends the listing early.
      for (let after = p.after; ;) {
        const snapshot = await tx.get(after ? query.startAfter(after) : query);
        readThrough ??= snapshot.readTime?.toMillis();
        const { docs } = snapshot;
        docs.forEach(consider);
        if (visible.length > pageSize || docs.length <= pageSize) break;
        after = docs.at(-1).id;
      }
    }
    const nextCursor = visible.length > pageSize ? visible[pageSize - 1].id : undefined;
    if (nextCursor) visible.length = pageSize;
    if (!visible.length) return { serverNow: now, ...(readThrough ? { readThrough } : {}), bots: [] };
    const memberIds = new Set(visible.flatMap(({ bot, transfer }) => transfer
      ? [bot.identity.maintainer.uid, transfer.to.uid] : [bot.identity.maintainer.uid]));
    // Match submit's actual counters, never their cached limit. Only this membership's counter is read or projected.
    const day = nowDay(now), memberQuotaId = team.parent.id === 'services' ? serviceMemberQuotaId(day, identity.uid)
      : hash([day, 'member', identity.uid, identity.generation]);
    const quotaIds = [hash([day, 'team']), memberQuotaId,
      ...visible.map(({ id }) => hash([day, 'bot', id]))];
    const [deployments, members, counters] = await Promise.all([
      tx.getAll(...visible.map(({ bot }) => team.collection('deployments').doc(bot.identity.activeDeploymentId)), { fieldMask: [
        'enabled', 'executionVersion', 'sharedBotId', 'owner', 'ready', 'onlineUntil', 'checkedAt', 'healthUntil',
        'healthReason', 'capabilities', 'computer', 'instanceId', 'hostId', 'hostGeneration', 'hostSession', 'order',
      ] }),
      tx.getAll(...[...memberIds].map(id => team.collection('members').doc(id)), { fieldMask: ['generation'] }),
      tx.getAll(...quotaIds.map(id => team.collection('requestQuotas').doc(id)), { fieldMask: ['used'] }),
    ]);
    const hostKeys = deployments.map(doc => {
      const d = doc.data();
      return d?.enabled && d.hostId && d.owner?.uid ? hostKey(d.owner.uid, d.hostId) : undefined;
    });
    const refs = [...new Set(hostKeys.filter(Boolean))].map(key => this.db.doc('botHostPresence/' + key));
    const hosts = new Map((refs.length ? await tx.getAll(...refs) : []).map(doc => [doc.id, doc.data()]));
    const memberGenerations = new Map(members.map(doc => [doc.id, doc.get('generation')]));
    const used = index => counters[index].get('used') ?? 0;
    const quotaResetsAt = Date.parse(`${day}T00:00:00.000Z`) + 86400000;
    return { serverNow: now, ...(readThrough ? { readThrough } : {}), ...(nextCursor ? { nextCursor } : {}), bots: visible.map(({ id, bot: b, owned, transfer }, index) => {
      const d = deployments[index].data();
      const activeOwner = memberGenerations.get(b.identity.maintainer.uid) === b.identity.maintainer.generation;
      const activeDeployment = !!d?.enabled && d.executionVersion === 2 && d.sharedBotId === id && same(d.owner, b.identity.maintainer);
      // An offer can only be shown while both original team memberships are current.
      const handover = activeOwner && transfer && memberGenerations.get(transfer.to.uid) === transfer.to.generation
        ? { transferId: transfer.transferId, from: b.identity.maintainer, to: transfer.to, state: transfer.state, expiresAt: transfer.expiresAt }
        : undefined;
      const dailyRemaining = Math.max(0, Math.min(b.quotas.team - used(0), b.quotas.member - used(1), b.quotas.bot - used(index + 2)));
      const freshHealth = Number.isSafeInteger(d?.checkedAt) && d.checkedAt <= now && d?.healthUntil > now;
      // A sibling deployment can keep this machine reachable, never this Bot executable.
      const host = hosts.get(hostKeys[index]);
      const knownHost = activeOwner && activeDeployment && b.identity.state === 'published'
        && Number.isSafeInteger(host?.at) && host.at <= now && Number.isSafeInteger(host.until);
      const hostOnline = knownHost && host.until > now;
      // Preserve the existing execution gate. Projection is advisory; submit's transaction is the admission authority.
      const validSession = currentHost(d, host, now);
      const ready = validSession && activeOwner && b.identity.state === 'published' && activeDeployment && !!d.ready && d.onlineUntil > now;
      const availability = !activeOwner ? 'offline' : b.identity.state === 'paused' ? 'paused' : b.identity.state !== 'published' ? 'offline'
        : !activeDeployment || !validSession ? 'offline' : freshHealth && !d.ready && ['bot', 'runtime', 'model'].includes(d.healthReason) ? 'maintenance'
        : !(d.onlineUntil > now) ? 'offline' : !freshHealth ? 'unverified'
        : dailyRemaining === 0 ? 'quota_exhausted' : 'ready';
      // A member must refresh even if a host stops reporting while unhealthy. Expose only the safe expiry, not its cause.
      const executionExpiry = availability === 'maintenance' ? d.healthUntil
        : ['ready', 'quota_exhausted', 'unverified'].includes(availability)
          ? Math.min(d.onlineUntil, quotaResetsAt, ...(freshHealth ? [d.healthUntil] : [])) : undefined;
      const statusExpiresAt = hostOnline ? Math.min(host.until, executionExpiry ?? Infinity) : executionExpiry;
      const persona = p.sharedBotId && activeOwner && owned ? b.grants.find(grant => grant.kind === 'persona') : undefined;
      return { sharedBotId: id, name: b.name, description: b.description, revision: b.identity.revision,
        ...(persona ? { persona: { resourceId: persona.resourceId, revision: persona.revision, digest: persona.digest } } : {}),
        permitted: activeOwner && identityPermitted(b, identity), ready, availability, dailyRemaining, quotaResetsAt, examples: b.examples ?? [],
        ...(knownHost ? { hostOnline } : {}),
        ...(statusExpiresAt === undefined ? {} : { statusExpiresAt }),
        ...(activeDeployment && typeof d.capabilities?.durableWait === 'boolean' && typeof d.capabilities?.writeOperations === 'boolean'
          ? { capabilities: { durableWait: d.capabilities.durableWait, writeOperations: d.capabilities.writeOperations, delegation: d.capabilities.delegation === true } } : {}),
        ...(teamDirectory && activeOwner && activeDeployment && d.computer ? { computer: d.computer } : {}),
        maintainer: b.identity.maintainer, usePolicy: b.identity.usePolicy, state: b.identity.state,
        onlineUntil: validSession ? d?.onlineUntil ?? 0 : 0, quotas: b.quotas, ...(b.sharedList ? { sharedList: { title: b.sharedList.title, ...(b.sharedList.approval === 'requester' ? { approval: 'requester' } : {}) } } : {}),
        ...(b.autoReply ? { autoReply: { daily: b.autoReply.daily } } : {}),
        ...(scopeSize(b.scope) ? { scope: b.scope } : {}),
        ...(b.acceptDelegation && b.acceptDelegation !== 'none' ? { acceptDelegation: b.acceptDelegation, ...(b.acceptFrom?.length ? { acceptFrom: b.acceptFrom } : {}) } : {}),
        ...(b.delegateTo?.length ? { delegateTo: b.delegateTo, delegation: { daily: b.delegation.daily } } : {}),
        ...(handover ? { transfer: handover } : {}),
        ...(owned && d ? { instanceId: d.instanceId, scheduleOwnerSince: b.lastHandoverRevision ?? 0 } : {}) };
    }) };
  }
  async pause({ tx, team, identity, command: { payload: p }, now }) {
    const ref = team.collection('sharedBots').doc(p.sharedBotId), bot = (await tx.get(ref)).data();
    if (!ownerOf(bot, identity)) deny(403, 'MAINTAINER_REQUIRED');
    if (bot.identity.revision !== p.expectedRevision) deny(409, 'BOT_REVISION_CONFLICT');
    return this.pausePublication(tx, team, ref, bot, now);
  }
  /** Callers verify the actor, maintainer and revision before applying the same team-sharing stop. */
  async pausePublication(tx, team, ref, bot, now) {
    const revision = bot.identity.revision + 1, handover = await this.handover(tx, team, bot);
    if (bot.identity.activeDeploymentId) {
      const deployment = team.collection('deployments').doc(bot.identity.activeDeploymentId);
      if ((await tx.get(deployment)).exists) tx.update(deployment, { presenceKey: FieldValue.delete() });
    }
    tx.update(ref, { 'identity.state': 'paused', 'identity.revision': revision, transfer: FieldValue.delete(),
      transferDraft: FieldValue.delete(), sourceRevision: FieldValue.delete() });
    handover.end('cancelled', now, 'paused');
    tx.set(team.collection('signals').doc(ref.id), { updatedAt: FieldValue.serverTimestamp() });
    return { sharedBotId: ref.id, revision };
  }
  async deleteBot({ tx, team, identity, command: { payload: p }, now }) {
    const ref = team.collection('sharedBots').doc(p.sharedBotId), bot = (await tx.get(ref)).data();
    if (!ownerOf(bot, identity)) deny(403, 'MAINTAINER_REQUIRED');
    if (bot.identity.revision !== p.expectedRevision) deny(409, 'BOT_REVISION_CONFLICT');
    const deploymentRef = team.collection('deployments').doc(bot.identity.activeDeploymentId);
    const [deployment, handover] = await Promise.all([tx.get(deploymentRef), this.handover(tx, team, bot)]);
    const revision = p.expectedRevision + 1;
    // Keep the ID reserved for existing conversations and prevent a stale publisher from recreating the Bot.
    tx.create(team.collection('deletedSharedBots').doc(p.sharedBotId), { revision, deletedAt: now });
    tx.delete(ref);
    if (deployment.data()?.sharedBotId === p.sharedBotId) {
      tx.update(deploymentRef, { enabled: false, presenceKey: FieldValue.delete(), ready: false, onlineUntil: 0, computer: FieldValue.delete() });
    }
    handover.end('cancelled', now, 'deleted');
    tx.set(team.collection('signals').doc(p.sharedBotId), { updatedAt: FieldValue.serverTimestamp() });
    return { sharedBotId: p.sharedBotId, revision };
  }
  /** Change handover authority without reading or deleting package bytes. */
  async handover(tx, team, bot) {
    const ref = bot?.transfer ? team.collection('transfers').doc(bot.transfer.transferId) : undefined, record = ref ? (await tx.get(ref)).data() : undefined;
    return { ref, record,
      end(state, now, reason) {
        if (record && openTransfer(record.state)) tx.update(ref, { state, endedAt: now, ...(reason ? { reason } : {}) });
      } };
  }
  /** What a handover has come to. An open one stands only while the Bot is still the one offered, by and to the same two memberships, and the offer has not run out. */
  async transferState(tx, team, t, bot, now) {
    if (!openTransfer(t.state)) return t.state;
    if (t.expiresAt <= now) return 'expired';
    const [from, to] = await tx.getAll(team.collection('members').doc(t.from.uid), team.collection('members').doc(t.to.uid));
    return bot?.transfer?.transferId === t.transferId && bot.identity.revision === t.botRevision && ownerOf(bot, t.from)
      && from.data()?.generation === t.from.generation && to.data()?.generation === t.to.generation ? t.state : 'void';
  }
  transferView(t, state, bot) {
    return { transferId: t.transferId, sharedBotId: t.sharedBotId, from: t.from, to: t.to, state, botRevision: t.botRevision,
      offeredAt: t.offeredAt, expiresAt: t.expiresAt, parts: t.parts, packageDigest: t.packageDigest, manifest: t.manifest,
      ...(bot ? { name: bot.name, description: bot.description } : {}), ...(t.reason ? { reason: t.reason } : {}),
      ...(t.newRevision ? { newRevision: t.newRevision } : {}) };
  }
  /** Each Bot has eight staging slots. Unreadable and abandoned parts expire independently. */
  async putTransferPart({ tx, team, identity, command: { payload: p }, now }) {
    const botRef = team.collection('sharedBots').doc(p.sharedBotId);
    const [botDoc, sealed] = await tx.getAll(botRef, team.collection('transfers').doc(p.transferId));
    const bot = botDoc.data();
    if (!ownerOf(bot, identity)) deny(403, 'MAINTAINER_REQUIRED');
    if (sealed.exists) deny(409, 'TRANSFER_SEALED');
    if (bot.identity.state !== 'published') deny(409, 'BOT_PAUSED');
    const offer = await this.handover(tx, team, bot);
    if (offer.record && openTransfer(await this.transferState(tx, team, offer.record, bot, now))) deny(409, 'TRANSFER_PENDING');
    let draft = bot.transferDraft;
    if (draft?.transferId !== p.transferId) {
      if (p.index !== 0) deny(409, 'TRANSFER_PACKAGE_REQUIRED');
      draft = { transferId: p.transferId, expiresAt: now + transferDraftMs };
      tx.update(botRef, { transferDraft: draft });
    }
    if (draft.expiresAt <= now) deny(409, 'TRANSFER_ENDED');
    // A draft may be sealed until its deadline, then stay offered for seven days.
    tx.set(transferPart(botRef, p.index), { transferId: p.transferId, index: p.index, data: p.data,
      expiresAt: new Date(draft.expiresAt + transferMs) });
    return { index: p.index };
  }
  /**
   * The maintainer offers the Bot to another member. Nothing changes for the people who use it: the Bot stays with its
   * maintainer until the other member has accepted and published it from their own computer. The new maintainer receives
   * every published input, so they must already be in each one's audience; a handover never widens it.
   */
  async offerTransfer({ tx, team, identity, command: { payload: p }, now }) {
    const botRef = team.collection('sharedBots').doc(p.sharedBotId), ref = team.collection('transfers').doc(p.transferId);
    const [botDoc, toDoc, existing] = await tx.getAll(botRef, team.collection('members').doc(p.to.uid), ref), bot = botDoc.data();
    if (!ownerOf(bot, identity)) deny(403, 'MAINTAINER_REQUIRED');
    if (bot.identity.revision !== p.expectedRevision) deny(409, 'BOT_REVISION_CONFLICT');
    if (bot.identity.state !== 'published') deny(409, 'BOT_PAUSED');
    if (p.to.uid === identity.uid || toDoc.data()?.generation !== p.to.generation) deny(403, 'CURRENT_RECIPIENT_REQUIRED');
    if (!identityPermitted(bot, p.to) || bot.grants.some(grant => !this.grantPermits(grant, p.to))) deny(403, 'INPUT_GRANT_REQUIRED');
    const previous = await this.handover(tx, team, bot);
    if (existing.exists) {
      // The same offer again (its answer was lost) changes nothing; the id cannot be used for another one.
      const t = existing.data();
      if (!same([t.from, t.to, t.botRevision, t.packageDigest], [identity, p.to, p.expectedRevision, p.packageDigest])) deny(409, 'TRANSFER_ID_CONFLICT');
      return this.transferView(t, await this.transferState(tx, team, t, bot, now), bot);
    }
    // One offer at a time; an earlier one that ran out or lost a party no longer stands.
    if (previous.record && openTransfer(await this.transferState(tx, team, previous.record, bot, now))) deny(409, 'TRANSFER_PENDING');
    if (bot.transferDraft?.transferId !== p.transferId || bot.transferDraft.expiresAt <= now)
      deny(409, 'TRANSFER_PACKAGE_REQUIRED');
    const slots = await tx.getAll(...Array.from({ length: 8 }, (_, index) => transferPart(botRef, index)));
    const mine = slots.filter(doc => doc.get('transferId') === p.transferId);
    if (mine.length !== p.parts || mine.some((doc, index) => doc.data().index !== index)) deny(409, 'TRANSFER_PACKAGE_REQUIRED');
    const digest = createHash('sha256'); for (const doc of mine) digest.update(Buffer.from(doc.data().data, 'base64'));
    if (digest.digest('hex') !== p.packageDigest) deny(409, 'TRANSFER_PACKAGE_MISMATCH');
    const t = { schemaVersion: 1, transferId: p.transferId, sharedBotId: p.sharedBotId, from: identity, to: p.to, botRevision: bot.identity.revision,
      state: 'offered', offeredAt: now, expiresAt: now + transferMs, parts: p.parts, packageDigest: p.packageDigest,
      manifest: bot.grants.map(({ resourceId, revision, digest: contentDigest, kind }) => ({ resourceId, revision, digest: contentDigest, kind })) };
    // An earlier offer that came to nothing ends here.
    if (previous.record && openTransfer(previous.record.state)) tx.update(previous.ref, { state: 'cancelled', endedAt: now, reason: 'replaced' });
    tx.create(ref, t);
    tx.update(botRef, { transfer: { transferId: t.transferId, to: t.to, state: 'offered', expiresAt: t.expiresAt },
      transferDraft: FieldValue.delete() });
    tx.set(team.collection('signals').doc(p.sharedBotId), { updatedAt: FieldValue.serverTimestamp() });
    return this.transferView(t, 'offered', bot);
  }
  /** A handover with its Bot, for one of its two parties. */
  async transfer(tx, team, identity, transferId) {
    const ref = team.collection('transfers').doc(transferId), t = (await tx.get(ref)).data();
    if (!t) deny(404, 'TRANSFER_REQUIRED');
    if (!same(t.from, identity) && !same(t.to, identity)) deny(403, 'TRANSFER_PARTY_REQUIRED');
    const botRef = team.collection('sharedBots').doc(t.sharedBotId), bot = (await tx.get(botRef)).data();
    return { ref, t, botRef, bot };
  }
  async getTransfer({ tx, team, identity, command: { payload: p }, now }) {
    const { t, bot } = await this.transfer(tx, team, identity, p.transferId);
    return this.transferView(t, await this.transferState(tx, team, t, bot, now), bot);
  }
  /** The member the Bot was offered to takes it on. The Bot is theirs only once they have published it (`completeTransfer`). */
  async acceptTransfer({ tx, team, identity, command: { payload: p }, now }) {
    const { ref, t, botRef, bot } = await this.transfer(tx, team, identity, p.transferId);
    if (!same(t.to, identity)) deny(403, 'TRANSFER_RECIPIENT_REQUIRED');
    const state = await this.transferState(tx, team, t, bot, now);
    if (!openTransfer(state)) deny(409, 'TRANSFER_ENDED');
    if (state === 'offered') {
      tx.update(ref, { state: 'accepted', acceptedAt: now });
      tx.update(botRef, { 'transfer.state': 'accepted' });
      tx.set(team.collection('signals').doc(t.sharedBotId), { updatedAt: FieldValue.serverTimestamp() });
    }
    return this.transferView(t, 'accepted', bot);
  }
  /** The package is read by the member who accepted it, and by nobody else. */
  async readTransferPart({ tx, team, identity, command: { payload: p }, now }) {
    const { t, botRef, bot } = await this.transfer(tx, team, identity, p.transferId);
    if (!same(t.to, identity)) deny(403, 'TRANSFER_RECIPIENT_REQUIRED');
    if (await this.transferState(tx, team, t, bot, now) !== 'accepted') deny(409, 'TRANSFER_ENDED');
    if (p.index >= t.parts) deny(404, 'TRANSFER_PACKAGE_REQUIRED');
    const part = (await tx.get(transferPart(botRef, p.index))).data();
    if (part?.transferId !== p.transferId) deny(404, 'TRANSFER_PACKAGE_REQUIRED');
    return { index: p.index, data: part.data };
  }
  /**
   * The switch, in one transaction: the Bot keeps its id, its audience, its quotas and its list, and gets a new maintainer, the
   * next revision and the new maintainer's deployment. The earlier deployment takes nothing new, and tasks of the earlier revision
   * are not carried over. Conversations keep the readers they were created with.
   */
  async completeTransfer({ tx, team, identity, command: { payload: p }, now }) {
    const { ref, t, botRef, bot } = await this.transfer(tx, team, identity, p.transferId);
    if (!same(t.to, identity)) deny(403, 'TRANSFER_RECIPIENT_REQUIRED');
    const d = p.deployment;
    // The same completion again, after a lost answer.
    if (t.state === 'completed') { if (t.deploymentId !== d.deploymentId) deny(409, 'TRANSFER_ENDED'); return { sharedBotId: t.sharedBotId, revision: t.newRevision, grantIds: t.grantIds }; }
    if (await this.transferState(tx, team, t, bot, now) !== 'accepted') deny(409, 'TRANSFER_ENDED');
    if (d.sharedBotId !== t.sharedBotId || !same(d.owner, identity) || !d.enabled) deny(400, 'INVALID_DEPLOYMENT');
    const deploymentRef = team.collection('deployments').doc(d.deploymentId);
    if ((await tx.get(deploymentRef)).exists) deny(409, 'DEPLOYMENT_REVISION_CONFLICT');
    const key = value => hash([value.resourceId, value.revision, value.digest, value.kind]);
    if (!same(p.inputs.map(key).sort(), t.manifest.map(key).sort())) deny(409, 'TRANSFER_PACKAGE_MISMATCH');
    if (!identityPermitted(bot, identity) || bot.grants.some(grant => !this.grantPermits(grant, identity))) deny(403, 'INPUT_GRANT_REQUIRED');
    const revision = bot.identity.revision + 1;
    const grants = bot.grants.map(grant => ({ ...grant, grantId: hash([t.sharedBotId, revision, grant.resourceId]), publisher: identity }));
    const { transfer: ended, ...kept } = bot, grantIds = grants.map(grant => grant.grantId);
    // The inputs are the ones published at `sourceRevision`: documents made from them since then stay readable.
    // What the earlier maintainer shared of their own Desktop does not go with the Bot: the new one publishes their own scope.
    const transferred = { ...bot.identity, maintainer: identity, revision, activeDeploymentId: d.deploymentId };
    const reservation = await reserveHost(tx, this.db, identity.uid, d.hostId, p.hostSession);
    tx.set(botRef, { ...kept, identity: transferred, directoryReaders: directoryReaders(transferred), grants, scope: emptyScope,
      lastHandoverRevision: revision,
      sourceRevision: bot.sourceRevision ?? bot.identity.revision, publishedAt: now });
    tx.update(team.collection('deployments').doc(bot.identity.activeDeploymentId), { enabled: false, presenceKey: FieldValue.delete(), ready: false, onlineUntil: 0 });
    tx.set(deploymentRef, { ...d, ...reservation, ready: false, onlineUntil: 0 });
    tx.update(ref, { state: 'completed', completedAt: now, newRevision: revision, deploymentId: d.deploymentId, grantIds });
    tx.set(team.collection('signals').doc(t.sharedBotId), { updatedAt: FieldValue.serverTimestamp() });
    return { sharedBotId: t.sharedBotId, revision, grantIds };
  }
  /** The maintainer takes the offer back, or the member it was made to declines. Asked again, the answer is the same. */
  async endTransfer({ tx, team, identity, command: { payload: p }, now }) {
    const { ref, t, botRef, bot } = await this.transfer(tx, team, identity, p.transferId);
    if (t.state === 'completed') deny(409, 'TRANSFER_COMPLETED');
    if (!openTransfer(t.state)) return this.transferView(t, t.state, bot);
    const state = same(t.from, identity) ? 'cancelled' : 'declined';
    tx.update(ref, { state, endedAt: now });
    if (bot?.transfer?.transferId === t.transferId) {
      tx.update(botRef, { transfer: FieldValue.delete() });
      tx.set(team.collection('signals').doc(t.sharedBotId), { updatedAt: FieldValue.serverTimestamp() });
    }
    return this.transferView({ ...t, state }, state, bot);
  }
  async checkHost(tx, team, identity, p, activating = false) {
    const ref = team.collection('deployments').doc(p.deploymentId), doc = await tx.get(ref), deployment = doc.data();
    // Only a newer installation session may reconcile a committed but locally lost epoch.
    const recover = activating && deployment?.accountEpoch > p.accountEpoch
      && sessionNumber(p.hostSession) > sessionNumber(deployment.hostSession);
    if (!deployment || !same(deployment.owner, identity) || deployment.hostId !== p.hostId
      || (!recover && deployment.accountEpoch !== p.accountEpoch) || !deployment.enabled || deployment.executionVersion !== 2) deny(403, 'DEPLOYMENT_REQUIRED');
    const bot = (await tx.get(team.collection('sharedBots').doc(deployment.sharedBotId))).data();
    if (!bot || bot.identity.activeDeploymentId !== p.deploymentId || !ownerOf(bot, identity)
      || bot.identity.state !== 'published') deny(403, 'DEPLOYMENT_REQUIRED');
    return { ref, deployment, bot };
  }
  async heartbeat({ tx, team, identity, command: { payload: p }, now, teamDirectory }) {
    const reports = [p, ...(p.siblings ?? [])];
    // Drain every sibling's authorization read before aborting a transaction.
    // Otherwise a denial can race the remaining SDK reads during rollback.
    const reader = batchDocumentReads(tx);
    const results = await Promise.allSettled(reports.map(item => this.checkHost(reader, team, identity, item)));
    const denied = [];
    const checked = results.flatMap((result, i) => {
      if (result.status === 'fulfilled') {
        const item = reports[i];
        if (!sessionNumber(item.order?.session) || result.value.deployment.hostSession)
          return [{ ...result.value, item }];
        // A legacy binding cannot silently acquire an ordered session.
        if (!p.siblings) deny(403, 'DEPLOYMENT_REQUIRED');
        denied.push(item.deploymentId);
        return [];
      }
      if (!p.siblings || result.reason?.code !== 'DEPLOYMENT_REQUIRED') throw result.reason;
      denied.push(reports[i].deploymentId);
      return [];
    });
    // Single-item denials throw above. A wholly revoked batch needs no split retry.
    if (!checked.length) return { now, onlineUntil: 0, accepted: [], denied };

    const key = hostKey(identity.uid, p.hostId);
    const lease = this.db.doc('botHostPresence/' + key);
    const previous = (await tx.get(lease)).data();
    const live = p.ready || !!p.healthReason;
    const order = p.order;
    const switching = previous?.session && previous.session !== order?.session;
    const stale = (retired = false) => ({ now, onlineUntil: checked[0].deployment.onlineUntil, stale: true, retired, ...(p.siblings ? { accepted: [], denied } : {}) });
    if (switching && sessionNumber(previous.session)) return stale(true);
    if (switching && (!live || !order || (await tx.get(lease.collection('retired').doc(order.session))).exists)) return stale(true);
    if (!switching && order && previous?.phase > order.phase) return stale();
    const accepted = checked.flatMap(({ ref, deployment, bot, item }) => {
      const last = deployment.order;
      if (deployment.hostSession && deployment.hostSession !== item.order?.session) return [];
      if (switching && (last || (deployment.hostGeneration ?? 0) <= (previous.generation ?? 0))) return [];
      if (last && (!item.order || last.session !== item.order.session || last.sequence >= item.order.sequence)) return [];
      return [{ ref, deployment, bot, item }];
    });
    if (!accepted.length) return stale(!!switching);
    const generation = Math.max(previous?.generation ?? 0, ...accepted.map(a => a.deployment.hostGeneration ?? 0));
    const transition = (previous?.until > now) !== live
      || !!(order && previous?.phase !== undefined && previous.phase !== order.phase);
    const revision = transition ? randomId() : previous?.revision;
    // Reuse a pending page even after the nominal debounce window. If the
    // cursor has passed this binding, collect first reports by team instead.
    const firstWave = team.parent.id === 'teams' && live && sessionNumber(order?.session) > 0
      && accepted.some(({ deployment }) => !deployment.order);
    const checkpoint = firstWave && !transition && revision
      ? (await tx.get(this.db.doc('botHostProgress/' + key))).data() : undefined;
    const late = [];
    const targets = new Map(), hints = new Map();
    const hostUntil = !live ? 0 : !previous || transition || previous.phase !== order?.phase
      || previous.session !== order?.session || now - previous.at >= 20000 ? now + 90000 : previous.until;
    for (const a of accepted) {
      const { deployment, item, bot } = a;
      a.changed = transition || deployment.order?.phase !== item.order?.phase || deployment.ready !== item.ready || deployment.healthReason !== item.healthReason
        || deployment.chatSchedules !== item.chatSchedules || (item.ready && deployment.onlineUntil <= now)
        || (item.healthReason && !(deployment.healthUntil > now))
        || (teamDirectory && item.computer && !same(deployment.computer ?? null, item.computer));
      const collected = firstWave && !deployment.order && revision;
      if (collected && checkpoint?.revision === revision &&
          (checkpoint.done || !afterCheckpoint(a.ref.path, checkpoint.path))) late.push(a.ref.path);
      a.direct = a.changed && !collected;
      if (a.direct) {
        queuePresence(targets, team, bot);
        const id = bot.identity.sharedBotId;
        hints.set(team.path + '/' + id, { id, revision: bot.identity.revision, hostUntil,
          ...(teamDirectory && item.computer ? { computer: item.computer } : {}),
          readyUntil: item.ready ? now + 90000 : 0, healthUntil: now + 90000,
          health: item.ready ? 'ready' : item.healthReason ? 'maintenance' : 'offline' });
      }
    }
    if (targets.size > 440) deny(409, 'RECHECK_DEPLOYMENTS');
    await authorizedTargets(tx, targets);
    if (switching) tx.set(lease.collection('retired').doc(previous.session), { generation, expiresAt: retirementExpiry() });
    if (!previous || transition || previous.session !== order?.session || previous.phase !== order?.phase
        || (live && now - previous.at >= 20000)) {
      tx.set(lease, { generation, reserved: Math.max(generation, previous?.reserved ?? 0), at: now, until: live ? now + 90000 : 0,
        ...(revision ? { revision } : {}), ...(order ? { session: order.session, phase: order.phase } : {}) });
    }
    if (late.length) tx.set(this.db.doc('botHostFollowups/' + hash([key, revision, team.path])), {
      key, revision, paths: FieldValue.arrayUnion(...late),
      expected: checkpoint.pending?.[hash(team.path)] ?? 0,
      wide: accepted.some(({ bot }) => bot.identity.usePolicy.mode === 'listed' && bot.identity.usePolicy.members.length >= 100),
    }, { merge: true });
    if (transition) tx.set(this.db.doc('botHostEvents/' + key), {
      generation, revision, source: accepted.filter(a => a.direct).map(({ ref }) => ref.path), at: now, until: live ? now + 90000 : 0, fenced: !!sessionNumber(order?.session), phase: order?.phase ?? 0,
    });
    for (const { ref, item, direct } of accepted) {
      tx.update(ref, { presenceKey: team.parent.id === 'teams' ? key : FieldValue.delete(), ...(item.order ? { order: item.order } : {}),
        ...(direct && revision ? { signalledRevision: revision } : {}),
        ready: item.ready, onlineUntil: item.ready ? now + 90000 : 0, checkedAt: now, healthUntil: now + 90000,
        healthReason: item.healthReason ?? FieldValue.delete(), chatSchedules: item.chatSchedules ?? FieldValue.delete(),
        ...(teamDirectory && item.computer ? { computer: item.computer } : {}) });
    }
    sendPresence(tx, targets, hints);
    return { onlineUntil: p.ready ? now + 90000 : 0, now,
      ...(p.siblings ? { accepted: accepted.map(({ ref }) => ref.id), denied } : {}) };
  }
  // Existing receipts and final results remain readable. Only new effects
  // require the session and wake phase that obtained the running permit.
  async assertEffectHost(tx, deployment, task, now) {
    // Missing phase is a legacy grant, never a wildcard for an ordered host.
    if ((task.grantPhase ?? null) !== (deployment.order?.phase ?? null) ||
        task.accountEpoch !== deployment.accountEpoch ||
        (task.grantGeneration ?? 0) !== (deployment.hostGeneration ?? 0))
      deny(403, 'TASK_REVOKED');
    if (!(await hostGates(tx, this.db, [deployment], now))[0]) deny(403, 'TASK_REVOKED');
  }
  async hostChatSchedule({ tx, team, identity, command: { payload: p }, now, verified, replayed }) {
    const { bot, deployment } = await this.checkHost(tx, team, identity, p);
    if (deployment.chatSchedules !== true) deny(409, 'CHAT_SCHEDULE_HOST_UNSUPPORTED');
    const ref = team.collection('tasks').doc(p.taskId), task = (await tx.get(ref)).data();
    if (!task || task.state !== 'running' || task.deploymentId !== p.deploymentId || task.permitDigest !== hash(p.permitId))
      deny(403, 'EXECUTION_PERMIT_REQUIRED');
    if (!task.scheduleManagement || task.scheduledOccurrence || task.delegation) deny(403, 'SCHEDULE_DIRECT_REQUEST_REQUIRED');
    if (task.protectedAnswerIds?.length && p.action !== 'list') deny(403, 'SCHEDULE_MANAGEMENT_DENIED');
    if (p.action !== 'list' && !replayed) await this.assertEffectHost(tx, deployment, task, now);
    const reader = batchDocumentReads(tx, [verified.member]);
    const member = await reader.get(team.collection('members').doc(task.requester.uid));
    const chat = await this.activeRequester(reader, team, task, bot, now, { member });
    const gate = await this.outputGate(reader, team, task, bot, { inputGrantIds: task.inputGrantIds, outputAudience: { mode: 'published_inputs' } });
    if (!gate.allowed) deny(403, 'SCHEDULE_MANAGEMENT_DENIED');
    const { deploymentId, hostId, accountEpoch, taskId, permitId, logicalStepId, ...input } = p;
    if (input.action === 'create' && input.timeZone === undefined && task.scheduleManagement.timeZone)
      input.timeZone = task.scheduleManagement.timeZone;
    const response = await applyChatSchedule(tx, team, { identity: task.requester, conversationId: task.conversationId,
      channelGeneration: task.channelGeneration, input, now, verified: { ...verified, member, chat, reader },
      host: { sharedBotId: task.sharedBotId, taskId, messageId: task.messageId, intentId: logicalStepId, bot, readers: gate.readers,
        ...(gate.c.kind === 'channel' ? { channelReaders: this.artifactChannelReaders(gate) } : {}) } });
    if (response.schedule && !replayed && task.managedScheduleId !== response.schedule.id)
      tx.update(ref, { managedScheduleId: response.schedule.id });
    return response;
  }

  /** Called by the schedule's transaction after the creator, original instruction, and delivery target
   * were revalidated. Capture the current Chat history endpoint without publishing a synthetic message. */
  async enqueueScheduledOccurrence(tx, team, conversation, schedule, scheduledFor, now, bot, deployment, knownLock) {
    const taskId = hash(['chat-schedule-occurrence', schedule.id, scheduledFor]);
    const taskRef = team.collection('tasks').doc(taskId);
    const lockRef = team.collection('chatExecutionLocks').doc(hash([schedule.sharedBotId, conversation.id]));
    if (!bot.grants.every(grant => this.grantPermits(grant, schedule.creator)))
      return { state: 'paused', reason: 'BOT_USE_REQUIRED' };
    if (!deployment.ready || !(deployment.onlineUntil > now) || deployment.chatSchedules !== true
        || !(await hostGates(tx, this.db, [deployment], now))[0])
      return { state: 'offline', reason: 'HOST_UNAVAILABLE' };
    const [prior, lock] = knownLock ? [await tx.get(taskRef), knownLock] : await tx.getAll(taskRef, lockRef);
    if (lock.get('until') > now) return { state: 'busy', reason: 'SCHEDULE_ALREADY_RUNNING',
      retryAt: lock.get('until'), waitTaskId: lock.get('taskId') };
    const deferred = prior.get('state') === 'cancelled' && prior.get('scheduleQuotaDeferred') === true
      && prior.get('scheduleRevision') === schedule.revision && schedule.pendingFor === scheduledFor;
    if (prior.exists && !deferred) return { state: 'skipped', reason: 'SCHEDULE_MISSED' };
    const endpoint = scheduleMessageEndpoint(await recentScheduleMessage(tx, conversation, schedule.postId));
    const occurrence = { scheduleId: schedule.id, scheduledFor, title: schedule.title, timeZone: schedule.timeZone,
      prompt: schedule.prompt, ...(schedule.postId ? { postId: schedule.postId } : {}) };
    const task = queuedTask({ sharedBotId: schedule.sharedBotId, taskId, conversationId: conversation.id, messageId: endpoint.messageId,
      changeId: endpoint.changeId, seq: endpoint.messageSeq, requester: schedule.creator, channelGeneration: schedule.channelGeneration,
      bot, lockUntil: 0, now, visibility: 'asked' });
    const queued = { ...task, deadline: chatScheduleDeadline(scheduledFor), scheduledOccurrence: occurrence, scheduleRevision: schedule.revision,
      ...(conversation.get('kind') === 'channel' ? { channelInputAudience: channelAudienceOf(schedule.instructionAccess) } : {}) };
    if (deferred) tx.set(taskRef, queued);
    else tx.create(taskRef, queued);
    tx.set(team.collection('signals').doc(schedule.sharedBotId), { updatedAt: FieldValue.serverTimestamp() });
    return { state: 'queued', taskId };
  }
  async activate({ tx, team, identity, command: { payload: p } }) {
    const { ref, bot, deployment } = await this.checkHost(tx, team, identity, { ...p, accountEpoch: p.expectedAccountEpoch }, true);
    const accountEpoch = Math.max(p.newAccountEpoch, deployment.accountEpoch + 1);
    const targets = new Map();
    // Legacy clients have no session event. A repeated activation of a live
    // binding in the same session must also invalidate that binding.
    if (!p.hostSession || (deployment.hostSession === p.hostSession && deployment.ready))
      queuePresence(targets, team, bot);
    await authorizedTargets(tx, targets);
    const reservation = await reserveHost(tx, this.db, identity.uid, p.hostId, p.hostSession);
    tx.update(ref, { ...reservation, hostSession: p.hostSession ?? FieldValue.delete(), accountEpoch, order: FieldValue.delete(),
      signalledRevision: FieldValue.delete(), ready: false, onlineUntil: 0,
      checkedAt: FieldValue.delete(), healthUntil: FieldValue.delete(), healthReason: FieldValue.delete() });
    sendPresence(tx, targets);
    return { accountEpoch, hostGeneration: reservation.hostGeneration };
  }
  async conversation(tx, team, id, identity, mustParticipate = false, verifiedRoot) {
    const ref = team.collection('conversations').doc(id), doc = await tx.get(ref), value = doc.data();
    if (!value?.memberUids?.includes(identity.uid) || (mustParticipate && !value.participants.includes(`user:${identity.uid}`))) deny(403, 'CONVERSATION_REQUIRED');
    if (team.parent.id === 'teams' && value.kind === 'dm') {
      if (id !== PAIR_CONVERSATION_ID) deny(403, 'FRIEND_REQUIRED');
      const root = team.path && verifiedRoot?.ref?.path === team.path ? verifiedRoot : await tx.get(team);
      if (root.get('kind') !== 'pair') deny(403, 'FRIEND_REQUIRED');
    }
    return { ref, value };
  }
  async publishChannelMessage({ tx, team, identity, command: { commandId, payload: p }, now, service }) {
    if (service) deny(403, 'SERVICE_SCOPE_UNSUPPORTED');
    if (contentPolicy.blocksText(p.text)) deny(400, 'CONTENT_BLOCKED');
    const [{ bot }, { ref, value: c }] = await Promise.all([
      this.checkHost(tx, team, identity, p), this.conversation(tx, team, p.conversationId, identity),
    ]);
    if (c.kind !== 'channel') deny(404, 'CHANNEL_UNAVAILABLE');
    const sharedBotId = bot.identity.sharedBotId;
    const fields = await channelMessageFields(tx, ref, c, `shared_bot:${sharedBotId}`,
      { expectedMode: p.channelMode, failWith: deny });
    const messageId = botId(['channel-post', identity.uid, identity.generation, sharedBotId, commandId]);
    const changeId = botId(['channel-post-change', messageId]);
    const seq = c.lastSeq + 1, changeSeq = c.lastChangeSeq + 1, at = new Date(now);
    if (!Number.isSafeInteger(seq) || !Number.isSafeInteger(changeSeq)) deny(409, 'CURSOR_LIMIT');
    const author = { kind: 'shared_bot', sharedBotId, displayName: bot.name };
    tx.create(ref.collection('messages').doc(messageId), { seq, changeSeq, changeId, author, kind: 'text', text: p.text, createdAt: at, ...fields });
    tx.create(ref.collection('changes').doc(changeId), { seq: changeSeq, messageId, operation: 'create',
      actorUid: identity.uid, generation: identity.generation, at: FieldValue.serverTimestamp(),
      textDigest: createHash('sha256').update(p.text).digest('hex') });
    tx.update(ref, { lastSeq: seq, lastChangeSeq: changeSeq, lastChange: { id: changeId, seq: changeSeq },
      lastMessage: { id: messageId, seq, at, author, preview: messagePreview(p.text) } });
    return { messageId, changeId, changeSeq };
  }
  async submit({ tx, reader = tx, team, identity, self, command: { payload: p }, now, service, delegation, datasetShare, fromPage }) {
    const { ref, value: c } = await this.conversation(tx, team, p.conversationId, identity, true);
    if (contentPolicy.blocksText(p.text)) deny(400, 'CONTENT_BLOCKED');
    // A user-confirmed call task is an ordinary Bot DM request. The flag
    // selects a reply format only. Never grant extra authority or attachments.
    if (p.voiceTurn && (team.parent.id !== 'teams' || c.kind !== 'bot_dm' || service || delegation || datasetShare || fromPage)) deny(400, 'INVALID_INPUT');
    if (!delegation && (p.messageId.startsWith('bot_') || p.changeId.startsWith('bot_'))) deny(400, 'INVALID_INPUT');
    if (p.targets.some(id => !c.participants.includes(`shared_bot:${id}`))) deny(403, 'BOT_PARTICIPANT_REQUIRED');
    if (c.kind === 'bot_dm' && (p.targets.length !== 1 || p.targets[0] !== c.sharedBotId)) deny(400, 'INVALID_BOT_TARGET');
    if (c.executionPolicy && p.targets.some(id => !c.executionPolicy.targets.includes(id))) deny(403, 'CONVERSATION_POLICY_REQUIRED');
    const [message, change] = await reader.getAll(ref.collection('messages').doc(p.messageId), ref.collection('changes').doc(p.changeId));
    if (datasetShare) {
      if (c.kind !== 'bot_dm' || delegation) deny(400, 'INVALID_INPUT');
      await confirmShareDelivery(tx, team, c, { teamId: team.id, conversationId: p.conversationId,
        messageId: p.messageId, text: p.text }, identity.uid, datasetShare);
    }
    const digest = hash({ requester: identity, ...p, targets: [...p.targets].sort(), ...(delegation ? { delegation } : {}),
      ...(datasetShare ? { datasetShare } : {}) });
    if (message.exists || change.exists) {
      if (change.data()?.submissionDigest !== digest) deny(409, 'MESSAGE_ID_CONFLICT');
      return change.data().submissionReceipt;
    }
    const channelGeneration = requireChannelGeneration(c, identity.uid, p.channelGeneration, deny);
    const memberRefs = mentionMemberRefs(team, c, p.mentionEntities, identity.uid);
    if (!memberRefs) deny(409, 'MENTION_TARGET_REQUIRED');
    const replyRefs = p.replyTo ? [ref.collection('messages').doc(p.replyTo)] : [];
    const botRefs = p.targets.map(id => team.collection('sharedBots').doc(id));
    const all = refs => refs.length ? tx.getAll(...refs) : [];
    const [reads, files] = await Promise.all([
      all([...replyRefs, ...memberRefs, ...botRefs]),
      attachable(tx, team, identity, p.conversationId, p.attachments, now, channelGeneration)
    ]);
    if (replyRefs.length && !reads[0].exists) deny(400, 'REPLY_REQUIRED');
    const botStart = replyRefs.length + memberRefs.length;
    if (reads.slice(replyRefs.length, botStart).some(member => !member.exists)) deny(409, 'MENTION_TARGET_REQUIRED');
    const { attachments } = files;
    const hasMedia = attachments.some(file => isMediaType(file.mime));
    if (hasMedia && (!['channel', 'dm', 'bot_dm'].includes(c.kind) || service || delegation || fromPage)) deny(400, 'ATTACHMENT_TYPE');
    const bots = reads.slice(botStart), replied = replyRefs.length ? reads[0].data() : undefined;
    if (replied?.restrictedReply && replied.waitId && replied.author?.kind === 'shared_bot') deny(400, 'INVALID_INPUT');
    const author = delegation?.author ?? { kind: 'user', uid: identity.uid, displayName: self.displayName || 'Member' };
    const actor = author.kind === 'shared_bot' ? `shared_bot:${author.sharedBotId}` : author.kind === 'user' ? `user:${author.uid}` : '';
    const channelContent = await channelMessageFields(tx, ref, c, actor,
      { replied, replyTo: p.replyTo, expectedMode: p.channelMode, failWith: deny });
    const owners = await all(bots.map(doc => team.collection('members').doc(doc.data()?.identity.maintainer.uid ?? '_missing')));
    const deployments = await all(bots.map(doc => team.collection('deployments').doc(doc.data()?.identity.activeDeploymentId ?? '_missing')));
    // Whose Desktop is off. In a group or channel the message is still sent and the task waits for it; a Bot DM or a service says so at once.
    const validHosts = await hostGates(tx, this.db, deployments.map(doc => doc.data()), now);
    const offlineHost = [];
    for (const [index, snapshot] of bots.entries()) {
      const bot = snapshot.data(), d = deployments[index].data();
      if (!identityPermitted(bot, identity) || owners[index].data()?.generation !== bot.identity.maintainer.generation) deny(403, 'BOT_USE_REQUIRED');
      // Readers are written when a Chat is created and a handover never adds one: the Bot answers only where its maintainer
      // already reads. A Bot DM was created for one member and one maintainer, so after a handover a new one is opened.
      const maintainer = bot.identity.maintainer.uid;
      if (!c.memberUids.includes(maintainer) || (c.kind === 'bot_dm' && c.memberUids.some(uid => uid !== maintainer && uid !== identity.uid))) deny(409, 'BOT_MAINTAINER_CHANGED');
      offlineHost[index] = !validHosts[index] || !d?.ready || d.onlineUntil <= now;
      if (!d?.enabled || (offlineHost[index] && (service || c.kind === 'bot_dm'))) deny(409, 'HOST_UNAVAILABLE');
      if (bot.grants.some(grant => !this.grantPermits(grant, identity))) deny(403, 'INPUT_GRANT_REQUIRED');
    }
    // A message that asks no Bot uses no request quota.
    const charge = await requestQuota(tx, team, identity, bots.map(doc => doc.data()), now, delegation);
    // A request queued behind a live lock (running or waiting) must outlive it.
    const locks = await all(p.targets.map(id => team.collection('chatExecutionLocks').doc(hash([id, p.conversationId]))));
    const canManageSchedules = !service && !delegation && !fromPage && !datasetShare && p.targets.length === 1
      && Boolean(p.text.trim()) && ['bot_dm', 'channel'].includes(c.kind);
    const scheduleRequested = canManageSchedules && startsScheduleCommand(p.text, bots[0]?.get('name'));
    const explicitSchedule = scheduleRequested || (canManageSchedules && explicitScheduleRequest(p.text));
    if (scheduleRequested && !offlineHost[0] && deployments[0].get('chatSchedules') !== true)
      deny(409, 'CHAT_SCHEDULE_HOST_UNSUPPORTED');
    // In a Bot DM every message asks the Bot; with auto-reply on there, the Bot may still decide that one needs no answer.
    const dmOptional = !hasMedia && !delegation && !datasetShare && !explicitSchedule && c.kind === 'bot_dm' && !!c.autoReply?.targets.includes(c.sharedBotId) && !!bots[0]?.data().autoReply;
    const mediaOnly = hasMedia && !p.text.trim() && attachments.every(file => isMediaType(file.mime));
    const unaskedTasks = delegation || fromPage ? null : await this.optionalTasks(tx, team, c, p, identity, p.targets, now, replied, mediaOnly);
    const seq = c.lastSeq + 1, changeSeq = c.lastChangeSeq + 1;
    if (!Number.isSafeInteger(seq) || !Number.isSafeInteger(changeSeq)) deny(409, 'CURSOR_LIMIT');
    const tasks = p.targets.map(sharedBotId => ({ sharedBotId, taskId: admissionId(p.messageId, sharedBotId, p.conversationId) }));
    const response = { messageId: p.messageId, changeId: p.changeId, changeSeq, tasks };
    const at = new Date(now);
    const sharedText = p.text;
    countPostReply(tx, ref, channelContent.postId);
    tx.create(ref.collection('messages').doc(p.messageId), { seq, changeSeq, changeId: p.changeId, text: sharedText, kind: 'text', author, ...channelContent,
      createdAt: at, ...(p.formats?.length ? { formats: p.formats } : {}), ...(tasks.length ? { taskIds: tasks.map(task => task.taskId) } : {}),
      ...(p.mentionEntities?.length ? mentionFields(p.mentionEntities, p.targets.map(id => `shared_bot:${id}`))
        : tasks.length ? { mentions: p.targets.map(id => `shared_bot:${id}`) } : {}),
      ...(datasetShare ? { resourceRef: datasetShare.reference, resourceGrant: datasetShare.grant } : {}),
      ...(p.replyTo ? { replyTo: p.replyTo } : {}), ...(attachments.length ? { attachments } : {}) });
    files.attach(p.messageId);
    tx.create(ref.collection('changes').doc(p.changeId), { seq: changeSeq, messageId: p.messageId, operation: 'create',
      actorUid: identity.uid, generation: identity.generation, textDigest: createHash('sha256').update(sharedText).digest('hex'),
      at: FieldValue.serverTimestamp(),
      ...(channelGeneration === undefined ? {} : { channelGeneration }), submissionDigest: digest, submissionReceipt: response });
    tx.update(ref, { lastSeq: seq, lastChangeSeq: changeSeq, lastChange: { id: p.changeId, seq: changeSeq },
      // A message of files alone is listed by their names.
      lastMessage: { id: p.messageId, seq, at, author, preview: contentPreview(sharedText, attachments) } });
    for (const [i, target] of tasks.entries()) {
      const task = queuedTask({ ...target, conversationId: p.conversationId, messageId: p.messageId,
        changeId: p.changeId, seq, requester: identity, channelGeneration, bot: bots[i].data(), lockUntil: locks[i].data()?.until ?? 0, now, optional: dmOptional, visibility: 'asked',
        // In a Bot DM a reply to the Bot's message, or its name, is a person speaking to it: the host does not judge that itself.
        addressed: dmOptional && addressedBots([{ sharedBotId: target.sharedBotId, name: bots[i].data().name }], { text: p.text, replied }).length > 0,
        offline: offlineHost[i], coMentioned: bots.filter((_, j) => j !== i).map(other => other.data().name) });
      tx.create(team.collection('tasks').doc(target.taskId), { ...task,
        ...(files.voiceMessage || p.voiceTurn === true ? { voiceMessage: true } : {}),
        ...(scheduleRequested ? { scheduleManagement: p.timeZone ? { timeZone: p.timeZone } : {} } : {}),
        // Asked for by another Bot (B8): part of the same root task, and shown in the maintainer's log as addressed to it, which it was.
        ...(delegation ? { rootTaskId: delegation.task.rootTaskId, delegation: delegation.task, triage: { action: 'run', source: 'rule', reason: 'addressed', at: now } } : {}) });
      if (!service) tx.set(team.collection('signals').doc(target.sharedBotId), { updatedAt: FieldValue.serverTimestamp() });
    }
    unaskedTasks?.write(seq);
    charge();
    return response;
  }
  /**
   * A member's new message in a group or channel also goes to the Bots of the Chat with auto-reply on, as optional tasks whose hosts decide whether each
   * Bot answers; the tasks are the candidates of a reply round (`reply-rounds.mjs`), opened by the same transaction. It is checked like an asked task, but a
   * Bot that fails a check is left out instead of refusing the message. Nothing is charged here; a run is charged when it starts.
   *
   * Whom the message is for is decided here, once, so that every Desktop agrees:
   * - it asked a Bot (`asked`): that Bot has its own task and no other Bot joins in, whatever it says;
   * - it mentions only people: nobody else answers, unless the Chat's `humanMentions` is `judge`;
   * - it answers a Bot's message, or calls a Bot by name (`bot-address.mjs`): only that Bot is a candidate, and it is `addressed`, the best tier a bid has.
   * A Bot that was spoken to but may not answer unasked still keeps the others out.
   *
   * A new message also ends what the Chat's Bots were still doing about the earlier ones: the replies held for their maintainers that nobody asked for
   * (`held-replies.mjs`) and the rounds that have not been settled. Reads only, so it runs before the message is written; `write` creates the tasks in the same transaction.
   */
  async optionalTasks(tx, team, c, { conversationId, messageId, changeId, text, mentionEntities, approvedAutoReplyBotIds }, identity, asked, now, replied, mediaOnly = false) {
    const [held, open] = await Promise.all([supersedable(tx, team, c, conversationId), openRounds(tx, team, c, conversationId)]);
    const end = () => { endSuperseded(tx, team, held, now); voidRounds(tx, team, open, now); };
    const settings = c.autoReply;
    // A directory change while an outgoing message is queued must never expand its audience.
    // Older clients can still post and supersede previous rounds, without implicit Bot delivery.
    const approved = new Set(approvedAutoReplyBotIds);
    const ids = optionalReplyTargets(c, { asked: asked.length > 0, mentionsPeople: !!mentionEntities?.length, mediaOnly })
      .filter(id => approved.has(id));
    if (!ids.length) return { write() { end(); } };
    const all = refs => tx.getAll(...refs);
    // Every Bot of the Chat is read: whom the message is spoken to does not depend on whether that Bot may answer unasked.
    const everyone = c.participants.filter(id => id.startsWith('shared_bot:')).map(id => id.slice('shared_bot:'.length));
    const docs = new Map((await all(everyone.map(id => team.collection('sharedBots').doc(id)))).map(doc => [doc.id, doc]));
    const spokenTo = addressedBots(everyone.map(sharedBotId => ({ sharedBotId, name: docs.get(sharedBotId).data()?.name })), { text, replied });
    const candidates = spokenTo.length ? ids.filter(id => spokenTo.includes(id)) : ids;
    if (!candidates.length) return { write() { end(); } };
    const bots = candidates.map(id => docs.get(id));
    // A Bot that has spent today's unasked runs is not offered the message: its host would only judge it to be told the limit is reached.
    const day = nowDay(now);
    const [owners, deployments, locks, spent] = await Promise.all([
      all(bots.map(doc => team.collection('members').doc(doc.data()?.identity.maintainer.uid ?? '_missing'))),
      all(bots.map(doc => team.collection('deployments').doc(doc.data()?.identity.activeDeploymentId ?? '_missing'))),
      all(candidates.map(id => team.collection('chatExecutionLocks').doc(hash([id, conversationId])))),
      all(candidates.map(id => team.collection('requestQuotas').doc(hash([day, 'auto', id])))),
    ]);
    const current = await hostGates(tx, this.db, deployments.map(doc => doc.data()), now);
    const admitted = candidates.filter((_, i) => {
      const bot = bots[i].data(), d = deployments[i].data();
      return !!bot?.autoReply && (spent[i].data()?.used ?? 0) < bot.autoReply.daily && bot.identity.state === 'published' && identityPermitted(bot, identity)
        && owners[i].data()?.generation === bot.identity.maintainer.generation && c.memberUids.includes(bot.identity.maintainer.uid)
        && current[i] && !!d?.enabled && d.ready && d.onlineUntil > now && bot.grants.every(grant => this.grantPermits(grant, identity));
    });
    const addressed = spokenTo.length > 0, roundId = replyRoundId(conversationId, messageId);
    const channelGeneration = c.kind === 'channel' ? activeChannelGeneration(c, identity.uid) : undefined;
    return { write: seq => {
      end();
      const made = admitted.map(sharedBotId => {
        const i = candidates.indexOf(sharedBotId), taskId = admissionId(messageId, sharedBotId, conversationId);
        tx.create(team.collection('tasks').doc(taskId), queuedTask({ sharedBotId, taskId, conversationId, messageId, changeId, seq,
          requester: identity, channelGeneration, bot: bots[i].data(), lockUntil: locks[i].data()?.until ?? 0, now, optional: true, visibility: 'hidden', roundId, addressed }));
        tx.set(team.collection('signals').doc(sharedBotId), { updatedAt: FieldValue.serverTimestamp() });
        return { taskId, sharedBotId, addressed };
      });
      // A person spoke to these Bots: each answers, however many the Chat lets answer a message nobody spoke to.
      if (made.length) openRound(tx, team, { roundId, messageId, conversationId, candidates: made, maxReplies: addressed ? made.length : settings.maxReplies ?? 1, now });
    } };
  }
  grantPermits(grant, identity) {
    return publishedInputPermits(grant, identity);
  }
  async hostTasks({ tx, team, identity, command: { payload: p }, now }) {
    if (p.counterOnly) {
      // Authenticated owner, current deployment and physical installation only.
      // A retired process cannot use this read to renew or mutate its own session.
      const snapshot = await tx.get(team.collection('deployments').doc(p.deploymentId));
      const d = snapshot.data();
      if (!d || d.hostId !== p.hostId || !same(d.owner, identity)) deny(403, 'DEPLOYMENT_REQUIRED');
      await this.checkHost(batchDocumentReads(tx, [snapshot]), team, identity, { ...p, accountEpoch: d.accountEpoch });
      const lease = await tx.get(this.db.doc('botHostPresence/' + hostKey(identity.uid, p.hostId)));
      return { sessionFloor: sessionNumber(lease.get('session')) };
    }
    const reports = [p, ...(p.siblings ?? [])];
    const reader = batchDocumentReads(tx);
    const checked = await Promise.allSettled(reports.map(item => this.checkHost(reader, team, identity, item)));
    for (const result of checked) if (result.status === 'rejected') throw result.reason;
    const byDeployment = new Map(checked.map((r, i) => [reports[i].deploymentId, r.value.deployment]));
    let query = team.collection('tasks').where('deploymentId', p.siblings ? 'in' : '==', p.siblings ? [...byDeployment.keys()] : p.deploymentId)
      .where('state', '==', 'queued').where('deadline', '>', now).orderBy('deadline').orderBy('__name__');
    if (p.after) {
      const [deadline, id] = p.after.split(':');
      query = query.startAfter(Number(deadline), id);
    }
    const size = p.siblings && p.sharedCursor ? 250 : 100;
    const tasks = (await tx.get(query.limit(size + 1))).docs;
    if (p.siblings && !p.sharedCursor && tasks.length > size) return { split: true };
    const nextCursor = tasks.length > size ? `${tasks[size - 1].get('deadline')}:${tasks[size - 1].id}` : null;
    // A task of a reply round says where its round stands (`open` until it has said, then `won` or `promoted`) and the tier it was chosen with, so a restarted
    // host knows how sure its Bot was without judging again; only a chosen task may be started.
    const rows = tasks.slice(0, size).filter(doc => {
      const task = doc.data();
      return !task.scheduledOccurrence || byDeployment.get(task.deploymentId)?.chatSchedules === true;
    }).map(doc => ({ ...taskView(doc.data(), now), ...(p.siblings ? { deploymentId: doc.get('deploymentId') } : {}),
      messageId: doc.data().messageId, messageSeq: doc.data().messageSeq, ...(doc.data().resume ? { resume: doc.data().resume } : {}),
      ...(doc.data().scheduledOccurrence ? { scheduledOccurrence: doc.data().scheduledOccurrence } : {}),
      ...(doc.data().roundId ? { round: roundState(doc.data()) } : {}), ...(doc.data().round?.tier ? { roundTier: doc.data().round.tier } : {}),
      ...(doc.data().addressed ? { addressed: true } : {}) })).sort((a, b) => a.messageSeq - b.messageSeq);
    if (p.siblings) {
      const queues = new Map(reports.map(item => [item.deploymentId, []]));
      for (const { deploymentId, ...task } of rows) queues.get(deploymentId).push(task);
      return { queues: Object.fromEntries(queues), nextCursor, ...(!p.after && voiceJobs(byDeployment, now)) };
    }
    return { tasks: rows, nextCursor, ...(!p.after && voiceJobs(byDeployment, now)) };
  }
  async hostTask({ tx, team, identity, command: { payload: p }, now }) {
    const { bot } = await this.checkHost(tx, team, identity, p);
    const task = (await tx.get(team.collection('tasks').doc(p.taskId))).data();
    if (!task || task.deploymentId !== p.deploymentId || task.sharedBotId !== bot.identity.sharedBotId
      || !same(task.maintainer, identity)) deny(404, 'TASK_REQUIRED');
    return taskView(task, now);
  }
  async taskContext({ tx, team, identity, command: { action, payload: p }, now, storedPermitDigest }) {
    const { bot, deployment } = await this.checkHost(tx, team, identity, p);
    const ref = team.collection('tasks').doc(p.taskId);
    let task = (await tx.get(ref)).data();
    if (!task || task.deploymentId !== p.deploymentId) deny(404, 'TASK_REQUIRED');
    if (action === 'prepareTask' && task.scheduledOccurrence && deployment.chatSchedules !== true)
      deny(409, 'CHAT_SCHEDULE_HOST_UNSUPPORTED');
    if (action !== 'prepareTask' && (task.state !== 'running' || task.permitDigest !== (storedPermitDigest ?? hash(p.permitId)))) deny(403, 'EXECUTION_PERMIT_REQUIRED');
    if (action !== 'prepareTask' && task.cancelRequestedAt) deny(409, 'TASK_CANCELLED');
    // A legacy restart may inspect a lost start receipt with its saved
    // nonce. This grants no new effect and never bridges an ordered session.
    if (action === 'validateTask' && task.grantPhase == null && !deployment.order && !deployment.hostSession) {
      if (!(await hostGates(tx, this.db, [deployment], now))[0]) deny(403, 'TASK_REVOKED');
    } else if (action !== 'prepareTask') await this.assertEffectHost(tx, deployment, task, now);
    if (action === 'prepareTask' && task.state !== 'queued') deny(409, 'TASK_ALREADY_STARTED');
    if (task.deadline <= now) deny(409, 'TASK_EXPIRED');
    if (!this.requesterAuthorized(bot, task)) deny(403, 'TASK_REVOKED');
    let endpoint, source;
    if (action === 'prepareTask' && task.epoch === 0 && task.scheduledOccurrence) {
      // A recovered host can read messages that arrived after this slot was
      // admitted. First start still contends on the same task and the same charge.
      const chat = await tx.get(team.collection('conversations').doc(task.conversationId));
      if (!chat.exists) deny(403, 'TASK_REVOKED');
      const message = chat.get('lastSeq') === task.messageSeq
        ? await tx.get(chat.ref.collection('messages').doc(task.messageId)) : await recentScheduleMessage(tx, chat, task.scheduledOccurrence.postId);
      if (!message.exists) deny(403, 'TASK_REVOKED');
      source = { chat, message };
      const latest = scheduleMessageEndpoint(message);
      endpoint = {
        ...(latest.changeId !== task.changeId || latest.messageId !== task.messageId || latest.messageSeq !== task.messageSeq ? latest : {}),
      };
      task = { ...task, ...endpoint };
    }
    const conversation = await this.validateTask(tx, team, task, { source, pickupAt: action === 'prepareTask' ? now : undefined });
    if (action === 'checkTask') return { active: true };
    if (action === 'validateTask') {
      if (p.expectedLastChangeSeq > conversation.data().lastChangeSeq) deny(409, 'INVALID_CHANGE_CURSOR');
      // A newer caller watermark cannot erase an edit/recall after the input actually admitted for this task.
      if (!await this.sourceWatermarkCurrent(tx, conversation, task, Math.min(task.inputLastChangeSeq, p.expectedLastChangeSeq))) deny(409, 'SOURCE_CHANGED');
      // A running frame needs only the current effective scope. Grant recovery
      // still requests the complete context, including partition and delegates.
      if (this.validationView === 'scope') return { scope: effectiveScope(bot.scope, conversation.get('botScopes')?.[task.sharedBotId]) };
    }
    const sessionPartition = conversation.get('kind') === 'channel' && !task.scheduledOccurrence && task.epoch === 0
      ? (await tx.get(chatSessionRef(team, task))).get('partition') : task.sessionPartition;
    // Read by every context a grant is made from (`prepareTask`, and `validateTask` when a lost answer is reconciled or an attempt is recovered), so each says what the run may ask.
    const delegates = await delegationOffers(this, { tx, team, task, bot, deployment, conversation });
    // A task that waited for another Bot's reply is answered by what the service recorded of it: the host keeps that before it asks to continue.
    const outcome = action === 'prepareTask' && (task.resume?.delegation || task.resume?.refusal) ? await waitOutcome(tx, team, task) : null;
    let protectedAnswer;
    if (action === 'prepareTask' && task.resume?.protectedAnswerId) {
      const { answerMessageId, answerSeq, protectedAnswerId, waitId } = task.resume;
      const answer = (await tx.get(conversation.ref.collection('messages').doc(answerMessageId))).data();
      if (!answer || answer.recalled || answer.editedAt || answer.seq !== answerSeq || answer.waitId !== waitId
        || !answer.restrictedReply || answer.artifactId !== protectedAnswerId) deny(409, 'SOURCE_CHANGED');
      // The authenticated deployment executes this exact task even when its
      // maintainer has no human membership in the Channel. The human artifact
      // endpoint still applies the original readers and their generations.
      const artifact = (await tx.get(team.collection('artifacts').doc(protectedAnswerId))).data();
      if (!artifact?.readOnly || artifact.revokedAt || !task.protectedAnswerIds?.includes(protectedAnswerId)
        || artifact.taskId !== task.taskId || artifact.conversationId !== task.conversationId
        || artifact.sourceMessageId !== answerMessageId || artifact.botRevision !== task.botRevision
        || !artifact.readers.some(reader => same(reader, task.requester))) deny(409, 'SOURCE_CHANGED');
      protectedAnswer = { waitId, answerMessageId, answerSeq, text: artifact.document.body };
    }
    if (endpoint && Object.keys(endpoint).length) tx.update(ref, endpoint);
    return { task: taskView(task, now), messageId: task.messageId, messageSeq: task.messageSeq, ...scheduleContext(task, deployment), ...(outcome ? { wait: outcome } : {}),
      ...(sessionPartition ? { sessionPartition } : {}),
      ...(protectedAnswer ? { protectedAnswer } : {}),
      ...(supportsVisualization(conversation.data().kind)
        && visualizationChannelEnabled(process.env.LINGXI_TEAM_VISUALIZATION_CHANNELS, team.id, task.conversationId) ? { visualizations: true } : {}),
      ...(action === 'prepareTask' && team.parent.id === 'teams' && !task.delegation && !task.scheduledOccurrence
        && ['channel', 'bot_dm'].includes(conversation.data().kind)
        && (!task.optional || conversation.data().kind === 'bot_dm' && task.addressed)
        && process.env.LINGXI_DATASET_ORIGIN && process.env.LINGXI_DATASET_PAGES_BUCKET
        && process.env.LINGXI_CONVERSATION_DATA !== '0'
        && visualizationChannelEnabled(process.env.LINGXI_TEAM_VISUALIZATION_CHANNELS, team.id, task.conversationId)
        ? { teamDataset: true } : {}),
      ...(action === 'prepareTask' && team.parent.id === 'teams' && !task.delegation && !task.scheduledOccurrence
        && ['channel', 'bot_dm'].includes(conversation.data().kind)
        ? { voiceInput: task.voiceMessage ? 'voice_message' : 'text' } : {}),
      inputs: bot.grants, deployment, sourceLastChangeSeq: conversation.data().lastChangeSeq, conversationKind: conversation.data().kind,
      physicalDispatchesSpent: task.physicalDispatchesSpent, ...this.listOffer(bot, deployment), ...(delegates.length ? { delegates } : {}),
      // The other Bots the same message asked, so that each can leave to the others what they answer better. Information only.
      ...(task.coMentioned?.length ? { coMentioned: task.coMentioned } : {}),
      scope: effectiveScope(bot.scope, conversation.data().botScopes?.[task.sharedBotId]) };
  }
  async inspectVisualizationCompletion(user, raw) {
    const command = sharedBotCommand.parse(raw), p = command.payload;
    if (command.action !== 'completeTask' || p.outcome !== 'completed') {
      visualizationError(403, 'EXECUTION_PERMIT_REQUIRED');
    }
    return this.db.runTransaction(async tx => {
      const team = this.db.doc(`teams/${command.teamId}`);
      const [root, member, taskDoc] = await tx.getAll(team, team.collection('members').doc(user.uid),
        team.collection('tasks').doc(p.taskId));
      const task = taskDoc.data();
      if (root.data()?.state !== 'active' || member.data()?.generation !== command.generation
          || !task || task.deploymentId !== p.deploymentId || task.permitDigest !== hash(p.permitId)) visualizationError(403, 'EXECUTION_PERMIT_REQUIRED');
      const { bot } = await this.checkHost(tx, team, memberIdentity(user.uid, member.data()), p);
      if (task.resultDigest) return { task, replay: true };
      if (task.state !== 'running' || p.finishedAt < task.attemptStartedAt || p.finishedAt > task.deadline || p.finishedAt > this.clock()) {
        visualizationError(409, 'TASK_EXPIRED');
      }
      if (task.cancelRequestedAt) return { task, publish: false };
      const gate = await this.outputGate(tx, team, task, bot, p).catch(error => {
        if (task.optional && error instanceof SharedBotError && error.code === 'TASK_REVOKED') return undefined;
        throw error;
      });
      if (!gate) return { task, publish: false };
      return { task, conversationKind: gate.c.kind, publish: gate.visualization };
    });
  }
  async sourceWatermarkCurrent(tx, conversation, task, watermark) {
    const current = conversation.data().lastChangeSeq;
    if (!Number.isSafeInteger(watermark) || watermark < 0 || watermark > current) deny(409, 'INVALID_CHANGE_CURSOR');
    if (watermark === current) return true;
    const messages = conversation.ref.collection('messages');
    const postId = task.scheduledOccurrence?.postId;
    // Edits and recalls leave editedAt on the authoritative message. The
    // ordered query excludes appends and can stop at the first affected row.
    let changes = messages.where('changeSeq', '>', watermark).where('seq', '<=', task.messageSeq)
      .orderBy('changeSeq').orderBy('seq').orderBy('editedAt');
    if (postId) {
      const root = await tx.get(messages.doc(postId));
      if (root.get('editedAt') && root.get('changeSeq') > watermark && root.get('seq') <= task.messageSeq) return false;
      changes = changes.where('postId', '==', postId);
    }
    return (await tx.get(changes.limit(1).select())).empty;
  }
  async validateTask(tx, team, task, { checkPost = true, member: knownMember, source: knownSource, pickupAt, schedule } = {}) {
    if (team.parent.id === 'services' && !serviceScope.permitsRequester((await tx.get(team)).data(), task.requester.uid))
      deny(403, 'TASK_REVOKED');
    const memberRef = team.collection('members').doc(task.requester.uid), chatRef = team.collection('conversations').doc(task.conversationId);
    const [member, conversation, message] = knownSource
      ? [knownMember ?? await tx.get(memberRef), knownSource.chat, knownSource.message]
      : knownMember ? [knownMember, ...await tx.getAll(chatRef, chatRef.collection('messages').doc(task.messageId))]
        : await tx.getAll(memberRef, chatRef, chatRef.collection('messages').doc(task.messageId));
    const c = conversation.data(), source = message.data();
    if (member.data()?.generation !== task.requester.generation || !c?.memberUids?.includes(task.requester.uid)
      || (c.kind === 'channel' && (!task.channelGeneration || activeChannelGeneration(c, task.requester.uid) !== task.channelGeneration))
      || !c.participants?.includes(`shared_bot:${task.sharedBotId}`)
      || (c.executionPolicy && !c.executionPolicy.targets.includes(task.sharedBotId))
      // An unasked task stands only while the Chat still lets its Bot answer unasked. A Bot DM task was asked for, and charged: it stands.
      || (unasked(task, c) && !c.autoReply?.targets.includes(task.sharedBotId))
      || !source || (!task.scheduledOccurrence && source.recalled) || source.changeId !== task.changeId || source.seq !== task.messageSeq) deny(403, 'TASK_REVOKED');
    if (task.protectedAnswerIds?.length) {
      const answers = await tx.getAll(...task.protectedAnswerIds.map(id => team.collection('artifacts').doc(id)),
        { fieldMask: ['revokedAt'] });
      if (answers.some(answer => !answer.exists || answer.get('revokedAt'))) deny(409, 'SOURCE_CHANGED');
    }
    if (task.scheduledOccurrence) {
      const plan = (schedule ?? await tx.get(conversation.ref.collection('chatSchedules').doc(task.scheduledOccurrence.scheduleId))).data();
      if (!plan || !['channel','bot_dm'].includes(c.kind) || !same(plan.creator, task.requester)
        || plan.sharedBotId !== task.sharedBotId || !same(task.maintainer, plan.maintainer)
        || !c.memberUids.includes(task.maintainer.uid) || !c.participants.includes('user:' + task.requester.uid)
        || (!task.epoch && (plan.status !== 'active' || plan.revision !== task.scheduleRevision || plan.activeTaskId !== task.taskId)))
        deny(403, 'TASK_REVOKED');
      if (!task.epoch && pickupAt !== undefined) {
        const slot = task.scheduledOccurrence.scheduledFor;
        if (plan.pendingFor > slot || (plan.nextRunAt > slot && plan.nextRunAt <= pickupAt && plan.dispatchAt <= pickupAt))
          deny(409, 'SOURCE_CHANGED');
      }
      const originalRef = conversation.ref.collection('messages').doc(plan.sourceMessageId);
      const [original, owner] = task.maintainer.uid === task.requester.uid ? [await tx.get(originalRef), member]
        : await tx.getAll(originalRef, team.collection('members').doc(task.maintainer.uid));
      if (owner.get('generation') !== task.maintainer.generation || !original.exists || original.get('recalled')
        || original.get('changeId') !== plan.sourceChangeId || (c.kind === 'bot_dm' && (c.sharedBotId !== task.sharedBotId
          || c.memberUids.some(uid => uid !== task.maintainer.uid && uid !== task.requester.uid)))) deny(403, 'TASK_REVOKED');
      const inPost = Boolean(plan.postId);
      if (!mayPost(c, 'user:' + task.requester.uid, inPost) || (checkPost && (!mayPost(c, 'shared_bot:' + task.sharedBotId, inPost)
        || (inPost && (c.posting?.mode !== 'posts' || !await liveChannelPostRoot(tx, conversation.ref, plan.postId)))))) deny(403, 'TASK_REVOKED');
    } else if (checkPost && c.kind === 'channel' && source.postId && !await liveChannelPostRoot(tx, conversation.ref, source.postId, source, task.messageId))
      deny(403, 'TASK_REVOKED');
    // A task a v1 data event or handoff started (`dataCause`) stands on a dataset grant that no longer exists.
    if (task.dataCause) deny(403, 'TASK_REVOKED');
    return conversation;
  }
  requesterAuthorized(bot, task) {
    return identityPermitted(bot, task.requester) && task.botRevision === bot.identity.revision
      && bot.grants.every(grant => this.grantPermits(grant, task.requester));
  }
  async activeRequester(tx, team, task, bot, now, options) {
    if (task.cancelRequestedAt) deny(409, 'TASK_CANCELLED');
    if (task.deadline <= now) deny(409, 'TASK_EXPIRED');
    if (!this.requesterAuthorized(bot, task)) deny(403, 'TASK_REVOKED');
    return this.validateTask(tx, team, task, options);
  }
  /** Everything a model permit (first start or continue) needs: current deployment,
   * requester authority, source watermark, Bot×Chat lock ownership and message order. */
  async admitRun(tx, team, task, bot, deployment, watermark, now, { first = false, answerMessageId, schedule } = {}) {
    if (task.scheduledOccurrence && deployment.chatSchedules !== true) deny(409, 'CHAT_SCHEDULE_HOST_UNSUPPORTED');
    if (!deployment.ready || deployment.onlineUntil <= now || !this.requesterAuthorized(bot, task)
        || !(await hostGates(tx, this.db, [deployment], now))[0]) deny(403, 'TASK_REVOKED');
    const conversation = await this.validateTask(tx, team, task, { pickupAt: first ? now : undefined, schedule });
    if (!await this.sourceWatermarkCurrent(tx, conversation, task, watermark)) deny(409, 'SOURCE_CHANGED');
    const lockRef = team.collection('chatExecutionLocks').doc(hash([task.sharedBotId, task.conversationId]));
    // A first start passes over earlier optional tasks of the Chat (`superseded`): it sees their messages too. Anything else queued earlier goes first.
    const [lockRead, queueRead, answerRead] = await Promise.allSettled([
      tx.get(lockRef), this.earlierQueued(tx, team, task, bot, now, first, deployment.chatSchedules === true),
      answerMessageId === undefined ? undefined : Promise.resolve().then(() =>
        tx.get(conversation.ref.collection('messages').doc(answerMessageId))),
    ]);
    // Settle the transaction reads and keep the lock, queue, and answer error order.
    if (lockRead.status === 'rejected') throw lockRead.reason;
    if (queueRead.status === 'rejected') throw queueRead.reason;
    if (answerRead.status === 'rejected') throw answerRead.reason;
    const lock = lockRead.value.data(), { superseded, retired, blocked, mergePage } = queueRead.value;
    const staleLock = retired.some(({ task: old }) => old.taskId === lock?.taskId);
    const locked = lock && lock.until > now && lock.taskId !== task.taskId && !staleLock;
    return { lockRef, lock, staleLock, free: !locked && !blocked, conversation, superseded, retired,
      mergePage: mergePage && !locked && conversation.get('kind') === 'bot_dm', answerMessage: answerRead.value?.data() };
  }
  /**
   * Check prior queued work before granting the Chat lock. Retire requests that can no longer run.
   * A valid optional request only yields when a later task starts or receives a triage decision.
   */
  async earlierQueued(tx, team, task, bot, now, supersede, includeSchedules = true) {
    const batchSize = 100;
    const query = team.collection('tasks').where('sharedBotId', '==', task.sharedBotId)
      .where('conversationId', '==', task.conversationId).where('state', '==', 'queued')
      .where('deadline', '>', now).where('messageSeq', '<', task.messageSeq).limit(batchSize + 1);
    const eligible = [];
    let cursor;
    // Hosts that cannot pick up a scheduled occurrence can still handle human
    // messages. A hidden scheduled row must not occupy the ordering window.
    while (eligible.length <= batchSize) {
      const page = await tx.get(cursor ? query.startAfter(cursor) : query);
      eligible.push(...page.docs.filter(doc => includeSchedules || !doc.get('scheduledOccurrence')));
      if (page.size <= batchSize) break;
      cursor = page.docs.at(-1);
    }
    const reader = batchDocumentReads(tx);
    const checked = await Promise.all(eligible.slice(0, batchSize).map(async doc => {
      const previous = doc.data();
      if (!previous.cancelRequestedAt && previous.deploymentId === task.deploymentId && this.requesterAuthorized(bot, previous)) {
        try { await this.validateTask(reader, team, previous); return { doc, previous, valid: true }; }
        catch (error) { if (!(error instanceof SharedBotError && error.code === 'TASK_REVOKED')) throw error; }
      }
      return { doc, previous, waiting: await handBackOf(reader, team, previous, now) };
    }));
    const retired = checked.filter(row => !row.valid).map(({ doc, previous, waiting }) => ({ ref: doc.ref, task: previous, waiting }));
    const superseded = checked.filter(({ valid, previous }) => valid && supersede && previous.optional && !previous.resume && previous.epoch === 0)
      .map(({ doc }) => doc.ref);
    const more = eligible.length > batchSize;
    return { superseded, retired, blocked: more || retired.length + superseded.length < checked.length,
      mergePage: more && superseded.length === batchSize };
  }
  retirePredecessors(tx, team, retired, now) {
    for (const { ref, task, waiting } of retired) {
      const state = task.unverifiedOperations > 0 ? 'needs_reconciliation' : 'cancelled';
      tx.update(ref, { state, finishedAt: now, resume: FieldValue.delete(),
        ...(state === 'needs_reconciliation' ? { reconciledState: 'cancelled' } : {}), ...shown(task, null, state) });
      if (waiting) handBack(tx, team, waiting, now, 'failed', '');
    }
    if (retired.length) tx.set(team.collection('signals').doc(retired[0].task.sharedBotId), { updatedAt: FieldValue.serverTimestamp() });
  }
  supersede(tx, superseded, now) {
    for (const ref of superseded) tx.update(ref, { state: 'declined', declineReason: 'superseded', finishedAt: now });
  }
  async start(context) {
    const { tx, team, identity, command, now } = context;
    const p = command.payload;
    const { deployment, bot } = await this.checkHost(tx, team, identity, p);
    const ref = team.collection('tasks').doc(p.taskId), snapshot = await tx.get(ref), task = snapshot.data();
    if (!task || task.deploymentId !== p.deploymentId) deny(404, 'TASK_REQUIRED');
    context.scheduledReceipt = Boolean(task.scheduledOccurrence);
    if (task.state !== 'queued' || task.epoch >= 1) return { execute: false, taskId: p.taskId };
    if (task.deadline <= now) { tx.update(ref, { state: 'expired' }); return { execute: false, taskId: p.taskId }; }
    if (p.expectedMessageSeq !== undefined && p.expectedMessageSeq !== task.messageSeq) deny(409, 'SOURCE_CHANGED');
    if (task.botRevision !== bot.identity.revision) deny(403, 'TASK_REVOKED');
    // The task of a reply round starts only once its round has chosen it.
    if (task.roundId && !['won', 'promoted'].includes(task.round?.outcome)) deny(409, 'ROUND_OPEN');
    const schedule = task.scheduledOccurrence && await tx.get(team.collection('conversations').doc(task.conversationId)
      .collection('chatSchedules').doc(task.scheduledOccurrence.scheduleId));
    const { lockRef, free, conversation, superseded, retired, staleLock, mergePage } = await this.admitRun(tx, team, task, bot, deployment,
      p.expectedLastChangeSeq, now, { first: true, schedule });
    const sessionPartition = conversation.get('kind') === 'channel' && !schedule
      ? (await tx.get(chatSessionRef(team, task))).get('partition') : undefined;
    if (sessionPartition !== p.expectedSessionPartition) deny(409, 'SOURCE_CHANGED');
    if (!free) {
      this.retirePredecessors(tx, team, retired, now);
      if (staleLock) tx.delete(lockRef);
      // The host selects the latest DM in a burst. Consume a full page only when
      // every checked predecessor can yield and no active lock is in the way.
      if (mergePage) {
        this.supersede(tx, superseded, now);
        tx.set(team.collection('signals').doc(task.sharedBotId), { updatedAt: FieldValue.serverTimestamp() });
      }
      return { execute: false, taskId: p.taskId };
    }
    // The Bots this run may hand part of the request to (B8), read before anything is written.
    const delegates = await delegationOffers(this, { tx, team, task, bot, deployment, conversation });
    if (schedule) {
      let charge;
      try { charge = await requestQuota(tx, team, task.requester, [bot], now); }
      catch (error) {
        if (error.code !== 'REQUEST_QUOTA_EXCEEDED') throw error;
        tx.update(ref, { state: 'cancelled', finishedAt: now, scheduleQuotaDeferred: true });
        deferScheduleQuota(tx, team, schedule, task, now);
        tx.set(team.collection('signals').doc(task.sharedBotId), { updatedAt: FieldValue.serverTimestamp() });
        return { execute: false, taskId: p.taskId, state: 'cancelled' };
      }
      charge();
      const lastRun = schedule.get('lastRun');
      if (lastRun?.taskId === task.taskId && lastRun.reason === 'WORKSPACE_PREPARATION_RETRY')
        tx.update(schedule.ref, { 'lastRun.reason': FieldValue.delete() });
    }
    // Unasked runs in groups and channels count against the Bot's own daily limit, not anyone's request quota.
    else if (unasked(task, conversation.data())) {
      const day = nowDay(now), quotaRef = team.collection('requestQuotas').doc(hash([day, 'auto', task.sharedBotId]));
      const used = (await tx.get(quotaRef)).data()?.used ?? 0, limit = bot.autoReply?.daily ?? 0;
      if (used + 1 > limit) {
        this.retirePredecessors(tx, team, retired, now);
        if (staleLock) tx.delete(lockRef);
        tx.update(ref, { state: 'declined', declineReason: 'quota', finishedAt: now });
        this.supersede(tx, superseded, now);
        tx.set(team.collection('signals').doc(task.sharedBotId), { updatedAt: FieldValue.serverTimestamp() });
        return { execute: false, taskId: p.taskId, state: 'declined' };
      }
      tx.set(quotaRef, { day, used: used + 1, limit });
    }
    const permitId = grantPermit(command, 1), deadline = now + task.activeBudgetMs;
    this.retirePredecessors(tx, team, retired, now);
    this.supersede(tx, superseded, now);
    tx.set(lockRef, { taskId: p.taskId, until: deadline });
    const started = { grantPhase: deployment.order?.phase ?? null, grantGeneration: deployment.hostGeneration ?? 0,
      state: 'running', startedAt: now, attemptStartedAt: now, epoch: 1, deadline, permitDigest: hash(permitId),
      hostId: p.hostId, accountEpoch: p.accountEpoch, inputLastChangeSeq: p.expectedLastChangeSeq,
      ...(sessionPartition ? { sessionPartition } : {}) };
    tx.update(ref, started);
    tx.set(team.collection('signals').doc(task.sharedBotId), { updatedAt: FieldValue.serverTimestamp() });
    return { execute: true, permitId, task: taskView({ ...task, ...started }, now), deployment, ...scheduleContext(task, deployment),
      ...(sessionPartition ? { sessionPartition } : {}),
      inputs: bot.grants, messageId: task.messageId, messageSeq: task.messageSeq, ...(delegates.length ? { delegates } : {}),
      ...this.listOffer(bot, deployment) };
  }
  async continueRun(context) {
    const { tx, team, identity, command, now } = context;
    const p = command.payload;
    const { deployment, bot } = await this.checkHost(tx, team, identity, p);
    const ref = team.collection('tasks').doc(p.taskId), task = (await tx.get(ref)).data();
    if (!task || task.deploymentId !== p.deploymentId) deny(404, 'TASK_REQUIRED');
    context.scheduledReceipt = Boolean(task.scheduledOccurrence);
    const refused = { execute: false, taskId: p.taskId }, answer = p.reason === 'answer';
    if (p.expectedEpoch !== task.epoch || task.cancelRequestedAt) return refused;
    if (!Number.isSafeInteger(task.epoch + 1)) deny(409, 'TASK_EPOCH_EXHAUSTED');
    if (answer ? task.state !== 'queued' || !task.resume : task.state !== 'running' || task.hostId !== p.hostId) return refused;
    // The wait was for another Bot's reply (B8): what it says is in the service's record, not in a message of the Chat.
    const delegating = answer && Boolean(task.resume.delegation || task.resume.refusal);
    if (task.deadline <= now) {
      // A queued task past its pick-up limit is expired; a running one stays derived-interrupted.
      if (answer) tx.update(ref, { state: 'expired' });
      return refused;
    }
    if (answer && task.checkpointDigest !== p.checkpointDigest) deny(409, 'CHECKPOINT_MISMATCH');
    if (task.unverifiedOperations > 0) {
      // No model execution is created over a side effect whose outcome is not established (detailed design 12.4 step 3).
      const open = (await tx.get(team.collection('operations').where('taskId', '==', task.taskId))).docs.map(doc => doc.data()).filter(unverified);
      const reconcile = open.filter(operation => operation.category === 'queryable' && operation.state === 'dispatched');
      // The host can still ask the outside system about these and settle them under the permit it holds.
      if (reconcile.length === open.length) return { ...refused, reconcile: reconcile.map(operation => operation.operationId).sort() };
      const lockRef = team.collection('chatExecutionLocks').doc(hash([task.sharedBotId, task.conversationId]));
      const lock = (await tx.get(lockRef)).data();
      tx.update(ref, { state: 'needs_reconciliation', finishedAt: now, resume: FieldValue.delete(), ...shown(task, null, 'needs_reconciliation') });
      if (lock?.taskId === task.taskId) tx.delete(lockRef);
      tx.set(team.collection('signals').doc(task.sharedBotId), { updatedAt: FieldValue.serverTimestamp() });
      return { ...refused, state: 'needs_reconciliation' };
    }
    if (task.botRevision !== bot.identity.revision) deny(403, 'TASK_REVOKED');
    const { lockRef, lock, staleLock, free, conversation, answerMessage, retired } = await this.admitRun(tx, team, task, bot, deployment, task.inputLastChangeSeq, now,
      answer && !delegating ? { answerMessageId: task.resume.answerMessageId } : undefined);
    if (answer && !delegating && (!answerMessage || answerMessage.recalled || answerMessage.editedAt || answerMessage.seq !== task.resume.answerSeq)) deny(409, 'SOURCE_CHANGED');
    if (!free) {
      this.retirePredecessors(tx, team, retired, now);
      if (staleLock) tx.delete(lockRef);
      return refused;
    }
    const outcome = delegating ? await waitOutcome(tx, team, task) : null;
    const delegates = await delegationOffers(this, { tx, team, task, bot, deployment, conversation });
    // The replay of the call the run waited on needs that Bot offered, whatever has changed since.
    const asked = outcome?.delegation;
    if (asked && !delegates.some(offer => offer.sharedBotId === asked.targetBotId)) delegates.push({ sharedBotId: asked.targetBotId, name: asked.targetName ?? asked.targetBotId });
    // Waiting is free; a recovered attempt is charged up to now, so the absolute deadline never moves.
    const spent = Math.max(0, Math.min(task.activeBudgetMs, task.activeSpentMs + (answer ? 0 : now - task.attemptStartedAt)));
    const remaining = task.activeBudgetMs - spent, signals = team.collection('signals').doc(task.sharedBotId);
    this.retirePredecessors(tx, team, retired, now);
    if (remaining < minRunMs) {
      tx.update(ref, { state: 'failed', activeSpentMs: spent, finishedAt: now, resume: FieldValue.delete(), permitDigest: null });
      if (staleLock || lock?.taskId === task.taskId) tx.delete(lockRef);
      tx.set(signals, { updatedAt: FieldValue.serverTimestamp() });
      return { ...refused, state: 'failed' };
    }
    const epoch = task.epoch + 1, permitId = grantPermit(command, epoch), deadline = now + remaining;
    const physicalDispatchesSpent = Math.max(task.physicalDispatchesSpent, p.dispatchedRequests);
    const wait = !answer ? undefined : outcome ?? { waitId: task.resume.waitId, answerMessageId: task.resume.answerMessageId, answerSeq: task.resume.answerSeq,
      ...(task.resume.decision ? { decision: task.resume.decision } : {}) };
    const next = { grantPhase: deployment.order?.phase ?? null, grantGeneration: deployment.hostGeneration ?? 0,
      state: 'running', epoch, attemptStartedAt: now, activeSpentMs: spent, deadline, permitDigest: hash(permitId),
      hostId: p.hostId, accountEpoch: p.accountEpoch, checkpointDigest: p.checkpointDigest, physicalDispatchesSpent };
    tx.update(ref, { ...next, resume: FieldValue.delete() });
    tx.set(lockRef, { taskId: task.taskId, until: deadline });
    tx.set(signals, { updatedAt: FieldValue.serverTimestamp() });
    const { resume: _resume, ...rest } = task;
    return { execute: true, permitId, epoch, task: taskView({ ...rest, ...next }, now), deployment, inputs: bot.grants, ...scheduleContext(task, deployment),
      ...(task.sessionPartition ? { sessionPartition: task.sessionPartition } : {}),
      messageId: task.messageId, messageSeq: task.messageSeq, remainingActiveMs: remaining, physicalDispatchesSpent, ...(wait ? { wait } : {}),
      ...this.listOffer(bot, deployment), ...(delegates.length ? { delegates } : {}) };
  }
  /** The result/question audience gate. A model-produced text enters a shared Chat only when
   * the source is still current and every present reader may see every published input. */
  async outputGate(transaction, team, task, bot, p) {
    // Validation, the audience and the post root must see the same complete snapshots.
    // Keep this reader local to the current transaction attempt.
    const tx = batchDocumentReads(transaction);
    const conversation = await this.validateTask(tx, team, task, { checkPost: false }), c = conversation.data();
    const sourceCurrent = await this.sourceWatermarkCurrent(tx, conversation, task, task.inputLastChangeSeq);
    const members = c.memberUids.length ? await tx.getAll(...c.memberUids.map(uid => team.collection('members').doc(uid))) : [];
    const liveReaders = members.filter(doc => doc.exists).map(doc => memberIdentity(doc.id, doc.data()));
    const audience = task.channelInputAudience;
    const readers = audience ? currentChannelReaders(c, liveReaders, audience) : liveReaders;
    const grantsMatch = same([...p.inputGrantIds].sort(), [...task.inputGrantIds].sort()) && task.botRevision === bot.identity.revision;
    const source = c.kind === 'channel' && !task.scheduledOccurrence ? (await tx.get(conversation.ref.collection('messages').doc(task.messageId))).data() : undefined;
    const postId = task.scheduledOccurrence ? task.scheduledOccurrence.postId : source?.postId ?? (source?.channelPost ? task.messageId : undefined);
    const posts = c.posting?.mode === 'posts';
    const startPost = Boolean(task.scheduledOccurrence && !postId && posts);
    const postingDenied = c.kind === 'channel' && ((Boolean(postId) || startPost) !== posts
      || !mayPost(c, `shared_bot:${task.sharedBotId}`, Boolean(postId))
      || (Boolean(postId) && !await liveChannelPostRoot(tx, conversation.ref, postId, source, source && task.messageId)));
    const allowed = !postingDenied && sourceCurrent && p.outputAudience.mode === 'published_inputs' && grantsMatch && identityPermitted(bot, task.requester)
      && liveReaders.every(reader => bot.grants.every(grant => this.grantPermits(grant, reader)))
      && (!audience || readers.some(reader => sameMember(reader, task.requester)));
    const restrictedGrants = bot.grants.some(grant =>
      grant.usePolicy.mode === 'listed' || (grant.kind !== 'persona' && grant.sourceAudience.mode !== 'team'));
    const restricted = c.kind === 'channel' && (Boolean(audience) || restrictedGrants);
    const fullScheduleAudience = task.scheduledOccurrence && audience && !restrictedGrants
      && members.every(doc => doc.exists) && readers.length === members.length;
    const visualization = supportsVisualization(c.kind) && allowed && (!restricted || Boolean(fullScheduleAudience
      && botVisualizationEditEnabled(process.env.TEAM_BOT_VISUALIZATION_EDIT_CHANNELS, team.id, task.conversationId)));
    const refusal = sourceCurrent ? '结果需要授权，请联系助手维护者。' : '消息已更新，本次结果未发布。请重新提问。';
    return { conversation, c, readers, sourceCurrent, allowed, restricted, visualization, refusal, postingDenied, postId, startPost };
  }
  /** One Bot-authored, task-linked message with its change record and conversation pointers. */
  botMessage(tx, { conversation, c, postId, startPost }, task, bot, identity, now, { messageId, changeId, text, fields }) {
    const seq = c.lastSeq + 1, changeSeq = c.lastChangeSeq + 1, at = new Date(now);
    if (!Number.isSafeInteger(seq) || !Number.isSafeInteger(changeSeq)) deny(409, 'CURSOR_LIMIT');
    const author = { kind: 'shared_bot', sharedBotId: task.sharedBotId, displayName: bot.name };
    countPostReply(tx, conversation.ref, postId);
    const replyTo = task.scheduledOccurrence ? postId : task.messageId;
    tx.create(conversation.ref.collection('messages').doc(messageId), { seq, changeSeq, changeId, author, kind: 'text', text,
      taskId: task.taskId, ...(replyTo ? { replyTo } : {}), ...(postId ? { postId } : {}),
      ...(startPost ? { channelPost: true, postStats: { replies: 0, likes: 0, views: 0, revision: 0 } } : {}), createdAt: at, ...fields });
    tx.create(conversation.ref.collection('changes').doc(changeId), { seq: changeSeq, messageId, operation: 'create',
      actorUid: identity.uid, generation: identity.generation, at: FieldValue.serverTimestamp(),
      textDigest: createHash('sha256').update(text).digest('hex') });
    tx.update(conversation.ref, { lastSeq: seq, lastChangeSeq: changeSeq, lastChange: { id: changeId, seq: changeSeq },
      lastMessage: { id: messageId, seq, at, author, preview: messagePreview(text) } });
    return seq;
  }
  /**
   * A run's result from its host. With `hold` (`holdReply`) the Bot's maintainer wants to read a reply before it is posted, so a reply that would be posted is
   * kept for them instead (`awaiting_approval`, see `held-replies.mjs`); every other result, a refusal, a failure and a decline among them, ends as it does without it.
   */
  async complete(context, hold = false) {
    const { tx, team, identity, command: { payload: p }, now, visualizationOutput } = context;
    const { bot } = await this.checkHost(tx, team, identity, p);
    const ref = team.collection('tasks').doc(p.taskId), task = (await tx.get(ref)).data();
    if (!task || task.deploymentId !== p.deploymentId || task.permitDigest !== hash(p.permitId)) deny(403, 'EXECUTION_PERMIT_REQUIRED');
    context.scheduledReceipt = Boolean(task.scheduledOccurrence);
    const { accountEpoch: _accountEpoch, ...stableResult } = p;
    const visualization = visualizationOutput?.descriptor;
    const resultDigest = hash(visualizationOutput ? { stableResult, artifactIntent: visualizationOutput.intent } : stableResult);
    if (task.resultDigest) {
      if (task.resultDigest !== resultDigest) deny(409, 'TASK_RESULT_CONFLICT');
      return { taskId: task.taskId, state: task.state, replyId: task.replyId ?? null, artifactId: task.artifactId ?? null };
    }
    if (task.state !== 'running' || p.finishedAt < task.attemptStartedAt || p.finishedAt > task.deadline || p.finishedAt > now) deny(409, 'TASK_EXPIRED');
    const lockRef = team.collection('chatExecutionLocks').doc(hash([task.sharedBotId, task.conversationId]));
    const lock = (await tx.get(lockRef)).data();
    if (task.cancelRequestedAt) {
      // The one accepted completion of a cancelled task records usage but publishes nothing. Operations already sent keep
      // their real or unknown outcome: the view carries `unverifiedOperations`, cancelling never claims a rollback.
      tx.update(ref, { state: 'cancelled', resultDigest, replyId: null, artifactId: null, usage: p.usage, finishedAt: p.finishedAt, deliveredAt: now });
      if (lock?.taskId === p.taskId) tx.delete(lockRef);
      return { taskId: task.taskId, state: 'cancelled', replyId: null, artifactId: null };
    }
    // An unasked run whose Chat no longer lets its Bot answer, or whose message was edited or recalled, ends the same way: nobody asked it,
    // so nothing is posted, and the Chat is free for its Bot again at once instead of when the run's deadline passes.
    const chat = task.optional ? (await tx.get(team.collection('conversations').doc(task.conversationId))).data() : undefined;
    const revoked = unasked(task, chat) && p.outcome !== 'declined' && await this.validateTask(tx, team, task).then(() => false,
      error => { if (error instanceof SharedBotError && error.code === 'TASK_REVOKED') return true; throw error; });
    if (p.outcome === 'declined' || revoked) {
      if (!task.optional) deny(400, 'TASK_NOT_OPTIONAL');
      // The Bot chose silence: usage is recorded and nothing is posted.
      const declineReason = revoked ? 'revoked' : 'model';
      const state = task.unverifiedOperations > 0 ? 'needs_reconciliation' : 'declined';
      tx.update(ref, { state, resultDigest, replyId: null, artifactId: null, usage: p.usage, finishedAt: p.finishedAt, deliveredAt: now,
        declineReason, ...(state === 'declined' ? {} : { reconciledState: 'declined' }), ...shown(task, null, state) });
      if (lock?.taskId === p.taskId) tx.delete(lockRef);
      return { taskId: task.taskId, state, replyId: null, artifactId: null };
    }
    const gate = await this.outputGate(tx, team, task, bot, p), fate = await this.fate(tx, team, task, gate, p, now);
    if (hold && fate.allowed) {
      const expiresAt = now + approvalMs;
      // The draft is a document of its own that only the service reads: the task, which members read through `taskView`, carries none of it.
      tx.create(team.collection('heldReplies').doc(task.taskId), { schemaVersion: 1, taskId: task.taskId, sharedBotId: task.sharedBotId,
        conversationId: task.conversationId, messageId: task.messageId, requester: task.requester, maintainer: task.maintainer,
        unasked: unasked(task, gate.c), heldAt: now, expiresAt, unverifiedOperations: task.unverifiedOperations, visibility: task.visibility,
        result: { outcome: 'completed', text: p.text, finishedAt: p.finishedAt, inputGrantIds: p.inputGrantIds, outputAudience: p.outputAudience, usage: p.usage,
          ...(p.voiceReply ? { voiceReply: p.voiceReply } : {}),
          ...(p.mediaUnsupported ? { mediaUnsupported: true } : {}),
          ...(p.fileInputLimited ? { fileInputLimited: true } : {}),
          ...(p.document ? { document: p.document } : {}), ...(p.readFiles ? { readFiles: p.readFiles } : {}), ...(p.revises ? { revises: p.revises } : {}) } });
      // The Chat is free for its Bot again at once; the deadline is now the time the maintainer has.
      tx.update(ref, { state: 'awaiting_approval', resultDigest, ...(p.mediaUnsupported ? { mediaUnsupported: true } : {}), ...(p.fileInputLimited ? { fileInputLimited: true } : {}), usage: p.usage, finishedAt: p.finishedAt, heldAt: now, deadline: expiresAt });
      if (lock?.taskId === p.taskId) tx.delete(lockRef);
      tx.set(team.collection('signals').doc(task.sharedBotId), { updatedAt: FieldValue.serverTimestamp() });
      return { taskId: task.taskId, state: 'awaiting_approval', replyId: null, artifactId: null };
    }
    const response = await this.post(tx, team, task, bot, identity, now, gate, fate, p, { resultDigest, visualization });
    if (lock?.taskId === p.taskId) tx.delete(lockRef);
    return response;
  }
  /**
   * What posting a finished result would come to, decided before anything is written. `allowed`: its text may enter the Chat. `stale`: it revises a document
   * that is no longer the one the Bot read. `silent`: nobody asked the run, so a failure or a refusal is recorded on the task and not posted.
   */
  async fate(tx, team, task, gate, p, now) {
    // A revision is saved only onto the revision the Bot read, of a document of this Bot in this Chat whose readers are
    // the Chat's readers; otherwise nothing is saved and the reply says so instead of the result.
    const base = gate.allowed && p.revises ? (await tx.get(team.collection('artifacts').doc(p.revises.artifactId))).data() : null;
    const stale = Boolean(gate.allowed && p.revises) && (!base || base.readOnly || base.conversationId !== task.conversationId || base.sharedBotId !== task.sharedBotId
      || base.botRevision !== task.botRevision || !same(byUid(base.readers), byUid(gate.readers)) || base.revision !== p.revises.expectedRevision
      || (gate.restricted && !same(base.channelReaders ?? [], this.artifactChannelReaders(gate)))
      || base.revision >= revisionLimit || base.digest === hash(p.document));
    // Check both the initial completion and re-approval of an earlier draft.
    // Use the normal denied path to retire the task and release its lock.
    const blocked = gate.allowed && !stale && [p.text, p.document?.title, p.document?.body].some(contentPolicy.blocksText);
    const allowed = gate.allowed && !stale && !blocked;
    // The run that asked another Bot for this reply, if it still waits for it: the reply goes to it, not to the Chat (B8).
    return { base, stale, allowed, blocked, silent: gate.postingDenied || ((p.mediaUnsupported || p.fileInputLimited) && !p.text) || (unasked(task, gate.c) && !(allowed && p.outcome === 'completed')), handBack: await handBackOf(tx, team, task, now) };
  }
  /**
   * A finished result enters its Chat: the reply as a message of the Bot, its document as an artifact revision, and the task as what that came to. The one
   * place this happens, for the host's own `completeTask` and for a maintainer's approval of a reply that was held (`approveReply`), which is the same
   * result later and with the maintainer in the host's place. `more` is written to the task with it.
   */
  async post(tx, team, task, bot, identity, now, gate, { base, stale, allowed, blocked, silent, handBack: handedBack }, p, more) {
    const { readers, sourceCurrent } = gate, ref = team.collection('tasks').doc(task.taskId);
    // A sleeping parent may miss its detach timer. A late reply goes to the Chat.
    if (handedBack && handedBack.waiter.wait.expiresAt > now) {
      // What the run that waits for this reply is told: the reply, that it may not be shared here, or that the Bot did not finish. Nothing enters the Chat.
      const settled = allowed ? p.outcome : stale || blocked ? 'failed' : sourceCurrent ? 'authorization_required' : 'failed';
      const state = task.unverifiedOperations > 0 ? 'needs_reconciliation' : settled;
      // A waiting Bot's publication may have a wider audience than the
      // inputs of the delegated run, and it can publish into the Channel.
      handBack(tx, team, handedBack, now, !allowed || gate.restricted ? 'withheld' : p.outcome === 'completed' ? 'done' : 'failed', p.text);
      tx.update(ref, { state, resultDigest: more.resultDigest, replyId: null, artifactId: null, usage: p.usage, finishedAt: p.finishedAt, deliveredAt: now,
        handedBack: true, ...(state === settled ? {} : { reconciledState: settled }), ...(more.approval ? { approval: more.approval } : {}) });
      return { taskId: task.taskId, state, replyId: null, artifactId: null };
    }
    // A completed reply may be a chart (`visualization`, from `completeTask` only: a held reply has none). Its page is the reply's id.
    const changeId = botId([p.taskId, 'reply-change']);
    const restricted = !silent && allowed && gate.restricted;
    const rich = !silent && allowed && gate.visualization && p.outcome === 'completed' ? more.visualization : undefined;
    const replyId = rich?.reference.page ?? botId([p.taskId, 'reply']);
    const activateVisualization = rich && await confirmVisualizationDelivery(tx, team, gate.c, {
      teamId: team.id, conversationId: task.conversationId, messageId: replyId,
    }, identity.uid, rich, now, task);
    // Shown on the reply as its sources, and kept on the task as the record of what the model was given.
    const read = allowed && !restricted && p.outcome === 'completed' ? await taskFiles(tx, team, task, p.readFiles, !unasked(task, gate.c)) : [];
    const document = p.document ?? (restricted ? { title: 'Bot reply', body: p.text } : undefined);
    const replyText = restricted && p.document && p.text !== p.document.body ? p.text : undefined;
    const artifactId = silent || !allowed || !document ? null : p.revises ? p.revises.artifactId : hash([p.taskId, 'document']);
    const voiceReply = !silent && allowed && !restricted && !rich && !artifactId
      ? await enqueueVoice(tx, team, task, gate, p, now, replyId, changeId) : undefined;
    // A still-live parent resumes without the late text. An expired parent had no waiter.
    if (handedBack) handBack(tx, team, handedBack, now, 'detached', '');
    if (!silent) this.botMessage(tx, gate, task, bot, identity, now, { messageId: replyId, changeId,
      text: restricted ? 'This Bot reply is available to its original authorized readers.' :
        allowed ? p.text : blocked ? blockedReply : stale ? '文档已被修改或不可用，本次修改未保存。请重新提问。' : gate.refusal,
      fields: { deliveryId: hash([task.taskId, 'delivery']), ...(artifactId ? { artifactId } : {}),
        ...(voiceReply ? { voiceReply: voiceReply.status } : {}),
        ...(restricted ? { restrictedReply: true } : {}),
        ...(allowed && (task.managedScheduleId || task.scheduledOccurrence) ? { chatScheduleId: task.managedScheduleId ?? task.scheduledOccurrence.scheduleId } : {}),
        ...(rich ? { kind: 'visualization', visualization: restricted ? { ...rich, title: 'Scheduled report' } : rich } : {}),
        ...(read.length ? { readFiles: read.map(({ attachmentId, name }) => ({ attachmentId, name })) } : {}) } });
    if (activateVisualization) activateVisualization();
    if (artifactId) {
      this.writeBotArtifact(tx, team, task, gate, now, { artifactId, document, replyText,
        revision: p.revises ? base.revision + 1 : 1, restricted });
    }
    const settled = allowed ? p.outcome : stale || blocked ? 'failed' : sourceCurrent ? 'authorization_required' : 'failed';
    // A run that ends while an operation's outcome is unknown is not finished: a person has to check it first.
    const state = task.unverifiedOperations > 0 ? 'needs_reconciliation' : settled;
    // No restricted body, document or diagnostic trace is persisted in shared projections/receipts.
    tx.update(ref, { state, ...(voiceReply ? { voiceRetry: voiceReply.retry } : {}), resultDigest: more.resultDigest, replyId: silent ? null : replyId, artifactId, usage: p.usage, finishedAt: p.finishedAt, deliveredAt: now,
      ...(allowed && p.mediaUnsupported ? { mediaUnsupported: true } : {}),
      ...(allowed && p.fileInputLimited ? { fileInputLimited: true } : {}),
      ...(read.length ? { readFiles: read.map(({ attachmentId, sha256 }) => ({ attachmentId, sha256 })) } : {}),
      ...(state === settled ? {} : { reconciledState: settled }), ...shown(task, silent ? null : replyId, state), ...(more.approval ? { approval: more.approval } : {}) });
    return { taskId: task.taskId, state, replyId: silent ? null : replyId, artifactId };
  }
  artifactChannelReaders(gate) {
    return gate.readers.flatMap(reader => {
      const generation = activeChannelGeneration(gate.c, reader.uid);
      return generation ? [{ uid: reader.uid, generation }] : [];
    }).sort((a, b) => a.uid.localeCompare(b.uid));
  }
  writeBotArtifact(tx, team, task, gate, now, { artifactId, document, replyText, revision = 1, restricted = false, readOnly = false,
    audience, sourceMessageId, author = { kind: 'shared_bot', sharedBotId: task.sharedBotId } }) {
    const ref = team.collection('artifacts').doc(artifactId), digest = hash(document);
    const reply = replyText ? { replyText } : {};
    if (revision > 1) tx.update(ref, { revision, digest, document, replyText: replyText || FieldValue.delete(), updatedAt: now });
    else tx.create(ref, { schemaVersion: 1, artifactId, taskId: task.taskId,
      sharedBotId: task.sharedBotId, conversationId: task.conversationId, botRevision: task.botRevision,
      revision, digest, document, ...reply, inputGrantIds: task.inputGrantIds, readers: audience?.readers ?? gate.readers, createdAt: now,
      ...(readOnly ? { readOnly } : {}),
      ...(sourceMessageId ? { sourceMessageId } : {}),
      ...(restricted ? { channelReaders: audience?.channelReaders ?? this.artifactChannelReaders(gate) } : {}) });
    tx.create(ref.collection('revisions').doc(String(revision)), { schemaVersion: 1, artifactId, revision,
      parentRevision: revision > 1 ? revision - 1 : null, operationId: hash([task.taskId, 'document']), digest, document, ...reply,
      author, sourceTaskId: task.taskId, createdAt: now });
  }
  async pauseForWait({ tx, team, identity, command: { payload: p }, now }) {
    const { deployment, bot } = await this.checkHost(tx, team, identity, p);
    if (!deployment.capabilities.durableWait) deny(409, 'DURABLE_WAIT_UNSUPPORTED');
    const ref = team.collection('tasks').doc(p.taskId), waitRef = team.collection('waits').doc(p.waitId);
    const [snapshot, waitSnapshot] = await tx.getAll(ref, waitRef), task = snapshot.data(), existing = waitSnapshot.data();
    if (!task || task.deploymentId !== p.deploymentId) deny(404, 'TASK_REQUIRED');
    const { accountEpoch: _accountEpoch, ...stable } = p, pauseDigest = hash(stable);
    if (existing) {
      if (existing.pauseDigest !== pauseDigest) deny(409, 'WAIT_CONFLICT');
      return { taskId: task.taskId, state: 'waiting', waitId: p.waitId, messageId: existing.messageId, expiresAt: existing.expiresAt,
        ...(existing.holdsUntil ? { holdsUntil: existing.holdsUntil } : {}) };
    }
    if (task.permitDigest !== hash(p.permitId)) deny(403, 'EXECUTION_PERMIT_REQUIRED');
    if (task.resultDigest) {
      // A refused pause already ended the task; only the identical pause replays.
      if (task.resultDigest !== pauseDigest) deny(409, 'WAIT_CONFLICT');
      return { taskId: task.taskId, state: task.state, waitId: p.waitId, messageId: null, expiresAt: null };
    }
    if (task.state !== 'running' || p.pausedAt < task.attemptStartedAt || p.pausedAt > task.deadline || p.pausedAt > now) deny(409, 'TASK_EXPIRED');
    if (task.cancelRequestedAt) deny(409, 'TASK_CANCELLED');
    const lockRef = team.collection('chatExecutionLocks').doc(hash([task.sharedBotId, task.conversationId]));
    const lock = (await tx.get(lockRef)).data();
    // Past its deadline another request may own the Chat; a late pause must not take it back.
    if (lock && lock.taskId !== task.taskId && lock.until > now) deny(409, 'TASK_EXPIRED');
    await this.assertEffectHost(tx, deployment, task, now);
    const proposal = p.kind === 'tool_approval' ? await this.proposal(tx, team, task, bot, deployment, p.approval) : null;
    const gate = await this.outputGate(tx, team, task, bot, p), { sourceCurrent, allowed } = gate;
    const blocked = allowed && [p.question, p.delegation?.request, proposal?.view.title,
      ...(proposal?.view.changes ?? []).flatMap(change => [change.text, change.item?.text])].some(contentPolicy.blocksText);
    if (!allowed || blocked) {
      // Same as a refused result: the generic notice is published, no question and no wait exist.
      const replyId = gate.postingDenied ? null : botId([p.taskId, 'reply']), changeId = botId([p.taskId, 'reply-change']);
      if (replyId) this.botMessage(tx, gate, task, bot, identity, now, { messageId: replyId, changeId, text: blocked ? blockedReply : gate.refusal,
        fields: { deliveryId: hash([task.taskId, 'delivery']) } });
      const state = sourceCurrent && !blocked ? 'authorization_required' : 'failed';
      tx.update(ref, { state, resultDigest: pauseDigest, replyId, artifactId: null, finishedAt: p.pausedAt, deliveredAt: now, ...shown(task, replyId, state) });
      if (lock?.taskId === task.taskId) tx.delete(lockRef);
      return { taskId: task.taskId, state, waitId: p.waitId, messageId: null, expiresAt: null };
    }
    if (p.kind === 'delegation') return this.parkForDelegation({ tx, team, task, ref, waitRef, lockRef, bot, deployment, p, now, pauseDigest, gate });
    const { messageId, changeId } = questionIds(task.taskId, p.waitId), expiresAt = now + p.expiresInMs;
    const artifactId = gate.restricted ? hash([task.taskId, p.waitId, 'question']) : undefined;
    if (artifactId) {
      const document = proposal ? { title: proposal.view.title,
        body: proposal.view.changes.map(change => {
          const { op, item, itemId, text, done } = change;
          const existing = item ? JSON.stringify(item) : itemId;
          if (op === 'add') return `- Add ${JSON.stringify(text)}`;
          if (op === 'remove') return `- Remove ${existing}`;
          return `- Update ${existing}${text === undefined ? '' : ` to ${JSON.stringify(text)}`}${done === undefined ? '' : done ? ' and mark complete' : ' and mark incomplete'}`;
        }).join('\n') } : { title: 'Bot question', body: p.question };
      this.writeBotArtifact(tx, team, task, gate, now, { artifactId, document, restricted: true, readOnly: true });
    }
    const approval = proposal && (artifactId ? { title: 'Protected proposal', changes: [], privateReview: true } : proposal.view);
    this.botMessage(tx, gate, task, bot, identity, now, { messageId, changeId,
      text: artifactId ? (proposal ? 'Review the attached proposal before deciding.' : 'Open the attached document to read the Bot’s question.') : proposal?.text ?? p.question,
      fields: { waitId: p.waitId, ...(artifactId ? { artifactId, restrictedReply: true } : {}), ...(approval ? { approval } : {}) } });
    tx.create(waitRef, { schemaVersion: 1, waitId: p.waitId, taskId: task.taskId, conversationId: task.conversationId,
      sharedBotId: task.sharedBotId, kind: p.kind, recipient: task.requester, requestDigest: p.requestDigest,
      checkpointDigest: p.checkpointDigest, messageId, createdAt: now, expiresAt, state: 'pending', pauseDigest,
      ...(artifactId && !proposal ? { protectedQuestionId: artifactId } : {}),
      ...(proposal ? { operationId: proposal.operationId, operationDigest: proposal.operationDigest } : {}) });
    const spent = Math.max(0, Math.min(task.activeBudgetMs - task.activeSpentMs, p.pausedAt - task.attemptStartedAt));
    tx.update(ref, { state: 'waiting', deadline: expiresAt, activeSpentMs: task.activeSpentMs + spent, currentWaitId: p.waitId, currentWaitKind: p.kind,
      checkpointDigest: p.checkpointDigest, physicalDispatchesSpent: Math.max(task.physicalDispatchesSpent, p.dispatchedRequests),
      permitDigest: null });
    tx.set(lockRef, { taskId: task.taskId, until: expiresAt });
    return { taskId: task.taskId, state: 'waiting', waitId: p.waitId, messageId, expiresAt };
  }
  /**
   * `pauseTask` of kind `delegation` (B8): the run handed part of the request to another Bot and waits for its reply. The delegation and the wait are made in one
   * transaction, so the Bot asked cannot answer before the run waits, and a delegation that is refused leaves no Bot asked: the run is queued again at once, with the
   * reason as the outcome of its wait. The wait lasts `expiresInMs` (about ten minutes); the task itself stays a day, since its Desktop may be off when the reply comes.
   */
  async parkForDelegation({ tx, team, task, ref, waitRef, lockRef, bot, deployment, p, now, pauseDigest, gate }) {
    if (!p.delegation.logicalStepId.startsWith(`${task.taskId}/`)) deny(400, 'INVALID_INPUT');
    const made = gate.restricted ? { ok: false, code: 'DELEGATION_WITHHELD' } : await delegate(this, { tx, team, task, bot, deployment, now, waitId: p.waitId, gate,
      call: { logicalStepId: p.delegation.logicalStepId, target: p.delegation.target, text: p.delegation.request, expectReply: true } });
    const spent = Math.max(0, Math.min(task.activeBudgetMs - task.activeSpentMs, p.pausedAt - task.attemptStartedAt)), deadline = now + hostWaitMs;
    const paused = { activeSpentMs: task.activeSpentMs + spent, currentWaitId: p.waitId, currentWaitKind: 'delegation', checkpointDigest: p.checkpointDigest,
      physicalDispatchesSpent: Math.max(task.physicalDispatchesSpent, p.dispatchedRequests), permitDigest: null };
    // `holdsUntil`: the task stays that long, whatever happens to the wait; its Desktop reads it to know how long to keep what it needs to go on.
    const wait = { schemaVersion: 1, waitId: p.waitId, taskId: task.taskId, conversationId: task.conversationId, sharedBotId: task.sharedBotId, kind: 'delegation',
      recipient: task.requester, requestDigest: p.requestDigest, checkpointDigest: p.checkpointDigest, createdAt: now, pauseDigest, holdsUntil: deadline };
    const signals = team.collection('signals').doc(task.sharedBotId);
    if (!made.ok) {
      tx.create(waitRef, { ...wait, messageId: null, expiresAt: now, state: 'resolved', resolvedAt: now, delegationId: null, delegationOutcome: 'refused', refusal: made.code });
      tx.update(ref, { ...paused, state: 'queued', deadline, resume: { waitId: p.waitId, refusal: made.code, target: p.delegation.target } });
      tx.set(lockRef, { taskId: task.taskId, until: deadline });
      tx.set(signals, { updatedAt: FieldValue.serverTimestamp() });
      return { taskId: task.taskId, state: 'queued', waitId: p.waitId, messageId: null, expiresAt: now, holdsUntil: deadline };
    }
    const expiresAt = now + p.expiresInMs;
    tx.create(waitRef, { ...wait, messageId: made.messageId, expiresAt, state: 'pending', delegationId: made.delegationId });
    tx.update(ref, { ...paused, state: 'waiting', deadline, currentWaitUntil: expiresAt, currentDelegation: { sharedBotId: p.delegation.target, taskId: made.taskId } });
    tx.set(lockRef, { taskId: task.taskId, until: deadline });
    return { taskId: task.taskId, state: 'waiting', waitId: p.waitId, messageId: made.messageId, expiresAt, holdsUntil: deadline };
  }
  /**
   * A running task hands part of the request to another Bot and goes on (B8): its message in the Chat and the other Bot's task are made, and the other Bot answers
   * in the Chat itself. The request is the Bot's own text entering the Chat, so it is checked like a reply is (`outputGate`). A refusal is an answer, not an error:
   * `{ sent: false, code }`, which the run tells the model in words.
   */
  async delegateTask({ tx, team, identity, command: { payload: p }, now }) {
    const { deployment, bot } = await this.checkHost(tx, team, identity, p);
    const ref = team.collection('tasks').doc(p.taskId), task = (await tx.get(ref)).data();
    if (!task || task.deploymentId !== p.deploymentId) deny(404, 'TASK_REQUIRED');
    if (task.state !== 'running' || task.permitDigest !== hash(p.permitId)) deny(403, 'EXECUTION_PERMIT_REQUIRED');
    if (task.cancelRequestedAt) deny(409, 'TASK_CANCELLED');
    if (task.deadline <= now) deny(409, 'TASK_EXPIRED');
    if (!p.logicalStepId.startsWith(`${task.taskId}/`)) deny(400, 'INVALID_INPUT');
    const gate = await this.outputGate(tx, team, task, bot, p);
    if (!gate.allowed || gate.restricted) return { sent: false, code: 'DELEGATION_WITHHELD' };
    await this.assertEffectHost(tx, deployment, task, now);
    const made = await delegate(this, { tx, team, task, bot, deployment, now, gate,
      call: { logicalStepId: p.logicalStepId, target: p.target, text: p.request, expectReply: false } });
    return made.ok ? { sent: true, delegationId: made.delegationId, taskId: made.taskId, messageId: made.messageId } : { sent: false, code: made.code };
  }
  /** One exact change a run asks to make to its Bot's list, checked and described for the member who has to approve it.
   * The approval is of this operation and these parameters only: `recordOperation` accepts nothing else under it. */
  async proposal(tx, team, task, bot, deployment, a) {
    if (bot.sharedList?.approval !== 'requester' || !deployment.capabilities.writeOperations) deny(409, 'APPROVAL_UNSUPPORTED');
    if (operationIdOf(task, a.logicalStepId, 'store_idempotent') !== a.operationId) deny(400, 'OPERATION_ID_MISMATCH');
    const list = (await tx.get(team.collection('lists').doc(task.sharedBotId))).data();
    // The item as it reads now, so the approver sees what would be renamed, ticked or removed. An unknown item is shown by its id.
    const changes = a.changes.map(change => change.op === 'add' ? { op: 'add', text: change.text.trim() }
      : { ...change, ...(change.text === undefined ? {} : { text: change.text.trim() }),
        item: list.items.find(item => item.itemId === change.itemId)?.text ?? null });
    return { operationId: a.operationId, operationDigest: hash({ expectedDataRevision: a.expectedDataRevision, changes: a.changes }),
      text: `Asks to change the list “${bot.sharedList.title}” (${changes.length} ${changes.length === 1 ? 'change' : 'changes'}).`,
      view: { title: bot.sharedList.title, changes } };
  }
  /** The requester's reply to what their task waits for: the answer to a question, or the decision on a proposed change. */
  async answerWait({ tx, team, identity, self, command: { action, payload: p }, now }) {
    const deciding = action === 'decideWait';
    if (deciding) p = { ...p, text: p.decision === 'approve' ? 'Approved' : 'Declined' };
    const { ref, value: c } = await this.conversation(tx, team, p.conversationId, identity, true);
    if (p.messageId.startsWith('bot_') || p.changeId.startsWith('bot_')) deny(400, 'INVALID_INPUT');
    const waitRef = team.collection('waits').doc(p.waitId), wait = (await tx.get(waitRef)).data();
    if (!wait || wait.conversationId !== p.conversationId) deny(404, 'WAIT_REQUIRED');
    if (!same(wait.recipient, identity)) deny(403, 'WAIT_RECIPIENT_REQUIRED');
    // A run waiting for another Bot's reply is not waiting for a person.
    if (wait.kind === 'delegation') deny(409, 'WAIT_KIND_MISMATCH');
    const [message, change] = await tx.getAll(ref.collection('messages').doc(p.messageId), ref.collection('changes').doc(p.changeId));
    if ((wait.kind === 'tool_approval') !== deciding) deny(409, 'WAIT_KIND_MISMATCH');
    const digest = hash({ action, requester: identity, ...p });
    if (message.exists || change.exists) {
      const replayDigest = wait.protectedQuestionId && wait.responseMessageId === p.messageId
        ? wait.responseDigest : change.data()?.submissionDigest;
      if (replayDigest !== digest || !change.data()?.submissionReceipt) deny(409, 'MESSAGE_ID_CONFLICT');
      return change.data().submissionReceipt;
    }
    const channelGeneration = requireChannelGeneration(c, identity.uid, p.channelGeneration, deny);
    if (!deciding && contentPolicy.blocksText(p.text)) deny(400, 'CONTENT_BLOCKED');
    const taskRef = team.collection('tasks').doc(wait.taskId), task = (await tx.get(taskRef)).data();
    if (wait.state !== 'pending' || wait.expiresAt <= now || !task || task.state !== 'waiting' || task.currentWaitId !== p.waitId) deny(409, 'WAIT_CLOSED');
    const bot = (await tx.get(team.collection('sharedBots').doc(task.sharedBotId))).data();
    if (!bot || !this.requesterAuthorized(bot, task)) deny(403, 'TASK_REVOKED');
    await this.validateTask(tx, team, task);
    const replyTarget = (await tx.get(ref.collection('messages').doc(wait.messageId))).data();
    const protectedAudience = wait.protectedQuestionId
      ? (await this.artifactAccess(tx, team, identity, wait.protectedQuestionId)).artifact : undefined;
    const channelContent = await channelMessageFields(tx, ref, c, `user:${identity.uid}`,
      { replied: replyTarget, replyTo: wait.messageId, failWith: deny });
    const lockRef = team.collection('chatExecutionLocks').doc(hash([task.sharedBotId, task.conversationId]));
    const lock = (await tx.get(lockRef)).data();
    const [held, rounds] = await Promise.all([supersedable(tx, team, c, p.conversationId), openRounds(tx, team, c, p.conversationId)]);
    const seq = c.lastSeq + 1, changeSeq = c.lastChangeSeq + 1;
    if (!Number.isSafeInteger(seq) || !Number.isSafeInteger(changeSeq)) deny(409, 'CURSOR_LIMIT');
    const response = { messageId: p.messageId, changeId: p.changeId, changeSeq, taskId: task.taskId };
    const author = { kind: 'user', uid: identity.uid, displayName: self.displayName || 'Member' }, at = new Date(now);
    const protectedAnswerId = protectedAudience ? hash([task.taskId, p.waitId, 'answer']) : undefined;
    const text = protectedAnswerId ? 'Open the attached document to read the requester’s answer.' : p.text;
    if (protectedAnswerId) this.writeBotArtifact(tx, team, task, undefined, now, { artifactId: protectedAnswerId,
      document: { title: 'Answer to Bot', body: p.text }, restricted: true, readOnly: true, audience: protectedAudience, sourceMessageId: p.messageId,
      author: { kind: 'user', ...identity } });
    countPostReply(tx, ref, channelContent.postId);
    tx.create(ref.collection('messages').doc(p.messageId), { seq, changeSeq, changeId: p.changeId, text, kind: 'text', author,
      createdAt: at, ...(!protectedAnswerId && p.formats?.length ? { formats: p.formats } : {}),
      ...(protectedAnswerId ? { artifactId: protectedAnswerId, restrictedReply: true } : {}),
      replyTo: wait.messageId, ...channelContent, waitId: p.waitId, sourceTaskId: task.taskId, ...(deciding ? { decision: p.decision } : {}) });
    tx.create(ref.collection('changes').doc(p.changeId), { seq: changeSeq, messageId: p.messageId, operation: 'create',
      actorUid: identity.uid, generation: identity.generation, textDigest: createHash('sha256').update(text).digest('hex'),
      at: FieldValue.serverTimestamp(),
      ...(channelGeneration === undefined ? {} : { channelGeneration }), ...(!protectedAnswerId ? { submissionDigest: digest } : {}),
      submissionReceipt: response });
    tx.update(ref, { lastSeq: seq, lastChangeSeq: changeSeq, lastChange: { id: p.changeId, seq: changeSeq },
      lastMessage: { id: p.messageId, seq, at, author, preview: messagePreview(text) } });
    // A declined change still continues the task: the Bot is told, and nothing can be recorded under a denied wait.
    tx.update(waitRef, { state: deciding && p.decision === 'deny' ? 'denied' : 'resolved', responseMessageId: p.messageId, responseSeq: seq,
      resolvedAt: now, ...(deciding ? { decision: p.decision } : {}), ...(protectedAnswerId ? { responseDigest: digest } : {}) });
    const deadline = now + queueMs;
    tx.update(taskRef, { state: 'queued', deadline,
      ...(protectedAnswerId ? { protectedAnswerIds: FieldValue.arrayUnion(protectedAnswerId),
        channelInputAudience: intersectChannelAudiences(task.channelInputAudience, protectedAudience) } : {}),
      resume: { waitId: p.waitId, answerMessageId: p.messageId, answerSeq: seq, ...(deciding ? { decision: p.decision } : {}),
        ...(protectedAnswerId ? { protectedAnswerId } : {}) } });
    // This continuation still owns its original checkpoint. Later tasks mount
    // a fresh Chat transcript before any model can read a persisted answer.
    if (protectedAnswerId && !task.scheduledOccurrence)
      tx.set(chatSessionRef(team, task), { partition: protectedAnswerId });
    if (!lock || lock.until <= now || lock.taskId === task.taskId) tx.set(lockRef, { taskId: task.taskId, until: deadline });
    tx.set(team.collection('signals').doc(task.sharedBotId), { updatedAt: FieldValue.serverTimestamp() });
    endSuperseded(tx, team, held, now);
    voidRounds(tx, team, rounds, now);
    return response;
  }
  async cancelTask({ tx, team, identity, command: { payload: p }, now }) {
    const ref = team.collection('tasks').doc(p.taskId), task = (await tx.get(ref)).data();
    if (!task) deny(404, 'TASK_REQUIRED');
    const bot = (await tx.get(team.collection('sharedBots').doc(task.sharedBotId))).data();
    // The person who asked and the Bot's maintainer; for a task another Bot asked for (B8), also the maintainer of the Bot that asked.
    if (!await canCancel(tx, team, task, bot, identity)) deny(403, 'TASK_CANCEL_FORBIDDEN');
    const state = taskView(task, now).state;
    if (!['queued', 'waiting', 'running', 'awaiting_approval'].includes(state)) deny(409, 'TASK_FINISHED');
    const lockRef = team.collection('chatExecutionLocks').doc(hash([task.sharedBotId, task.conversationId]));
    const lock = (await tx.get(lockRef)).data();
    // What was asked of other Bots under this task is cancelled with it, and the task that waits for this one's reply goes on at once.
    const planned = await planCancel(tx, team, task, now);
    const waitRef = state === 'waiting' ? team.collection('waits').doc(task.currentWaitId) : null;
    if (state === 'running') {
      if (!task.cancelRequestedAt) tx.update(ref, { cancelRequestedAt: now });
    } else {
      tx.update(ref, { state: 'cancelled', finishedAt: now, resume: FieldValue.delete() });
      if (waitRef) tx.update(waitRef, { state: 'revoked', resolvedAt: now });
      // A reply held for approval goes with its task: nobody reads it any more.
      if (state === 'awaiting_approval') tx.delete(team.collection('heldReplies').doc(task.taskId));
      if (lock?.taskId === task.taskId) tx.delete(lockRef);
    }
    applyCancel(tx, team, task, planned, now);
    tx.set(team.collection('signals').doc(task.sharedBotId), { updatedAt: FieldValue.serverTimestamp() });
    return { taskId: task.taskId, state: state === 'running' ? 'running' : 'cancelled' };
  }
  /** The durable `prepared -> dispatched` record. Only `dispatch: true` lets the host call out; the record is never
   * written after the call. A second attempt gets `dispatch` again only for a category that is safe to send twice. */
  async recordOperation({ tx, team, identity, command: { payload: p }, now }) {
    const { deployment, bot } = await this.checkHost(tx, team, identity, p);
    const ref = team.collection('tasks').doc(p.taskId), operationRef = team.collection('operations').doc(p.operationId);
    const [snapshot, operationSnapshot] = await tx.getAll(ref, operationRef), task = snapshot.data(), existing = operationSnapshot.data();
    if (!task || task.deploymentId !== p.deploymentId) deny(404, 'TASK_REQUIRED');
    if (operationIdOf(task, p.logicalStepId, p.category) !== p.operationId) deny(400, 'OPERATION_ID_MISMATCH');
    if (task.state !== 'running' || task.permitDigest !== hash(p.permitId)) deny(403, 'EXECUTION_PERMIT_REQUIRED');
    if (p.tool.name === listWriteTool && bot.sharedList?.approval === 'requester') {
      // Only the approved operation with the approved parameters, for the member who approved it, in this task.
      const wait = p.approvalRef ? (await tx.get(team.collection('waits').doc(p.approvalRef))).data() : null;
      if (!wait || wait.taskId !== task.taskId || wait.kind !== 'tool_approval' || wait.state !== 'resolved' || wait.decision !== 'approve'
        || wait.operationId !== p.operationId || wait.operationDigest !== p.digest || !same(wait.recipient, task.requester)) deny(403, 'APPROVAL_REQUIRED');
    }
    if (existing) {
      const { tool, digest, approvalRef = null } = p;
      if (existing.taskId !== task.taskId || existing.category !== p.category
        || !same({ tool, digest, approvalRef }, { tool: existing.tool, digest: existing.digest, approvalRef: existing.approvalRef })) deny(409, 'OPERATION_CONFLICT');
      if (existing.state !== 'dispatched') return { operationId: p.operationId, state: existing.state, dispatch: false,
        ...(existing.resultDigest ? { resultDigest: existing.resultDigest } : {}), ...(existing.reference ? { reference: existing.reference } : {}) };
      if (!replaySafe.has(existing.category) || task.cancelRequestedAt) return { operationId: p.operationId, state: 'dispatched', dispatch: false };
    }
    await this.assertEffectHost(tx, deployment, task, now);
    if (p.dispatchedAt < task.attemptStartedAt || p.dispatchedAt > task.deadline || p.dispatchedAt > now) deny(409, 'TASK_EXPIRED');
    if (task.channelInputAudience && p.category !== 'read') deny(403, 'WRITE_OPERATIONS_UNSUPPORTED');
    if (p.category !== 'read' && !deployment.capabilities.writeOperations) deny(409, 'WRITE_OPERATIONS_UNSUPPORTED');
    const conversation = await this.activeRequester(tx, team, task, bot, now);
    if (p.category !== 'read' && !await this.sourceWatermarkCurrent(tx, conversation, task, task.inputLastChangeSeq))
      deny(409, 'SOURCE_CHANGED');
    if (existing) {
      tx.update(operationRef, { epoch: task.epoch, hostId: p.hostId, dispatchedAt: p.dispatchedAt, recordedAt: now });
      return { operationId: p.operationId, state: 'dispatched', dispatch: true };
    }
    if (task.operationCount >= operationLimit) deny(409, 'OPERATION_LIMIT');
    tx.create(operationRef, { schemaVersion: 1, operationId: p.operationId, rootTaskId: task.rootTaskId, taskId: task.taskId,
      logicalStepId: p.logicalStepId, category: p.category, tool: p.tool, digest: p.digest, approvalRef: p.approvalRef ?? null,
      sharedBotId: task.sharedBotId, conversationId: task.conversationId, deploymentId: task.deploymentId, hostId: p.hostId,
      requester: task.requester, epoch: task.epoch, state: 'dispatched', dispatchedAt: p.dispatchedAt, recordedAt: now });
    tx.update(ref, { operationCount: task.operationCount + 1,
      unverifiedOperations: task.unverifiedOperations + (replaySafe.has(p.category) ? 0 : 1) });
    return { operationId: p.operationId, state: 'dispatched', dispatch: true };
  }
  /** The established outcome of a recorded operation. `unknown` keeps the task blocked; only a queryable
   * operation may leave `unknown` through the host, everything else needs the maintainer. */
  async settleOperation({ tx, team, identity, command: { payload: p }, now }) {
    await this.checkHost(tx, team, identity, p);
    const ref = team.collection('tasks').doc(p.taskId), operationRef = team.collection('operations').doc(p.operationId);
    const [snapshot, operationSnapshot] = await tx.getAll(ref, operationRef), task = snapshot.data(), operation = operationSnapshot.data();
    if (!task || task.deploymentId !== p.deploymentId) deny(404, 'TASK_REQUIRED');
    if (task.permitDigest !== hash(p.permitId)) deny(403, 'EXECUTION_PERMIT_REQUIRED');
    if (!operation || operation.taskId !== task.taskId) deny(404, 'OPERATION_REQUIRED');
    const reference = p.reference ?? null;
    if (operation.state === p.outcome && operation.resultDigest === p.resultDigest && (operation.reference ?? null) === reference) return { operationId: p.operationId, state: operation.state };
    const open = operation.state === 'dispatched' || (operation.state === 'unknown' && operation.category === 'queryable' && p.outcome !== 'unknown');
    if (!open || operation.resolvedBy) deny(409, 'OPERATION_CONFLICT');
    if (p.settledAt < operation.dispatchedAt || p.settledAt > now) deny(409, 'OPERATION_CONFLICT');
    const before = unverified(operation), next = { ...operation, state: p.outcome };
    tx.update(operationRef, { state: p.outcome, resultDigest: p.resultDigest, reference, settledAt: p.settledAt, settledRecordedAt: now });
    if (before !== unverified(next)) this.verified(tx, team, ref, task, now);
    return { operationId: p.operationId, state: p.outcome };
  }
  /** One operation of the task left the unverified set. A task that was only waiting for that is closed with the state
   * its completion had earned, or as interrupted when it never completed. */
  verified(tx, team, ref, task, now) {
    const remaining = task.unverifiedOperations - 1;
    const closes = remaining === 0 && task.state === 'needs_reconciliation';
    tx.update(ref, { unverifiedOperations: remaining,
      ...(closes ? { state: task.reconciledState ?? 'interrupted', reconciledAt: now, reconciledState: FieldValue.delete() } : {}) });
    tx.set(team.collection('signals').doc(task.sharedBotId), { updatedAt: FieldValue.serverTimestamp() });
    return closes ? task.reconciledState ?? 'interrupted' : null;
  }
  /** The Bot's maintainer states what really happened to an operation nobody could verify automatically. */
  async resolveOperation({ tx, team, identity, command: { payload: p }, now }) {
    const ref = team.collection('tasks').doc(p.taskId), operationRef = team.collection('operations').doc(p.operationId);
    const [snapshot, operationSnapshot] = await tx.getAll(ref, operationRef), task = snapshot.data(), operation = operationSnapshot.data();
    if (!task) deny(404, 'TASK_REQUIRED');
    // What a task did outside the Chat happened on its maintainer's computer: a later maintainer cannot say what happened there.
    if (!same(task.maintainer, identity)) deny(403, 'MAINTAINER_REQUIRED');
    if (!operation || operation.taskId !== task.taskId) deny(404, 'OPERATION_REQUIRED');
    const view = state => ({ taskId: task.taskId, state, operationId: p.operationId, operationState: p.resolution });
    if (operation.state === p.resolution && operation.resolvedBy) return view(taskView(task, now).state);
    if (!unverified(operation)) deny(409, 'OPERATION_CONFLICT');
    // While the run could still report by itself the maintainer does not overrule it.
    if (task.state === 'running' && task.deadline > now) deny(409, 'TASK_RUNNING');
    tx.update(operationRef, { state: p.resolution, resolvedBy: identity, resolvedAt: now });
    const closed = this.verified(tx, team, ref, task, now);
    return view(closed ?? taskView({ ...task, unverifiedOperations: task.unverifiedOperations - 1 }, now).state);
  }
  /** What a task did outside the Chat, for its requester and the Bot's maintainer. Parameters and results stay with the host. */
  async operations({ tx, team, identity, command: { payload: p } }) {
    const task = (await tx.get(team.collection('tasks').doc(p.taskId))).data();
    if (!task) deny(404, 'TASK_REQUIRED');
    await this.conversation(tx, team, task.conversationId, identity);
    if (!same(task.requester, identity) && !same(task.maintainer, identity)) deny(403, 'OPERATION_READ_FORBIDDEN');
    const rows = (await tx.get(team.collection('operations').where('taskId', '==', task.taskId))).docs.map(doc => doc.data());
    return { taskId: task.taskId, operations: rows.sort((a, b) => a.dispatchedAt - b.dispatchedAt || a.operationId.localeCompare(b.operationId))
      .map(o => ({ operationId: o.operationId, logicalStepId: o.logicalStepId, category: o.category, tool: o.tool, state: o.state,
        epoch: o.epoch, dispatchedAt: o.dispatchedAt, ...(o.settledAt ? { settledAt: o.settledAt } : {}),
        ...(o.resolvedBy ? { resolvedBy: o.resolvedBy, resolvedAt: o.resolvedAt } : {}) })) };
  }
  /** A run is offered the Bot's list only on a host that records its writes in the ledger. */
  listOffer(bot, deployment) {
    return bot.sharedList && deployment.capabilities.writeOperations ? { sharedList: bot.sharedList } : {};
  }
  /** The running task of this host, for one read or write of the Bot's list. */
  async listTask(tx, team, identity, p, now) {
    const { deployment, bot } = await this.checkHost(tx, team, identity, p);
    const ref = team.collection('tasks').doc(p.taskId), task = (await tx.get(ref)).data();
    if (!task || task.deploymentId !== p.deploymentId) deny(404, 'TASK_REQUIRED');
    if (task.state !== 'running' || task.permitDigest !== hash(p.permitId)) deny(403, 'EXECUTION_PERMIT_REQUIRED');
    if (!bot.sharedList || !deployment.capabilities.writeOperations) deny(404, 'LIST_REQUIRED');
    const conversation = await this.activeRequester(tx, team, task, bot, now);
    return { task, deployment, conversation, listRef: team.collection('lists').doc(task.sharedBotId) };
  }
  async taskList({ tx, team, identity, command: { payload: p }, now }) {
    const { listRef } = await this.listTask(tx, team, identity, p, now);
    return listView((await tx.get(listRef)).data());
  }
  /** Apply a task's recorded write once. The list change, the stored answer and the ledger outcome are one
   * transaction, so the operation is never dispatched-but-unsettled in this store and a repeat returns the same answer. */
  async writeTaskList({ tx, team, identity, command: { payload: p }, now, receipt }) {
    const { task, deployment, conversation, listRef } = await this.listTask(tx, team, identity, p, now);
    const operationRef = team.collection('operations').doc(p.operationId), answerRef = listRef.collection('operations').doc(`task_${p.operationId}`);
    const [operationSnapshot, answerSnapshot, listSnapshot] = await tx.getAll(operationRef, answerRef, listRef);
    const operation = operationSnapshot.data(), list = listSnapshot.data();
    const digest = hash({ expectedDataRevision: p.expectedDataRevision, changes: p.changes });
    if (!operation || operation.taskId !== task.taskId || operation.category !== 'store_idempotent'
      || operation.tool.name !== listWriteTool || operation.digest !== digest) deny(409, 'OPERATION_REQUIRED');
    if (answerSnapshot.exists) return receipt?.response ?? { ...answerSnapshot.data().answer, items: listView(list).items };
    await this.assertEffectHost(tx, deployment, task, now);
    if (operation.state !== 'dispatched') deny(409, 'OPERATION_CONFLICT');
    if (!await this.sourceWatermarkCurrent(tx, conversation, task, task.inputLastChangeSeq)) deny(409, 'SOURCE_CHANGED');
    const author = { kind: 'shared_bot', sharedBotId: task.sharedBotId, taskId: task.taskId, requester: task.requester };
    const applied = applyListChanges(list, p, author, now), next = applied.list;
    const answer = applied.error ? { applied: false, error: applied.error, dataRevision: list.dataRevision } : { applied: true, dataRevision: next.dataRevision };
    if (!applied.error) { tx.set(listRef, next); recordListRevision(tx, listRef, next, applied.log, author, p.operationId, now); }
    tx.create(answerRef, { schemaVersion: 1, operationId: p.operationId, taskId: task.taskId, digest, answer, createdAt: now });
    tx.update(operationRef, { state: answer.applied ? 'succeeded' : 'failed', resultDigest: hash(answer), reference: null, settledAt: now, settledRecordedAt: now });
    if (answer.applied) tx.set(team.collection('signals').doc(task.sharedBotId), { updatedAt: FieldValue.serverTimestamp() });
    return { ...answer, items: listView(applied.error ? list : next).items };
  }
  /** A Bot's list is read and changed by the members who may use the Bot, and by its maintainer. */
  async listAccess(tx, team, identity, sharedBotId) {
    const bot = (await tx.get(team.collection('sharedBots').doc(sharedBotId))).data();
    if (!bot?.sharedList || bot.identity.state === 'retired' || (!identityPermitted(bot, identity) && !ownerOf(bot, identity))) deny(404, 'LIST_REQUIRED');
    const ref = team.collection('lists').doc(sharedBotId);
    return { bot, ref, list: (await tx.get(ref)).data() };
  }
  async list({ tx, team, identity, command: { payload: p } }) {
    const { bot, list } = await this.listAccess(tx, team, identity, p.sharedBotId);
    return { sharedBotId: p.sharedBotId, title: bot.sharedList.title, description: bot.sharedList.description, ...listView(list), updatedAt: list.updatedAt };
  }
  /** A member's change is saved only on top of the revision it was made from; a repeated request returns what it already saved. */
  async writeList({ tx, team, identity, command: { payload: p }, now }) {
    const { ref, list } = await this.listAccess(tx, team, identity, p.sharedBotId);
    const answerRef = ref.collection('operations').doc(`member_${p.operationId}`), saved = (await tx.get(answerRef)).data();
    const digest = hash({ expectedDataRevision: p.expectedDataRevision, changes: p.changes });
    if (saved) {
      if (saved.digest !== digest || !same(saved.author, identity)) deny(409, 'OPERATION_CONFLICT');
      return { sharedBotId: p.sharedBotId, dataRevision: saved.dataRevision };
    }
    const author = { kind: 'user', ...identity }, applied = applyListChanges(list, p, author, now), next = applied.list;
    if (applied.error) deny(409, applied.error === 'DATA_REVISION_CONFLICT' ? 'LIST_REVISION_CONFLICT' : applied.error);
    tx.set(ref, next);
    recordListRevision(tx, ref, next, applied.log, author, p.operationId, now);
    tx.create(answerRef, { schemaVersion: 1, operationId: p.operationId, digest, author: identity, dataRevision: next.dataRevision, createdAt: now });
    tx.set(team.collection('signals').doc(p.sharedBotId), { updatedAt: FieldValue.serverTimestamp() });
    return { sharedBotId: p.sharedBotId, dataRevision: next.dataRevision };
  }
  /** Who changed the list, when and how: its kept revisions, newest first, a page at a time. A change by the Bot names
   * the request it was made for, so its source task can be looked up. */
  async listHistory({ tx, team, identity, command: { payload: p } }) {
    const { ref, list } = await this.listAccess(tx, team, identity, p.sharedBotId);
    let query = ref.collection('revisions').orderBy('dataRevision', 'desc');
    if (p.beforeRevision !== undefined) query = query.where('dataRevision', '<', p.beforeRevision);
    const rows = (await tx.get(query.limit(listHistoryPage + 1))).docs.map(doc => doc.data());
    return { sharedBotId: p.sharedBotId, dataRevision: list.dataRevision, hasMore: rows.length > listHistoryPage,
      revisions: rows.slice(0, listHistoryPage).map(r => ({ dataRevision: r.dataRevision, author: r.author, changes: r.changes, createdAt: r.createdAt })) };
  }
  async tasks({ tx, team, self, identity, command: { action, payload: p }, now, service }) {
    if (action === 'getTask') {
      const task = (await tx.get(team.collection('tasks').doc(p.taskId))).data();
      // Callers of a service are strangers to each other: another caller's task answers exactly as one that does not exist.
      if (!task || task.visibility === 'hidden' || (service && self.role !== 'owner' && task.requester.uid !== identity.uid))
        deny(404, 'TASK_REQUIRED');
      await this.conversation(tx, team, task.conversationId, identity);
      return taskView(task, now);
    }
    if (p.conversationId) await this.conversation(tx, team, p.conversationId, identity);
    let query = team.collection('tasks');
    // An unasked run nobody was shown is not read at all, so it never takes the place of one somebody asked for.
    if (p.conversationId) query = query.where('conversationId', '==', p.conversationId).where('visibility', 'in', ['asked', 'shown']);
    else query = query.where('requester.uid', '==', identity.uid).where('requester.generation', '==', identity.generation).where('visibility', '==', 'asked');
    query = query.orderBy('createdAt', 'desc').orderBy('__name__').limit(101);
    if (p.after) {
      const cursor = (await tx.get(team.collection('tasks').doc(p.after))).data();
      if (!cursor || (p.conversationId ? cursor.conversationId !== p.conversationId : !same(cursor.requester, identity))) deny(400, 'INVALID_TASK_CURSOR');
      query = query.startAfter(cursor.createdAt, p.after);
    }
    const page = await tx.get(query);
    const docs = page.docs.slice(0, 100);
    let visible = docs;
    if (!p.conversationId) {
      const chats = await readableTaskConversations(tx, team, docs, identity.uid);
      visible = docs.filter(doc => chats.has(doc.get('conversationId')));
    }
    return { tasks: visible.map(doc => taskView(doc.data(), now)), next: page.size > 100 ? docs.at(-1).id : null };
  }
  /** A member reads a shared document only while they are one of its readers, still read its Chat, and may see every input of the Bot. */
  async artifactAccess(tx, team, identity, artifactId, { mustParticipate = false, metadataOnly = false } = {}) {
    const ref = team.collection('artifacts').doc(artifactId);
    const artifact = metadataOnly ? (await tx.getAll(ref, { fieldMask: [
      'revokedAt', 'readers', 'conversationId', 'channelReaders', 'sharedBotId', 'botRevision', 'revision',
    ] }))[0].data() : (await tx.get(ref)).data();
    if (!artifact || artifact.revokedAt || !artifact.readers.some(member => same(member, identity))) deny(403, 'ARTIFACT_READ_REQUIRED');
    const { value: chat } = await this.conversation(tx, team, artifact.conversationId, identity, mustParticipate);
    if (artifact.channelReaders && !artifact.channelReaders.some(reader => reader.uid === identity.uid
      && reader.generation === activeChannelGeneration(chat, identity.uid))) deny(403, 'ARTIFACT_READ_REQUIRED');
    const bot = (await tx.get(team.collection('sharedBots').doc(artifact.sharedBotId))).data();
    // A document stands while the inputs it was made from are in force: a new publication or a pause ends that, a handover does not.
    if ((!identityPermitted(bot, identity) && !ownerOf(bot, identity)) || artifact.botRevision < (bot.sourceRevision ?? bot.identity.revision)
      || bot.grants.some(grant => !this.grantPermits(grant, identity))) deny(403, 'ARTIFACT_READ_REQUIRED');
    return { ref, artifact };
  }
  async artifact({ tx, team, identity, command: { payload: p } }) {
    const { ref, artifact } = await this.artifactAccess(tx, team, identity, p.artifactId);
    const requested = p.revision === undefined || p.revision === artifact.revision
      ? artifact : (await tx.get(ref.collection('revisions').doc(String(p.revision)))).data();
    if (!requested) deny(404, 'ARTIFACT_REVISION_REQUIRED');
    return { artifactId: p.artifactId, revision: requested.revision, digest: requested.digest, document: requested.document,
      ...(requested.replyText ? { replyText: requested.replyText } : {}), ...(artifact.readOnly ? { readOnly: true } : {}),
      currentRevision: artifact.revision };
  }
  /** Who changed a shared document and from which task, newest first; the bodies are read one revision at a time. */
  async artifactRevisions({ tx, team, identity, command: { payload: p } }) {
    const { ref, artifact } = await this.artifactAccess(tx, team, identity, p.artifactId, { metadataOnly: true });
    const revisions = ref.collection('revisions').select('revision', 'parentRevision', 'digest', 'document.title', 'author', 'createdAt', 'sourceTaskId');
    const rows = (await tx.get(revisions)).docs.map(doc => doc.data()).sort((a, b) => b.revision - a.revision);
    return { artifactId: p.artifactId, currentRevision: artifact.revision, revisions: rows.map(r => ({ revision: r.revision,
      parentRevision: r.parentRevision, digest: r.digest, title: r.document.title, author: r.author, createdAt: r.createdAt,
      ...(r.sourceTaskId ? { sourceTaskId: r.sourceTaskId } : {}) })) };
  }
  /** A member's edit becomes the next revision only when it was made from the current one. The edit and its
   * operation id are one transaction, so a repeated request returns the revision it already created. */
  async reviseArtifact({ tx, team, identity, command: { payload: p }, now }) {
    const { ref, artifact } = await this.artifactAccess(tx, team, identity, p.artifactId, { mustParticipate: true });
    if (artifact.readOnly) deny(403, 'ARTIFACT_READ_ONLY');
    const operationRef = ref.collection('operations').doc(p.operationId), digest = hash(p.document);
    const operation = (await tx.get(operationRef)).data();
    if (operation) {
      if (operation.digest !== digest || operation.expectedRevision !== p.expectedRevision || !same(operation.author, identity)) deny(409, 'OPERATION_CONFLICT');
      return { artifactId: p.artifactId, revision: operation.revision, digest };
    }
    if (artifact.revision !== p.expectedRevision) deny(409, 'ARTIFACT_REVISION_CONFLICT');
    if (artifact.digest === digest) deny(409, 'ARTIFACT_UNCHANGED');
    if ([p.document.title, p.document.body].some(contentPolicy.blocksText)) deny(400, 'CONTENT_BLOCKED');
    if (artifact.revision >= revisionLimit) deny(409, 'ARTIFACT_REVISION_LIMIT');
    const revision = artifact.revision + 1;
    tx.update(ref, { revision, digest, document: p.document, updatedAt: now });
    tx.create(ref.collection('revisions').doc(String(revision)), { schemaVersion: 1, artifactId: p.artifactId, revision,
      parentRevision: artifact.revision, operationId: p.operationId, digest, document: p.document,
      ...(artifact.replyText ? { replyText: artifact.replyText } : {}),
      author: { kind: 'user', ...identity }, createdAt: now });
    tx.create(operationRef, { schemaVersion: 1, operationId: p.operationId, revision, digest, expectedRevision: p.expectedRevision, author: identity, createdAt: now });
    tx.set(team.collection('signals').doc(artifact.sharedBotId), { updatedAt: FieldValue.serverTimestamp() });
    return { artifactId: p.artifactId, revision, digest };
  }
  async assertQueuedHost(tx, deployment, now) {
    if (!(await hostGates(tx, this.db, [deployment], now))[0]) deny(403, 'TASK_REVOKED');
  }
  /** A repeated decline is answered from its receipt even after takeover. */
  async decline({ tx, team, identity, command: { payload: p }, now }) {
    const { bot, deployment } = await this.checkHost(tx, team, identity, p);
    const ref = team.collection('tasks').doc(p.taskId), task = (await tx.get(ref)).data();
    if (!task || task.deploymentId !== p.deploymentId) deny(404, 'TASK_REQUIRED');
    if (!task.optional) deny(409, 'TASK_NOT_OPTIONAL');
    if (task.state === 'declined') return { taskId: p.taskId, state: 'declined' };
    if (task.state !== 'queued' || task.epoch !== 0) deny(409, 'TASK_ALREADY_STARTED');
    await this.assertQueuedHost(tx, deployment, now);
    // A judgement covers the earlier messages its host was shown with this one; a revoked task's message was never judged, so the earlier ones are.
    // A task revoked or expired while its host judged it is still declined: only the earlier ones stay as they are.
    const judged = p.reason === 'triage' && await this.activeRequester(tx, team, task, bot, now).then(() => true, error => {
      if (error instanceof SharedBotError && ['TASK_CANCELLED', 'TASK_EXPIRED', 'TASK_REVOKED'].includes(error.code)) return false;
      throw error;
    });
    const { superseded, retired } = judged ? await this.earlierQueued(tx, team, task, bot, now, true) : { superseded: [], retired: [] };
    const lockRef = team.collection('chatExecutionLocks').doc(hash([task.sharedBotId, task.conversationId]));
    const lock = retired.length ? (await tx.get(lockRef)).data() : undefined;
    this.retirePredecessors(tx, team, retired, now);
    if (retired.some(({ task: old }) => old.taskId === lock?.taskId)) tx.delete(lockRef);
    tx.update(ref, { state: 'declined', declineReason: p.reason, finishedAt: now });
    this.supersede(tx, superseded, now);
    tx.set(team.collection('signals').doc(task.sharedBotId), { updatedAt: FieldValue.serverTimestamp() });
    return { taskId: p.taskId, state: 'declined' };
  }
  /**
   * The host says what it decided about an optional task, before it acts on it, for its maintainer's log. The verdict stays with the task: until the task has
   * started a later one replaces it (a restarted host judges again), and after that the same one again is answered and a different one is refused.
   */
  async recordTriage({ tx, team, identity, command: { payload: p }, now }) {
    const { deployment } = await this.checkHost(tx, team, identity, p);
    const ref = team.collection('tasks').doc(p.taskId), task = (await tx.get(ref)).data();
    if (!task || task.deploymentId !== p.deploymentId) deny(404, 'TASK_REQUIRED');
    if (!task.optional) deny(409, 'TASK_NOT_OPTIONAL');
    const triage = { action: p.action, source: p.source, ...(p.reason ? { reason: p.reason } : {}),
      ...(p.probability !== undefined ? { probability: Math.round(p.probability * 1000) / 1000 } : {}) };
    if (task.triage) { const { at: _at, ...kept } = task.triage; if (same(kept, triage)) return { taskId: p.taskId }; }
    if (task.state !== 'queued' || task.epoch !== 0) deny(409, task.triage ? 'TRIAGE_CONFLICT' : 'TASK_ALREADY_STARTED');
    await this.assertQueuedHost(tx, deployment, now);
    tx.update(ref, { triage: { ...triage, at: now } });
    return { taskId: p.taskId };
  }
  /**
   * What the maintainer's host decided about the unasked messages of one of their Bots, newest verdict first. Tasks nobody was shown are in it,
   * since the log is for the maintainer alone; a Chat the maintainer does not read is not. A reply held for the maintainer's approval says how that went (`approval`).
   */
  async triageLog({ tx, team, identity, command: { payload: p }, now }) {
    const bot = (await tx.get(team.collection('sharedBots').doc(p.sharedBotId))).data();
    if (!bot || !ownerOf(bot, identity)) deny(403, 'MAINTAINER_REQUIRED');
    let docs, nextCursor;
    if (p.taskIds) {
      const tasks = await tx.getAll(...p.taskIds.map(id => team.collection('tasks').doc(id)));
      docs = tasks.filter(doc => doc.exists && doc.get('taskId') === doc.id
        && doc.get('sharedBotId') === p.sharedBotId && doc.get('conversationId') === p.conversationId
        && doc.get('triage.at') != null);
    } else {
      const limit = p.limit ?? 20;
      let query = team.collection('tasks').where('sharedBotId', '==', p.sharedBotId);
      if (p.conversationId) query = query.where('conversationId', '==', p.conversationId);
      query = query.orderBy('triage.at', 'desc').orderBy('__name__').limit(limit + 1);
      if (p.cursor) {
        const cursor = (await tx.get(team.collection('tasks').doc(p.cursor))).data();
        if (!cursor || cursor.sharedBotId !== p.sharedBotId || cursor.triage?.at === undefined || (p.conversationId && cursor.conversationId !== p.conversationId)) deny(400, 'INVALID_TRIAGE_CURSOR');
        query = query.startAfter(cursor.triage.at, p.cursor);
      }
      const page = await tx.get(query);
      docs = page.docs.slice(0, limit);
      if (page.size > limit) nextCursor = docs.at(-1).id;
    }
    const chats = await readableTaskConversations(tx, team, docs, identity.uid, ['title']);
    const items = docs.flatMap(doc => {
      const t = doc.data(), chat = chats.get(t.conversationId);
      if (!chat) return [];
      const state = taskView(t, now).state, approval = approvalOutcome(t, state);
      return [{ taskId: t.taskId, conversationId: t.conversationId, messageId: t.messageId, createdAt: t.createdAt,
        triage: t.triage, state, ...(approval ? { approval } : {}), ...(t.round ? { round: t.round } : {}), ...(t.delegation ? { delegation: t.delegation } : {}),
        ...(chat.title ? { conversationTitle: chat.title } : {}) }];
    });
    return { items, ...(nextCursor ? { nextCursor } : {}) };
  }
  /** Any member taking part in the Chat chooses which of its Bots may answer unasked; each Bot must allow it itself. */
  async conversationAutoReply({ tx, team, identity, command: { payload: p } }) {
    const { ref, value } = await this.conversation(tx, team, p.conversationId, identity, true);
    requireChannelGeneration(value, identity.uid, p.channelGeneration, deny);
    if ((value.autoReply?.revision ?? 0) !== p.expectedRevision) deny(409, 'AUTO_REPLY_REVISION_CONFLICT');
    if (p.targets.some(id => !value.participants.includes(`shared_bot:${id}`))) deny(403, 'BOT_PARTICIPANT_REQUIRED');
    // Only a Bot being switched on must allow it now. One already on that no longer does (paused, or republished without it) can be kept
    // while another is switched, as the clients send it: it is admitted no task until it allows it again.
    const added = p.targets.filter(id => !(value.autoReply?.targets ?? []).includes(id));
    const bots = added.length ? await tx.getAll(...added.map(id => team.collection('sharedBots').doc(id))) : [];
    if (bots.some(doc => !doc.data()?.autoReply || doc.data().identity.state !== 'published')) deny(409, 'AUTO_REPLY_UNAVAILABLE');
    const revision = p.expectedRevision + 1;
    // The two settings a Chat may add keep their value when a caller that does not know them (or does not mean to change them) leaves them out.
    const keep = field => (p[field] ?? value.autoReply?.[field]) === undefined ? {} : { [field]: p[field] ?? value.autoReply[field] };
    tx.update(ref, { autoReply: { revision, targets: p.targets, ...keep('maxReplies'), ...keep('humanMentions') } });
    return { revision };
  }
  /**
   * Any member taking part in the Chat may narrow what one of its Bots can use here, within what the Bot published. The narrowing is a whole value:
   * a list that is left out does not narrow that kind, and `null` lifts it. A cleared entry keeps its revision, so a stale caller cannot write over a later one.
   */
  async conversationBotScope({ tx, team, identity, command: { payload: p } }) {
    const { ref, value } = await this.conversation(tx, team, p.conversationId, identity, true);
    requireChannelGeneration(value, identity.uid, p.channelGeneration, deny);
    if (!value.participants.includes(`shared_bot:${p.sharedBotId}`)) deny(403, 'BOT_PARTICIPANT_REQUIRED');
    const current = value.botScopes?.[p.sharedBotId];
    if ((current?.revision ?? 0) !== p.expectedRevision) deny(409, 'BOT_SCOPE_REVISION_CONFLICT');
    if (p.scope && !withinPublished((await tx.get(team.collection('sharedBots').doc(p.sharedBotId))).data()?.scope, p.scope)) deny(409, 'SCOPE_NOT_PUBLISHED');
    const revision = p.expectedRevision + 1;
    tx.update(ref, { botScopes: { ...(value.botScopes ?? {}), [p.sharedBotId]: { revision, ...(p.scope ?? {}) } } });
    return { revision };
  }
  async conversationPolicy({ tx, team, self, identity, command: { payload: p } }) {
    const { ref, value } = await this.conversation(tx, team, p.conversationId, identity);
    requireChannelGeneration(value, identity.uid, p.channelGeneration, deny);
    const allowed = value.kind === 'channel' ? channelGrant(value, identity.uid, self).duties.includes('manageBots')
      : ['owner', 'admin'].includes(self.role);
    if (!allowed) deny(403, 'MANAGER_REQUIRED');
    if ((value.executionPolicy?.revision ?? 0) !== p.expectedRevision) deny(409, 'POLICY_REVISION_CONFLICT');
    if (p.targets.some(id => !value.participants.includes(`shared_bot:${id}`))) deny(403, 'BOT_PARTICIPANT_REQUIRED');
    const revision = p.expectedRevision + 1;
    tx.update(ref, { executionPolicy: { revision, targets: p.targets } });
    return { revision };
  }
}
