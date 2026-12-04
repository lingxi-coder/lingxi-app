import { createHash } from 'node:crypto';
import { channelGrant, requireChannelGeneration } from './team-duties.mjs';
import { mayPost, liveChannelPostRoot } from './channel-settings.mjs';
import { sharedBotPermits } from './team-execution-contract.mjs';
import { taskView } from './shared-bots.mjs';
import { LingxiDataError } from './data-error.mjs';
import { pooled } from './async-work.mjs';
import { chatCron } from './chat-schedule-cron.mjs';

const minute = 60_000, catchupWindow = 24 * 60 * minute;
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
  return { id, conversationId, sharedBotId, creatorUid: schedule.creator.uid, title, prompt, cron, timeZone, status, revision,
    ...(nextRunAt === undefined ? {} : { nextRunAt }),
    ...(lastRun ? { lastRun: { ...lastRun, ...(task ? { state: taskView(task, viewer.now).state } : {}),
      ...(resultText ? { resultText } : {}) } } : {}),
    ...(schedule.pendingRun ? { pendingRun: schedule.pendingRun } : {}),
    ...(schedule.lastMissed ? { lastMissed: schedule.lastMissed } : {}),
    ...rights(schedule, viewer) };
}

async function checkTarget(tx, team, conversation, c, schedule) {
  const { creator, sharedBotId, postId } = schedule;
  if (!c.participants.includes('shared_bot:' + sharedBotId) || (c.kind === 'bot_dm' && c.sharedBotId !== sharedBotId)
    || (c.executionPolicy && !c.executionPolicy.targets.includes(sharedBotId))) fail(403, 'BOT_PARTICIPANT_REQUIRED');
  const bot = (await tx.get(team.collection('sharedBots').doc(sharedBotId))).data();
  if (!bot || !sharedBotPermits(bot.identity, creator)) fail(403, 'BOT_USE_REQUIRED');
  const owner = bot.identity.maintainer;
  if ((schedule.maintainer && (schedule.maintainer.uid !== owner.uid || schedule.maintainer.generation !== owner.generation))
    || (await tx.get(team.collection('members').doc(owner.uid))).get('generation') !== owner.generation
    || !c.memberUids.includes(owner.uid)
    || (c.kind === 'bot_dm' && c.memberUids.some(uid => uid !== owner.uid && uid !== creator.uid))) fail(409, 'BOT_MAINTAINER_CHANGED');
  if (postId && (c.kind !== 'channel' || c.posting?.mode !== 'posts'
    || !await liveChannelPostRoot(tx, conversation, postId))) fail(409, 'CHANNEL_POST_REQUIRED');
  if (!mayPost(c, 'user:' + creator.uid, Boolean(postId)) || !mayPost(c, 'shared_bot:' + sharedBotId, Boolean(postId)))
    fail(403, 'CHANNEL_POSTING_DENIED');
  return owner;
}

function sourceCurrent(source, schedule) {
  return source.exists && !source.get('recalled') && source.get('changeId') === schedule.sourceChangeId
    && source.get('author.kind') === 'user' && source.get('author.uid') === schedule.creator.uid;
}

// First start and retirement contend on the same task. A granted continuation may finish.
function retireUnstarted(tx, taskDoc, schedule, now) {
  const task = taskDoc?.data();
  if (!task || task.scheduledOccurrence?.scheduleId !== schedule.id || task.state !== 'queued' || task.epoch !== 0) return;
  tx.update(taskDoc.ref, { state: 'cancelled', finishedAt: now });
  delete schedule.activeTaskId;
  if (schedule.lastRun?.taskId === taskDoc.id) schedule.lastRun = { ...schedule.lastRun, state: 'cancelled' };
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
  const unique = [...new Set(ids.filter(Boolean))], values = new Map();
  for (let i = 0; i < unique.length; i += 100) {
    const page = await tx.getAll(...unique.slice(i, i + 100).map(id => collection.doc(id)), { fieldMask });
    for (const doc of page) if (doc.exists) values.set(doc.id, doc.data());
  }
  return values;
}

async function list(tx, team, schedules, viewer, host) {
  const docs = await tx.get(host ? schedules.where('sharedBotId', '==', host.sharedBotId) : schedules);
  const values = docs.docs.map(doc => doc.data());
  const tasks = await readFields(tx, team.collection('tasks'), values.map(s => s.lastRun?.taskId),
    ['state', 'deadline', 'unverifiedOperations', 'cancelRequestedAt', 'replyId', 'visibility',
      'conversationId', 'sharedBotId', 'scheduledOccurrence.scheduleId']);
  const scopedTask = schedule => {
    const task = tasks.get(schedule.lastRun?.taskId);
    if (task?.conversationId === schedules.parent.id && task.sharedBotId === schedule.sharedBotId
      && task.scheduledOccurrence?.scheduleId === schedule.id) return task;
  };
  const publishedReply = task => task && task.visibility !== 'hidden'
    && !['running', 'queued', 'waiting', 'awaiting_approval'].includes(task.state)
    && typeof task.replyId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(task.replyId) ? task.replyId : undefined;
  const messages = await readFields(tx, schedules.parent.collection('messages'), values.map(s => publishedReply(scopedTask(s))),
    ['author.kind', 'author.sharedBotId', 'taskId', 'recalled', 'text']);
  return { schedules: values.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id)).map(schedule => {
    const task = scopedTask(schedule), message = messages.get(publishedReply(task));
    let resultText;
    if (message && !message.recalled && message.taskId === schedule.lastRun?.taskId
      && message.author?.kind === 'shared_bot' && message.author.sharedBotId === schedule.sharedBotId
      && typeof message.text === 'string') {
      resultText = Array.from(message.text.replace(/\s+/gu, ' ').trim()).slice(0, 240).join('').trimEnd();
    }
    return row(schedule, viewer, task, resultText);
  }) };
}

