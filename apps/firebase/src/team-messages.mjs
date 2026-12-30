import { id as noticeId, inboxMembershipStart } from './inbox-model.mjs';
import { messageFormatsSchema, validMessageFormats } from './team-message-format.mjs';
import { contentPolicy } from './content-safety.mjs';
import { confirmShareDelivery } from './dataset-message-grant.mjs';
import { confirmVisualizationDelivery } from './team-visualization-contract.mjs';
import { recallVisualization } from './team-visualization-storage.mjs';
import { createHash } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { z } from 'zod';
import { mirrorHttpRead } from './inbox-store.mjs';
import { shard } from './inbox-model.mjs';
import { channelCommand, channelFields, channelMessageFields, countPostReply, executeChannelCommand, interactWithPost } from './channel-settings.mjs';
import { PAIR_CONVERSATION_ID, createTeamConversation } from './team-conversations.mjs';
import { recallDatasetPage } from './dataset-page-storage.mjs';
import { recallProtectedAnswer, SharedBotsStore } from './shared-bots.mjs';
import { completeLastMessage, contentPreview, messagePreview } from './team-message-preview.mjs';
import { recallAttachments } from './team-attachments.mjs';
import { mentionEntitiesSchema, mentionFields, mentionMemberRefs, preserveMentionEntities, validMentionEntities } from './team-mentions.mjs';
import { HostedBotServices, serviceMessageActions, serviceScope } from './hosted-bot-service.mjs';
import { batchDocumentReads } from './firestore-document-reads.mjs';
import { recalled } from './reply-rounds.mjs';
import { requireChannelGeneration } from './team-duties.mjs';

const id = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/u);
const uid = z.string().min(1).max(128).regex(/^[^/\u0000-\u001f\u007f]+$/u);
const cursor = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const scope = { teamId: id, generation: cursor.refine(value => value > 0) };
const thread = { ...scope, conversationId: id };
const text = z.string().min(1).refine(value => Buffer.byteLength(value, 'utf8') <= 8192);
export const messageCommand = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list'), ...scope, after: id.optional() }).strict(),
  z.object({ action: z.literal('readStates'), ...scope, conversationIds: z.array(id).min(1).max(51) }).strict(),
  z.object({ action: z.literal('create'), ...thread, kind: z.enum(['dm', 'group', 'channel']),
    title: z.string().trim().min(1).max(120), participantUids: z.array(uid).min(1).max(200) }).strict(),
  z.object({ action: z.literal('sync'), ...thread, after: cursor, limit: z.number().int().min(1).max(100).optional() }).strict(),
  z.object({ action: z.literal('history'), ...thread, before: cursor.optional() }).strict(),
  z.object({ action: z.literal('noticeMessage'), ...thread, seq: cursor.min(1),
    messageId: noticeId.optional(), taskId: noticeId.optional() }).strict(),
  z.object({ action: z.literal('postHistory'), ...thread, postId: id, before: cursor.optional() }).strict(),
  z.object({ action: z.literal('postInteraction'), ...thread, postId: id, liked: z.boolean().optional() }).strict(),
  z.object({ action: z.literal('mutate'), ...thread, messageId: id, changeId: id,
    approvedAutoReplyBotIds: z.array(id).max(8).refine(values => new Set(values).size === values.length).optional(),
    operation: z.enum(['create', 'edit', 'recall']), channelMode: z.enum(['chat', 'posts']).optional(),
    channelGeneration: scope.generation.optional(), text: z.string(), replyTo: id.optional(), mentionEntities: mentionEntitiesSchema.optional(), formats: messageFormatsSchema.optional() }).strict()
    .refine(value => value.operation === 'recall' ? value.text === '' : text.safeParse(value.text).success)
    .refine(value => validMentionEntities(value.text, value.mentionEntities) && validMessageFormats(value.text, value.formats))
    .refine(value => value.operation === 'create' || (value.replyTo === undefined && value.approvedAutoReplyBotIds === undefined)),
  z.object({ action: z.literal('read'), ...thread, lastReadSeq: cursor }).strict(),
]);
export class TeamMessageError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}
const fail = (status, code) => { throw new TeamMessageError(status, code); };
const digest = text => createHash('sha256').update(text, 'utf8').digest('hex');
const time = value => value?.toDate?.().toISOString() ?? null;
const message = snapshot => {
  const value = snapshot.data();
  return { id: snapshot.id, ...value, createdAt: time(value.createdAt), editedAt: time(value.editedAt) };
};
function conversation(snapshot, read, generation) {
  const value = snapshot.data();
  const last = completeLastMessage(value.lastMessage);
  return { id: snapshot.id, kind: value.kind, title: value.title, participants: value.participants, ...channelFields(value),
    lastSeq: value.lastSeq, lastChangeSeq: value.lastChangeSeq,
    ...(last && last.author.kind !== 'bot' ? { lastMessage: { ...last, at: time(last.at) } } : {}),
    ...(value.autoReply ? { autoReply: { revision: value.autoReply.revision, targets: value.autoReply.targets,
      ...(value.autoReply.maxReplies !== undefined ? { maxReplies: value.autoReply.maxReplies } : {}),
      ...(value.autoReply.humanMentions !== undefined ? { humanMentions: value.autoReply.humanMentions } : {}) } } : {}),
    ...(value.botScopes ? { botScopes: value.botScopes } : {}),
    lastReadSeq: read?.generation === generation ? read.lastReadSeq : 0 };
}

