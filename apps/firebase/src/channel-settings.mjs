import { FieldPath, FieldValue } from 'firebase-admin/firestore';
import { z } from 'zod';
import { prepareChannelInboxChange } from './inbox-store.mjs';
import { activeChannelGeneration, archivedChannelKind, channelDuties, channelGrant, dutyList, hasTeamDuty } from './team-duties.mjs';
import { availableInvite, digest, inviteCode, inviteId, inviteOptions, inviteStatus, newInviteCode, readInvitePage } from './team-invite-link.mjs';

const segment = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/u);
const uid = z.string().min(1).max(128).regex(/^[^/\u0000-\u001f\u007f]+$/u);
const principal = z.string().min(6).max(139).regex(/^(user:|shared_bot:).+$/u);
const defaultChannelPosting = { mode: 'chat', senders: 'all', selected: [], replies: 'all' };
const posting = z.object({
  mode: z.enum(['chat', 'posts']),
  senders: z.enum(['all', 'selected']),
  selected: z.array(principal).max(200),
  replies: z.enum(['all', 'authors', 'none'])
}).partial().strict().refine(p => Object.keys(p).length > 0 &&
  (p.senders !== 'selected' || p.selected === undefined || p.selected.length > 0));
const scope = { conversationId: segment };
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const channelGeneration = revision.positive();
const memberWrite = { ...scope, actorChannelGeneration: channelGeneration };
const directoryPage = { afterChannelId: segment.optional() };
const applicationPage = { cursor: z.string().regex(/^[A-Za-z0-9_-]{1,512}$/u).optional() };
const access = {
  visibility: z.enum(['directory', 'invite']).optional(),
  admission: z.enum(['direct', 'approval']).optional(),
};
const actions = {
  list: directoryPage, directory: directoryPage, myApplications: applicationPage, get: scope,
  profile: { ...memberWrite, title: z.string().trim().min(1).max(120).optional(), description: z.string().trim().max(1000).optional() },
  posting: { ...memberWrite, posting },
  access: { ...memberWrite, ...access },
  duties: { ...scope, uid, memberGeneration: channelGeneration, channelGeneration, actorChannelGeneration: revision,
    expectedDutyRevision: revision, duties: dutyList(channelDuties), delegate: z.boolean() },
  remove: { ...scope, uid, channelGeneration, actorChannelGeneration: channelGeneration },
  leave: { ...scope, channelGeneration },
  archive: { ...scope, actorChannelGeneration: revision },
  detachBot: { ...scope, actorChannelGeneration: revision, botId: segment },
  createInvite: { ...memberWrite, requestId: segment, ...inviteOptions },
  listInvites: { ...scope, afterInviteId: inviteId },
  revokeInvite: { ...memberWrite, inviteId },
  preview: { ...scope, code: inviteCode },
  join: { ...scope, code: inviteCode.optional(), requestId: segment, channelGeneration: revision },
  applications: { ...scope, ...applicationPage },
  decide: { ...scope, uid, applicationId: segment, approve: z.boolean(), actorChannelGeneration: channelGeneration },
};
export const channelCommand = z.object({
  action: z.literal('channelSettings'),
  teamId: segment,
  generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  request: z.discriminatedUnion('op', Object.entries(actions).map(([op, fields]) => z.object({ op: z.literal(op), ...fields }).strict()))
    .refine(request => {
      if (request.op === 'access') return request.visibility !== undefined || request.admission !== undefined;
      if (request.op === 'profile') return request.title !== undefined || request.description !== undefined;
      return true;
    }, 'At least one changed field is required')
}).strict();
export class ChannelError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}
const fail = (status, code) => { throw new ChannelError(status, code); };


export function mayPost(channel, actor, reply = false) {
  if (channel.kind !== 'channel') return true;
  if (!channel.participants.includes(actor)) return false;
  const rule = channel.posting;
  if (!rule) return true;
  const canStart = rule.senders === 'all' || rule.selected.includes(actor);
  return reply ? rule.replies === 'all' || (rule.replies === 'authors' && canStart) : canStart;
}

export async function liveChannelPostRoot(tx, conversation, postId, replied, replyTo) {
  const root = postId === replyTo ? replied : (await tx.get(conversation.collection('messages').doc(postId))).data();
  return root?.channelPost === true && !root.recalled;
}