/** Called inside the shared command transaction. Host scope is taken from its validated human task. */
export async function applyChatSchedule(tx, team, { identity, conversationId, channelGeneration, input, host, commandId, now }) {
  if (team.parent.id !== 'teams') fail(403, 'SERVICE_SCOPE_UNSUPPORTED');
  const conversation = team.collection('conversations').doc(conversationId);
  const [root, member, chat] = await tx.getAll(team, team.collection('members').doc(identity.uid), conversation);
  if (root.get('state') !== 'active' || !member.exists) fail(403, 'MEMBERSHIP_REQUIRED');
  if (member.get('generation') !== identity.generation) fail(409, 'STALE_MEMBERSHIP');
  const c = chat.data();
  if (!c?.memberUids?.includes(identity.uid) || !c.participants.includes('user:' + identity.uid)) fail(403, 'CONVERSATION_REQUIRED');
  if (!supported(c, root.get('kind'))) fail(400, 'SCHEDULE_CHAT_UNSUPPORTED');
  requireChannelGeneration(c, identity.uid, channelGeneration, fail);
  const viewer = { identity, channelGeneration, now,
    moderator: c.kind === 'channel' && channelGrant(c, identity.uid, member.data()).duties.includes('manageBots') };
  const schedules = conversation.collection('chatSchedules'), action = input.action;
  if (action === 'list') return list(tx, team, schedules, viewer, host);
  if (action !== 'create' && action !== 'update' && mutableFields.some(key => input[key] !== undefined)) fail(400, 'INVALID_INPUT');

  const intent = host ? ['host', host.sharedBotId, host.taskId, host.intentId] : ['member', commandId];
  if (host ? !host.intentId : !commandId) fail(400, 'INVALID_INPUT');
  const receipt = conversation.collection('chatScheduleReceipts').doc(digest([identity.uid, identity.generation, channelGeneration ?? null, ...intent]));
  const fingerprint = digest([action, input.scheduleId, input.expectedRevision, ...mutableFields.map(key => input[key]?.trim())]);
  const saved = (await tx.get(receipt)).data();
  if (saved && saved.fingerprint !== fingerprint) fail(409, 'COMMAND_ID_CONFLICT');

  let schedule;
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
      await checkTarget(tx, team, conversation, c, schedule);
    } else {
      schedule = applyFields({ id, sharedBotId: host.sharedBotId, creator: identity, conversationId,
        sourceMessageId: host.messageId, sourceChangeId: source.changeId,
        ...(source.postId ? { postId: source.postId } : {}), ...(channelGeneration ? { channelGeneration } : {}) }, input);
      schedule.maintainer = await checkTarget(tx, team, conversation, c, schedule);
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
        await checkTarget(tx, team, conversation, c, schedule);
      }
      if (action === 'update' && !mutableFields.some(key => input[key] !== undefined)) fail(400, 'INVALID_INPUT');
      const next = applyFields(schedule, input);
      const nextRunAt = (action === 'update' || action === 'resume') ? chatCron(next.cron, next.timeZone).next(now) : undefined;
      if (disable) next.status = action === 'cancel' ? 'cancelled' : 'paused';
      if (action === 'resume') next.status = 'active';
      if (schedule.activeTaskId) {
        const task = await tx.get(team.collection('tasks').doc(schedule.activeTaskId));
        retireUnstarted(tx, task, next, now);
      }
      // Changes invalidate a pending occurrence admitted under an older revision.
      delete next.pendingFor;
      delete next.pendingRun;
      if (next.status === 'active') {
        next.nextRunAt = nextRunAt;
        next.dispatchAt = next.nextRunAt;
      } else {
        delete next.nextRunAt;
        delete next.dispatchAt;
      }
      schedule = { ...next, revision: schedule.revision + 1 };
      tx.set(ref, schedule);
    }
  }
  if (!saved) tx.create(receipt, { scheduleId: schedule.id, fingerprint });
  return { schedule: row(schedule, viewer) };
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

