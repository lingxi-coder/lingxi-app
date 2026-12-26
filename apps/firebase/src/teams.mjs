import { batchDocumentReads } from './firestore-document-reads.mjs';
import { LingxiDataError } from './data-error.mjs';
import { retireTeamVisualizations } from './team-visualization-storage.mjs';
import { packagePartBytes } from './team-visualization-contract.mjs';
import { FieldPath, FieldValue } from 'firebase-admin/firestore';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { voiceSeat } from './voice-seat.mjs';
import { issueHostTicket } from './voice-host.mjs';
import { issueRoomTicket } from './voice-rooms.mjs';
import { TeamConversationError, conversationRecord } from './team-conversations.mjs';
import { PAIR_CONVERSATION_ID, PAIR_PREFIX, datasetBrowserPath, visualizationWatchPath } from './team-paths.mjs';
import { ChannelError, retireChannelGeneration } from './channel-settings.mjs';
import { TeamMessagesStore, TeamMessageError } from './team-messages.mjs';
import { attachmentWriteRequestBytes } from './team-attachment-limits.mjs';
import { SharedBotError, SharedBotsStore } from './shared-bots.mjs';
import { HostedBotServiceError, HostedBotServices, SERVICE_PREFIX } from './hosted-bot-service.mjs';
import { offerHasAuthority, prepareOfferResolution } from './invitation-offers.mjs';
import { availableInvite, inviteCode, inviteId, inviteOptions, inviteView, newInviteCode, readInvitePage } from './team-invite-link.mjs';
import { activeChannelGeneration, dutyList, hasTeamDuty, teamDuties } from './team-duties.mjs';
import { runNotificationTransaction } from './notifications.mjs';

const id = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/u);
const uid = z.string().min(1).max(128).regex(/^[^/\u0000-\u001f\u007f]+$/u);
const generation = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const teamId = { teamId: id };
const command = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create'), ...teamId, name: z.string().trim().min(1).max(80) }).strict(),
  z.object({ action: z.literal('delete'), ...teamId }).strict(),
  z.object({ action: z.literal('invite'), ...teamId, requestId: id,
    role: z.enum(['admin', 'member']), ...inviteOptions }).strict(),
  z.object({ action: z.literal('listInvites'), ...teamId, afterInviteId: inviteId }).strict(),
  z.object({ action: z.literal('revokeInvite'), ...teamId, inviteId }).strict(),
  z.object({ action: z.literal('join'), code: inviteCode, requestId: id, expectedTeamId: id.optional() }).strict(),
  z.object({ action: z.literal('leave'), ...teamId, generation }).strict(),
  z.object({ action: z.literal('remove'), ...teamId, uid, generation }).strict(),
  z.object({ action: z.literal('removalBlockers'), ...teamId, uid, generation }).strict(),
  z.object({ action: z.literal('pauseRemovalBot'), ...teamId, uid, generation, actorGeneration: generation,
    botId: id, revision: generation }).strict(),
  z.object({ action: z.literal('role'), ...teamId, uid, generation, role: z.enum(['admin', 'member']), duties: dutyList(teamDuties),
    expectedDutyRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) })
    .strict().refine(input => input.role === 'admin' || input.duties.length === 0),
  z.object({ action: z.literal('handOver'), ...teamId, uid, generation, requestId: id, expectedDutyRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 1) }).strict(),

]);
const TEAM_PROFILE_PATH = /^\/v1\/teams\/([A-Za-z0-9_-]{8,64})\/profile$/u;
const TEAM_AVATAR_BYTES = 48 * 1024;
const TEAM_AVATAR_EDGE = 96;
const profileCommand = z.object({
  action: z.literal('updateProfile'), ...teamId, generation,
  version: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  changes: z.object({
    name: z.string().trim().min(1).max(80).optional(),
    description: z.string().trim().max(1000).optional(),
    avatar: z.string().min(1).max(4 * Math.ceil(TEAM_AVATAR_BYTES / 3)).regex(/^[A-Za-z0-9+/]+={0,2}$/u).nullable().optional(),
  }).strict().refine(changes => Object.keys(changes).length > 0),
}).strict();
const PNG_HEADER = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const PNG_END = Buffer.from('0000000049454e44ae426082', 'hex');
function validTeamAvatar(avatar) {
  const png = Buffer.from(avatar, 'base64');
  return png.length >= 45 && png.length <= TEAM_AVATAR_BYTES && png.toString('base64') === avatar
    && png.subarray(0, PNG_HEADER.length).equals(PNG_HEADER) && png.subarray(-PNG_END.length).equals(PNG_END)
    && png.readUInt32BE(16) === TEAM_AVATAR_EDGE && png.readUInt32BE(20) === TEAM_AVATAR_EDGE;
}

const teamProfileRef = team => team.collection('profile').doc('current');
function teamProfile(value) {
  return { version: value?.version ?? 0, description: value?.description ?? '', avatar: value?.avatar ?? null };
}
async function publishedBotsBy(tx, team, memberId, membershipGeneration) {
  const query = team.collection('sharedBots').where('identity.maintainer.uid', '==', memberId)
    .where('identity.maintainer.generation', '==', membershipGeneration).where('identity.state', '==', 'published');
  const bots = await tx.get(query.select('name', 'identity.revision').limit(50));
  return bots.docs.map(doc => ({ id: doc.id, name: doc.get('name'), revision: doc.get('identity.revision') }));
}
const hash = value => createHash('sha256').update(value).digest('hex');
const millis = value => value?.toMillis?.() ?? Number.NaN;
export const TEAM_MEMBER_LIMIT = 200;
export const USER_TEAM_LIMIT = 20;
export class TeamsError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}
const fail = (status, code) => { throw new TeamsError(status, code); };
const active = team => team?.state === 'active';
const pair = team => team?.kind === 'pair';
const signalRevision = stamp => stamp ? `${stamp.seconds}:${stamp.nanoseconds}` : '';
const membershipSignal = (tx, team, invitations = false) => tx.set(team.collection('signals').doc('membership'), {
  updatedAt: FieldValue.serverTimestamp(), ...(invitations ? { inviteRevision: FieldValue.serverTimestamp() } : {}),
}, { merge: true });
const cleanupPageSize = 32;
const cleanupReconciliationLimit = 16;
const channelsFor = (team, userId) => team.collection('conversations').where('kind', '==', 'channel')
  .where('memberUids', 'array-contains', userId);
const applicationsFor = (team, userId, generation) => team.collection('channelApplications').where('uid', '==', userId)
  .where('generation', '==', generation);

/** Each committed page triggers the next page. Duplicates cannot process a newer job for the same UID. */
export async function cleanTeamMembershipPage(db, teamId, uid, generation, page) {
  const team = db.doc(`teams/${teamId}`);
  const epoch = team.collection('membershipEpochs').doc(uid), job = team.collection('membershipCleanups').doc(uid);
  return db.runTransaction(async tx => {
    const [activeMember, currentEpoch, currentJob] = await tx.getAll(team.collection('members').doc(uid), epoch, job);
    if (activeMember.exists || currentEpoch.get('channelCleanupGeneration') !== generation
        || currentJob.get('generation') !== generation || currentJob.get('page') !== page) return;
    const [channels, applications] = await Promise.all([
      tx.get(channelsFor(team, uid).select('participants', 'channelMemberGenerations', 'posting.selected').limit(cleanupPageSize)),
      tx.get(applicationsFor(team, uid, generation).select().limit(cleanupPageSize)),
    ]);
    const principal = `user:${uid}`;
    for (const channel of channels.docs) {
      const changes = [
        'participants', FieldValue.arrayRemove(principal),
        'memberUids', FieldValue.arrayRemove(uid),
        new FieldPath('channelGrants', principal), FieldValue.delete(),
        new FieldPath('channelMemberGenerations', principal), FieldValue.delete(),
      ];
      if (channel.get('posting.selected')?.includes(principal))
        changes.push('posting.selected', FieldValue.arrayRemove(principal));
      tx.update(channel.ref, ...changes);
      retireChannelGeneration(tx, channel.ref, uid, activeChannelGeneration(channel.data(), uid));
    }
    for (const application of applications.docs) tx.delete(application.ref);
    const more = channels.size === cleanupPageSize || applications.size === cleanupPageSize;
    if (more) tx.update(job, { page: page + 1 });
    else {
      tx.update(epoch, { channelCleanupGeneration: FieldValue.delete() });
      tx.delete(job);
    }
    return { pending: more };
  });
}

