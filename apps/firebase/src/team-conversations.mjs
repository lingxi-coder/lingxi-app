import { createHash } from 'node:crypto';
import { z } from 'zod';
import { archivedChannelKind, channelDuties } from './team-duties.mjs';
import { sharedBotPermits } from './team-execution-contract.mjs';

export { PAIR_CONVERSATION_ID } from './team-paths.mjs';

const segment = z.string().min(1).max(128).regex(/^[^/\u0000-\u001f\u007f]+$/u);
const id = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/u);
// Team paths and UIDs exclude NUL. All clients sort raw UID strings by UTF-16 code units.
export function teamDirectId(teamId, firstUid, secondUid) {
  const pair = [firstUid, secondUid].sort();
  return 'dm_' + createHash('sha256').update([teamId, ...pair].join('\0')).digest('base64url');
}

function requireUnreservedId(conversationId) {
  if (conversationId.startsWith('dm_')) throw new TeamConversationError(400, 'Reserved direct conversation ID');
}

const inputSchema = z.object({
  teamId: segment, conversationId: id, callerUid: segment, callerGeneration: z.number().int().positive(),
  kind: z.enum(['channel', 'group', 'dm']),
  title: z.string().max(120), participants: z.array(z.string().max(300)).min(1).max(500),
}).strict();

/** SharedBot conversations use the same authoritative conversations collection
 * and membership ACL as human Chats. The caller owns the transaction/receipt. */
export async function prepareSharedConversation(transaction, team, identity, input, reader = transaction) {
  const { conversationId, kind, title, participantUids, sharedBotIds } = input;
  requireUnreservedId(conversationId);
  if (!participantUids.includes(identity.uid)
    || (kind === 'bot_dm' && (participantUids.length !== 1 || sharedBotIds.length !== 1))) {
    throw new TeamConversationError(400, 'Invalid conversation participants');
  }
  const ref = team.collection('conversations').doc(conversationId);
  const [existing, ...botDocs] = await reader.getAll(ref, ...sharedBotIds.map(id => team.collection('sharedBots').doc(id)));
  if (botDocs.some(doc => !doc.exists)) throw new TeamConversationError(403, 'Registered Bot required');
  const bots = botDocs.map(doc => doc.data());
  const memberUids = [...new Set([...participantUids, ...bots.map(bot => bot.identity.maintainer.uid)])].sort();
  const members = await reader.getAll(...memberUids.map(uid => team.collection('members').doc(uid)));
  if (members.some(member => !member.exists)) throw new TeamConversationError(403, 'Current participants required', 'PARTICIPANT_REQUIRED');
  const memberById = new Map(members.map(doc => [doc.id, doc.data()]));
  for (const bot of bots) {
    if (memberById.get(bot.identity.maintainer.uid).generation !== bot.identity.maintainer.generation
      || !sharedBotPermits(bot.identity, identity)) throw new TeamConversationError(403, 'Bot use is not permitted');
  }
  const participants = [...participantUids.map(uid => `user:${uid}`), ...sharedBotIds.map(id => `shared_bot:${id}`)].sort();
  const requestDigest = createHash('sha256').update(JSON.stringify({ kind, title, participants, memberUids, createdBy: identity.uid })).digest('hex');
  if (existing.exists) {
    const record = existing.data();
    if (record.kind === archivedChannelKind || record.requestDigest !== requestDigest)
      throw new TeamConversationError(409, 'Conversation identity conflict');
    if (!record.memberUids.includes(identity.uid)) throw new TeamConversationError(403, 'Current reader required', 'CONVERSATION_REQUIRED');
    return { ref, record, write() {} };
  }
  const record = { kind, title, participants, memberUids,
    ...(kind === 'bot_dm' ? { sharedBotId: sharedBotIds[0] } : {}),
    createdBy: identity.uid, ...initialChannelSettings(kind, identity.uid, identity.generation, participantUids), requestDigest, lastSeq: 0, lastMessage: null, lastChangeSeq: 0, lastChange: null };
  return { ref, record, write() { transaction.create(ref, record); } };
}

export class TeamConversationError extends Error {
  constructor(status, message, code = 'CONVERSATION_REJECTED') { super(message); this.status = status; this.code = code; }
}

