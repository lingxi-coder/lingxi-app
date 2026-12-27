import { createHash } from 'node:crypto';
import { z } from 'zod';
import { pooled } from './async-work.mjs';
import { batchDocumentReads } from './firestore-document-reads.mjs';
import { isResourceRef } from './dataset-resource.mjs';
import { LingxiDataError } from './data-error.mjs';
import { PAIR_CONVERSATION_ID } from './team-conversations.mjs';
import { activeChannelGeneration, requireChannelGeneration } from './team-duties.mjs';
import { cancelVisualizationCleanup, rowRef } from './team-visualization-storage.mjs';

export const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);
export const messageId = id.refine(value => value.startsWith('viz_'));
export const versionId = z.string().regex(/^[a-f0-9]{64}$/u);
export const scope = { teamId: id, conversationId: id, generation: z.number().int().positive() };
export const mode = z.enum(['pinned', 'live', 'edit']);
export const mib = 1024 * 1024;
export const maxPackageMiB = 50;
export const maxPackageBytes = maxPackageMiB * mib;
export const packagePartBytes = 2 * mib;
export const maxPackageParts = Math.ceil(maxPackageBytes / packagePartBytes);
export const visualizationRef = z.custom(value => isResourceRef(value) && value.kind === 'pageVersion');
export const dataRef = z.custom(value => isResourceRef(value) && value.kind !== 'pageVersion');
export const fail = (status, code) => { throw new LingxiDataError(status, code); };
export const hash = (value, encoding = 'hex') => createHash('sha256').update(value).digest(encoding);
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(item => canonical(item) ?? 'null').join(',')}]`;
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  const fields = Object.keys(value).sort().filter(field => value[field] !== undefined);
  return `{${fields.map(field => `${JSON.stringify(field)}:${canonical(value[field])}`).join(',')}}`;
}
export const key = value => hash(canonical(value), 'base64url');
export const title = z.string().trim().min(1).max(80);

export function visualizationChannelEnabled(channels, team, conversation) {
  return (channels ?? '').split(',').some(value => value.trim() === '*' || value.trim() === team + '/' + conversation);
}

export function botVisualizationEditEnabled(channels, team, conversation) {
  return (channels ?? '').split(',').some(value => value.trim() === `${team}/${conversation}`);
}

export const visualizationPackage = z.object({
  title,
  htmlBytes: z.number().int().min(1).max(maxPackageBytes),
  assets: z.array(z.object({
    name: z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/u),
    mime: z.enum(['image/png', 'image/jpeg', 'image/webp', 'text/css', 'text/javascript']),
    bytes: z.number().int().min(0).max(maxPackageBytes),
  }).strict()).max(32),
  parts: z.array(versionId).min(1).max(maxPackageParts),
}).strict().refine(value => {
  const size = packageBytes(value);
  return size <= maxPackageBytes && value.parts.length === Math.ceil(size / packagePartBytes)
    && new Set(value.assets.map(asset => asset.name)).size === value.assets.length;
});

export const packageBytes = value => value.htmlBytes + value.assets.reduce((total, asset) => total + asset.bytes, 0);
export const partSize = (value, index) => Math.min(packagePartBytes, packageBytes(value) - index * packagePartBytes);
export const completeUpload = row => row.package?.parts.every((_, index) => row.uploaded?.includes(index)) === true;
export function visualizationLimit(thread) {
  const saved = thread.visualizationLimit;
  return Number.isInteger(saved?.limitMiB) && saved.limitMiB >= 1 && saved.limitMiB <= maxPackageMiB
    && Number.isSafeInteger(saved.revision) && saved.revision > 0 ? saved : { limitMiB: 1, revision: 0 };
}

export function checkVisualizationSize(thread, size) {
  if (size > visualizationLimit(thread).limitMiB * mib) fail(413, 'VISUALIZATION_TOO_LARGE');
}

export const binding = z.object({ alias: id, reference: dataRef, grant: id, mode }).strict();
export const descriptors = z.array(binding).max(4).refine(items => new Set(items.map(item => item.alias)).size === items.length);
export const descriptor = z.object({ reference: visualizationRef, title, bindings: descriptors }).strict();
export const projection = z.object({
  fields: z.array(id).min(1).max(64).optional(),
  partitions: z.array(z.string().min(1).max(160)).min(1).max(64).optional(),
}).strict();

export function sameAudience(left, right) {
  return left && right && key(left) === key(right);
}

export function conversationRef(db, location) {
  return db.doc(`teams/${location.teamId}/conversations/${location.conversationId}`);
}

export const supportsVisualization = kind => ['channel', 'dm', 'bot_dm'].includes(kind);

export async function threadAccess(tx, db, location, uid, { write = false, direct = false, include } = {}) {
  const ref = conversationRef(db, location);
  const team = ref.parent.parent;
  const [t, c, m, ...included] = await tx.getAll(team, ref, team.collection('members').doc(uid), ...(include?.(ref) ?? []));
  const thread = c.data();
  if (t.data()?.state !== 'active' || !thread || (direct ? !supportsVisualization(thread.kind) : thread.kind !== 'channel')
      || (thread.kind === 'dm' && (t.data()?.kind !== 'pair' || ref.id !== PAIR_CONVERSATION_ID))
      || !thread.memberUids?.includes(uid) || !m.exists) fail(403, 'DATA_ACCESS_REQUIRED');
  const generation = m.data().generation;
  if (generation !== location.generation) fail(409, 'STALE_MEMBERSHIP');
  if (write && !thread.participants.includes('user:' + uid)) fail(403, 'DATA_ACCESS_REQUIRED');
  return { ref, team, thread, generation, member: m.data(), included };
}

export async function channelAudience(tx, team, thread) {
  const members = (await tx.getAll(...thread.memberUids.map(uid => team.collection('members').doc(uid)))).filter(m => m.exists);
  if (members.some(m => !Number.isSafeInteger(m.data()?.generation) || m.data().generation < 1)) {
    fail(409, 'DATA_SHARE_CHANGED');
  }
  return Object.fromEntries(members.map(m => [m.id, m.data().generation]));
}

export function visualizationAudience(tx, team, thread, task, bindings) {
  // A Bot DM may expose its conversation to a maintainer who is not a participant.
  // Dataset grants and cards sent by a person use the actual direct participants.
  const participantsOnly = thread.kind !== 'channel' && (!task || bindings.length > 0);
  if (!participantsOnly) return channelAudience(tx, team, thread);
  return channelAudience(tx, team, { ...thread,
    memberUids: thread.memberUids.filter(uid => thread.participants.includes('user:' + uid)),
  });
}

function validGeneration(member, grant, uid, thread) {
  const generation = member?.generation;
  return Number.isSafeInteger(generation) && generation > 0 && thread?.memberUids?.includes(uid)
    && Object.hasOwn(grant.audience ?? {}, uid) && grant.audience[uid] === generation;
}

async function checkDatasetOwner(tx, db, uid, owner) {
  if (owner?.kind === 'user' && owner.id === uid) return;
  if (owner?.kind === 'team' && id.safeParse(owner.id).success) {
    const team = db.collection('teams').doc(owner.id);
    const [root, member] = await tx.getAll(team, team.collection('members').doc(uid));
    if (root.data()?.state === 'active' && root.data().kind !== 'pair'
        && member.data()?.role === 'owner') return;
  }
  fail(409, 'DATA_SHARE_CHANGED');
}

async function checkGrantDelivery(tx, thread, grant, grantId) {
  if (!id.safeParse(grant.message).success || !dataRef.safeParse(grant.reference).success) fail(409, 'DATA_SHARE_CHANGED');
  const source = (await tx.get(thread.collection('messages').doc(grant.message))).data();
  if (!source || source.recalled) fail(409, 'DATA_SHARE_CHANGED');
  const delivery = grant.visualization;
  if (delivery) {
    if (grant.status !== 'pending' || delivery.message !== grant.message || !versionId.safeParse(delivery.version).success
        || source.kind !== 'visualization' || source.author?.kind !== 'user' || source.author.uid !== grant.issuer
        || source.visualization?.reference?.page !== delivery.message || source.visualization.reference.version !== delivery.version
        || !source.visualization?.bindings?.some(binding => binding.alias === delivery.binding && binding.grant === grantId
          && dataRef.safeParse(binding.reference).success && key(binding.reference) === key(grant.reference))) fail(409, 'DATA_SHARE_CHANGED');
    const publication = (await tx.get(rowRef(thread.firestore, delivery.message, delivery.version))).data();
    if (publication?.status !== 'active' || publication.message !== delivery.message || publication.version !== delivery.version
        || key(publication.destination) !== key(grant.destination)) fail(409, 'DATA_SHARE_CHANGED');
    return;
  }
  if (source.resourceGrant !== grantId || !dataRef.safeParse(source.resourceRef).success
      || key(source.resourceRef) !== key(grant.reference)) fail(409, 'DATA_SHARE_CHANGED');
  const task = grant.task;
  if (!task) {
    if (grant.status !== 'active' || source.author?.kind !== 'user' || source.author.uid !== grant.issuer) fail(409, 'DATA_SHARE_CHANGED');
    return;
  }
  if (!id.safeParse(task.taskKey).success || !id.safeParse(task.permit).success || source.author?.kind !== 'task'
      || source.author.taskId !== task.task || source.author.logicalRun !== task.logicalRun) fail(409, 'DATA_SHARE_CHANGED');
  const db = thread.firestore;
  const [current, permit, receipt] = await tx.getAll(db.doc(`datasetV2Tasks/${task.taskKey}`),
    db.doc(`datasetV2Permits/${task.permit}`), db.doc(`datasetV2Deliveries/${grantId}`));
  if (current.data()?.permit !== task.permit || current.data()?.deleted === true || !permit.exists || permit.data().revoked === true
      || (grant.status !== 'active' && (grant.status !== 'pending' || receipt.data()?.state !== 'delivered'))) {
    fail(409, 'DATA_SHARE_CHANGED');
  }
}

/** Fence the same live grant facts checked by Core's access::effective in the message transaction.
 * A grant prepared for this card has no message yet. Its delivery becomes visible in this transaction. */
async function checkBinding(tx, channel, audience, owner, message, version, title, item) {
  const db = channel.firestore;
  const dataset = db.collection('datasetV2').doc(item.reference.dataset);
  const [root, leaf] = await tx.getAll(dataset, dataset.collection('grants').doc(item.grant));
  const meta = root.data();
  if (meta?.mode === 'live') fail(409, 'LIVE_DATASET');
  let grant = leaf.data(), grantId = item.grant;
  if (!meta || meta.deleted !== false || !grant || grant.destination?.team !== channel.parent.parent.id
      || grant.destination?.conversation !== channel.id || !dataRef.safeParse(grant.reference).success
      || key(grant.reference) !== key(item.reference)
      || (item.mode !== grant.mode && !(grant.mode === 'edit' && item.mode === 'live'))
      || Object.entries(audience).some(([uid, generation]) => !Object.hasOwn(grant.audience ?? {}, uid) || grant.audience[uid] !== generation)) {
    fail(409, 'DATA_SHARE_CHANGED');
  }
  const beforeDelivery = grant.visualization?.message === message;
  if (beforeDelivery && (grant.status !== 'pending' || grant.issuer !== owner || grant.message !== message
      || grant.visualization.version !== version || grant.visualization.binding !== item.alias
      || grant.textDigest !== hash(title, 'base64url') || !sameAudience(audience, grant.audience))) fail(409, 'DATA_SHARE_CHANGED');
  let subject;
  for (let depth = 0; depth < 8; depth++) {
    if (!grant || !id.safeParse(grant.destination?.team).success || !id.safeParse(grant.destination?.conversation).success
        || typeof grant.issuer !== 'string' || !grant.issuer || grant.issuer.includes('/')) fail(409, 'DATA_SHARE_CHANGED');
    const team = db.collection('teams').doc(grant.destination.team);
    const threadRef = team.collection('conversations').doc(grant.destination.conversation);
    const [teamDoc, threadDoc, issuerDoc, subjectDoc] = await tx.getAll(team, threadRef, team.collection('members').doc(grant.issuer),
      ...(subject ? [team.collection('members').doc(subject)] : []));
    const thread = threadDoc.data();
    if (teamDoc.data()?.state !== 'active' || !validGeneration(issuerDoc.data(), grant, grant.issuer, thread)
        || !thread.participants?.includes(`user:${grant.issuer}`)
        || (subject && (!grant.reshare || !validGeneration(subjectDoc?.data(), grant, subject, thread)
          || !thread.participants.includes(`user:${subject}`)))) fail(409, 'DATA_SHARE_CHANGED');
    if (depth !== 0 || !beforeDelivery) await checkGrantDelivery(tx, threadRef, grant, grantId);
    subject = grant.issuer;
    if (grant.parent == null) return checkDatasetOwner(tx, db, subject, meta.owner);
    if (!id.safeParse(grant.parent).success) fail(409, 'DATA_SHARE_CHANGED');
    grantId = grant.parent;
    grant = (await tx.get(dataset.collection('grants').doc(grantId))).data();
  }
  fail(409, 'DATA_SHARE_CHANGED');
}

function checkBindings(reader, channel, audience, owner, message, version, title, items) {
  // Each chain follows its own parents. Independent chains share full documents at each step.
  return pooled(items, item => checkBinding(reader, channel, audience, owner, message, version, title, item), 4);
}

export function confirmVisualizationBindings(tx, channel, audience, owner, message, version, title, items) {
  return checkBindings(batchDocumentReads(tx), channel, audience, owner, message, version, title, items);
}

export function visualizationChannelReaders(thread, audience, task) {
  const captured = task?.channelInputAudience;
  const previous = new Map((captured?.channelReaders ?? []).map(({ uid, generation }) => [uid, generation]));
  const participants = new Set(thread.participants);
  return Object.fromEntries(Object.keys(audience).map(uid => {
    const generation = activeChannelGeneration(thread, uid, participants);
    if (!generation || (captured && previous.get(uid) !== generation)) fail(409, 'DATA_SHARE_CHANGED');
    return [uid, generation];
  }));
}

export function checkVisualizationChannel(thread, row) {
  if (thread.kind !== 'channel' && !row.directRequester) fail(409, 'DATA_SHARE_CHANGED');
  if (row.directRequester) {
    if (thread.kind === 'channel' || !supportsVisualization(thread.kind)
        || !thread.memberUids.includes(row.directRequester.uid)
        || !thread.participants.includes('user:' + row.directRequester.uid)) fail(409, 'DATA_SHARE_CHANGED');
    return;
  }
  requireChannelGeneration(thread, row.channelAuthorUid, row.channelGeneration, fail);
  if (!sameAudience(row.channelReaders, visualizationChannelReaders(thread, row.audience))) fail(409, 'DATA_SHARE_CHANGED');
  if (row.channelMode !== (thread.posting?.mode ?? 'chat')) fail(409, 'CHANNEL_MODE_CHANGED');
}

// A replacement becomes manageable in the same transaction that makes its
// message visible. A late upload from a superseded operation must never revive it.
async function replacementDelivery(tx, channel, row, spec, uid, now) {
  const [binding] = spec.bindings;
  if (spec.bindings.length !== 1 || binding.alias !== 'records' || binding.reference.kind !== 'dataset') {
    fail(409, 'DATA_SHARE_CHANGED');
  }
  const dataset = binding.reference.dataset;
  const target = channel.collection('datasetBotBindings').doc(dataset);
  const journal = channel.collection('datasetAccessChanges').doc(row.accessChange);
  const [current, saved] = await tx.getAll(target, journal);
  const old = current.data(), change = saved.data();
  const membership = key([row.audience, row.channelReaders ?? null, row.channelMode ?? 'chat']);
  if (old?.active !== false || old.change !== row.accessChange || change?.pendingUid !== uid
      || change.dataset !== dataset || change.grant !== old.grant || change.mode !== binding.mode
      || change.membership !== membership || change.status) fail(409, 'DATA_SHARE_CHANGED');
  return () => {
    const { change: _, ...base } = old;
    tx.set(target, { ...base, active: true, membership, audience: row.audience, mode: binding.mode,
      ...(row.channelReaders ? { channelReaders: row.channelReaders, channelMode: row.channelMode } : {}),
      grant: binding.grant, messageId: row.message, version: row.version });
    tx.update(journal, { status: 'updated', pendingUid: null, expiresAt: new Date(now + 7 * 86400000) });
  };
}

/** Used by the normal Teams message transaction before either the message or the delivery is visible. */
export async function confirmVisualizationDelivery(tx, team, thread, input, uid, value, now, task) {
  const spec = descriptor.parse(value);
  const ref = rowRef(team.firestore, spec.reference.page, spec.reference.version);
  const row = (await tx.get(ref)).data();
  if (!supportsVisualization(thread.kind) || !row || row.uid !== uid || row.message !== input.messageId
      || row.destination.team !== input.teamId || row.destination.conversation !== input.conversationId
      || row.version !== spec.reference.version || row.title !== spec.title || row.taskId !== task?.taskId
      || row.status !== 'pending' || !(row.expiresAt > now) || !completeUpload(row)
      || key(row.bindings) !== key(spec.bindings)) {
    fail(409, 'DATA_SHARE_CHANGED');
  }
  checkVisualizationChannel(thread, row);
  checkVisualizationSize(thread, row.bytes);
  const reader = batchDocumentReads(tx);
  const audience = await visualizationAudience(reader, team, thread, task, spec.bindings);
  if (thread.kind !== 'channel') {
    const publisher = task?.requester ?? { uid, generation: input.generation };
    if (row.directRequester.uid !== publisher.uid || row.directRequester.generation !== publisher.generation
        || !Object.hasOwn(audience, publisher.uid) || audience[publisher.uid] !== publisher.generation) {
      fail(409, 'DATA_SHARE_CHANGED');
    }
  }
  if (!sameAudience(row.audience, audience)) fail(409, 'DATA_SHARE_CHANGED');
  await checkBindings(reader, conversationRef(team.firestore, input), audience, uid, input.messageId,
    spec.reference.version, spec.title, spec.bindings);
  const replace = row.accessChange
    ? await replacementDelivery(tx, conversationRef(team.firestore, input), row, spec, uid, now) : null;
  return () => {
    replace?.();
    tx.update(ref, { status: 'active' });
    cancelVisualizationCleanup(tx, team.firestore, spec.reference);
  };
}