/** History is immutable across mode changes. Only a live post can receive replies. */
export async function channelMessageFields(tx, conversation, channel, actor, { replied, replyTo, expectedMode, failWith = fail } = {}) {
  if (channel.kind !== 'channel') return {};
  const mode = channel.posting?.mode ?? 'chat';
  if (expectedMode !== undefined && mode !== expectedMode) failWith(409, 'CHANNEL_MODE_CHANGED');
  const postId = replied?.postId ?? (replied?.channelPost ? replyTo : undefined);
  if (postId && mode !== 'posts') failWith(409, 'CHANNEL_MODE_CHANGED');
  if (!mayPost(channel, actor, Boolean(postId))) failWith(403, 'CHANNEL_POSTING_DENIED');
  if (postId) {
    if (!await liveChannelPostRoot(tx, conversation, postId, replied, replyTo)) failWith(409, 'CHANNEL_POST_REQUIRED');
    return { postId };
  }
  if (mode === 'posts') {
    if (replyTo) failWith(409, 'CHANNEL_POST_REQUIRED');
    return { channelPost: true, postStats: { replies: 0, likes: 0, views: 0, revision: 0 } };
  }
  return {};
}

/** The message and its thread count commit together, after the sender's idempotency check. */
export function countPostReply(tx, conversation, postId, amount = 1) {
  if (postId) tx.update(conversation.collection('messages').doc(postId), {
    'postStats.replies': FieldValue.increment(amount),
    'postStats.revision': FieldValue.increment(1),
  });
}

/** The viewer has already passed the current team generation and conversation read checks. */
export async function interactWithPost(tx, conversation, channel, userId, postId, liked) {
  if (channel.kind !== 'channel') fail(404, 'CHANNEL_POST_REQUIRED');
  if (liked !== undefined && !channel.participants.includes('user:' + userId)) fail(403, 'CONVERSATION_REQUIRED');
  const ref = conversation.collection('messages').doc(postId);
  const viewer = ref.collection('postViewers').doc(userId);
  const [post, activity] = await tx.getAll(ref, viewer);
  const root = post.data();
  if (!root?.channelPost || root.recalled) fail(404, 'CHANNEL_POST_REQUIRED');

  const stats = { replies: 0, likes: 0, views: 0, revision: 0, ...root.postStats };
  const legacy = root.postStats?.views === undefined;
  if (legacy) {
    const replies = conversation.collection('messages').where('postId', '==', postId);
    const [total, recalled] = await Promise.all([tx.get(replies.count()), tx.get(replies.where('recalled', '==', true).count())]);
    stats.replies = total.data().count - recalled.data().count;
  }
  const previousLike = activity.data()?.liked === true;
  const nextLike = liked ?? previousLike;
  if (!activity.exists || nextLike !== previousLike || legacy) {
    if (!activity.exists) stats.views++;
    stats.likes += Number(nextLike) - Number(previousLike);
    stats.revision++;
    tx.set(viewer, { liked: nextLike, revision: stats.revision });
    tx.update(ref, { postStats: stats });
  }
  return { stats, liked: nextLike };
}

export const channelFields = value => value.kind === 'channel' ? {
  description: value.description ?? '',
  ...(value.posting ? { posting: value.posting } : {}),
  visibility: value.visibility ?? 'invite',
  admission: value.admission ?? 'direct',
  channelGrants: value.channelGrants ?? {},
  channelMemberGenerations: value.channelMemberGenerations ?? {},
  inviteRevision: value.inviteRevision ?? 0,
  applicationRevision: value.applicationRevision ?? 0,
} : {};

const publicChannel = (id, value) => ({
  id, title: value.title, description: value.description ?? '',
  visibility: value.visibility ?? 'invite', admission: value.admission ?? 'direct',
});
const changedDuties = {
  profile: 'editProfile', posting: 'managePosting', access: 'manageAccess',
  createInvite: 'manageInvites', listInvites: 'manageInvites', revokeInvite: 'manageInvites',
  applications: 'approveMembers', decide: 'approveMembers', remove: 'manageMembers',
};
const readChannelOperations = new Set(['list', 'directory', 'myApplications', 'get', 'listInvites', 'applications', 'preview']);
const applicationLookupBatchSize = 100;
const directoryPageSize = 50;
const applicationPageSize = 50;
const inviteStateFields = ['revoked', 'expiresAt', 'uses', 'maxUses'];

const channelEpochRef = (conversation, uid) => conversation.collection('channelEpochs').doc(uid);
const channelApplicationsRef = (team, conversation, uid) =>
  team.collection('channelApplications').doc(digest(JSON.stringify([conversation.id, uid])));

