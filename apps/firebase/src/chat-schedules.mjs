import { createHash } from 'node:crypto';
import { FieldPath, FieldValue } from 'firebase-admin/firestore';
import { channelGrant, requireChannelGeneration } from './team-duties.mjs';
import { mayPost, liveChannelPostRoot } from './channel-settings.mjs';
import { sharedBotPermits } from './team-execution-contract.mjs';
import { taskView } from './shared-bots.mjs';
import { LingxiDataError } from './data-error.mjs';
import { pooled } from './async-work.mjs';
import { chatCron } from './chat-schedule-cron.mjs';

const minute = 60_000;
export const chatScheduleCatchupWindow = 24 * 60 * minute;
const pageSize = 20;
const dispatchBatchSize = 64;
const maxWaitBackoff = 30 * minute;
const summaryFields = ['id', 'createdAt', 'conversationId', 'sharedBotId', 'creator', 'channelGeneration', 'title', 'cron',
  'timeZone', 'status', 'revision', 'nextRunAt', 'lastRun', 'pendingRun', 'lastMissed'];
const activeTaskStates = ['queued', 'running', 'waiting', 'awaiting_approval', 'needs_reconciliation'];
const mutableFields = ['title', 'prompt', 'cron', 'timeZone'];
const fail = (status, code) => { throw new LingxiDataError(status, code); };
const digest = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const supported = (c, teamKind) => c?.kind === 'bot_dm' || (c?.kind === 'channel' && teamKind !== 'pair');

function rights(schedule, viewer) {
  const creator = schedule.creator.uid === viewer.identity.uid && schedule.creator.generation === viewer.identity.generation
    && schedule.channelGeneration === viewer.channelGeneration;
  return { canManage: creator && schedule.status !== 'cancelled',
    canDisable: (creator || viewer.moderator) && schedule.status !== 'cancelled' };
}

function row(schedule, viewer, task, resultText) {
  const { id, conversationId, sharedBotId, title, prompt, cron, timeZone, status, revision, nextRunAt, lastRun } = schedule;
  return { id, conversationId, sharedBotId, creatorUid: schedule.creator.uid, title, prompt: prompt ?? '', cron, timeZone, status, revision,
    ...(nextRunAt === undefined ? {} : { nextRunAt }),
    ...(lastRun ? { lastRun: { ...lastRun, ...(task ? { state: taskView(task, viewer.now).state } : {}),
      ...(resultText ? { resultText } : {}) } } : {}),
    ...(schedule.pendingRun ? { pendingRun: schedule.pendingRun } : {}),
    ...(schedule.lastMissed ? { lastMissed: schedule.lastMissed } : {}),
    ...rights(schedule, viewer) };
}

async function checkTarget(tx, team, conversation, c, schedule, creatorDoc, verifiedBot) {
  const { creator, sharedBotId, postId } = schedule;
  if (!c.participants.includes('shared_bot:' + sharedBotId) || (c.kind === 'bot_dm' && c.sharedBotId !== sharedBotId)
    || (c.executionPolicy && !c.executionPolicy.targets.includes(sharedBotId))) fail(403, 'BOT_PARTICIPANT_REQUIRED');
  const bot = verifiedBot ?? (await tx.get(team.collection('sharedBots').doc(sharedBotId))).data();
  if (!bot || !sharedBotPermits(bot.identity, creator)) fail(403, 'BOT_USE_REQUIRED');
  const owner = bot.identity.maintainer;
  if ((schedule.maintainer && (schedule.maintainer.uid !== owner.uid || schedule.maintainer.generation !== owner.generation))
    || (owner.uid === creatorDoc?.id ? creatorDoc : await tx.get(team.collection('members').doc(owner.uid))).get('generation') !== owner.generation
    || !c.memberUids.includes(owner.uid)
    || (c.kind === 'bot_dm' && c.memberUids.some(uid => uid !== owner.uid && uid !== creator.uid))) fail(409, 'BOT_MAINTAINER_CHANGED');
  if (postId && (c.kind !== 'channel' || c.posting?.mode !== 'posts'
    || !await liveChannelPostRoot(tx, conversation, postId))) fail(409, 'CHANNEL_POST_REQUIRED');
  if (!mayPost(c, 'user:' + creator.uid, Boolean(postId)) || !mayPost(c, 'shared_bot:' + sharedBotId, Boolean(postId)))
    fail(403, 'CHANNEL_POSTING_DENIED');
  return bot;
}