/** Recover missed job-write events while giving every outstanding cleanup a turn. */
export async function reconcileTeamMembershipCleanups(db, limit = cleanupReconciliationLimit) {
  const cursor = db.doc('teamMaintenance/membershipCleanup');
  const docs = await db.runTransaction(async tx => {
    const previous = await tx.get(cursor);
    const after = previous.get('after');
    let query = db.collectionGroup('membershipCleanups').orderBy(FieldPath.documentId()).select('generation', 'page');
    if (after) query = query.startAfter(db.doc(after));
    const page = await tx.get(query.limit(limit));
    if (page.size === limit) tx.set(cursor, { after: page.docs.at(-1).ref.path });
    else if (previous.exists) tx.delete(cursor);
    return page.docs;
  });
  const jobs = docs.filter(doc => doc.ref.parent.parent?.parent.path === 'teams');
  const results = await Promise.allSettled(jobs.map(doc =>
    cleanTeamMembershipPage(db, doc.ref.parent.parent.id, doc.id, doc.get('generation'), doc.get('page'))));
  return { attempted: jobs.length, failed: results.filter(result => result.status === 'rejected').length };
}
/** A friendship is a hidden two-person `kind: 'pair'` team (docs/FRIENDS.md). Its id space is reserved, so no client can occupy one. */
export { PAIR_CONVERSATION_ID, PAIR_PREFIX };
const PAIR_NAME = 'Friends';
export function displayName(user) {
  return typeof user.name === 'string' && user.name.trim() ? user.name.trim().slice(0, 80) : 'Member';
}
const profile = user => ({ displayName: displayName(user) });
function summary(tid, team, member) {
  return { id: tid, name: team.name, ...(pair(team) ? { kind: 'pair' } : {}), memberCount: team.memberCount, role: member.role, generation: member.generation, duties: member.role === 'owner' ? teamDuties : member.duties ?? [] };
}

function teamInvitePage(tx, team, membership, afterInviteId) {
  return readInvitePage(tx, team.collection('invites'), {
    afterInviteId,
    role: membership.role === 'owner' ? undefined : 'member',
    view: doc => ({ ...inviteView(doc), role: doc.get('role') }),
  });
}

/** Writes a new pair team inside the caller's transaction: exactly two members (generation 1, role member) and the one
 * `dm` conversation, built by the same code as createTeamConversation. It is never added to `users/{uid}/teams`, so it
 * neither lists nor counts toward USER_TEAM_LIMIT. `members` is [{ uid, displayName }, { uid, displayName }]. */
export function createPairTeam(tx, db, { teamId, createdBy, members, now }) {
  const ref = db.doc(`teams/${teamId}`);
  tx.create(ref, { name: PAIR_NAME, kind: 'pair', createdBy, state: 'active', memberCount: 2, createdAt: now, updatedAt: now });
  for (const member of members) {
    tx.create(ref.collection('membershipEpochs').doc(member.uid), { generation: 1 });
    tx.create(ref.collection('members').doc(member.uid), { displayName: member.displayName, role: 'member', joinedAt: now, lastActiveAt: now, generation: 1 });
  }
  const { record } = conversationRecord({ kind: 'dm', title: PAIR_NAME, participants: members.map(member => `user:${member.uid}`), callerUid: createdBy });
  tx.create(ref.collection('conversations').doc(PAIR_CONVERSATION_ID), record);
}

/** Team deletion in the caller's transaction (after its reads): `members` are the membership document refs to remove. */
export function endTeam(tx, ref, members, now) {
  retireTeamVisualizations(tx, ref, now.getTime());
  // Keep the team/epochs as a tombstone. A concurrent join cannot resurrect it.
  tx.update(ref, { state: 'deleted', memberCount: 0, deletedAt: now, updatedAt: now });
  for (const member of members) tx.delete(member);
}

const presenceLeaseMs = 90000;
const presenceRetentionMs = 86400000;

function publicPresence(team, uid) {
  return team.collection('memberPresence').doc(uid);
}

// A join can occur between renewals. Serialize with both heartbeat and expiry
// so a new team sees the same state even when no further transition occurs.
async function seedPresence(tx, db, team, uid, now) {
  const lease = await tx.get(db.collection('teamPresence').doc(uid));
  if (Array.isArray(lease.get('teamIds'))) tx.update(lease.ref, { teamIds: FieldValue.arrayUnion(team.id) });
  const state = lease.get('online');
  if (state === false || (state === true && Number.isFinite(lease.get('dueAt'))))
    tx.set(publicPresence(team, uid), { online: state && lease.get('dueAt') > now });
}

// Older writers did not fence the membership list. Only trust this format
// for a bounded period, even for continuously connected accounts.
const indexLifetime = 300000;
const safeTeam = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(value);
function freshTeams(lease, now) {
  const ids = lease?.teamIds;
  const at = lease?.membershipAt ?? lease?.indexAt;
  return lease?.indexVersion === 1 && Number.isSafeInteger(at)
    && now >= at && now - at < indexLifetime
    && Array.isArray(ids) && ids.length <= USER_TEAM_LIMIT && ids.every(safeTeam)
    && new Set(ids).size === ids.length;
}
function repairPages(ids) {
  const pages = {};
  let count = 0;
  for (let i = 0; i < ids.length; i += 200) pages['page' + count++] = ids.slice(i, i + 200);
  return { ...pages, cursor: 0, count };
}

function obsoleteTeams(tx, db, uid, previous, ids) {
  const keep = new Set(ids);
  const prior = previous instanceof Set ? previous : new Set(Array.isArray(previous) ? previous.filter(safeTeam) : []);
  const stale = [...prior].filter(id => !keep.has(id));
  if (stale.length > USER_TEAM_LIMIT) {
    // One job write even in a full sweep. Each subsequent read projects
    // just the cursor and one page instead of rewriting the remaining IDs.
    tx.set(db.collection('presenceRepairs').doc(), { uid, ...repairPages(stale.slice(USER_TEAM_LIMIT)) });
  }
  return stale.slice(0, USER_TEAM_LIMIT);
}

export async function drainPresenceRepair(db, ref) {
  let cursor = 0;
  while (cursor !== null) {
    const key = 'page' + cursor;
    cursor = await db.runTransaction(async tx => {
      const [header] = await tx.getAll(ref, { fieldMask: ['uid', 'cursor', 'count', key, 'ids'] });
      const job = header.data();
      if (!job) return null;
      // Resume safely after a retry or concurrent delivery.
      if (!job.ids && cursor !== job.cursor) return job.cursor;
      const ids = job.ids ?? job[key];
      const keep = new Set((await presenceTeams(tx, db, job.uid)).docs.map(doc => doc.id));
      for (const id of ids.slice(0, 200)) {
        if (!keep.has(id)) tx.delete(publicPresence(db.collection('teams').doc(id), job.uid));
      }
      if (job.ids && ids.length > 200) {
        // Convert a legacy job once, without adding writes to each page.
        tx.set(ref, { uid: job.uid, ...repairPages(ids.slice(200)) });
        return 0;
      }
      if (cursor + 1 < job.count) {
        tx.update(ref, { cursor: cursor + 1, [key]: FieldValue.delete() });
        return cursor + 1;
      }
      tx.delete(ref);
      return null;
    });
  }
}

function presenceTeams(tx, db, uid) {
  return tx.get(db.collection('users').doc(uid).collection('teams').limit(USER_TEAM_LIMIT).select());
}

// Scan outside the transaction to avoid overlapping range locks. Fence each
// write by the scanned version and read memberships inside the transaction.
// Re-read only contended pages, so steady drains pay no second lease read.
// At most 20 * (20 memberships + 1 private record) writes per transaction.
const presencePageSize = 20;

