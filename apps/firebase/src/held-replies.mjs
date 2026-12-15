import { SharedBotError, ownerOf } from './shared-bots.mjs';
import { handBack, handBackOf } from './delegations.mjs';
import { batchDocumentReads } from './firestore-document-reads.mjs';

/**
 * A Bot's reply that its maintainer wants to read before anyone else does (Bot v3, B6). The Bot runs as it always does; when its result
 * is ready, its host sends `holdReply` instead of `completeTask`, and the service keeps the reply until the maintainer decides.
 *
 * `teams/{team}/heldReplies/{taskId}` is the draft: the reply exactly as the host sent it. It is a document of its own, which only the
 * service reads, so that nothing a member can read, a task or a projection of it, ever carries a word of it. Its task waits in the state
 * `awaiting_approval` and has no more than a deadline: the draft exists exactly while the task is in that state, and every way the task
 * leaves it (approved, rejected, timed out, superseded, canceled) deletes the draft in the same transaction.
 *
 * A held task leaves its state once, whoever is first. Each command reads the task and its draft and writes both, so of an approval, a
 * rejection, the time running out and a newer message of the Chat, the later ones find the task decided and are told how (`closed`).
 */

/** How long a reply waits for its maintainer after it is held. */
export const approvalMs = 10 * 60 * 1000;
/** The most held replies one Bot contributes to a read. A reply lives ten minutes, so this is a bound, not a page. */
const listLimit = 100;

const deny = (status, code) => { throw new SharedBotError(status, code); };

/** What a late approval or rejection is told: how the task left the state it was waiting in. */
const closed = task => task.approval?.decision === 'approved' ? 'REPLY_APPROVED'
  : task.declineReason === 'approval_rejected' ? 'REPLY_REJECTED'
  : task.declineReason === 'approval_timeout' ? 'REPLY_EXPIRED'
  : task.declineReason === 'superseded' ? 'REPLY_SUPERSEDED' : 'REPLY_NOT_HELD';

/**
 * What became of a reply the maintainer was asked to approve, for the auto-reply log: nothing for a task that was never held. The state is the one
 * the task is shown in, which for a reply whose time ran out before anything ended it is already `declined`.
 */
export function approvalOutcome(task, state) {
  if (task.state === 'awaiting_approval') return state === 'awaiting_approval' ? 'held' : 'timeout';
  if (task.approval?.decision === 'approved') return 'approved';
  if (!task.heldAt) return undefined;
  return { approval_rejected: 'rejected', approval_timeout: 'timeout', superseded: 'superseded' }[task.declineReason];
}

/** The drafts a new message of a Chat ends: those of replies nobody asked for. Reads only, so it runs before the message is written. */
export async function supersedable(tx, team, c, conversationId) {
  // Only a group or channel with a Bot in it can hold a reply nobody asked for.
  if (!['group', 'channel'].includes(c.kind) || !c.participants.some(id => id.startsWith('shared_bot:'))) return [];
  const query = team.collection('heldReplies').where('conversationId', '==', conversationId).where('unasked', '==', true)
    .select('taskId', 'sharedBotId', 'unverifiedOperations', 'visibility');
  return (await tx.get(query)).docs.map(doc => doc.data());
}
/**
 * The task of a held reply ends here, and its draft goes with it. Nothing is posted. `held` is the task or its draft, which carries what of the task this needs:
 * a run that left an operation of unknown outcome still has to be checked by a person, whatever became of its reply, as `completeTask` would leave it.
 */
export function endHeld(tx, team, { taskId, sharedBotId, unverifiedOperations, visibility }, now, reason, rejectedBy) {
  const reconcile = unverifiedOperations > 0;
  tx.update(team.collection('tasks').doc(taskId), { state: reconcile ? 'needs_reconciliation' : 'declined', declineReason: reason, finishedAt: now,
    ...(reconcile ? { reconciledState: 'declined', ...(visibility === 'hidden' ? { visibility: 'shown' } : {}) } : {}),
    ...(rejectedBy ? { approval: { decision: 'rejected', by: rejectedBy, at: now } } : {}) });
  tx.delete(team.collection('heldReplies').doc(taskId));
  tx.set(team.collection('signals').doc(sharedBotId), { updatedAt: new Date(now) });
}
export const endSuperseded = (tx, team, drafts, now) => { for (const draft of drafts) endHeld(tx, team, draft, now, 'superseded'); };