function sourceCurrent(source, schedule) {
  return source.exists && !source.get('recalled') && source.get('changeId') === schedule.sourceChangeId
    && source.get('author.kind') === 'user' && source.get('author.uid') === schedule.creator.uid;
}

function unstarted(taskDoc, schedule) {
  const task = taskDoc?.data();
  return task?.state === 'queued' && task.epoch === 0 && task.scheduledOccurrence?.scheduleId === schedule.id;
}

// First start and retirement contend on the same task. A granted continuation may finish.
function retireUnstarted(tx, taskDoc, schedule, now, state = 'cancelled') {
  if (!unstarted(taskDoc, schedule)) return false;
  tx.update(taskDoc.ref, { state, finishedAt: now });
  if (schedule.activeTaskId === taskDoc.id) delete schedule.activeTaskId;
  if (schedule.lastRun?.taskId === taskDoc.id) schedule.lastRun = { ...schedule.lastRun, state };
  return true;
}

function applyFields(schedule, input) {
  const next = { ...schedule };
  for (const key of mutableFields) {
    if (input[key] !== undefined) {
      if (typeof input[key] !== 'string' || !input[key].trim()) fail(400, 'INVALID_INPUT');
      next[key] = input[key].trim();
    }
  }
  if (!next.title || !next.prompt) fail(400, 'INVALID_INPUT');
  return next;
}

async function readFields(tx, collection, ids, fieldMask) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  const docs = await tx.getAll(...unique.map(id => collection.doc(id)), { fieldMask });
  return new Map(docs.filter(doc => doc.exists).map(doc => [doc.id, doc.data()]));
}

function replyPreview(text) {
  let result = '', count = 0, space = false;
  for (const char of text) {
    if (/\s/u.test(char)) {
      space = count > 0;
      continue;
    }
    if (space) {
      if (++count === 240) break;
      result += ' ';
      space = false;
    }
    result += char;
    if (++count === 240) break;
  }
  return result;
}

async function previews(tx, team, conversation, values) {
  const tasks = await readFields(tx, team.collection('tasks'), values.map(s => s.lastRun?.taskId),
    ['state', 'deadline', 'epoch', 'unverifiedOperations', 'cancelRequestedAt', 'replyId', 'visibility',
      'conversationId', 'sharedBotId', 'scheduledOccurrence.scheduleId', 'scheduledOccurrence.scheduledFor']);
  const scopedTask = schedule => {
    const task = tasks.get(schedule.lastRun?.taskId);
    if (task?.conversationId === conversation.id && task.sharedBotId === schedule.sharedBotId
      && task.scheduledOccurrence?.scheduleId === schedule.id) return task;
  };
  const publishedReply = task => task && task.visibility !== 'hidden'
    && !['running', 'queued', 'waiting', 'awaiting_approval'].includes(task.state)
    && typeof task.replyId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(task.replyId) ? task.replyId : undefined;
  const messages = await readFields(tx, conversation.collection('messages'), values.map(s => publishedReply(scopedTask(s))),
    ['author.kind', 'author.sharedBotId', 'taskId', 'recalled', 'text']);
  return values.map(schedule => {
    const task = scopedTask(schedule), message = messages.get(publishedReply(task));
    let resultText;
    if (message && !message.recalled && message.taskId === schedule.lastRun?.taskId
      && message.author?.kind === 'shared_bot' && message.author.sharedBotId === schedule.sharedBotId
      && typeof message.text === 'string') {
      resultText = replyPreview(message.text);
    }
    return { task, resultText };
  });
}

async function list(tx, team, schedules, viewer, host, { after, summary, scheduleId }) {
  let values, nextCursor = null;
  if (scheduleId) {
    const value = (await tx.get(schedules.doc(scheduleId))).data();
    values = value && (!host || value.sharedBotId === host.sharedBotId) ? [value] : [];
  } else {
    let query = (host ? schedules.where('sharedBotId', '==', host.sharedBotId) : schedules)
      .orderBy('createdAt', 'desc').orderBy(FieldPath.documentId(), 'asc');
    if (after) {
      const [createdAt, id] = after.split(':');
      query = query.startAfter(Number(createdAt), id);
    }
    if (host || summary) query = query.select(...summaryFields);
    const result = await tx.get(query.limit(pageSize + 1));
    values = result.docs.slice(0, pageSize).map(doc => doc.data());
    if (result.size > pageSize) {
      const { createdAt, id } = values.at(-1);
      nextCursor = `${createdAt}:${id}`;
    }
  }
  const results = await previews(tx, team, schedules.parent, values);
  return { schedules: values.map((schedule, index) => row(schedule, viewer, results[index].task, results[index].resultText)), nextCursor };
}