function principals(values) {
  if (new Set(values).size !== values.length) throw new TeamConversationError(400, 'Duplicate participant');
  return values.map(value => {
    if (value.startsWith('user:') && segment.safeParse(value.slice(5)).success) return { kind: 'user', uid: value.slice(5) };
    throw new TeamConversationError(400, 'Invalid participant');
  });
}

/** The one place a human conversation record is built: trusted creation and pair teams (docs/FRIENDS.md) share it. */
export function conversationRecord({ kind, title, participants: principalIds, callerUid }) {
  const parties = principals(principalIds);
  const humans = parties.filter(party => party.kind === 'user');
  if ((kind === 'dm' && humans.length !== 2) || humans.length < 2) throw new TeamConversationError(400, 'Invalid conversation participants');
  const memberUids = [...new Set(parties.map(party => party.uid))].sort();
  if (!memberUids.includes(callerUid)) throw new TeamConversationError(403, 'Caller is not a participant');
  const participants = [...principalIds].sort();
  const requestDigest = createHash('sha256').update(JSON.stringify({
    kind, title, participants, createdBy: callerUid,
  })).digest('hex');
  return { memberUids, requestDigest, record: { kind, title, participants, memberUids,
    createdBy: callerUid, requestDigest, lastSeq: 0, lastMessage: null, lastChangeSeq: 0, lastChange: null } };
}

/** Trusted backend entry point: callerUid MUST come from a verified ID token, never the request body. */
export async function createTeamConversation(db, input) {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) throw new TeamConversationError(400, 'Invalid conversation');
  const args = parsed.data;
  const { memberUids, requestDigest, record } = conversationRecord({ kind: args.kind, title: args.title,
    participants: args.participants, callerUid: args.callerUid });
  const team = db.doc(`teams/${args.teamId}`);
  const conversationId = args.conversationId;
  if (args.kind !== 'dm') requireUnreservedId(conversationId);
  const conversation = team.collection('conversations').doc(conversationId);
  return db.runTransaction(async transaction => {
    const [teamSnapshot, existing, ...snapshots] = await transaction.getAll(team, conversation,
      ...memberUids.map(uid => team.collection('members').doc(uid)));
    if (teamSnapshot.data()?.state !== 'active' || !snapshots[memberUids.indexOf(args.callerUid)].exists) {
      throw new TeamConversationError(403, 'Current team membership required', 'MEMBERSHIP_REQUIRED');
    }
    // A pair team has exactly one conversation, written by the backend with the friendship.
    if (teamSnapshot.data().kind === 'pair') throw new TeamConversationError(400, 'Pair teams have no client conversations', 'PAIR_TEAM');
    if (snapshots.slice(0, memberUids.length).some(member => !member.exists)) throw new TeamConversationError(403, 'Current participants required', 'PARTICIPANT_REQUIRED');
    if (snapshots[memberUids.indexOf(args.callerUid)].data().generation !== args.callerGeneration) {
      throw new TeamConversationError(409, 'Stale membership', 'STALE_MEMBERSHIP');
    }
    if (args.kind === 'dm') throw new TeamConversationError(403, 'Open the private chat through an accepted friendship', 'FRIEND_REQUIRED');
    if (existing.exists) {
      const previous = existing.data();
      if (previous.kind === archivedChannelKind || previous.requestDigest !== requestDigest)
        throw new TeamConversationError(409, 'Conversation identity conflict');
      if (!previous.memberUids.includes(args.callerUid)) throw new TeamConversationError(403, 'Current reader required', 'CONVERSATION_REQUIRED');
      return { conversationId, record: previous };
    }
    Object.assign(record, initialChannelSettings(args.kind, args.callerUid, args.callerGeneration, memberUids));
    transaction.create(conversation, record);
    return { conversationId, record };
  });
}

function initialChannelSettings(kind, uid, generation, participantUids) {
  return kind === 'channel' ? { visibility: 'invite', admission: 'direct',
    channelMemberGenerations: Object.fromEntries(participantUids.map(member => [`user:${member}`, 1])),
    channelGrants: { [`user:${uid}`]: { generation, duties: channelDuties, delegate: false, revision: 0 } } } : {};
}