async function admitChannel(tx, team, ref, channel, uid, generation, previousAdmission, link, now) {
  if (channel.participants.length >= 200) fail(409, 'CHANNEL_MEMBER_LIMIT');
  const nextAdmission = previousAdmission + 1;
  if (!Number.isSafeInteger(nextAdmission)) fail(409, 'GENERATION_LIMIT');
  const newReader = !channel.memberUids.includes(uid);
  const admit = newReader && await prepareChannelInboxChange(tx, ref, uid,
    { ...channel, sourceLabel: team.name }, now, generation);
  tx.update(ref, {
    participants: [...channel.participants, `user:${uid}`].sort(),
    memberUids: [...new Set([...channel.memberUids, uid])].sort(),
    channelMemberGenerations: { ...channel.channelMemberGenerations, [`user:${uid}`]: nextAdmission },
    ...(link ? { inviteRevision: FieldValue.increment(1) } : {}),
    applicationRevision: FieldValue.increment(1),
  });
  tx.set(channelEpochRef(ref, uid), { generation: nextAdmission });
  if (link) tx.update(link.ref, { uses: link.data().uses + 1 });
  if (admit) admit();
  return nextAdmission;
}

function invalidApplication(channel, application, member, link, now) {
  if (!member || member.generation !== application.generation || channel?.kind !== 'channel' || channel.admission !== 'approval'
      || (channel.approvalRevision ?? 0) !== (application.approvalRevision ?? 0)) return true;
  if (application.inviteId) return !availableInvite(link?.data(), now);
  // Hiding the directory closes the previous public application period, even if it is later reopened.
  return channel.visibility !== 'directory' || (channel.directoryRevision ?? 0) !== (application.directoryRevision ?? 0);
}

function applicationStatus(channel, application, member, link, now) {
  return application.status === 'pending' && invalidApplication(channel, application, member, link, now)
    ? 'invalid' : application.status;
}

function expiryHint(at) {
  return Number.isFinite(at) ? { nextRefreshAt: at } : {};
}