/** Called inside the shared command transaction. Host scope is taken from its validated human task. */
export async function applyChatSchedule(tx, team, { identity, conversationId, channelGeneration, input, host, commandId, now, verified }) {
  if (team.parent.id !== 'teams') fail(403, 'SERVICE_SCOPE_UNSUPPORTED');
  const conversation = team.collection('conversations').doc(conversationId);
  const [root, member, chat] = verified?.member
    ? [verified.root, verified.member, verified.chat ?? await tx.get(conversation)]
    : await tx.getAll(team, team.collection('members').doc(identity.uid), conversation);
  if (root.get('state') !== 'active' || !member.exists) fail(403, 'MEMBERSHIP_REQUIRED');
  if (member.get('generation') !== identity.generation) fail(409, 'STALE_MEMBERSHIP');
  const c = chat.data();
  if (!c?.memberUids?.includes(identity.uid) || !c.participants.includes('user:' + identity.uid)) fail(403, 'CONVERSATION_REQUIRED');
  if (!supported(c, root.get('kind'))) fail(400, 'SCHEDULE_CHAT_UNSUPPORTED');
  requireChannelGeneration(c, identity.uid, channelGeneration, fail);
  const viewer = { identity, channelGeneration, now,
    moderator: c.kind === 'channel' && channelGrant(c, identity.uid, member.data()).duties.includes('manageBots') };
  const schedules = conversation.collection('chatSchedules'), action = input.action;
  if (action === 'list') return list(tx, team, schedules, viewer, host, input);
  if (action !== 'create' && action !== 'update' && mutableFields.some(key => input[key] !== undefined)) fail(400, 'INVALID_INPUT');

  const intent = host ? ['host', host.sharedBotId, host.taskId, host.intentId] : ['member', commandId];
  if (host ? !host.intentId : !commandId) fail(400, 'INVALID_INPUT');
  const receipt = conversation.collection('chatScheduleReceipts').doc(digest([identity.uid, identity.generation, channelGeneration ?? null, ...intent]));
  const fingerprint = digest([action, input.scheduleId, input.expectedRevision, ...mutableFields.map(key => input[key]?.trim())]);
  const saved = (await tx.get(receipt)).data();
  if (saved && saved.fingerprint !== fingerprint) fail(409, 'COMMAND_ID_CONFLICT');

  let schedule, preview;
  if (action === 'create') {
    if (!host) fail(403, 'SCHEDULE_HUMAN_REQUEST_REQUIRED');
    const source = (await tx.get(conversation.collection('messages').doc(host.messageId))).data();
    if (!source || source.recalled || source.author?.kind !== 'user' || source.author.uid !== identity.uid) fail(403, 'SCHEDULE_HUMAN_REQUEST_REQUIRED');
    // The original human instruction is the identity. A recovered model turn can
    // choose different wording or a different tool step for that same instruction.
    const id = digest(['chat-schedule', team.id, conversationId, identity.uid, identity.generation,
      channelGeneration, host.sharedBotId, host.messageId]);
    const ref = schedules.doc(id);
    schedule = (await tx.get(ref)).data();
    if (schedule) {
      await checkTarget(tx, team, conversation, c, schedule, member, host.bot);
      [preview] = await previews(tx, team, conversation, [schedule]);
    } else {
      schedule = applyFields({ id, sharedBotId: host.sharedBotId, creator: identity, conversationId,
        sourceMessageId: host.messageId, sourceChangeId: source.changeId,
        ...(source.postId ? { postId: source.postId } : {}), ...(channelGeneration ? { channelGeneration } : {}) }, input);
      const bot = await checkTarget(tx, team, conversation, c, schedule, member, host.bot);
      schedule.maintainer = bot.identity.maintainer;
      const nextRunAt = chatCron(schedule.cron, schedule.timeZone).next(now);
      schedule = { ...schedule, status: 'active', revision: 1, nextRunAt, dispatchAt: nextRunAt, createdAt: now };
      tx.create(ref, schedule);
    }
  } else {
    const ref = schedules.doc(input.scheduleId);
    schedule = (await tx.get(ref)).data();
    if (!schedule || (host && host.sharedBotId !== schedule.sharedBotId)) fail(404, 'SCHEDULE_NOT_FOUND');
    const disable = action === 'cancel' || action === 'pause';
    // Also check current membership and authority on receipt replay, including after a cancellation.
    const allowed = rights({ ...schedule, status: 'active' }, viewer);
    if (disable ? !allowed.canDisable : !allowed.canManage) fail(403, 'SCHEDULE_MANAGEMENT_DENIED');
    if (!saved) {
      if (schedule.revision !== input.expectedRevision) fail(409, 'SCHEDULE_REVISION_CONFLICT');
      if (schedule.status === 'cancelled' || (action === 'pause' && schedule.status !== 'active')
        || (action === 'resume' && schedule.status !== 'paused')) fail(409, 'SCHEDULE_STATE_CONFLICT');
      if (!disable && action !== 'update' && action !== 'resume') fail(400, 'INVALID_INPUT');
      if (!disable) {
        const source = await tx.get(conversation.collection('messages').doc(schedule.sourceMessageId));
        if (!sourceCurrent(source, schedule)) fail(403, 'SCHEDULE_SOURCE_CHANGED');
        await checkTarget(tx, team, conversation, c, schedule, member, host?.bot);
      }
      if (action === 'update' && !mutableFields.some(key => input[key] !== undefined)) fail(400, 'INVALID_INPUT');
      const next = applyFields(schedule, input);
      const nextRunAt = (action === 'update' || action === 'resume') ? chatCron(next.cron, next.timeZone).next(now) : undefined;
      if (disable) next.status = action === 'cancel' ? 'cancelled' : 'paused';
      if (action === 'resume') next.status = 'active';
      [preview] = await previews(tx, team, conversation, [schedule]);
      if (schedule.activeTaskId) {
        const task = await tx.get(team.collection('tasks').doc(schedule.activeTaskId));
        if (retireUnstarted(tx, task, next, now) && next.lastRun?.taskId === task.id) preview = undefined;
      }
      // Changes invalidate a pending occurrence admitted under an older revision.
      delete next.pendingFor;
      delete next.pendingRun;
      delete next.wakeKey;
      delete next.waitingSince;
      delete next.waitAttempts;
      delete next.dispatchFailures;
      if (next.status === 'active') {
        next.nextRunAt = nextRunAt;
        next.dispatchAt = next.nextRunAt;
      } else {
        delete next.nextRunAt;
        delete next.dispatchAt;
      }
      schedule = { ...next, revision: schedule.revision + 1 };
      tx.set(ref, schedule);
    } else [preview] = await previews(tx, team, conversation, [schedule]);
  }
  if (!saved) tx.create(receipt, { scheduleId: schedule.id, fingerprint });
  return { schedule: row(schedule, viewer, preview?.task, preview?.resultText) };
}