// Membership index events from mixed-version writers can arrive out of
// order. Read current authority before repairing, never replay event values.
export async function reconcilePresenceMembership(db, uid, teamId, added, at) {
  if (!safeTeam(teamId)) return;
  const gate = db.collection('teamPresence').doc(uid);
  await db.runTransaction(async tx => {
    const old = (await tx.get(gate)).data();
    if (!old || typeof old.online !== 'boolean') return;
    const now = at ?? Date.now();
    const fresh = freshTeams(old, now);
    const target = publicPresence(db.collection('teams').doc(teamId), uid);
    // A remove/rejoin can restore the very same ID without its projection.
    // Fence the event against current authority, including a cache hit.
    const [member, projection] = await tx.getAll(
      db.collection('users').doc(uid).collection('teams').doc(teamId), target, { fieldMask: ['online'] });
    const online = old.online && old.dueAt > now;
    if (fresh && old.teamIds.includes(teamId) === member.exists) {
      if (member.exists && projection.get('online') !== online) tx.set(target, { online });
      if (!member.exists && projection.exists) tx.delete(target);
      return;
    }
    const ids = (await presenceTeams(tx, db, uid)).docs.map(d => d.id);
    const prior = new Set(Array.isArray(old.teamIds) ? old.teamIds.filter(safeTeam) : []);
    const stale = new Set(obsoleteTeams(tx, db, uid, prior, ids));
    if (!member.exists && projection.exists) stale.add(teamId);
    for (const id of stale) tx.delete(publicPresence(db.collection('teams').doc(id), uid));
    for (const id of ids) {
      if (id === teamId ? projection.get('online') !== online : !prior.has(id))
        tx.set(publicPresence(db.collection('teams').doc(id), uid), { online });
    }
    // Reconciliation checked only added projections. It must not postpone
    // verification of unchanged teams by the next due heartbeat.
    tx.update(gate, { teamIds: ids, membershipAt: now, indexVersion: 1 });
  });
}
export const presenceShardCount = 8;
export const presenceShard = uid => createHash('sha256').update(uid).digest()[0] % presenceShardCount;

// A blocked SDK request cannot be cancelled mid-commit. Bound the wait,
// fence late transactions before staging writes, and keep the version preconditions.
async function withinBudget(work, deadline) {
  const remaining = Math.min(15000, deadline - Date.now());
  if (remaining <= 0) throw Error('PRESENCE_DEADLINE');
  let timer;
  try {
    const value = await Promise.race([work(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('PRESENCE_DEADLINE')), remaining);
    })]);
    if (Date.now() >= deadline) throw Error('PRESENCE_DEADLINE');
    return value;
  } finally { clearTimeout(timer); }
}

// A conflict rechecks this group only, never the entire candidate page.
async function commitPresenceGroup(db, candidates, field, now, deadline, validated) {
  const commit = recheck => db.runTransaction(async tx => {
    if (Date.now() >= deadline) throw Error('PRESENCE_DEADLINE');
    const current = recheck ? await tx.getAll(...candidates.map(doc => doc.ref)) : candidates;
    const leases = current.filter(doc => doc.exists && doc.get(field) <= now);
    // The version precondition also fences joins, removals and team deletion.
    const indexes = await Promise.all(leases.map(async doc => {
      const old = doc.data();
      if (recheck ? freshTeams(old, now) : validated.has(doc)) return { ids: old.teamIds, reads: 0, indexAt: old.membershipAt ?? old.indexAt };
      const ids = (await presenceTeams(tx, db, doc.id)).docs.map(d => d.id);
      return { ids, oldIds: old.teamIds, reads: ids.length };
    }));
    if (Date.now() >= deadline) throw Error('PRESENCE_DEADLINE');
    leases.forEach((doc, index) => {
      const purgeAt = doc.get('renewedAt') + presenceRetentionMs;
      const stale = purgeAt <= now;
      const version = { lastUpdateTime: doc.updateTime };
      const { ids, oldIds } = indexes[index];
      const dropped = obsoleteTeams(tx, db, doc.id, oldIds, ids);
      if (stale) tx.delete(doc.ref, version);
      else tx.update(doc.ref, { online: false, dueAt: FieldValue.delete(), purgeAt,
        teamIds: ids, indexVersion: 1, membershipAt: FieldValue.delete(), indexAt: indexes[index].indexAt ?? now }, version);
      for (const id of dropped) tx.delete(publicPresence(db.collection('teams').doc(id), doc.id));
      for (const id of ids) {
        const ref = publicPresence(db.collection('teams').doc(id), doc.id);
        if (stale) tx.delete(ref);
        else tx.set(ref, { online: false });
      }
    });
    return { count: leases.length, memberships: indexes.reduce((n, page) => n + page.reads, 0), recheck };
  }, { maxAttempts: 2 });
  try { return await commit(false); }
  catch (error) {
    if (![5, 9, 10].includes(error?.code)) throw error;
    return commit(true);
  }
}

// A single lookahead on the mixed page avoids eight empty shard queries when
// exactly 20 leases are due. The extra candidate remains indexed until claimed.
async function drainPresence(db, field, now, deadline, maxPages, errors) {
  const pending = Array.from({ length: presenceShardCount }, (_, shard) => shard);
  const metrics = { processed: 0, oldestLagMs: 0, pages: 0, capped: false, failedShards: [], probeFailed: false, rechecks: 0 };
  const leases = db.collection('teamPresence');
  const budget = () => metrics.pages < maxPages && Date.now() < deadline;
  async function drainPage(query, mixed, group) {
    metrics.pages++;
    const scan = mixed || metrics.oldestLagMs < 10000 ? presencePageSize : 100;
    const result = await withinBudget(() => query.where(field, '<=', now).limit(scan + Number(mixed)).get(), deadline);
    if (result.empty) return false;
    metrics.oldestLagMs = Math.max(metrics.oldestLagMs, now - result.docs[0].get(field));
    const docs = result.docs.slice(0, scan);
    const validated = new Set();
    for (let offset = 0; offset < docs.length;) {
      if (Date.now() >= deadline) { metrics.capped = true; return false; }
      // A repair may delete old projections as well as write new ones.
      let budget = 440, end = offset;
      while (end < docs.length && end - offset < group.size) {
        const data = docs[end].data();
        if (freshTeams(data, now)) validated.add(docs[end]);
        const cost = 1 + (validated.has(docs[end]) ? data.teamIds.length : USER_TEAM_LIMIT
          + (Array.isArray(data.teamIds) ? Math.min(USER_TEAM_LIMIT, data.teamIds.length) : 0));
        if (cost > budget) break;
        budget -= cost;
        end++;
      }
      const chunk = docs.slice(offset, end);
      const { count, memberships, recheck } = await withinBudget(
        () => commitPresenceGroup(db, chunk, field, now, Math.min(deadline, Date.now() + 15000), validated), deadline);
      metrics.processed += count;
      if (recheck) metrics.rechecks += chunk.length;
      // Aim for at most 80 membership reads per commit on dense teams.
      group.size = recheck ? 4 : Math.max(4, Math.min(presencePageSize, Math.floor(80 * count / Math.max(1, memberships))));
      offset += chunk.length;
    }
    return mixed ? result.size > presencePageSize : result.size === scan;
  }

  if (!budget()) return { ...metrics, capped: true };
  const initial = { size: 4 };
  try {
    if (!await drainPage(leases.where('shard', 'in', [...pending]), true, initial)) return metrics;
  } catch (error) {
    if (!budget() && error?.message === 'PRESENCE_DEADLINE') errors.push(error);
    // The query or one group failed. Already committed groups no longer
    // match the query. Retry the remaining work independently by shard.
    metrics.probeFailed = true;
  }
  const groups = pending.map(() => ({ size: initial.size }));
  async function worker() {
    while (pending.length && budget()) {
      const shard = pending.shift();
      try {
        if (await drainPage(leases.where('shard', '==', shard), false, groups[shard])) pending.push(shard);
      } catch (error) {
        metrics.failedShards.push(shard);
        errors.push(error);
      }
    }
  }
  // Each shard has at most one worker. Spend the extra concurrency only
  // when the oldest lease is already lagging, never on the idle path.
  const workers = metrics.oldestLagMs >= 10000 ? presenceShardCount : 4;
  await Promise.all(Array.from({ length: workers }, worker));
  metrics.capped ||= pending.length > 0;
  return metrics;
}