async function readApplicationPage(tx, query, cursor, scope) {
  const scopeKey = digest(JSON.stringify(scope));
  let ordered = query.orderBy(FieldPath.documentId());
  if (cursor) {
    let value;
    try { value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')); } catch { fail(400, 'INVALID_INPUT'); }
    if (!Array.isArray(value) || value.length !== 2 || value[0] !== scopeKey ||
        typeof value[1] !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(value[1]))
      fail(400, 'INVALID_INPUT');
    ordered = ordered.startAfter(value[1]);
  }
  const page = await tx.get(ordered.limit(applicationPageSize + 1));
  const docs = page.docs.slice(0, applicationPageSize);
  const nextCursor = page.size > applicationPageSize
    ? Buffer.from(JSON.stringify([scopeKey, docs.at(-1).id])).toString('base64url') : undefined;
  return { docs, continuation: nextCursor ? { nextCursor } : {} };
}

async function readApplicationDependencies(tx, refs, fieldMask) {
  const distinctRefs = new Map();
  for (const ref of refs) {
    if (ref) distinctRefs.set(ref.path, ref);
  }
  const references = [...distinctRefs.values()];
  const documents = new Map();
  for (let start = 0; start < references.length; start += applicationLookupBatchSize) {
    const batch = references.slice(start, start + applicationLookupBatchSize);
    for (const doc of await tx.getAll(...batch, { fieldMask })) documents.set(doc.ref.path, doc);
  }
  return documents;
}

async function readDirectory(tx, list, request, uid) {
  let query = request.op === 'directory' ? list.where('visibility', '==', 'directory') : list;
  query = query.orderBy(FieldPath.documentId());
  if (request.afterChannelId) query = query.startAfter(request.afterChannelId);
  const page = await tx.get(query.select('title', 'description', 'visibility', 'admission', 'participants',
    'channelMemberGenerations', 'applicationRevision').limit(directoryPageSize + 1));
  const docs = page.docs.slice(0, directoryPageSize);
  const epochs = await readApplicationDependencies(tx, docs.filter(doc => !activeChannelGeneration(doc.data(), uid))
    .map(doc => channelEpochRef(doc.ref, uid)), ['generation']);
  return { channels: docs.map(doc => {
    const value = doc.data(), active = activeChannelGeneration(value, uid);
    const previous = epochs.get(channelEpochRef(doc.ref, uid).path)?.get('generation') ?? 0;
    return { ...publicChannel(doc.id, value), joined: active > 0, channelGeneration: active || previous,
      applicationRevision: value.applicationRevision ?? 0 };
  }), ...(page.size > directoryPageSize ? { nextChannelId: docs.at(-1).id } : {}) };
}

async function enterChannel(tx, teamValue, ref, channel, user, generation, request, clock) {
  const active = activeChannelGeneration(channel, user.uid);
  const linkRef = request.code ? ref.collection('invites').doc(digest(request.code)) : null;
  const applicationRef = channelApplicationsRef(ref.parent.parent, ref, user.uid);
  const epochRef = channelEpochRef(ref, user.uid);
  const receiptRef = request.op === 'join' ? ref.collection('joinRequests')
    .doc(digest(JSON.stringify([user.uid, request.requestId, linkRef?.id ?? null]))) : null;
  const refs = [applicationRef, epochRef, ...(linkRef ? [linkRef] : []), ...(receiptRef ? [receiptRef] : [])];
  const docs = new Map((await tx.getAll(...refs)).map(doc => [doc.ref.path, doc]));
  const previous = docs.get(applicationRef.path)?.data();
  const latest = active || docs.get(epochRef.path)?.get('generation') || 0;
  const link = linkRef && docs.get(linkRef.path);
  const receipt = receiptRef && docs.get(receiptRef.path)?.data();
  const sameEntry = previous?.generation === generation && previous.inviteId === (linkRef?.id ?? null);
  const result = (status, channelGeneration = latest) => ({ conversationId: ref.id, status, channelGeneration });
  if (receipt) {
    if (receipt.teamGeneration !== generation || receipt.requestEpoch !== request.channelGeneration)
      fail(409, 'STALE_CHANNEL_MEMBERSHIP');
    if (receipt.status === 'joined') {
      if (!active || active !== receipt.channelGeneration) fail(409, 'STALE_CHANNEL_MEMBERSHIP');
      return result('joined', active);
    }
    if (previous?.id !== receipt.applicationId)
      fail(409, latest !== receipt.requestEpoch ? 'STALE_CHANNEL_MEMBERSHIP' : 'CHANNEL_APPLICATION_INVALID');
    if (previous.status === 'joined') {
      if (!active || active !== previous.channelGeneration) fail(409, 'STALE_CHANNEL_MEMBERSHIP');
      return result('joined', active);
    }
  }
  if (link) {
    const status = inviteStatus(link.data(), clock());
    if (status !== 'active') fail(404, `CHANNEL_INVITE_${status.toUpperCase()}`);
  }
  if (!link && channel.visibility !== 'directory' && !active) fail(404, 'CHANNEL_UNAVAILABLE');
  if (request.op === 'preview') {
    const status = sameEntry ? applicationStatus(channel, previous, { generation }, link, clock()) : undefined;
    return { channel: { ...publicChannel(ref.id, channel), channelGeneration: latest }, joined: active > 0,
      ...(status ? { status } : {}), ...expiryHint(link?.data()?.expiresAt.toMillis()) };
  }
  if (latest !== request.channelGeneration) fail(409, 'STALE_CHANNEL_MEMBERSHIP');
  if (receipt) {
    const pendingLink = previous.status === 'pending' && previous.inviteId
      ? (sameEntry ? link : await tx.get(ref.collection('invites').doc(previous.inviteId))) : null;
    return result(applicationStatus(channel, previous, { generation }, pendingLink, clock()));
  }
  const saveReceipt = (status, fields) => tx.create(receiptRef, { teamGeneration: generation,
    requestEpoch: latest, status, ...fields });
  if (active) {
    saveReceipt('joined', { channelGeneration: active });
    return result('joined', active);
  }
  const applicationId = digest(JSON.stringify([ref.id, user.uid, generation, latest, request.requestId, linkRef?.id ?? null]));
  const application = { id: applicationId, uid: user.uid, generation, conversationId: ref.id,
    requestEpoch: latest, title: channel.title, inviteId: linkRef?.id ?? null, createdAt: new Date(clock()) };
  if (channel.admission === 'approval') {
    if (previous?.status === 'pending' && previous.generation === generation && (previous.requestEpoch ?? 0) === latest) {
      const original = previous.inviteId && (sameEntry ? link : await tx.get(ref.collection('invites').doc(previous.inviteId)));
      if (!invalidApplication(channel, previous, { generation }, original, clock())) {
        saveReceipt('pending', { applicationId: previous.id });
        return result('pending');
      }
    }
    tx.set(applicationRef, { ...application, status: 'pending', approvalRevision: channel.approvalRevision ?? 0,
      ...(!link ? { directoryRevision: channel.directoryRevision ?? 0 } : {}) });
    tx.update(ref, { applicationRevision: FieldValue.increment(1) });
    saveReceipt('pending', { applicationId });
    return result('pending');
  }
  const admitted = await admitChannel(tx, teamValue, ref, channel, user.uid, generation, latest, link, clock());
  tx.set(applicationRef, { ...application, status: 'joined', channelGeneration: admitted });
  saveReceipt('joined', { channelGeneration: admitted });
  return result('joined', admitted);
}

export async function executeChannelCommand(db, user, command, clock = Date.now) {
  const { teamId, generation, request } = command;
  const team = db.doc(`teams/${teamId}`);
  const members = team.collection('members'), channels = team.collection('conversations');
  const applications = team.collection('channelApplications');
  return db.runTransaction(async tx => {
    const [teamDoc, selfDoc] = await tx.getAll(team, members.doc(user.uid));
    const self = selfDoc.data(), teamValue = teamDoc.data();
    if (teamValue?.state !== 'active' || teamValue.kind === 'pair' || !self) fail(403, 'CHANNEL_TEAM_REQUIRED');
    if (generation !== self.generation) fail(409, 'STALE_MEMBERSHIP');
    const appoint = hasTeamDuty(self, 'assignChannelDuties');
    if (request.op === 'list' || request.op === 'directory') {
      if (request.op === 'list' && !appoint) fail(403, 'CHANNEL_ADMIN_REQUIRED');
      return readDirectory(tx, channels.where('kind', '==', 'channel'), request, user.uid);
    }
    if (request.op === 'myApplications') {
      const query = applications.where('uid', '==', user.uid).where('generation', '==', generation);
      const { docs, continuation } = await readApplicationPage(tx, query, request.cursor, [teamId, generation, user.uid, request.op]);
      const rows = docs.map(doc => {
        const application = doc.data();
        const channel = application.status === 'pending' ? channels.doc(application.conversationId) : null;
        const invite = channel && application.inviteId ? channel.collection('invites').doc(application.inviteId) : null;
        return { application, channel, invite };
      });
      const documents = await readApplicationDependencies(tx, rows.flatMap(({ channel, invite }) => [channel, invite]),
        ['kind', 'visibility', 'admission', 'approvalRevision', 'directoryRevision', 'applicationRevision', ...inviteStateFields]);
      const now = clock();
      let refreshAt = Infinity;
      const projected = rows.map(({ application, channel, invite }) => {
        const link = invite && documents.get(invite.path);
        const settings = channel && documents.get(channel.path)?.data();
        const status = applicationStatus(settings, application, self, link, now);
        if (status === 'pending' && link) refreshAt = Math.min(refreshAt, link.data().expiresAt.toMillis());
        return { id: application.id, conversationId: application.conversationId, title: application.title, status,
          ...(settings?.kind === 'channel' && settings.visibility === 'directory'
            ? { directoryAdmission: settings.admission ?? 'direct', channelApplicationRevision: settings.applicationRevision ?? 0 } : {}),
          ...(application.status === 'joined' && application.channelGeneration !== undefined
            ? { channelGeneration: application.channelGeneration } : {}) };
      });
      return { applications: projected, ...continuation, ...expiryHint(refreshAt) };
    }

    const ref = channels.doc(request.conversationId), invites = ref.collection('invites');
    const c = (await tx.get(ref)).data();
    const viaEntry = request.op === 'join' || request.op === 'preview';
    if (request.op === 'archive' && self.role === 'owner' && c?.kind === archivedChannelKind && request.actorChannelGeneration === 0) return { ok: true };
    if (c?.kind !== 'channel') fail(404, viaEntry && request.code ? 'CHANNEL_INVITE_INVALID' : 'CHANNEL_UNAVAILABLE');
    const participants = c.participants, reads = c.memberUids.includes(user.uid);
    const current = channelGrant(c, user.uid, self);
    const now = clock();

    if (viaEntry) return enterChannel(tx, teamValue, ref, c, user, generation, request, clock);
    if (request.op === 'archive') {
      if (self.role !== 'owner') fail(403, 'CHANNEL_ADMIN_REQUIRED');
    } else if (!reads && !(appoint && ['get', 'duties'].includes(request.op))) fail(404, 'CHANNEL_UNAVAILABLE');
    if (request.actorChannelGeneration !== undefined && activeChannelGeneration(c, user.uid) !== request.actorChannelGeneration)
      fail(409, 'STALE_CHANNEL_MEMBERSHIP');

    const humanMembers = () => participants.filter(id => id.startsWith('user:')).map(id => members.doc(id.slice(5)));
    if (request.op === 'archive') {
      const humans = humanMembers();
      const currentMembers = humans.length ? await tx.getAll(...humans, { fieldMask: ['generation'] }) : [];
      if (currentMembers.some(member => member.exists)) fail(409, 'CHANNEL_ARCHIVE_REQUIRES_ORPHAN');
      tx.update(ref, { kind: archivedChannelKind, archivedAt: new Date(now), participants: [], memberUids: [],
        channelMemberGenerations: {}, channelGrants: {}, inviteRevision: FieldValue.increment(1) });
      return { ok: true };
    }
    if (request.op === 'get') {
      if (!current.duties.length && !current.delegate && !appoint) fail(403, 'CHANNEL_ADMIN_REQUIRED');
      const humans = humanMembers();
      const [roster, links] = await Promise.all([
        humans.length ? tx.getAll(...humans, { fieldMask: ['generation'] }) : [],
        current.duties.includes('manageInvites') ? readInvitePage(tx, invites) : { invites: [] },
      ]);
      const liveMembers = roster.filter(doc => doc.exists);
      const channel = publicChannel(ref.id, c);
      if (reads) channel.posting = { ...defaultChannelPosting, ...c.posting };
      return { channel, members: liveMembers.map(doc => doc.id),
        grants: Object.fromEntries(liveMembers.filter(doc => c.channelGrants?.[`user:${doc.id}`]?.generation === doc.data().generation)
          .map(doc => [doc.id, { revision: 0, ...c.channelGrants[`user:${doc.id}`] }])),
        channelMemberGenerations: Object.fromEntries(liveMembers.map(doc => [`user:${doc.id}`, activeChannelGeneration(c, doc.id)])),
        inviteRevision: c.inviteRevision ?? 0, applicationRevision: c.applicationRevision ?? 0,
        canArchive: self.role === 'owner' && !liveMembers.length,
        duties: current.duties, delegate: current.delegate, assign: appoint,
        ...links };
    }
    if (request.op === 'duties') {
      if (!appoint && !current.delegate) fail(403, 'CHANNEL_ADMIN_REQUIRED');
      const target = `user:${request.uid}`, member = (await tx.get(members.doc(request.uid))).data();
      if (!member || !participants.includes(target)) fail(409, 'CHANNEL_MEMBER_REQUIRED');
      if (member.generation !== request.memberGeneration) fail(409, 'STALE_MEMBERSHIP');
      if (activeChannelGeneration(c, request.uid) !== request.channelGeneration) fail(409, 'STALE_CHANNEL_MEMBERSHIP');
      if (member.role === 'owner' || request.uid === user.uid && !appoint) fail(403, 'CHANNEL_MEMBER_PROTECTED');
      const old = channelGrant(c, request.uid, member);
      const oldRevision = old.revision ?? 0;
      if (oldRevision !== request.expectedDutyRevision || oldRevision >= Number.MAX_SAFE_INTEGER) fail(409, 'DUTIES_CHANGED');
      if (!appoint && (old.delegate !== request.delegate
          || old.duties.some(duty => !request.duties.includes(duty))
          || request.duties.some(duty => !old.duties.includes(duty) && !current.duties.includes(duty))))
        fail(403, 'CHANNEL_ADMIN_REQUIRED');
      tx.update(ref, new FieldPath('channelGrants', target), { generation: member.generation, duties: request.duties,
        delegate: request.delegate, revision: oldRevision + 1 });
      return { ok: true };
    }
    const duty = changedDuties[request.op];
    if (duty && !current.duties.includes(duty)) fail(403, 'CHANNEL_ADMIN_REQUIRED');

    if (request.op === 'listInvites') {
      const page = await readInvitePage(tx, invites, { afterInviteId: request.afterInviteId });
      if (!page) fail(404, 'CHANNEL_INVITE_INVALID');
      return page;
    }
    if (request.op === 'applications') {
      if (c.admission !== 'approval' && !request.cursor) return { applications: [] };
      const query = applications.where('conversationId', '==', ref.id).where('status', '==', 'pending');
      const { docs, continuation } = await readApplicationPage(tx, query, request.cursor, [teamId, generation, user.uid, request.op, ref.id]);
      const rows = docs.map(doc => {
        const application = doc.data();
        return { application, member: members.doc(application.uid), invite: application.inviteId ? invites.doc(application.inviteId) : null };
      });
      const documents = await readApplicationDependencies(tx, rows.flatMap(({ member, invite }) => [member, invite]),
        ['generation', 'displayName', 'name', ...inviteStateFields]);
      const validatedAt = clock();
      const valid = [];
      let refreshAt = Infinity;
      for (const { application, member, invite } of rows) {
        const liveMember = documents.get(member.path)?.data(), link = invite && documents.get(invite.path);
        if (invalidApplication(c, application, liveMember, link, validatedAt)) continue;
        if (link) refreshAt = Math.min(refreshAt, link.data().expiresAt.toMillis());
        valid.push({ id: application.id, uid: application.uid, displayName: liveMember.displayName, inviteName: link?.data()?.name ?? null });
      }
      return { applications: valid, ...continuation, ...expiryHint(refreshAt) };
    }
    if (request.op === 'decide') {
      const application = await tx.get(channelApplicationsRef(team, ref, request.uid));
      const a = application.data();
      if (!a || a.id !== request.applicationId) fail(409, 'CHANNEL_APPLICATION_INVALID');
      const outcome = request.approve ? 'joined' : 'rejected';
      if (a.status === outcome) return { ok: true };
      if (a.status !== 'pending') fail(409, 'CHANNEL_APPLICATION_INVALID');
      const [memberDoc, epoch, link] = await Promise.all([tx.get(members.doc(a.uid)), tx.get(channelEpochRef(ref, a.uid)),
        a.inviteId ? tx.get(invites.doc(a.inviteId)) : null]);
      const member = memberDoc.data();
      if (invalidApplication(c, a, member, link, clock())) fail(409, 'CHANNEL_APPLICATION_INVALID');
      const previousAdmission = epoch.data()?.generation ?? 0;
      if ((a.requestEpoch ?? 0) !== previousAdmission || activeChannelGeneration(c, a.uid)) fail(409, 'CHANNEL_APPLICATION_INVALID');
      const admitted = request.approve && await admitChannel(tx, teamValue, ref, c, a.uid, a.generation, previousAdmission, link, now);
      tx.update(application.ref, { status: outcome, ...(admitted ? { channelGeneration: admitted } : {}) });
      if (!admitted) tx.update(ref, { applicationRevision: FieldValue.increment(1) });
      return { ok: true };
    }
    if (request.op === 'profile' || request.op === 'access') {
      const { op, conversationId, actorChannelGeneration, ...changes } = request;
      const admissionChanged = changes.admission !== undefined && changes.admission !== (c.admission ?? 'direct');
      const visibilityChanged = changes.visibility !== undefined && changes.visibility !== (c.visibility ?? 'invite');
      tx.update(ref, { ...changes, ...(admissionChanged ? { approvalRevision: FieldValue.increment(1) } : {}),
        ...(visibilityChanged && changes.visibility === 'invite' ? { directoryRevision: FieldValue.increment(1) } : {}),
        ...(admissionChanged || visibilityChanged ? { applicationRevision: FieldValue.increment(1) } : {}) });
    } else if (request.op === 'posting') {
      const next = { ...defaultChannelPosting, ...c.posting, ...request.posting };
      const selected = next.senders === 'selected' ? [...new Set(next.selected)].sort() : [];
      if (next.senders === 'selected' && !selected.length) fail(400, 'INVALID_INPUT');
      if (selected.some(id => !participants.includes(id))) fail(409, 'CHANNEL_MEMBER_REQUIRED');
      const people = selected.filter(id => id.startsWith('user:'));
      if (people.length && (await tx.getAll(...people.map(id => members.doc(id.slice(5))))).some(doc => !doc.exists)) fail(409, 'CHANNEL_MEMBER_REQUIRED');
      tx.update(ref, { posting: { ...next, selected } });
    } else if (request.op === 'createInvite') {
      const receipt = ref.collection('inviteRequests').doc(digest(JSON.stringify([user.uid, request.requestId])));
      const previous = (await tx.get(receipt)).data();
      const fingerprint = digest(JSON.stringify([request.name, request.ttlSeconds, request.maxUses]));
      if (previous) {
        if (previous.fingerprint !== fingerprint) fail(409, 'REQUEST_ID_CONFLICT');
        return { code: previous.code };
      }
      const code = newInviteCode();
      const expiresAt = new Date(now + request.ttlSeconds * 1000);
      tx.create(invites.doc(digest(code)), { code, name: request.name, createdAt: new Date(now),
        expiresAt, uses: 0, maxUses: request.maxUses, revoked: false });
      tx.create(receipt, { code, fingerprint, expiresAt });
      tx.update(ref, { inviteRevision: FieldValue.increment(1) });
      return { code };
    } else if (request.op === 'revokeInvite') {
      const link = await tx.get(invites.doc(request.inviteId));
      if (!link.exists) fail(404, 'CHANNEL_INVITE_INVALID');
      if (!link.data().revoked) {
        tx.update(link.ref, { revoked: true });
        tx.update(ref, { inviteRevision: FieldValue.increment(1) });
      }
    } else {
      return removeChannelParticipant(tx, ref, c, user, self, current, request, now);
    }
    return { ok: true };
  }, readChannelOperations.has(request.op) ? { readOnly: true } : undefined);
}

async function removeChannelParticipant(tx, ref, c, user, self, current, request, now) {
  const { participants } = c, team = ref.parent.parent;
  const detach = request.op === 'detachBot';
  const uid = request.op === 'leave' ? user.uid : request.uid;
  const target = detach ? `shared_bot:${request.botId}` : `user:${uid}`;
  const targetGeneration = detach ? 0 : activeChannelGeneration(c, uid);
  if (!detach && targetGeneration !== request.channelGeneration)
    fail(409, 'STALE_CHANNEL_MEMBERSHIP');
  if (!participants.includes(target)) return { ok: true };
  const bots = participants.filter(id => id.startsWith('shared_bot:')).map(id => id.slice(11));
  const botDocs = bots.length ? await tx.getAll(...bots.map(id => team.collection('sharedBots').doc(id))) : [];
  const retainedBots = botDocs.filter(doc => doc.id !== request.botId);
  if (detach) {
    const maintainer = botDocs.find(doc => doc.id === request.botId)?.data()?.identity?.maintainer;
    if (!current.duties.includes('manageBots') && !(maintainer?.uid === user.uid && maintainer?.generation === self.generation))
      fail(403, 'CHANNEL_ADMIN_REQUIRED');
  } else {
    const member = (await tx.get(team.collection('members').doc(uid))).data();
    const targetGrant = channelGrant(c, uid, member);
    const protectedMember = member?.role === 'owner' || targetGrant.duties.length || targetGrant.delegate;
    if (request.op === 'remove' && (uid === user.uid || (self.role !== 'owner' && protectedMember)))
      fail(403, 'CHANNEL_MEMBER_PROTECTED');
    const dependencies = retainedBots.filter(doc => {
      const owner = doc.data()?.identity?.maintainer;
      return owner?.uid === uid && owner.generation === member?.generation;
    })
      .map(doc => ({ id: doc.id, name: doc.data()?.name ?? doc.id }));
    if (dependencies.length) return { blockedBy: dependencies };
  }
  const remaining = participants.filter(id => id !== target);
  const readers = new Set(remaining.filter(id => id.startsWith('user:')).map(id => id.slice(5)));
  const maintainers = retainedBots.map(doc => doc.data()?.identity?.maintainer)
    .filter(owner => owner?.uid && c.memberUids.includes(owner.uid));
  const maintainerDocs = maintainers.length ? await tx.getAll(
    ...[...new Set(maintainers.map(owner => owner.uid))].map(id => team.collection('members').doc(id)),
    { fieldMask: ['generation'] }) : [];
  const liveMaintainers = new Map(maintainerDocs.map(doc => [doc.id, doc.data()?.generation]));
  for (const owner of maintainers) if (liveMaintainers.get(owner.uid) === owner.generation) readers.add(owner.uid);
  const removals = await Promise.all(c.memberUids.filter(id => !readers.has(id))
    .map(id => prepareChannelInboxChange(tx, ref, id, c, now)));
  tx.update(ref, { ...withoutChannelParticipant(c, target), memberUids: [...readers].sort(),
    ...(!detach ? { applicationRevision: FieldValue.increment(1) } : {}),
    ...(detach && c.autoReply?.targets.includes(request.botId) ? { autoReply: {
      ...c.autoReply, revision: c.autoReply.revision + 1, targets: c.autoReply.targets.filter(id => id !== request.botId)
    } } : {}) });
  if (!detach) {
    retireChannelGeneration(tx, ref, uid, targetGeneration);
    tx.delete(channelApplicationsRef(team, ref, uid));
  }
  for (const remove of removals) remove();
  return { ok: true };
}

function withoutChannelParticipant(channel, principalId) {
  const channelGrants = { ...channel.channelGrants };
  delete channelGrants[principalId];
  const channelMemberGenerations = { ...channel.channelMemberGenerations };
  delete channelMemberGenerations[principalId];
  const changes = { participants: channel.participants.filter(id => id !== principalId), channelGrants, channelMemberGenerations };
  if (channel.posting?.selected.includes(principalId))
    changes.posting = { ...channel.posting, selected: channel.posting.selected.filter(id => id !== principalId) };
  return changes;
}

export function retireChannelGeneration(tx, ref, uid, generation) {
  if (generation) tx.set(channelEpochRef(ref, uid), { generation: Math.min(generation + 1, Number.MAX_SAFE_INTEGER) });
}