// Keep the most recent contiguous interval of missed cron slots. Never join
// intervals across a successful admission or a schedule revision.
function recordMissed(schedule, cron, from, through, reason) {
  const previous = schedule.lastMissed;
  if (previous && schedule.lastMissedRevision === schedule.revision && cron.latest(from - minute) === previous.through) {
    from = previous.from;
    if (previous.reason !== reason) reason = 'SCHEDULE_MISSED';
  }
  schedule.lastMissed = { from, through, reason };
  schedule.lastMissedRevision = schedule.revision;
}

export function chatScheduleDeadline(scheduledFor) {
  return scheduledFor + chatScheduleCatchupWindow + 1;
}

function waitKey(teamId, kind, id) {
  return digest(['chat-schedule-wake', teamId, kind, id]);
}

export function recordChatScheduleWake(tx, team, kind, id, now) {
  tx.set(team.firestore.collection('chatScheduleWakes').doc(waitKey(team.id, kind, id)), { at: now, retryAt: now });
}

function waitingSchedules(db, key, at) {
  return db.collectionGroup('chatSchedules').where('wakeKey', '==', key).where('waitingSince', '<', at).orderBy('waitingSince');
}

export async function wakeChatSchedulesOnTaskChange(db, teamId, taskId, before, after, now) {
  if (!before || !activeTaskStates.includes(before.state) || before.state === after?.state
    || (before.state !== 'running' && activeTaskStates.includes(after?.state))) return;
  const key = waitKey(teamId, 'task', taskId);
  if (!(await waitingSchedules(db, key, now).limit(1).get()).empty)
    await db.collection('chatScheduleWakes').doc(key).set({ at: now, retryAt: now });
}