export async function sweepMemberPresence(db, now = Date.now(), { maxPages = 4000, report } = {}) {
  const start = Date.now(), errors = [];
  const run = async (field, deadline) => {
    try { return await drainPresence(db, field, now, deadline, maxPages, errors); }
    catch (error) {
      errors.push(error);
      return { processed: 0, capped: true, failedShards: [], probeFailed: true };
    }
  };
  // Start both queues before awaiting either one. A slow shard must not
  // consume the other queue's entire window.
  const [expiry, cleanup] = await Promise.all([
    run('dueAt', start + 40000), run('purgeAt', start + 50000),
  ]);
  report?.({ expiry, cleanup, elapsedMs: Date.now() - start });
  if (errors.length) throw new AggregateError(errors, 'Presence sweep incomplete');
  return expiry.processed + cleanup.processed;
}

/** Admits `user` to an ordinary team in the caller's transaction. The caller has done its own authorization (an invite
 * link, or a friend's team offer) and all its reads; `team` and `epoch` are the snapshots of the team and of the user's
 * membership epoch. Every way into a team ends here, so the member limit, the team limit, the new generation and the
 * writes (epoch, member, the user's team index, the member count, the membership signal, the user's offer of this team)
 * cannot differ between them. Returns the new generation. */
export async function admitMember(tx, db, { team, epoch, user, role, now, offer, offerAccepted, joinedByLink = false }) {
  if (epoch.get('channelCleanupGeneration') !== undefined) fail(409, 'TEAM_MEMBERSHIP_CLEANUP_PENDING');
  if (team.data().memberCount >= TEAM_MEMBER_LIMIT) fail(409, 'MEMBER_LIMIT');
  const memberships = await tx.get(db.collection(`users/${user.uid}/teams`).limit(USER_TEAM_LIMIT));
  if (memberships.size >= USER_TEAM_LIMIT) fail(409, 'TEAM_LIMIT');
  const generation = (epoch.data()?.generation ?? 0) + 1;
  if (!Number.isSafeInteger(generation)) fail(409, 'GENERATION_LIMIT');
  const resolveOffer = await prepareOfferResolution(tx, offer, now.getTime(), offerAccepted ? 'accepted' : 'unavailable');
  await seedPresence(tx, db, team.ref, user.uid, now.getTime());
  tx.set(epoch.ref, { generation });
  tx.create(team.ref.collection('members').doc(user.uid), { ...profile(user), role, generation, duties: [], joinedAt: now, lastActiveAt: now });
  tx.create(db.doc(`users/${user.uid}/teams/${team.id}`), { role, generation, joinedAt: now });
  tx.update(team.ref, { memberCount: team.data().memberCount + 1, updatedAt: now });
  membershipSignal(tx, team.ref, joinedByLink);
  resolveOffer();
  return generation;
}