async function dispatchOne(tx, ref, store, now) {
  const chatRef = ref.parent.parent, team = chatRef.parent.parent;
  if (team?.parent.id !== 'teams' || chatRef.parent.id !== 'conversations') return;
  const [doc, root, chat] = await tx.getAll(ref, team, chatRef), schedule = doc.data();
  if (!schedule || schedule.status !== 'active' || schedule.dispatchAt > now) return;
  const cron = chatCron(schedule.cron, schedule.timeZone);
  const firstUnconsumed = schedule.pendingFor ?? schedule.nextRunAt;
  let scheduledFor = schedule.pendingFor;
  if (schedule.nextRunAt <= now) {
    scheduledFor = cron.latest(now);
    schedule.nextRunAt = cron.next(now);
  }
  if (scheduledFor === undefined) return;
  const creator = schedule.creator;
  const [member, source, task] = await tx.getAll(team.collection('members').doc(creator.uid),
    chatRef.collection('messages').doc(schedule.sourceMessageId),
    ...(schedule.activeTaskId ? [team.collection('tasks').doc(schedule.activeTaskId)] : []));
  let result;
  try {
    const c = chat.data();
    if (root.get('state') !== 'active' || !supported(c, root.get('kind')) || !c.memberUids.includes(creator.uid)
      || !c.participants.includes('user:' + creator.uid)) fail(403, 'CONVERSATION_REQUIRED');
    requireChannelGeneration(c, creator.uid, schedule.channelGeneration, fail);
    if (member.get('generation') !== creator.generation) fail(409, 'STALE_MEMBERSHIP');
    if (!sourceCurrent(source, schedule)) fail(403, 'SCHEDULE_SOURCE_CHANGED');
    await checkTarget(tx, team, chatRef, c, schedule);
    const state = task?.exists && taskView(task.data(), now).state;
    const busy = activeTaskStates.includes(state);
    if (!busy) delete schedule.activeTaskId;
    if (now - scheduledFor > catchupWindow) result = { state: 'skipped', reason: 'SCHEDULE_CATCHUP_EXPIRED' };
    else if (busy) result = { state: 'busy', reason: 'SCHEDULE_ALREADY_RUNNING' };
    else result = await store.enqueueScheduledOccurrence(tx, team, chat, schedule, scheduledFor, now);
  } catch (error) {
    // A schedule whose authority was revoked needs an explicit resolution. Database
    // or transport failures abort the transaction and can be retried safely.
    if (!(error instanceof LingxiDataError)) throw error;
    result = { state: 'paused', reason: error.code };
  }
  const attempt = { scheduledFor, ...result };
  if (result.state === 'skipped') {
    const reason = firstUnconsumed === scheduledFor || result.reason === 'SCHEDULE_CATCHUP_EXPIRED'
      ? result.reason : 'SCHEDULE_MISSED';
    recordMissed(schedule, cron, firstUnconsumed, scheduledFor, reason);
  } else if (firstUnconsumed < scheduledFor) {
    recordMissed(schedule, cron, firstUnconsumed, cron.latest(scheduledFor - minute), 'SCHEDULE_COALESCED');
  }
  delete schedule.pendingFor;
  delete schedule.pendingRun;
  const waiting = result.state === 'offline' || result.state === 'busy';
  if (waiting) {
    schedule.pendingRun = attempt;
    if (!schedule.lastRun || ['busy', 'offline'].includes(schedule.lastRun.state)) schedule.lastRun = attempt;
    else if (schedule.lastRun.taskId === task?.id && task?.exists) schedule.lastRun.state = taskView(task.data(), now).state;
  } else {
    schedule.lastRun = attempt;
  }
  switch (result.state) {
    case 'offline':
    case 'busy':
      schedule.pendingFor = scheduledFor;
      schedule.dispatchAt = Math.min(schedule.nextRunAt, (Math.floor(now / minute) + 1) * minute);
      break;
    case 'paused':
      retireUnstarted(tx, task, schedule, now);
      schedule.status = 'paused';
      schedule.revision++;
      delete schedule.nextRunAt;
      delete schedule.dispatchAt;
      break;
    case 'queued':
      schedule.activeTaskId = result.taskId;
      schedule.dispatchAt = schedule.nextRunAt;
      break;
    case 'skipped':
      schedule.dispatchAt = schedule.nextRunAt;
      break;
    default: throw new Error('Invalid chat schedule admission result');
  }
  tx.set(ref, schedule);
}

/** The indexed deadline includes both the next cron occurrence and any offline/busy retry. */
export async function dispatchChatSchedules(db, store, now = Date.now()) {
  const query = db.collectionGroup('chatSchedules').where('status', '==', 'active')
    .where('dispatchAt', '<=', now).orderBy('dispatchAt').limit(64);
  let cursor;
  const failures = [];
  for (let page = 0; page < 4; ++page) {
    const result = await (cursor ? query.startAfter(cursor) : query).get();
    await pooled(result.docs, async doc => {
      try { await db.runTransaction(tx => dispatchOne(tx, doc.ref, store, now)); }
      catch (error) { failures.push(error); }
    });
    if (result.size < 64) break;
    cursor = result.docs.at(-1);
  }
  if (failures.length) throw new AggregateError(failures, 'Chat schedule dispatch failed');
}