// The directory contains up to 50 conversations and one exact selection. Check all
// requested memberships at the same snapshot as the viewer's private counters.
async function readStates(tx, db, team, uid, generation, ids, pair) {
  const refs = [...new Set(ids)].map(id => team.collection('conversations').doc(id));
  const conversations = await tx.getAll(...refs, { fieldMask: ['memberUids', 'kind'] });
  const visible = conversations.filter(doc => {
    const members = doc.get('memberUids');
    return Array.isArray(members) && members.includes(uid) && (doc.get('kind') !== 'dm' || pair && doc.id === PAIR_CONVERSATION_ID);
  });
  if (!visible.length) return { states: [] };
  const inbox = db.collection('users').doc(uid).collection('inbox');
  const keys = visible.map(doc => 'team:' + team.id + ':' + doc.id);
  const personal = await tx.getAll(...keys.map(key => inbox.doc(key)), {
    fieldMask: ['ref', 'readThrough', 'unreadCount', 'manualUnread', 'manualUnreadRevision',
      'sourceCursor', 'sourceRevision', 'stateRevision', 'pendingActionRevision', 'failureRevision'],
  });
  const rows = personal.map((doc, i) => {
    const row = doc.data();
    return row?.ref?.kind === 'team' && row.ref.sourceId === team.id && row.ref.conversationId === visible[i].id
      && row.ref.generation === generation && Number.isSafeInteger(row.unreadCount) && row.unreadCount >= 0
      && Number.isSafeInteger(row.readThrough) && row.readThrough >= 0 ? row : undefined;
  });
  const missing = visible.filter((_doc, i) => !rows[i]);
  const marks = new Map();
  if (missing.length) {
    const reads = await tx.getAll(...missing.map(doc => doc.ref.collection('reads').doc(uid)));
    for (const read of reads) {
      const mark = read.data();
      if (mark?.generation === generation && Number.isSafeInteger(mark.lastReadSeq) && mark.lastReadSeq >= 0)
        marks.set(read.ref.parent.parent.id, mark.lastReadSeq);
    }
  }
  return { states: visible.map((doc, i) => {
    const row = rows[i];
    const key = { id: doc.id, shard: shard(keys[i]) };
    if (!row) return {
      ...key, personalMissing: true, lastReadSeq: marks.get(doc.id) ?? 0, ...(marks.has(doc.id) ? {} : { unreadCount: 0 }),
    };
    return { ...key, lastReadSeq: row.readThrough, unreadCount: row.unreadCount, manualUnread: row.manualUnread === true,
      manualUnreadRevision: row.manualUnreadRevision ?? 0, unreadSourceRevision: row.sourceRevision ?? 0,
      unreadStateRevision: row.stateRevision ?? 0,
      ...(row.sourceCursor === undefined ? {} : { unreadSourceCursor: row.sourceCursor }),
      ...(row.pendingActionRevision === undefined ? {} : { pendingActionRevision: row.pendingActionRevision }),
      ...(row.failureRevision === undefined ? {} : { failureRevision: row.failureRevision }) };
  }) };
}

/** One canonical transaction protocol for all four clients, and the only message writer: rules deny
 * client writes. HTTP also binds queued mutations to the membership generation. */