/** All membership changes read the team document, so join/delete/remove serialize. */
export class TeamsStore {
  constructor(db, clock = Date.now) { this.db = db; this.clock = clock; }
  team(id) { return this.db.doc(`teams/${id}`); }
  index(user, team) { return this.db.doc(`users/${user}/teams/${team}`); }
  async list(user) {
    return this.db.runTransaction(async tx => {
      const index = await tx.get(this.db.collection(`users/${user}/teams`).limit(USER_TEAM_LIMIT));
      if (index.empty) return { teams: [] };
      const snapshots = await tx.getAll(...index.docs.flatMap(doc => {
        const team = this.team(doc.id);
        return [team, team.collection('members').doc(user)];
      }), { fieldMask: ['state', 'kind', 'name', 'memberCount', 'role', 'generation', 'duties'] });
      const teams = [];
      for (let i = 0; i < snapshots.length; i += 2) {
        const team = snapshots[i].data();
        if (active(team) && !pair(team) && snapshots[i + 1].exists) teams.push(summary(snapshots[i].id, team, snapshots[i + 1].data()));
      }
      return { teams };
    }, { readOnly: true });
  }
  // Only trusted writes reach the team projection. The private gate serializes
  // devices across instances. The index is updated atomically on join/leave.
  async heartbeat(user, body) {
    z.object({}).strict().parse(body);
    const gate = this.db.collection('teamPresence').doc(user);
    const renewedAt = await this.db.runTransaction(async tx => {
      const previous = (await tx.get(gate)).data();
      // A queued attempt or transaction retry may cross the expiry boundary.
      const now = this.clock();
      const continuing = previous?.online === true && previous.dueAt > now;
      if (continuing && now - previous.renewedAt < 20000) return previous.renewedAt;
      const index = continuing && freshTeams(previous, now) ? null : await presenceTeams(tx, this.db, user);
      const teamIds = index ? index.docs.map(doc => doc.id) : previous.teamIds;
      const verify = index || !Number.isSafeInteger(previous.indexAt) || now < previous.indexAt || now - previous.indexAt >= indexLifetime;
      if (verify) {
        const refs = teamIds.map(id => publicPresence(this.team(id), user));
        const projections = continuing && refs.length ? await tx.getAll(...refs, { fieldMask: ['online'] }) : [];
        for (const id of obsoleteTeams(tx, this.db, user, previous?.teamIds, teamIds)) tx.delete(publicPresence(this.team(id), user));
        refs.forEach((ref, i) => {
          if (projections[i]?.get('online') !== true) tx.set(ref, { online: true });
        });
      }
      tx.set(gate, { shard: presenceShard(user), online: true, renewedAt: now, dueAt: now + presenceLeaseMs,
        teamIds, indexVersion: 1, indexAt: verify ? now : previous.indexAt,
        ...(!index && previous.membershipAt != null ? { membershipAt: previous.membershipAt } : {}) });
      return now;
    });
    // A second device can align to the committed lease instead of extending
    // it immediately. Leave at least half the lease for retries and jitter.
    const now = this.clock();
    return { now, renewAfterMs: Math.max(1000, renewedAt + 40000 - now) };
  }
  async detail(user, tid) {
    id.parse(tid);
    return this.db.runTransaction(async tx => {
      const ref = this.team(tid);
      const [team, self] = await tx.getAll(ref, ref.collection('members').doc(user));
      const teamData = team.data();
      if (!active(teamData) || !self.exists) fail(403, 'MEMBERSHIP_REQUIRED');
      const membership = self.data();
      const own = membership.role === 'owner';
      const fields = ['displayName', 'role', 'generation', ...(own ? ['duties', 'dutyRevision'] : [])];
      const [members, invitations, settings, signal] = await Promise.all([
        tx.get(ref.collection('members').limit(TEAM_MEMBER_LIMIT).select(...fields)),
        hasTeamDuty(membership, 'manageInvites') ? teamInvitePage(tx, ref, membership) : { invites: [] },
        pair(teamData) ? null : tx.get(teamProfileRef(ref)),
        pair(teamData) ? null : tx.get(ref.collection('signals').doc('membership')),
      ]);
      return { team: summary(tid, teamData, membership), members: members.docs.map(doc => {
        const { displayName, role, generation, duties, dutyRevision } = doc.data();
        return { uid: doc.id, displayName, role, generation, ...(own ? { duties: duties ?? [], dutyRevision: dutyRevision ?? 0 } : {}) };
      }),
      rosterRevision: signalRevision(signal?.get('updatedAt')),
      inviteRevision: signalRevision(signal?.get('inviteRevision')),
      ...invitations,
      ...(settings ? { profile: teamProfile(settings.data()) } : {}) };
    }, { readOnly: true });
  }
  async updateProfile(user, raw) {
    const input = profileCommand.parse(raw);
    const { changes } = input;
    if (changes.avatar && !validTeamAvatar(changes.avatar)) fail(400, 'TEAM_AVATAR_INVALID');
    return this.db.runTransaction(async tx => {
      const ref = this.team(input.teamId), settings = teamProfileRef(ref);
      const [team, self, profileDoc] = await tx.getAll(ref, ref.collection('members').doc(user), settings);
      const previous = team.data();
      if (!active(previous) || !self.exists) fail(403, 'MEMBERSHIP_REQUIRED');
      if (pair(previous)) fail(400, 'PAIR_TEAM');
      if (self.data().generation !== input.generation) fail(409, 'STALE_MEMBERSHIP');
      if (!hasTeamDuty(self.data(), 'editProfile')) fail(403, 'ROLE_REQUIRED');

      const current = teamProfile(profileDoc.data());
      const name = changes.name ?? previous.name;
      const description = changes.description ?? current.description;
      const avatar = changes.avatar === undefined ? current.avatar : changes.avatar;
      // A transport retry of an already saved change is safe even if the version has advanced.
      if (name === previous.name && description === current.description && avatar === current.avatar) return { ok: true };
      if (input.version !== current.version || current.version >= Number.MAX_SAFE_INTEGER) fail(409, 'TEAM_PROFILE_CHANGED');
      const members = await tx.get(ref.collection('members').limit(TEAM_MEMBER_LIMIT));
      const version = current.version + 1;
      tx.set(settings, { version, description, avatar });
      tx.update(ref, { name, createdName: previous.createdName ?? previous.name, updatedAt: new Date(this.clock()) });
      // Every client already watches its team index. Refresh its names and selected detail without duplicating the thumbnail.
      for (const member of members.docs) tx.set(this.index(member.id, ref.id), { profileVersion: version }, { merge: true });
      return { ok: true };
    });
  }
  async execute(user, raw) {
    uid.parse(user.uid);
    const input = command.parse(raw), now = new Date(this.clock());
    if (input.action === 'create') {
      if (input.teamId.startsWith(PAIR_PREFIX)) fail(400, 'PAIR_TEAM');
      if (input.teamId.startsWith(SERVICE_PREFIX)) fail(400, 'RESERVED_TEAM_ID');
      return this.db.runTransaction(async tx => {
        const ref = this.team(input.teamId), previous = await tx.get(ref);
        if (previous.exists) {
          const original = previous.data();
          if (!active(original) || original.createdBy !== user.uid || (original.createdName ?? original.name) !== input.name) fail(409, 'TEAM_ID_CONFLICT');
          return { teamId: ref.id };
        }
        const memberships = await tx.get(this.db.collection(`users/${user.uid}/teams`).limit(USER_TEAM_LIMIT));
        if (memberships.size >= USER_TEAM_LIMIT) fail(409, 'TEAM_LIMIT');
        await seedPresence(tx, this.db, ref, user.uid, this.clock());
        tx.create(ref, { name: input.name, kind: 'ordinary', createdBy: user.uid, state: 'active', memberCount: 1, createdAt: now, updatedAt: now });
        tx.create(ref.collection('membershipEpochs').doc(user.uid), { generation: 1 });
        tx.create(ref.collection('members').doc(user.uid), { ...profile(user), role: 'owner', joinedAt: now, lastActiveAt: now, generation: 1 });
        tx.create(this.index(user.uid, ref.id), { role: 'owner', generation: 1, joinedAt: now });
        return { teamId: ref.id };
      });
    }
    if (input.action === 'join') {
      return runNotificationTransaction(this.db, async tx => {
        const invitationId = hash(input.code), lookup = await tx.get(this.db.doc(`teamInvites/${invitationId}`));
        if (!lookup.exists) fail(404, 'INVITE_UNAVAILABLE');
        const tid = lookup.data().teamId, ref = this.team(tid), memberRef = ref.collection('members').doc(user.uid);
        if (input.expectedTeamId !== undefined && input.expectedTeamId !== tid) fail(404, 'INVITE_UNAVAILABLE');
        const invitationRef = ref.collection('invites').doc(invitationId), epochRef = ref.collection('membershipEpochs').doc(user.uid);
        const receiptRef = this.db.doc(`users/${user.uid}/teamJoinRequests/${input.requestId}`);
        const [team, member, invitation, epoch, receipt] = await tx.getAll(ref, memberRef, invitationRef, epochRef, receiptRef);
        const v = invitation.data();
        if (!active(team.data())) fail(404, 'INVITE_UNAVAILABLE');
        if (pair(team.data())) fail(400, 'PAIR_TEAM');
        if (receipt.exists) {
          const old = receipt.data();
          if (old.teamId !== tid || old.inviteId !== invitationId) fail(409, 'REQUEST_ID_CONFLICT');
          if (!member.exists || member.data().generation !== old.generation) fail(409, 'STALE_MEMBERSHIP');
          return { teamId: tid, generation: old.generation, alreadyMember: true };
        }
        // A response lost after a successful join is safe to retry even if it consumed the final use.
        if (member.exists) {
          tx.create(receiptRef, { teamId: tid, inviteId: invitationId, generation: member.data().generation });
          return { teamId: tid, generation: member.data().generation, alreadyMember: true };
        }
        if (!availableInvite(v, this.clock())) fail(409, 'INVITE_UNAVAILABLE');
        const offer = await tx.get(this.db.doc(`users/${user.uid}/teamOffers/${tid}`));
        const offerAccepted = millis(offer.data()?.expiresAt) > this.clock() &&
          await offerHasAuthority(batchDocumentReads(tx, [team, member]), this.db, user.uid, tid, offer.data()) && millis(offer.data()?.expiresAt) > this.clock();
        const next = await admitMember(tx, this.db, { team, epoch, user, role: v.role, now, offer, offerAccepted, joinedByLink: true });
        tx.create(receiptRef, { teamId: tid, inviteId: invitationId, generation: next });
        tx.update(invitationRef, { uses: v.uses + 1 });
        return { teamId: tid, generation: next, alreadyMember: false };
      });
    }
    // Generate the secret once outside the retriable transaction. Never expose it through rules.
    const code = input.action === 'invite' ? newInviteCode() : null;
    return this.db.runTransaction(async tx => {
      const ref = this.team(input.teamId), selfRef = ref.collection('members').doc(user.uid);
      const [team, self] = await tx.getAll(ref, selfRef);
      if (!active(team.data()) || !self.exists) fail(403, 'MEMBERSHIP_REQUIRED');
      if (pair(team.data())) fail(400, 'PAIR_TEAM');
      const role = self.data().role;
      if (input.action === 'listInvites') {
        if (!hasTeamDuty(self.data(), 'manageInvites')) fail(403, 'ROLE_REQUIRED');
        const page = await teamInvitePage(tx, ref, self.data(), input.afterInviteId);
        if (!page) fail(404, 'INVITE_UNAVAILABLE');
        return page;
      }
      if (input.action === 'invite') {
        if (!hasTeamDuty(self.data(), 'manageInvites') || (input.role === 'admin' && role !== 'owner')) fail(403, 'ROLE_REQUIRED');
        const operation = ref.collection('inviteRequests').doc(hash(`${user.uid}:${input.requestId}`));
        const old = await tx.get(operation);
        const fingerprint = hash(JSON.stringify({ name: input.name, role: input.role, maxUses: input.maxUses, ttlSeconds: input.ttlSeconds }));
        if (old.exists) {
          if (old.data().fingerprint !== fingerprint) fail(409, 'REQUEST_ID_CONFLICT');
          return { code: old.data().code, teamId: ref.id };
        }
        const invitationId = hash(code);
        tx.create(ref.collection('invites').doc(invitationId), { name: input.name, code, role: input.role, createdBy: user.uid, createdAt: now,
          expiresAt: new Date(now.getTime() + input.ttlSeconds * 1000), maxUses: input.maxUses, uses: 0, revoked: false });
        tx.create(this.db.doc(`teamInvites/${invitationId}`), { teamId: ref.id });
        tx.create(operation, { fingerprint, code, expiresAt: new Date(now.getTime() + input.ttlSeconds * 1000) });
        membershipSignal(tx, ref, true);
        return { code, teamId: ref.id };
      }
      if (input.action === 'revokeInvite') {
        const invitation = ref.collection('invites').doc(input.inviteId), previous = await tx.get(invitation);
        if (!hasTeamDuty(self.data(), 'manageInvites') || (previous.data()?.role === 'admin' && role !== 'owner')) fail(403, 'ROLE_REQUIRED');
        if (!previous.exists) fail(404, 'INVITE_UNAVAILABLE');
        if (!previous.data().revoked) {
          tx.update(invitation, { revoked: true });
          membershipSignal(tx, ref, true);
        }
        return { ok: true };
      }
      if (input.action === 'delete') {
        if (role !== 'owner') fail(403, 'OWNER_REQUIRED');
        const members = await tx.get(ref.collection('members').limit(TEAM_MEMBER_LIMIT));
        const leases = await tx.getAll(...members.docs.map(member => this.db.collection('teamPresence').doc(member.id)));
        for (const lease of leases) if (Array.isArray(lease.get('teamIds')))
          tx.update(lease.ref, { teamIds: FieldValue.arrayRemove(ref.id) });
        endTeam(tx, ref, members.docs.map(member => member.ref), now);
        tx.delete(teamProfileRef(ref));
        for (const member of members.docs) {
          tx.delete(this.index(member.id, ref.id));
          tx.delete(ref.collection('memberPresence').doc(member.id));
        }
        return { ok: true };
      }
      const targetUid = input.action === 'leave' ? user.uid : input.uid;
      const targetRef = ref.collection('members').doc(targetUid), target = targetUid === user.uid ? self : await tx.get(targetRef);
      if (input.action === 'handOver') {
        // The owner gives the team to a current member and stays as an admin. Owning the team is a role of its own: every Bot stays
        // with its maintainer, every Chat with its readers, and nobody's model account or shared files change hands.
        if (targetUid === user.uid) fail(403, 'ROLE_REQUIRED');
        if (!target.exists || target.data().generation !== input.generation) fail(409, 'STALE_MEMBERSHIP');
        const receipt = ref.collection('ownershipChanges').doc(input.requestId);
        const saved = (await tx.get(receipt)).data();
        const change = { from: user.uid, fromGeneration: self.get('generation'), to: targetUid,
          generation: input.generation, expectedDutyRevision: input.expectedDutyRevision };
        if (saved) {
          if (Object.entries(change).some(([key, value]) => saved[key] !== value)) fail(409, 'OPERATION_CONFLICT');
          return { ok: true };
        }
        if (role !== 'owner') fail(403, 'OWNER_REQUIRED');
        if ((self.get('dutyRevision') ?? 0) !== input.expectedDutyRevision ||
            (target.get('dutyRevision') ?? 0) >= Number.MAX_SAFE_INTEGER) fail(409, 'DUTIES_CHANGED');
        tx.create(receipt, change);
        const owner = { role: 'owner', duties: [], dutyRevision: (target.get('dutyRevision') ?? 0) + 1 };
        const admin = { role: 'admin', duties: [], dutyRevision: (self.get('dutyRevision') ?? 0) + 1 };
        tx.update(targetRef, owner); tx.update(this.index(targetUid, ref.id), owner);
        tx.update(selfRef, admin); tx.update(this.index(user.uid, ref.id), admin);
        tx.update(ref, { updatedAt: now });
        membershipSignal(tx, ref);
        return { ok: true };
      }
      if (input.action !== 'leave' && (!hasTeamDuty(self.data(), 'manageMembers') || targetUid === user.uid
        || (role !== 'owner' && target.data()?.role !== 'member'))) fail(403, 'ROLE_REQUIRED');
      if (!target.exists) fail(409, 'STALE_MEMBERSHIP');
      if (target.data().generation !== input.generation) fail(409, 'STALE_MEMBERSHIP');
      if (target.data().role === 'owner') fail(409, 'OWNER_CANNOT_LEAVE');
      if (input.action === 'removalBlockers' || input.action === 'remove' || input.action === 'leave') {
        const blockingBots = await publishedBotsBy(tx, ref, targetUid, input.generation);
        if (input.action === 'removalBlockers') return { blockingBots };
        if (blockingBots.length) fail(409, 'TEAM_MEMBER_HAS_BOTS');
      }
      if (input.action === 'pauseRemovalBot') {
        if (self.data().generation !== input.actorGeneration) fail(409, 'STALE_MEMBERSHIP');
        const botRef = ref.collection('sharedBots').doc(input.botId), bot = (await tx.get(botRef)).data();
        const identity = bot?.identity;
        if (identity?.maintainer.uid !== targetUid || identity.maintainer.generation !== input.generation) fail(409, 'BOT_REVISION_CONFLICT');
        if (identity.state === 'paused' && identity.revision === input.revision + 1) return { ok: true };
        if (identity.state !== 'published' || identity.revision !== input.revision) fail(409, 'BOT_REVISION_CONFLICT');
        await new SharedBotsStore(this.db, this.clock).pausePublication(tx, ref, botRef, bot, now.getTime());
        return { ok: true };
      }
      if (input.action === 'role') {
        if (role !== 'owner') fail(403, 'OWNER_REQUIRED');
        const dutyRevision = target.get('dutyRevision') ?? 0;
        if (input.expectedDutyRevision !== dutyRevision || dutyRevision >= Number.MAX_SAFE_INTEGER) fail(409, 'DUTIES_CHANGED');
        const assignment = { role: input.role, duties: input.duties, dutyRevision: dutyRevision + 1 };
        tx.update(targetRef, assignment);
        // Also wake the affected client's membership subscription for duties-only changes.
        tx.update(this.index(targetUid, ref.id), assignment);
      } else {
        const [channels, applications] = await Promise.all([
          tx.get(channelsFor(ref, targetUid).select().limit(1)),
          tx.get(applicationsFor(ref, targetUid, input.generation).select().limit(1)),
        ]);
        const lease = await tx.get(this.db.collection('teamPresence').doc(targetUid));
        if (Array.isArray(lease.get('teamIds'))) tx.update(lease.ref, { teamIds: FieldValue.arrayRemove(ref.id) });
        if (!channels.empty || !applications.empty) {
          // Membership is revoked immediately. A new generation may not inherit these legacy UID ACLs.
          tx.set(ref.collection('membershipEpochs').doc(targetUid),
            { generation: input.generation, channelCleanupGeneration: input.generation }, { merge: true });
          tx.set(ref.collection('membershipCleanups').doc(targetUid), { generation: input.generation, page: 0 });
        }
        tx.delete(ref.collection('memberPresence').doc(targetUid));
        tx.delete(targetRef);
        tx.delete(this.index(targetUid, ref.id));
        tx.update(ref, { memberCount: team.data().memberCount - 1, updatedAt: now });
      }
      membershipSignal(tx, ref);
      return { ok: true };
    }, input.action === 'listInvites' ? { readOnly: true } : undefined);
  }
}