async function dispatchWakes(db, now, deadline) {
  const markers = await db.collection('chatScheduleWakes').where('retryAt', '<=', now).orderBy('retryAt').limit(32).get();
  let failures = 0;
  await pooled(markers.docs, async marker => {
    if (performance.now() >= deadline) return;
    try {
      await db.runTransaction(async tx => {
        const event = await tx.get(marker.ref);
        if (!event.exists || event.get('retryAt') > now) return;
        const waiting = await tx.get(waitingSchedules(db, marker.id, event.get('at')).limit(dispatchBatchSize));
        // Only sleepers from before the event are covered. A blocked schedule
        // may sleep again without using up another page in this wake.
        for (const doc of waiting.docs) tx.update(doc.ref, { dispatchAt: Math.min(doc.get('dispatchAt'), now),
          wakeKey: FieldValue.delete(), waitingSince: FieldValue.delete() });
        if (waiting.size < dispatchBatchSize) tx.delete(marker.ref);
      });
    } catch {
      failures++;
      await marker.ref.update({ retryAt: now + minute * 5 }, { lastUpdateTime: marker.updateTime })
        .catch(() => undefined);
    }
  }, 4);
  return failures;
}

function retryDelay(attempts) {
  return Math.min(maxWaitBackoff, 2 ** Math.min(attempts - 1, 5) * minute);
}