export class TeamMessagesStore {
  constructor(db, clock = Date.now, { validationView } = {}) { this.db = db; this.clock = clock; this.validationView = validationView; }
  async execute(user, raw, share, visualization) {
    if (raw?.action === 'channelSettings') return executeChannelCommand(this.db, user, channelCommand.parse(raw), this.clock);
    if (raw?.schemaVersion !== undefined) return new SharedBotsStore(this.db, this.clock, { validationView: this.validationView }).execute(user, raw);
    // A hosted Bot service's sessions are read with the same commands, addressed by `serviceId`. They are written only
    // through the execution ledger, so nothing but reading is taken here.
    const service = raw?.serviceId !== undefined;
    const sessionPoll = service && raw.action === 'syncServiceSession';
    if (sessionPoll) {
      if (raw.teamId !== undefined) fail(400, 'INVALID_INPUT');
      raw = { ...raw, action: 'sync' };
    }
    if (service && !serviceMessageActions.has(raw.action)) fail(403, 'SERVICE_SCOPE_UNSUPPORTED');
    const { serviceId, ...rest } = service ? raw : {};
    const input = service ? { ...messageCommand.parse({ ...rest, teamId: id.parse(serviceId) }), teamId: undefined } : messageCommand.parse(raw);
    if (input.action === 'mutate' && (input.messageId.startsWith('bot_') || input.changeId.startsWith('bot_'))) fail(400, 'INVALID_INPUT');
    if (input.action === 'create') {
      if (!input.participantUids.includes(user.uid)) fail(403, 'CONVERSATION_REQUIRED');
      if (contentPolicy.blocksText(input.title)) fail(400, 'CONTENT_BLOCKED');
      const value = await createTeamConversation(this.db, { teamId: input.teamId, conversationId: input.conversationId,
        callerUid: user.uid, callerGeneration: input.generation, kind: input.kind, title: input.title,
        participants: input.participantUids.map(uid => `user:${uid}`) });
      return { conversationId: value.conversationId, lastSeq: value.record.lastSeq };
    }
    return this.db.runTransaction(async tx => {
      const teamRef = service ? serviceScope.root(this.db, serviceId) : this.db.doc(`teams/${input.teamId}`);
      const [team, self] = await tx.getAll(teamRef, teamRef.collection('members').doc(user.uid));
      if (service) serviceScope.check(team.data(), self.data(), user.uid);
      else if (team.data()?.state !== 'active' || !self.exists) fail(403, 'MEMBERSHIP_REQUIRED');
      if (self.data().generation !== input.generation) fail(409, 'STALE_MEMBERSHIP');
      const pair = team.get('kind') === 'pair';
      const threads = teamRef.collection('conversations');
      if (input.action === 'readStates') return readStates(tx, this.db, teamRef, user.uid, input.generation, input.conversationIds, pair);
      if (input.action === 'list') {
        let query = threads.where('memberUids', 'array-contains', user.uid).orderBy('__name__').limit(101);
        if (input.after) query = query.startAfter(input.after);
        const page = await tx.get(query), slice = page.docs.slice(0, 100);
        const docs = slice.filter(doc => service || doc.get('kind') !== 'dm' || pair && doc.id === PAIR_CONVERSATION_ID);
        const reads = docs.length ? await tx.getAll(...docs.map(doc => doc.ref.collection('reads').doc(user.uid))) : [];
        return { conversations: docs.map((doc, index) => conversation(doc, reads[index].data(), input.generation)), next: page.size > 100 ? slice.at(-1).id : null };
      }
      const ref = threads.doc(input.conversationId), current = await tx.get(ref), c = current.data();
      if (!c?.memberUids.includes(user.uid)) fail(403, 'CONVERSATION_REQUIRED');
      if (!service && c.kind === 'dm' && (!pair || ref.id !== PAIR_CONVERSATION_ID)) fail(403, 'FRIEND_REQUIRED');
      const readRef = ref.collection('reads').doc(user.uid);
      if (input.action === 'read') {
        const read = (await tx.get(readRef)).data();
        if (input.lastReadSeq > c.lastSeq) fail(409, 'INVALID_READ_CURSOR');
        const lastReadSeq = Math.max(read?.generation === input.generation ? read.lastReadSeq : 0, input.lastReadSeq);
        await mirrorHttpRead(tx,this.db,user.uid,{kind:service?'service':'team',sourceId:service?serviceId:input.teamId,
          conversationId:input.conversationId,generation:input.generation},lastReadSeq,this.clock(),inboxMembershipStart(service ? 'service' : 'team', self.data()),c);
        if (read?.generation !== input.generation || read.lastReadSeq !== lastReadSeq) {
          tx.set(readRef, { lastReadSeq, generation: input.generation });
        }
        return { lastReadSeq };
      }
      if (input.action === 'postInteraction') return interactWithPost(tx, ref, c, user.uid, input.postId, input.liked);
      if (input.action === 'postHistory') {
        if (c.kind !== 'channel') fail(404, 'CHANNEL_POST_REQUIRED');
        let query = ref.collection('messages').where('postId', '==', input.postId).orderBy('seq', 'desc');
        if (input.before !== undefined) query = query.startAfter(input.before);
        const [root, page] = await Promise.all([tx.get(ref.collection('messages').doc(input.postId)), tx.get(query.limit(51))]);
        if (root.data()?.channelPost !== true) fail(404, 'CHANNEL_POST_REQUIRED');
        const docs = page.docs.slice(0, 50);
        return { root: message(root), replies: docs.map(message).reverse(), next: page.size > 50 ? docs.at(-1).data().seq : null };
      }
      if (input.action === 'noticeMessage') {
        const messages = ref.collection('messages');
        const doc = input.messageId ? await tx.get(messages.doc(input.messageId))
          : (await tx.get(messages.where('seq', '==', input.seq).limit(1))).docs[0];
        const value = doc?.exists ? message(doc) : undefined;
        // An iOS task notice can have a through-cursor later than the explicitly named task message.
        const matchesTask = !input.taskId || value?.taskId === input.taskId ||
          (Array.isArray(value?.taskIds) && value.taskIds.includes(input.taskId));
        const matched = value && matchesTask && (value.seq === input.seq ||
          (input.taskId && input.messageId && value.seq > 0 && value.seq < input.seq));
        return { messages: matched ? [value] : [], next: null, lastSeq: c.lastSeq, lastChangeSeq: c.lastChangeSeq };
      }
      if (input.action === 'history') {
        let q = ref.collection('messages').orderBy('seq', 'desc');
        if (input.before !== undefined) q = q.startAfter(input.before);
        const page = await tx.get(q.limit(51)), docs = page.docs.slice(0,50);
        return { messages: docs.map(message).reverse(), next: page.size > 50 ? docs.at(-1).data().seq : null,
          lastSeq: c.lastSeq, lastChangeSeq: c.lastChangeSeq };
      }
      if (input.action === 'sync') {
        if (input.after > c.lastChangeSeq) fail(409, 'INVALID_CHANGE_CURSOR');
        const page = await tx.get(ref.collection('changes').where('seq', '>', input.after).orderBy('seq').limit(input.limit ?? 100));
        const ids = [...new Set(page.docs.map(doc => doc.data().messageId))];
        const [read, ...snapshots] = await tx.getAll(readRef, ...ids.map(id => ref.collection('messages').doc(id)));
        if (page.docs.some((doc, index) => doc.data().seq !== input.after + index + 1) || snapshots.some(doc => !doc.exists)
          || (page.empty && input.after !== c.lastChangeSeq)) fail(503, 'CHANGE_GAP');
        const sync = { conversation: conversation(current, read.data(), input.generation),
          changes: page.docs.map(doc => ({ id: doc.id, ...doc.data(), at: time(doc.data().at) })),
          messages: snapshots.map(message), hasMore: (page.docs.at(-1)?.data().seq ?? input.after) < c.lastChangeSeq };
        if (!sessionPoll) return sync;

        // Reuse only complete snapshots from this read. The normal task and
        // service checks still run, including conversation access and quotas.
        const now = this.clock(), account = self.data(), value = team.data();
        if (!serviceScope.permitsRequester(value, user.uid)) fail(404, 'NOT_FOUND');
        const reader = batchDocumentReads(tx, [team, self, current]);
        const identity = { uid: user.uid, generation: input.generation };
        const command = { action: 'listTasks', payload: { conversationId: input.conversationId } };
        await serviceScope.enter({ tx, reader, root: teamRef, service: value, self: account, identity, ...command, now });
        const [{ tasks }, view] = await Promise.all([
          new SharedBotsStore(this.db, this.clock).tasks({
            tx: reader, team: teamRef, self: account, identity, command, now, service: true,
          }),
          new HostedBotServices(this.db, this.clock).view(tx, teamRef, value, account, user.uid, now),
        ]);
        return { sync, tasks, service: view };
      }
      if (!c.participants.includes(`user:${user.uid}`)) fail(403, 'CONVERSATION_REQUIRED');
      if (c.kind === 'bot_dm' && input.operation === 'create' && !visualization) fail(400, 'SUBMIT_REQUIRED');
      const activateShare = share ? await confirmShareDelivery(tx, teamRef, c, input, user.uid, share) : undefined;
      const msgRef = ref.collection('messages').doc(input.messageId), changeRef = ref.collection('changes').doc(input.changeId);
      const [existing, receipt] = await tx.getAll(msgRef, changeRef);
      const m = existing.data(), old = receipt.data();
      let content = input.text;
      if (share) content = JSON.stringify([input.text, share.reference, share.grant]);
      else if (visualization) content = JSON.stringify([input.text, visualization]);
      const textDigest = digest(content);
      const mentionDigest = input.mentionEntities === undefined ? undefined : digest(JSON.stringify(input.mentionEntities));
      const formatDigest = input.formats === undefined ? undefined : digest(JSON.stringify(input.formats));
      if (old) {
        if (old.messageId !== input.messageId || old.operation !== input.operation || old.actorUid !== user.uid
          || old.generation !== input.generation || old.textDigest !== textDigest || old.mentionDigest !== mentionDigest || old.formatDigest !== formatDigest
          || (old.channelGeneration !== undefined && old.channelGeneration !== input.channelGeneration)
          || (input.operation === 'create' && (m?.author.kind !== 'user' || m.author.uid !== user.uid || m.kind !== (visualization ? 'visualization' : 'text')
            || (m.replyTo ?? null) !== (input.replyTo ?? null)))) fail(409, 'MESSAGE_ID_CONFLICT');
        if (input.operation === 'create' && !m.recalled) activateShare?.();
        return { messageId: input.messageId, changeId: input.changeId, changeSeq: old.seq };
      }
      const channelGeneration = requireChannelGeneration(c, user.uid, input.channelGeneration, fail);
      if (input.operation === 'create' && existing.exists) fail(409, 'MESSAGE_ID_CONFLICT');
      if (input.operation !== 'create' && (!m || m.author.kind !== 'user' || m.author.uid !== user.uid)) fail(403, 'MESSAGE_AUTHOR_REQUIRED');
      if (m?.decision) fail(409, 'MESSAGE_IMMUTABLE');
      if (m?.recalled) fail(409, 'MESSAGE_RECALLED');
      if (input.operation !== 'recall' && contentPolicy.blocksText(input.text)) fail(400, 'CONTENT_BLOCKED');
      if (input.operation === 'edit' && (m.kind === 'visualization' || m.restrictedReply)) fail(409, 'MESSAGE_IMMUTABLE');
      const clock = this.clock();
      const activateVisualization = visualization
        ? await confirmVisualizationDelivery(tx, teamRef, c, input, user.uid, visualization, clock)
        : undefined;
      const priorTargets = new Set(input.operation === 'edit' ? m.mentionEntities?.map(({ userId }) => userId) : []);
      const newMentions = input.mentionEntities?.filter(({ userId }) => !priorTargets.has(userId));
      const memberRefs = mentionMemberRefs(teamRef, c, newMentions, user.uid);
      if (!memberRefs) fail(409, 'MENTION_TARGET_REQUIRED');
      const replyRefs = input.replyTo ? [ref.collection('messages').doc(input.replyTo)] : [];
      let replied;
      if (replyRefs.length || memberRefs.length) {
        const reads = await tx.getAll(...replyRefs, ...memberRefs);
        if (replyRefs.length && !reads[0].exists) fail(400, 'REPLY_REQUIRED');
        if (reads.slice(replyRefs.length).some(member => !member.exists)) fail(409, 'MENTION_TARGET_REQUIRED');
        replied = replyRefs.length ? reads[0].data() : undefined;
      }
      if (replied?.restrictedReply && replied.waitId && replied.author?.kind === 'shared_bot') fail(400, 'INVALID_INPUT');
      const channelContent = input.operation === 'create'
        ? await channelMessageFields(tx, ref, c, `user:${user.uid}`,
          { replied, replyTo: input.replyTo, expectedMode: input.channelMode, failWith: fail }) : {};
      const releaseFiles = input.operation === 'recall' ? await recallAttachments(tx, teamRef, m, clock) : () => {};
      const revokeAnswer = input.operation === 'recall' ? await recallProtectedAnswer(tx, teamRef, ref.id, input.messageId, m, clock) : () => {};
      // A recalled message takes its round and its waiting tasks with it.
      const recall = input.operation === 'recall' ? await recalled(tx, teamRef, ref.id, input.messageId, m) : { write() {} };
      // A new message also goes to the Chat's Bots that answer unasked; each one's host decides whether it does.
      const unasked = input.operation === 'create' && !(c.kind === 'bot_dm' && visualization) ? await new SharedBotsStore(this.db, this.clock).optionalTasks(tx, teamRef, c,
        input, { uid: user.uid, generation: input.generation }, [], clock, replied) : { write() {} };
      const changeSeq = c.lastChangeSeq + 1, seq = input.operation === 'create' ? c.lastSeq + 1 : m.seq;
      if (!Number.isSafeInteger(changeSeq) || !Number.isSafeInteger(seq)) fail(409, 'CURSOR_LIMIT');
      const now = new Date(clock);
      const change = { seq: changeSeq, messageId: input.messageId, operation: input.operation,
        actorUid: user.uid, generation: input.generation, ...(channelGeneration ? { channelGeneration } : {}),
        textDigest, ...(mentionDigest ? { mentionDigest } : {}), ...(formatDigest ? { formatDigest } : {}),
        at: FieldValue.serverTimestamp() };
      const update = { lastChangeSeq: changeSeq, lastChange: { id: input.changeId, seq: changeSeq } };
      if (input.operation === 'create') {
        const author = { kind: 'user', uid: user.uid };
        // The conversation list reads this pointer instead of the message; the author mirrors the message doc.
        Object.assign(update, { lastSeq: seq, lastMessage: { id: input.messageId, seq, at: now, author, preview: messagePreview(input.text) } });
        tx.create(msgRef, { seq, author, kind: visualization ? 'visualization' : 'text', text: input.text, ...channelContent,
          ...(input.mentionEntities?.length ? mentionFields(input.mentionEntities) : {}),
          ...(input.formats?.length ? { formats: input.formats } : {}),
          ...(share ? { resourceRef: share.reference, resourceGrant: share.grant } : {}),
          ...(visualization ? { visualization } : {}),
          ...(input.replyTo ? { replyTo: input.replyTo } : {}), createdAt: now, changeSeq, changeId: input.changeId });
        activateShare?.();
        activateVisualization?.();
        countPostReply(tx, ref, channelContent.postId);
        unasked.write(seq);
      } else {
        if (input.operation === 'recall') countPostReply(tx, ref, m.postId, -1);
        if (input.operation === 'recall' && m.resourceRef?.kind === 'pageVersion') recallDatasetPage(tx, teamRef, m.resourceRef, clock);
      if (input.operation === 'recall' && m.visualization) recallVisualization(tx, teamRef, m.visualization.reference, clock);
        const entities = input.operation === 'recall' ? []
          : input.mentionEntities ?? preserveMentionEntities(m.text, input.text, m.mentionEntities);
        // A plain-text client can edit the body without leaving stale offsets.
        const formats = input.operation === 'recall' ? [] : input.formats ?? (m.text === input.text ? m.formats : []);
        // Delivery recipients belong to the original send. Editing only changes the inline ranges.
        tx.update(msgRef, { ...(m.mentionEntities?.length || entities?.length ? { mentionEntities: entities ?? [] } : {}),
          ...(m.formats?.length || formats?.length ? { formats: formats ?? [] } : {}),
          text: input.text, editedAt: now, changeSeq, changeId: input.changeId,
          ...(input.operation === 'recall' ? { recalled: true,
            ...(m.restrictedReply ? { artifactId: FieldValue.delete() } : {}),
            ...(m.resourceRef ? { resourceRef: null, resourceGrant: null } : {}),
            ...(m.visualization ? { visualization: null } : {}) } : {}) });
        // Only the newest message is mirrored. An older edit/recall leaves the pointer alone; a recall never leaves its text behind.
        if (c.lastMessage?.id === input.messageId) {
          update.lastMessage = { ...c.lastMessage, preview: input.operation === 'recall' ? '' : contentPreview(input.text, m.attachments),
            ...(input.operation === 'recall' ? { recalled: true } : {}) };
        }
      }
      tx.update(ref, update); tx.create(changeRef, change); releaseFiles(); revokeAnswer(); recall.write(clock);
      return { messageId: input.messageId, changeId: input.changeId, changeSeq };
    }, ['list', 'readStates', 'postHistory', 'history', 'noticeMessage', 'sync'].includes(input.action) ? { readOnly: true } : undefined);
  }
}