/** HTTP authorization is deliberately independent from owner-only Remote Control. */
const datasetPath = '/v1/teams/datasets';
const capturePath = '/v1/teams/dataset-captures';
const pagesPath = '/v1/teams/dataset-pages';
const visualizationsPath = '/v1/teams/visualizations';
const partType = 'application/octet-stream';
const partHeader = 'X-Lingxi-Visualization-Part';
// Waiting `changes` checks hold their request open, so they have their own route and function
// (teamsWatchApi) and cannot use up teamsApi's instances.
export { visualizationWatchPath };
const waitingChanges = body => body?.action === 'data' && body.request?.action === 'changes' && body.request.wait === true;

export function datasetBodyLimit(path) {
  if (path === capturePath || path === pagesPath || path === visualizationsPath) return 3 * 1024 * 1024;
  if (path === visualizationWatchPath) return 65536;
  if (path === datasetPath || path === '/v2/dataset-runs' || path.startsWith(datasetBrowserPath + '/')) return 131072;
  return undefined;
}

export function teamProfileBodyLimit(path) {
  return TEAM_PROFILE_PATH.test(path) ? 80 * 1024 : undefined;
}

async function boundedBody(request, limit, binary = false) {
  if (Number(request.headers.get('Content-Length')) > limit) fail(413, 'REQUEST_TOO_LARGE');
  const reader = request.body?.getReader();
  let raw = '';
  if (!reader) return binary ? Buffer.alloc(0) : raw;
  const chunks = [];
  const decoder = new TextDecoder();
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        if (binary) return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size);
        return raw + decoder.decode();
      }
      size += value.byteLength;
      if (size > limit) {
        void reader.cancel().catch(() => undefined);
        fail(413, 'REQUEST_TOO_LARGE');
      }
      if (binary) chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      else raw += decoder.decode(value, { stream: true });
    }
  } finally { reader.releaseLock(); }
}