async function dispatchOne(tx, ref, store, now) {
  const chatRef = ref.parent.parent, team = chatRef.parent.parent;
  if (team?.parent.id !== 'teams' || chatRef.parent.id !== 'conversations') return;
  const [doc, root, chat] = await tx.getAll(ref, team, chatRef), schedule = doc.data();
  if (!schedule || schedule.status !== 'active' || schedule.dispatchAt > now) return;
  let cron;
  const calendar = () => cron ??= chatCron(schedule.cron, schedule.timeZone);
  let firstUnconsumed = schedule.pendingFor ?? schedule.nextRunAt;
  let scheduledFor = schedule.pendingFor;
  if (schedule.nextRunAt <= now) {
    scheduledFor = calendar().latest(now);
    schedule.nextRunAt = calendar().next(now);
  }
  if (scheduledFor === undefined) {
    const task = schedule.activeTaskId ? await tx.get(team.collection('tasks').doc(schedule.activeTaskId)) : undefined;
    if (task?.exists && taskView(task.data(), now).state === 'expired'
      && retireUnstarted(tx, task, schedule, now, 'expired')) {
      const slot = task.get('scheduledOccurrence.scheduledFor');
      if (Number.isSafeInteger(slot)) recordMissed(schedule, calendar(), slot, slot, 'SCHEDULE_CATCHUP_EXPIRED');
    }
    schedule.dispatchAt = schedule.nextRunAt;
    delete schedule.wakeKey;
    delete schedule.waitingSince;
    delete schedule.waitAttempts;
    delete schedule.dispatchFailures;
    tx.set(ref, schedule);
    return;
  }
  const creator = schedule.creator;
  const [member, source, task] = await tx.getAll(team.collection('members').doc(creator.uid),
    chatRef.collection('messages').doc(schedule.sourceMessageId),
    ...(schedule.activeTaskId ? [team.collection('tasks').doc(schedule.activeTaskId)] : []));
  const taskState = task?.exists && taskView(task.data(), now).state;
  const queuedFor = unstarted(task, schedule) ? task.get('scheduledOccurrence.scheduledFor') : undefined;
  const expiry = taskState === 'expired' && queuedFor !== undefined;
  const canReplace = queuedFor !== undefined && queuedFor < scheduledFor;
  let result;
  try {
    const c = chat.data();
    if (root.get('state') !== 'active' || !supported(c, root.get('kind')) || !c.memberUids.includes(creator.uid)
      || !c.participants.includes('user:' + creator.uid)) fail(403, 'CONVERSATION_REQUIRED');
    requireChannelGeneration(c, creator.uid, schedule.channelGeneration, fail);
    if (member.get('generation') !== creator.generation) fail(409, 'STALE_MEMBERSHIP');
    if (!sourceCurrent(source, schedule)) fail(403, 'SCHEDULE_SOURCE_CHANGED');
    const bot = await checkTarget(tx, team, chatRef, c, schedule, member);
    if (now >= chatScheduleDeadline(scheduledFor)) result = { state: 'skipped', reason: 'SCHEDULE_CATCHUP_EXPIRED' };
    else if (activeTaskStates.includes(taskState) && !canReplace)
      result = { state: 'busy', reason: 'SCHEDULE_ALREADY_RUNNING', waitFor: ['task', task.id] };
    else result = await store.enqueueScheduledOccurrence(tx, team, chat, schedule, scheduledFor, now, bot);
  } catch (error) {
    // A schedule whose authority was revoked needs an explicit resolution. Database
    // or transport failures abort the transaction and can be retried safely.
    if (!(error instanceof LingxiDataError)) throw error;
    result = { state: 'paused', reason: error.code };
  }
  const replaced = canReplace && result.state === 'queued';
  if (expiry || replaced) {
    if (canReplace) firstUnconsumed = Math.min(firstUnconsumed, queuedFor);
    retireUnstarted(tx, task, schedule, now, expiry ? 'expired' : 'cancelled');
  } else if (!activeTaskStates.includes(taskState)) delete schedule.activeTaskId;
  const { waitFor, retryAt, ...outcome } = result;
  const attempt = { scheduledFor, ...outcome };
  if (result.state === 'skipped' && !retryAt) {
    const reason = firstUnconsumed === scheduledFor || result.reason === 'SCHEDULE_CATCHUP_EXPIRED'
      ? result.reason : 'SCHEDULE_MISSED';
    recordMissed(schedule, calendar(), firstUnconsumed, scheduledFor, reason);
  } else if (firstUnconsumed < scheduledFor) {
    recordMissed(schedule, calendar(), firstUnconsumed, calendar().latest(scheduledFor - minute), 'SCHEDULE_COALESCED');
  }
  delete schedule.pendingFor;
  delete schedule.pendingRun;
  const waiting = result.state === 'offline' || result.state === 'busy';
  if (waiting) {
    schedule.pendingRun = attempt;
    if (!schedule.lastRun || ['busy', 'offline'].includes(schedule.lastRun.state)) schedule.lastRun = attempt;
    else if (schedule.lastRun.taskId === task?.id && task?.exists && !expiry && !replaced) schedule.lastRun.state = taskState;
  } else {
    schedule.lastRun = attempt;
  }
  const key = waitFor ? waitKey(team.id, ...waitFor) : undefined;
  const attempts = schedule.wakeKey === key && schedule.waitAttempts ? schedule.waitAttempts + 1 : 1;
  delete schedule.wakeKey;
  delete schedule.waitingSince;
  delete schedule.waitAttempts;
  delete schedule.dispatchFailures;
  if (key) {
    schedule.wakeKey = key;
    schedule.waitingSince = now;
  }
  switch (outcome.state) {
    case 'offline':
    case 'busy':
      schedule.pendingFor = scheduledFor;
      schedule.waitAttempts = attempts;
      schedule.dispatchAt = Math.min(retryAt ?? Infinity, chatScheduleDeadline(scheduledFor),
        Math.floor(now / minute) * minute + retryDelay(attempts));
      break;
    case 'paused':
      retireUnstarted(tx, task, schedule, now);
      schedule.status = 'paused';
      schedule.revision++;
      delete schedule.nextRunAt;
      delete schedule.dispatchAt;
      break;
    case 'queued':
      schedule.activeTaskId = outcome.taskId;
      schedule.dispatchAt = Math.min(schedule.nextRunAt, chatScheduleDeadline(scheduledFor));
      break;
    case 'skipped':
      if (retryAt) {
        // Quota is reconsidered at reset or on a publication wake, even for
        // schedules whose next ordinary recurrence is days away.
        schedule.pendingFor = scheduledFor;
        schedule.dispatchAt = Math.min(retryAt, chatScheduleDeadline(scheduledFor));
      } else {
        schedule.dispatchAt = schedule.nextRunAt;
      }
      break;
    default: throw new Error('Invalid chat schedule admission result');
  }
  tx.set(ref, schedule);
}