/** The task and draft of a reply that still waits, for its Bot's maintainer; anyone else is refused, and so is a decision on a reply that is no longer there to be decided. */
async function load(tx, team, identity, taskId, now) {
  const [taskDoc, draftDoc] = await tx.getAll(team.collection('tasks').doc(taskId), team.collection('heldReplies').doc(taskId));
  const task = taskDoc.data(), draft = draftDoc.data();
  if (!task) deny(404, 'TASK_REQUIRED');
  const bot = (await tx.get(team.collection('sharedBots').doc(task.sharedBotId))).data();
  if (!bot || !ownerOf(bot, identity)) deny(403, 'MAINTAINER_REQUIRED');
  if (task.state !== 'awaiting_approval' || !draft) deny(409, closed(task));
  // The time is up even if the job that ends the task has not run yet.
  if (draft.expiresAt <= now) deny(409, 'REPLY_EXPIRED');
  if (!ownerOf(bot, task.maintainer)) deny(403, 'MAINTAINER_REQUIRED');
  return { task, bot, draft };
}

async function heldOutputGate(store, tx, team, task, bot, result) {
  if (!store.requesterAuthorized(bot, task)) return null;
  try { return await store.outputGate(tx, team, task, bot, result); }
  catch (error) { if (!(error instanceof SharedBotError && error.code === 'TASK_REVOKED')) throw error; return null; }
}

export async function visibleHeldReply(store, tx, team, task, bot, draft, uid, now) {
  if (task?.state !== 'awaiting_approval' || !draft || task.heldAt !== draft.heldAt || draft.expiresAt <= now || task.deadline <= now
    || task.cancelRequestedAt || draft.conversationId !== task.conversationId || draft.messageId !== task.messageId
    || !ownerOf(bot, task.maintainer) || task.maintainer.uid !== uid) return null;
  const gate = await heldOutputGate(store, tx, team, task, bot, draft.result);
  return gate?.allowed && gate.c.memberUids.includes(uid) ? gate.c : null;
}

// The common case, including no waiting replies, uses one query across the authorized Bots.
// If that page fills, finish each Bot's own allowance beyond the same stable cursor.
async function heldDrafts(tx, team, botIds, conversationId, now) {
  let source = team.collection('heldReplies');
  if (conversationId) source = source.where('conversationId', '==', conversationId);
  const query = ids => source.where('sharedBotId', 'in', ids).where('expiresAt', '>', now).orderBy('expiresAt', 'desc');
  const page = await tx.get(query(botIds).limit(listLimit));
  const drafts = page.docs.map(doc => doc.data());
  if (botIds.length === 1 || drafts.length < listLimit) return drafts;
  const remaining = new Map(botIds.map(id => [id, listLimit]));
  for (const draft of drafts) remaining.set(draft.sharedBotId, remaining.get(draft.sharedBotId) - 1);
  const tails = await Promise.all(botIds.map(async id => {
    const limit = remaining.get(id);
    if (!limit) return [];
    const tail = await tx.get(query([id]).startAfter(page.docs.at(-1)).limit(limit));
    return tail.docs.map(doc => doc.data());
  }));
  return drafts.concat(...tails);
}

export async function listHeldReplies(store, { tx, team, identity, command: { payload: p }, now }) {
  const snapshots = await tx.getAll(...p.sharedBotIds.map(id => team.collection('sharedBots').doc(id)));
  const bots = new Map(), deniedBotIds = [];
  for (const snapshot of snapshots) {
    const bot = snapshot.data();
    if (ownerOf(bot, identity)) bots.set(snapshot.id, bot);
    else deniedBotIds.push(snapshot.id);
  }
  if (!bots.size) deny(403, 'MAINTAINER_REQUIRED');
  const drafts = await heldDrafts(tx, team, [...bots.keys()], p.conversationId, now);
  const reader = batchDocumentReads(tx, snapshots);
  const tasks = await reader.getAll(...drafts.map(draft => team.collection('tasks').doc(draft.taskId)));
  const chats = await Promise.all(drafts.map((draft, i) => {
    const task = tasks[i].data();
    if (task?.sharedBotId !== draft.sharedBotId) return null;
    return visibleHeldReply(store, reader, team, task, bots.get(draft.sharedBotId), draft, identity.uid, now);
  }));
  const replies = drafts.flatMap((draft, i) => {
    const chat = chats[i];
    return chat ? [{ sharedBotId: draft.sharedBotId, taskId: draft.taskId, conversationId: draft.conversationId, messageId: draft.messageId, requester: draft.requester,
      unasked: draft.unasked, heldAt: draft.heldAt, expiresAt: draft.expiresAt, text: draft.result.text, ...(draft.result.document ? { document: draft.result.document } : {}),
      ...(chat.title ? { conversationTitle: chat.title } : {}) }] : [];
  });
  replies.sort((a, b) => b.heldAt - a.heldAt || a.taskId.localeCompare(b.taskId));
  return { replies, ...(deniedBotIds.length ? { deniedBotIds } : {}) };
}