async function visualizationBody(request, path) {
  const binary = path === visualizationsPath && request.headers.get('Content-Type') === partType;
  const raw = binary ? request.headers.get(partHeader) : await boundedBody(request, datasetBodyLimit(path));
  if (binary && (!raw || raw.length > 1024)) fail(400, 'INVALID_INPUT');
  let body;
  try { body = JSON.parse(raw); } catch { fail(400, 'INVALID_JSON'); }
  if (binary) {
    if (body?.action !== 'putPart' || Object.hasOwn(body, 'data')) fail(400, 'INVALID_INPUT');
    body.data = await boundedBody(request, packagePartBytes, true);
  }
  return body;
}

export function heartbeatLimiter(capacity = 10000, clock = Date.now) {
  const windows = new Map();
  return (uid, onLimit) => {
    const now = clock();
    const current = windows.get(uid);
    if (current && now < current.end) {
      if (++current.count <= 8) return true;
      onLimit?.(current.end - now);
      return false;
    }
    // Insertion order follows expiry. Refreshing an existing key never evicts
    // a different account, and expired windows leave before active windows.
    if (current) windows.delete(uid);
    else if (windows.size >= capacity) windows.delete(windows.keys().next().value);
    windows.set(uid, { end: now + 30000, count: 1 });
    return true;
  };
}

const temporaryIdentityErrors = new Set([
  'auth/internal-error', 'auth/network-request-failed', 'auth/too-many-requests',
  'app/network-error', 'app/network-timeout', 'ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN',
]);