async function deferDispatchFailure(db, ref, now) {
  await db.runTransaction(async tx => {
    const doc = await tx.get(ref);
    if (doc.get('status') !== 'active' || doc.get('dispatchAt') > now) return;
    const dispatchFailures = Math.min((doc.get('dispatchFailures') ?? 0) + 1, 6);
    tx.update(ref, { dispatchFailures, dispatchAt: now + retryDelay(dispatchFailures) });
  });
}

// Older versions did not put a cleanup deadline on the schedule itself.
// The sparse index also catches unclaimed rows whose parent was removed.
async function expireUnclaimedOccurrences(db, now) {
  const elapsed = await db.collectionGroup('tasks').where('state', '==', 'queued').where('epoch', '==', 0)
    .where('scheduledOccurrence.scheduledFor', '<', now - chatScheduleCatchupWindow).limit(dispatchBatchSize).get();
  await pooled(elapsed.docs, task => db.runTransaction(async tx => {
    const team = task.ref.parent.parent;
    if (team?.parent.id !== 'teams') return;
    const current = await tx.get(task.ref);
    const slot = current.get('scheduledOccurrence.scheduledFor');
    if (current.get('state') === 'queued' && current.get('epoch') === 0
      && Number.isSafeInteger(slot) && chatScheduleDeadline(slot) <= now) {
      const scheduleRef = team.collection('conversations').doc(current.get('conversationId'))
        .collection('chatSchedules').doc(current.get('scheduledOccurrence.scheduleId'));
      const schedule = (await tx.get(scheduleRef)).data();
      tx.update(task.ref, { state: 'expired', finishedAt: now });
      if (schedule?.activeTaskId === current.id) {
        delete schedule.activeTaskId;
        if (schedule.lastRun?.taskId === task.id) {
          schedule.lastRun.state = 'expired';
          if (!schedule.lastMissed || schedule.lastMissed.through < slot) {
            schedule.lastMissed = { from: slot, through: slot, reason: 'SCHEDULE_CATCHUP_EXPIRED' };
            schedule.lastMissedRevision = schedule.revision;
          }
        }
        tx.set(scheduleRef, schedule);
      }
    }
  }));
}

/** Due documents are the durable queue. Unfinished rows remain due next tick. */
export async function dispatchChatSchedules(db, store, now = Date.now(), budgetMs = 45_000) {
  const started = performance.now(), deadline = started + budgetMs;
  const wakeFailures = await dispatchWakes(db, now, Math.min(deadline, started + 6_000));
  const query = db.collectionGroup('chatSchedules').where('status', '==', 'active')
    .where('dispatchAt', '<=', now).orderBy('dispatchAt').limit(dispatchBatchSize);
  const summary = { scanned: 0, deferred: 0, retryFailed: 0, wakeFailures, cleanupFailed: false,
    budgetExhausted: false, oldestDueAt: null, failures: [] };
  const finish = async () => {
    if (Math.floor(now / minute) % 15 === 0 && performance.now() < deadline) {
      try { await expireUnclaimedOccurrences(db, now); }
      catch { summary.cleanupFailed = true; }
    }
    return summary;
  };
  let cursor;
  while (performance.now() < deadline) {
    const result = await (cursor ? query.startAfter(cursor) : query).get();
    if (result.empty) return finish();
    summary.oldestDueAt ??= result.docs[0].get('dispatchAt');
    summary.scanned += result.size;
    let pageFinished = true;
    await pooled(result.docs, async doc => {
      if (performance.now() >= deadline) {
        pageFinished = false;
        return;
      }
      try { await db.runTransaction(tx => dispatchOne(tx, doc.ref, store, now)); } catch (error) {
        if (summary.failures.length < 10) {
          const code = String(error?.code ?? error?.name ?? 'UNKNOWN').slice(0, 80);
          summary.failures.push({ scheduleId: doc.id, code });
        }
        try {
          await deferDispatchFailure(db, doc.ref, now);
          summary.deferred++;
        } catch {
          summary.retryFailed++;
        }
      }
    });
    if (!pageFinished) break;
    if (result.size < dispatchBatchSize) return finish();
    cursor = result.docs.at(-1);
  }
  summary.budgetExhausted = true;
  return summary;
}