/**
 * The maintainer lets the reply go, as it is or with their own text; the document the run made stays. It is posted by the code `completeTask` posts a
 * result with, as if the host had just finished, so it works while the host is off. A reply that may no longer be posted (the message was edited, the Bot
 * was republished, its requester left) ends as `completeTask` would end it, or as `declined` when the task itself is no longer valid.
 */
export async function approveReply(store, { tx, team, identity, command: { payload: p }, now }) {
  const { task, bot, draft } = await load(tx, team, identity, p.taskId, now);
  const edited = p.text !== undefined && p.text !== draft.result.text;
  const result = { ...draft.result, taskId: task.taskId, ...(edited ? { text: p.text } : {}) };
  const gate = await heldOutputGate(store, tx, team, task, bot, result);
  if (!gate?.c.memberUids.includes(identity.uid)) {
    // The run that waits for this reply (Bot v3 B8) is told the Bot did not finish; it is not left to wait for a reply that will never come.
    const waiting = await handBackOf(tx, team, task, now);
    endHeld(tx, team, task, now, 'revoked');
    if (waiting) handBack(tx, team, waiting, now, 'failed', '');
    return { taskId: task.taskId, state: 'declined', declineReason: 'revoked', replyId: null, artifactId: null };
  }
  const fate = await store.fate(tx, team, task, gate, result, now);
  const response = await store.post(tx, team, task, bot, identity, now, gate, fate, result,
    { resultDigest: task.resultDigest, approval: { decision: 'approved', by: identity, at: now, ...(edited ? { edited: true } : {}) } });
  tx.delete(team.collection('heldReplies').doc(task.taskId));
  tx.set(team.collection('signals').doc(task.sharedBotId), { updatedAt: new Date(now) });
  return response;
}

/** The maintainer does not let the reply go. Nothing is posted and nobody but them has read it. */
export async function rejectReply(_store, { tx, team, identity, command: { payload: p }, now }) {
  const { task } = await load(tx, team, identity, p.taskId, now);
  const waiting = await handBackOf(tx, team, task, now);
  endHeld(tx, team, task, now, 'approval_rejected', identity);
  // What the maintainer does not release is not handed to the run that waits for it either: that run is told it may not be shared.
  if (waiting) handBack(tx, team, waiting, now, 'withheld', '');
  return { taskId: task.taskId, state: 'declined', declineReason: 'approval_rejected' };
}

/** The job that runs when a reply's time is up: it ends the task if no one has decided it. The queue calls it at the deadline, so it never finds the reply early but for a clock apart. */
export async function expireHeldReply(db, clock, { teamId, taskId }) {
  const team = db.doc(`teams/${teamId}`);
  return db.runTransaction(async tx => {
    const now = clock();
    const [taskDoc, draftDoc] = await tx.getAll(team.collection('tasks').doc(taskId), team.collection('heldReplies').doc(taskId));
    const task = taskDoc.data(), draft = draftDoc.data();
    if (!draft) return { ended: false };
    // Cloud Tasks tries again a little later.
    if (draft.expiresAt > now) throw new Error('HELD_REPLY_NOT_DUE');
    if (task?.state !== 'awaiting_approval') {
      tx.delete(draftDoc.ref);
      return { ended: false };
    }
    const waiting = await handBackOf(tx, team, task, now);
    endHeld(tx, team, task, now, 'approval_timeout');
    if (waiting) handBack(tx, team, waiting, now, 'withheld', '');
    return { ended: true };
  }, { maxAttempts: 20 });
}