export function createTeamsHandler({ presenceOnly = false, store, friends, inbox, botData, conversationData, datasets, datasetCommand, datasetRuns, datasetPages, datasetRender, visualizations, verifyToken, createCustomToken, origins = [] }) {
  // The legacy text caps exclude a leading UTF-8 BOM, which the decoder skips.
  const utf8BomBytes = 3;
  // Bound repeated requests before touching Firestore, including malformed requests.
  const allowHeartbeat = heartbeatLimiter();
  const renewals = new Map();
  const recent = new Map();
  return async request => {
    const headers = new Headers({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', Vary: 'Origin' });
    const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers });
    try {
      const url = new URL(request.url), path = url.pathname;
      if ((path === '/v1/teams/presence') !== presenceOnly) fail(404, 'NOT_FOUND');
      const origin = request.headers.get('Origin');
      if (origin && !origins.includes(origin)) fail(403, 'ORIGIN_NOT_ALLOWED');
      if (origin) headers.set('Access-Control-Allow-Origin', origin);
      if (request.method === 'OPTIONS') {
        headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        headers.set('Access-Control-Allow-Headers', new URL(request.url).pathname === visualizationsPath
          ? 'Authorization, Content-Type, ' + partHeader : 'Authorization, Content-Type');
        return new Response(null, { status: 204, headers });
      }
      if (datasetRuns && path === '/v2/dataset-runs' && request.method === 'POST') {
        const raw = await boundedBody(request, 131072 + utf8BomBytes);
        if (Buffer.byteLength(raw) > 131072) fail(413, 'REQUEST_TOO_LARGE');
        let body;
        try { body = JSON.parse(raw); } catch { fail(400, 'INVALID_JSON'); }
        return reply(await datasetRuns(store.db, request.headers.get('Authorization') ?? '', body));
      }
      const bearer = /^Bearer (\S+)$/u.exec(request.headers.get('Authorization') ?? '');
      if (!bearer) fail(401, 'SIGN_IN_REQUIRED');
      async function identity() {
        let user;
        try { user = await verifyToken(bearer[1]); }
        catch (error) {
          if ((error instanceof LingxiDataError && error.status === 503) ||
            temporaryIdentityErrors.has(error?.code) || temporaryIdentityErrors.has(error?.cause?.code))
            fail(503, 'SERVICE_UNAVAILABLE');
          fail(401, 'INVALID_SESSION');
        }
        if (!uid.safeParse(user?.uid).success) fail(401, 'INVALID_SESSION');
        return user;
      }
      if ((path === visualizationsPath || path === visualizationWatchPath) && request.method === 'POST') {
        if (!visualizations) fail(404, 'VISUALIZATION_UNAVAILABLE');
        const user = await identity();
        const body = await visualizationBody(request, path);
        // Each route serves only its own kind of request.
        if (waitingChanges(body) !== (path === visualizationWatchPath)) fail(400, 'INVALID_INPUT');
        const binaryRead = body?.action === 'readPart'
          && request.headers.get('Accept')?.split(',').some(type => type.trim() === partType);
        const result = await visualizations.execute(user, bearer[1], body, request.signal, { binaryRead });
        if (binaryRead && Buffer.isBuffer(result)) {
          headers.set('Content-Type', partType);
          return new Response(result, { headers });
        }
        if (body?.action === 'publish' && result?.status === 'uploading') {
          // Old clients keep the exact same JSON plan. New ones opt in only after this response.
          headers.set('Accept-Post', 'application/json, ' + partType);
          headers.set('Access-Control-Expose-Headers', 'Accept-Post');
        }
        return reply(result);
      }
      // Core authenticates forwarded commands. Product-side operations still
      // require the full verified identity before touching product resources.
      if (datasets && !inbox && (path === datasetPath || path === capturePath) && request.method === 'POST') {
        const raw = await boundedBody(request, datasetBodyLimit(path));
        let body;
        try { body = JSON.parse(raw); } catch { fail(400, 'INVALID_JSON'); }
        if (path === capturePath && body?.command?.action !== 'publishCapture') fail(400, 'INVALID_DATA_REQUEST');
        if (body?.action === 'page' && datasetPages) return reply(await datasetPages(await identity(), bearer[1], body.request));
        if (body?.action === 'render' && datasetRender) {
          return reply(await datasetRender(await identity(), bearer[1], body.request));
        }
        if ((body?.action === 'botDataOffers' || body?.action === 'botDataOperation') && botData) {
          return reply(await botData[body.action === 'botDataOffers' ? 'offers' : 'operate']((await identity()).uid, bearer[1], body));
        }
        if (body?.action === 'conversationData' || body?.action === 'botDataset') {
          if (!conversationData) fail(503, 'DATA_UNAVAILABLE');
          const run = body.action === 'botDataset' ? conversationData.worker : conversationData.client;
          return reply(await run(await identity(), bearer[1], body));
        }
        // These commands are internal to their authenticated product-side handlers.
        if (body?.command?.action === 'botRead' || body?.command?.action === 'visualization') fail(403, 'DATA_ACCESS_REQUIRED');
        if (datasetCommand && body?.action !== 'share') return reply(await datasetCommand(bearer[1], body));
        return reply(await datasets(store.db, await identity(), bearer[1], body));
      }
      if (presenceOnly) {
        if (request.method !== 'POST') fail(404, 'NOT_FOUND');
        const raw = await boundedBody(request, 256);
        let body;
        try { body = JSON.parse(raw); } catch { fail(400, 'INVALID_JSON'); }
        z.object({}).strict().parse(body);
        const user = await identity();
        allowHeartbeat(user.uid, retryAfterMs => {
          headers.set('Retry-After', String(Math.ceil(retryAfterMs / 1000)));
          throw Object.assign(new TeamsError(429, 'RATE_LIMITED'), { retryAfterMs });
        });
        // After authentication and rate limiting, reuse only a committed
        // scheduling hint. Never move the actual renewal deadline forward.
        const cached = recent.get(user.uid);
        if (cached) {
          const age = Math.max(performance.now() - cached.at, (store.clock?.() ?? Date.now()) - cached.result.now);
          if (age >= 0 && age < 5000 && age + 1000 < cached.result.renewAfterMs)
            return reply({ ...cached.result, renewAfterMs: Math.floor(cached.result.renewAfterMs - age) });
          recent.delete(user.uid);
        }
        let job = renewals.get(user.uid);
        if (!job) {
          const at = performance.now();
          job = Promise.resolve().then(() => store.heartbeat(user.uid, body))
            .then(result => {
              if (Number.isFinite(result.renewAfterMs)) {
                if (recent.size >= 10000) recent.delete(recent.keys().next().value);
                recent.set(user.uid, { at, result });
              }
              return result;
            })
            .finally(() => renewals.delete(user.uid));
          renewals.set(user.uid, job);
        }
        return reply(await job);
      }
      const user = await identity();
      if (inbox) {
        if (!['/','/v1/inbox','/inboxApi'].includes(path) || request.method !== 'POST') fail(404, 'NOT_FOUND');
        const raw = await boundedBody(request, 32768 + utf8BomBytes);
        if (Buffer.byteLength(raw) > 32768) fail(413,'REQUEST_TOO_LARGE');
        let body;
        try { body = JSON.parse(raw); } catch { fail(400,'INVALID_JSON'); }
        try { return reply(await inbox.execute(user.uid,body)); }
        catch (error) {
          if (Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 && typeof error.code === 'string') return reply({error:{code:error.code}},error.status);
          throw error;
        }
      }
      if (path === '/v1/teams' && request.method === 'GET') return reply(await store.list(user.uid));
      if (friends && path === '/v1/friends/profile' && request.method === 'GET') return reply(await friends.profile(user));
      const detail = /^\/v1\/teams\/([A-Za-z0-9_-]{8,64})$/u.exec(path);
      if (detail && detail[1] !== 'session' && request.method === 'GET') return reply(await store.detail(user.uid, detail[1]));
      const profile = TEAM_PROFILE_PATH.exec(path);
      if (profile && request.method === 'POST') {
        const raw = await boundedBody(request, teamProfileBodyLimit(path));
        let body;
        try { body = JSON.parse(raw); } catch { fail(400, 'INVALID_JSON'); }
        if (body?.teamId !== profile[1]) fail(400, 'INVALID_INPUT');
        return reply(await store.updateProfile(user.uid, body));
      }
      if (request.method !== 'POST' || !['/v1/teams', '/v1/teams/session', '/v1/teams/voice', '/v1/teams/messages', '/v1/services', ...(datasetPages ? ['/v1/teams/dataset-pages'] : []), ...(friends ? ['/v1/friends'] : [])].includes(path)) fail(404, 'NOT_FOUND');
      const messagesPath = path === '/v1/teams/messages';
      const limit = { '/v1/teams/voice': 96 * 1024, '/v1/teams/dataset-pages': 3 * 1024 * 1024, '/v1/teams/messages': 1048576 }[path] ?? 16384;
      const raw = messagesPath ? await boundedBody(request, attachmentWriteRequestBytes)
        : await boundedBody(request, path === pagesPath ? limit : limit + utf8BomBytes);
      const size = Buffer.byteLength(raw);
      if (!messagesPath && size > limit) fail(413, 'REQUEST_TOO_LARGE');
      let body;
      try { body = JSON.parse(raw); } catch { fail(size > limit ? 413 : 400, size > limit ? 'REQUEST_TOO_LARGE' : 'INVALID_JSON'); }
      if (messagesPath && size > limit && (!['putUploadParts', 'finishReplyVoice'].includes(body?.action) || body.serviceId !== undefined)) fail(413, 'REQUEST_TOO_LARGE');
      if (path === '/v1/teams/voice' && body?.action === 'capabilities') {
        z.object({action:z.literal('capabilities')}).strict().parse(body);
        return reply({rooms:!!process.env.LINGXI_TEAM_VOICE_URL});
      }
      if(path==='/v1/teams/voice' && body?.action==='hostRoom'){
        if(!process.env.LINGXI_TEAM_VOICE_HOST_URL || !process.env.LINGXI_TEAM_VOICE_URL)return reply({disabled:true});
        try{return reply(await issueHostTicket(store.db,user.uid,body,process.env.LINGXI_TEAM_VOICE_HOST_URL,store.clock));}
        catch{fail(403,'HOST_NOT_ADMITTED');}
      }
      if (path === '/v1/teams/voice' && body?.action === 'joinRoom') {
        if (!process.env.LINGXI_TEAM_VOICE_URL) fail(503,'CALL_UNAVAILABLE');
        try {return reply(await issueRoomTicket(store.db,user.uid,body,process.env.LINGXI_TEAM_VOICE_URL,store.clock));}
        catch {fail(403,'CALL_NOT_ADMITTED');}
      }
      if (path === '/v1/teams/voice') return reply(await voiceSeat(store.db, user.uid, body, store.clock));
      if (path === '/v1/teams/session') {
        z.object({}).strict().parse(body);
        return reply({ uid: user.uid, customToken: await createCustomToken(user.uid) });
      }
      if (path === '/v1/teams/dataset-pages') return reply(await datasetPages(user, bearer[1], body));
      if (path === '/v1/teams/messages') {
        const validationView = body?.action === 'validateTask' ? url.searchParams.get('view') : undefined;
        return reply(await new TeamMessagesStore(store.db, store.clock, { validationView }).execute(user, body));
      }
      // Hosted Bot services: the commands about a service itself. Its sessions use /v1/teams/messages with `serviceId`.
      if (path === '/v1/services') return reply(await new HostedBotServices(store.db, store.clock).execute(user, body));
      if (path === '/v1/friends') return reply(await friends.execute(user, body));
      return reply(await store.execute(user, body));
    } catch (error) {
      if (request.signal?.aborted && error === request.signal.reason
          && [visualizationsPath, visualizationWatchPath].includes(new URL(request.url).pathname)) {
        return reply({ error: { code: 'DATA_CANCELLED' } }, 499);
      }
      if (error instanceof z.ZodError) return reply({ error: { code: 'INVALID_INPUT' } }, 400);
      if (error instanceof ChannelError || error instanceof TeamMessageError) return reply({ error: { code: error.code } }, error.status);
      if (error instanceof SharedBotError) return reply({ error: { code: error.code } }, error.status);
      if (error instanceof HostedBotServiceError) return reply({ error: { code: error.code } }, error.status);
      if (error instanceof LingxiDataError) return reply({ error: { code: error.code } }, error.status);
      if (error instanceof TeamsError) return reply({ error: {
        code: error.code, ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
      } }, error.status);
      if (error instanceof TeamConversationError) return reply({ error: { code: error.code } }, error.status);
      // The reply says nothing of the cause. The log names its class and gRPC status (a Firestore PERMISSION_DENIED is 7) and the path, never its message:
      // that can carry document paths and request data.
      console.error(JSON.stringify({ severity: 'ERROR', message: 'teams.unhandled', path: new URL(request.url).pathname,
        error: error?.constructor?.name ?? typeof error, ...(Number.isInteger(error?.code) ? { status: error.code } : {}) }));
      return reply({ error: { code: 'SERVICE_UNAVAILABLE' } }, 503);
    }
  };
}

export function teamsHttpRequest(url, method, headers, bytes, signal) {
  if (!bytes || method === 'GET' || method === 'HEAD') return new Request(url, { method, headers, signal });
  // Cloud Functions already holds the request bytes. Expose them without an additional Request body copy.
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    }
  });
  return new Request(url, { method, headers, body, duplex: 'half', signal });
}
