import { createHash } from 'node:crypto';
import { FieldPath } from 'firebase-admin/firestore';
import { pooled } from './async-work.mjs';
import { channelGrant, requireChannelGeneration } from './team-duties.mjs';
import { mayPost, liveChannelPostRoot } from './channel-settings.mjs';
import { publishedInputPermits, sameMember, sharedBotPermits } from './team-execution-contract.mjs';
import { taskView } from './shared-bots.mjs';
import { LingxiDataError } from './data-error.mjs';
import { chatCron, dueChatScheduleSlot } from './chat-schedule-cron.mjs';

const minute = 60_000;
export const chatScheduleCatchupWindow = 24 * 60 * minute;
const pageSize = 20;
const maxWaitBackoff = 30 * minute;
const summaryFields = ['id', 'createdAt', 'conversationId', 'sharedBotId', 'creator', 'maintainer', 'maintainerSince', 'instructionAccess',
  'channelGeneration', 'title', 'cron',
  'timeZone', 'status', 'revision', 'nextRunAt', 'lastRun', 'pendingRun', 'lastMissed'];
const activeTaskStates = ['queued', 'running', 'waiting', 'awaiting_approval', 'needs_reconciliation'];
const mutableFields = ['title', 'prompt', 'cron', 'timeZone'];
const fail = (status, code) => { throw new LingxiDataError(status, code); };
const digest = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const supported = (c, teamKind) => c?.kind === 'bot_dm' || (c?.kind === 'channel' && teamKind !== 'pair');

/** The owner's host watches only active clocks and loads the prompt at admission. */
function hostPlan(schedule) {
  if (schedule?.status !== 'active') return null;
  const { id, conversationId, revision, clockVersion, cron, timeZone, nextRunAt, dispatchAt, pendingFor, quotaRevision, waitTaskId, maintainer } = schedule;
  return { id, conversationId, revision, clockVersion, cron, timeZone, nextRunAt, dispatchAt,
    ...(pendingFor === undefined ? {} : { pendingFor }), ...(quotaRevision === undefined ? {} : { quotaRevision }),
    ...(waitTaskId === undefined ? {} : { waitTaskId }),
    ownerUid: maintainer.uid, ownerGeneration: maintainer.generation, ownerSince: schedule.maintainerSince };
}

function updateHostPlan(tx, team, schedule) {
  const ref = team.collection('sharedBots').doc(schedule.sharedBotId).collection('chatScheduleFeed').doc(schedule.id);
  const plan = hostPlan(schedule);
  if (plan) tx.set(ref, plan);
  else tx.delete(ref);
}

function saveClock(tx, team, ref, schedule) {
  schedule.clockVersion++;
  tx.set(ref, schedule);
  updateHostPlan(tx, team, schedule);
}

function clearPending(schedule) {
  delete schedule.pendingFor;
  delete schedule.pendingRun;
  delete schedule.quotaRevision;
  delete schedule.waitTaskId;
  delete schedule.waitAttempts;
}

function rights(schedule, viewer) {
  const creator = schedule.creator.uid === viewer.identity.uid && schedule.creator.generation === viewer.identity.generation
    && schedule.channelGeneration === viewer.channelGeneration;
  return { canManage: creator && schedule.status !== 'cancelled',
    canDisable: (creator || viewer.moderator) && schedule.status !== 'cancelled' };
}

// Grant IDs rotate on publication and handover. Compare the original input
// identities and content, then check the viewer against today's policies.
const inputSource = grant => digest([grant.resourceId, grant.kind, grant.revision, grant.digest]);

function inputsCurrent(schedule, bot) {
  if (!bot) return false;
  const sources = new Set(bot.grants.map(inputSource));
  return schedule.instructionAccess.sources.every(source => sources.has(source));
}

function unavailableReason(schedule, bot, current = inputsCurrent(schedule, bot)) {
  if (!bot) return 'BOT_USE_REQUIRED';
  if (!sameMember(schedule.maintainer, bot.identity.maintainer) || schedule.maintainerSince !== (bot.lastHandoverRevision ?? 0))
    return 'SCHEDULE_MAINTAINER_CHANGED';
  if (!current) return 'SCHEDULE_INPUTS_CHANGED';
}

function mayReadInstruction(schedule, bot, { identity, channelGeneration }) {
  return Boolean(bot && sharedBotPermits(bot.identity, identity)
    && schedule.instructionAccess.readers.some(reader => sameMember(reader, identity))
    && (channelGeneration === undefined || schedule.instructionAccess.channelReaders?.some(reader =>
      reader.uid === identity.uid && reader.generation === channelGeneration))
    && bot.grants.every(grant => publishedInputPermits(grant, identity)));
}

function row(schedule, viewer, bot, task, resultText) {
  const { id, conversationId, sharedBotId, title, prompt, cron, timeZone, status, revision, nextRunAt, lastRun } = schedule;
  // A handover can mask a simultaneous input revocation in the displayed pause reason.
  const current = inputsCurrent(schedule, bot);
  const reason = unavailableReason(schedule, bot, current);
  const pauseReason = status === 'cancelled' ? undefined : reason;
  const mayRead = current && mayReadInstruction(schedule, bot, viewer);
  const { canManage, canDisable } = rights(schedule, viewer);
  return { id, conversationId, sharedBotId, creatorUid: schedule.creator.uid,
    title: mayRead ? title : '', prompt: mayRead ? prompt ?? '' : '', cron, timeZone,
    status: pauseReason ? 'paused' : status, revision, canManage: canManage && mayRead && !pauseReason, canDisable,
    ...(pauseReason ? { pauseReason } : {}),
    ...(!pauseReason && nextRunAt !== undefined ? { nextRunAt } : {}),
    ...(lastRun ? { lastRun: { ...lastRun, ...(task ? { state: taskView(task, viewer.now).state } : {}),
      ...(resultText ? { resultText } : {}) } } : {}),
    ...(!pauseReason && schedule.pendingRun ? { pendingRun: schedule.pendingRun } : {}),
    ...(schedule.lastMissed ? { lastMissed: schedule.lastMissed } : {}),
  };
}

async function checkTarget(tx, team, conversation, c, schedule, creatorDoc, verifiedBot, maintainerDoc) {
  const { creator, sharedBotId, postId } = schedule;
  if (!c.participants.includes('shared_bot:' + sharedBotId) || (c.kind === 'bot_dm' && c.sharedBotId !== sharedBotId)
    || (c.executionPolicy && !c.executionPolicy.targets.includes(sharedBotId))) fail(403, 'BOT_PARTICIPANT_REQUIRED');
  const bot = verifiedBot ?? (await tx.get(team.collection('sharedBots').doc(sharedBotId))).data();
  if (!bot || !sharedBotPermits(bot.identity, creator)) fail(403, 'BOT_USE_REQUIRED');
  if (schedule.maintainer) {
    const reason = unavailableReason(schedule, bot);
    if (reason) fail(409, reason);
    if (!mayReadInstruction(schedule, bot, { identity: creator, channelGeneration: schedule.channelGeneration })) fail(403, 'BOT_USE_REQUIRED');
  }
  const owner = bot.identity.maintainer;
  if ((owner.uid === creatorDoc?.id ? creatorDoc : maintainerDoc ?? await tx.get(team.collection('members').doc(owner.uid))).get('generation') !== owner.generation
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
    ['author.kind', 'author.sharedBotId', 'taskId', 'recalled', 'restrictedReply', 'text']);
  return values.map(schedule => {
    const task = scopedTask(schedule), message = messages.get(publishedReply(task));
    let resultText;
    if (message && !message.recalled && !message.restrictedReply && message.taskId === schedule.lastRun?.taskId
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
  const [results, bots] = await Promise.all([
    previews(tx, team, schedules.parent, values),
    host ? new Map([[host.sharedBotId, host.bot]])
      : readFields(tx, team.collection('sharedBots'), values.map(value => value.sharedBotId), ['identity', 'grants', 'lastHandoverRevision']),
  ]);
  return { schedules: values.map((schedule, index) =>
    row(schedule, viewer, bots.get(schedule.sharedBotId), results[index].task, results[index].resultText)), nextCursor };
}

/** Called inside the shared command transaction. Host scope is taken from its validated human task. */
export async function applyChatSchedule(tx, team, { identity, conversationId, channelGeneration, input, host, commandId, now, verified }) {
  if (team.parent.id !== 'teams') fail(403, 'SERVICE_SCOPE_UNSUPPORTED');
  const conversation = team.collection('conversations').doc(conversationId);
  const reader = verified?.reader ?? tx;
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

  let schedule, preview, bot;
  if (action === 'create') {
    if (!host) fail(403, 'SCHEDULE_HUMAN_REQUEST_REQUIRED');
    const source = (await reader.get(conversation.collection('messages').doc(host.messageId))).data();
    if (!source || source.recalled || source.author?.kind !== 'user' || source.author.uid !== identity.uid) fail(403, 'SCHEDULE_HUMAN_REQUEST_REQUIRED');
    // The original human instruction is the identity. A recovered model turn can
    // choose different wording or a different tool step for that same instruction.
    const id = digest(['chat-schedule', team.id, conversationId, identity.uid, identity.generation,
      channelGeneration, host.sharedBotId, host.messageId]);
    const ref = schedules.doc(id);
    schedule = (await tx.get(ref)).data();
    if (schedule) {
      bot = await checkTarget(reader, team, conversation, c, schedule, member, host.bot);
      [preview] = await previews(tx, team, conversation, [schedule]);
    } else {
      schedule = applyFields({ id, sharedBotId: host.sharedBotId, creator: identity, conversationId,
        sourceMessageId: host.messageId, sourceChangeId: source.changeId,
        ...(source.postId ? { postId: source.postId } : {}), ...(channelGeneration ? { channelGeneration } : {}) }, input);
      bot = await checkTarget(reader, team, conversation, c, schedule, member, host.bot);
      schedule.maintainer = bot.identity.maintainer;
      schedule.maintainerSince = bot.lastHandoverRevision ?? 0;
      schedule.instructionAccess = { readers: host.readers, sources: bot.grants.map(inputSource),
        ...(c.kind === 'channel' ? { channelReaders: host.channelReaders } : {}) };
      const nextRunAt = chatCron(schedule.cron, schedule.timeZone).next(now);
      schedule = { ...schedule, status: 'active', revision: 1, clockVersion: 1, nextRunAt, dispatchAt: nextRunAt, createdAt: now };
      tx.create(ref, schedule);
      updateHostPlan(tx, team, schedule);
    }
  } else {
    const ref = schedules.doc(input.scheduleId);
    schedule = (await tx.get(ref)).data();
    if (!schedule || (host && host.sharedBotId !== schedule.sharedBotId)) fail(404, 'SCHEDULE_NOT_FOUND');
    bot = host?.bot ?? (await tx.get(team.collection('sharedBots').doc(schedule.sharedBotId))).data();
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
        const source = await reader.get(conversation.collection('messages').doc(schedule.sourceMessageId));
        if (!sourceCurrent(source, schedule)) fail(403, 'SCHEDULE_SOURCE_CHANGED');
        bot = await checkTarget(reader, team, conversation, c, schedule, member, bot);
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
      clearPending(next);
      if (next.status === 'active') {
        next.nextRunAt = nextRunAt;
        next.dispatchAt = next.nextRunAt;
      } else {
        delete next.nextRunAt;
        delete next.dispatchAt;
      }
      schedule = { ...next, revision: schedule.revision + 1 };
      saveClock(tx, team, ref, schedule);
    } else [preview] = await previews(tx, team, conversation, [schedule]);
  }
  if (!saved) tx.create(receipt, { scheduleId: schedule.id, fingerprint });
  return { schedule: row(schedule, viewer, bot, preview?.task, preview?.resultText) };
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

// The task has not spent a permit. Quota retries can reopen the same occurrence.
export function deferScheduleQuota(tx, team, plan, task, now) {
  const schedule = plan.data(), scheduledFor = task.scheduledOccurrence.scheduledFor;
  clearPending(schedule);
  delete schedule.activeTaskId;
  schedule.lastRun = { scheduledFor, state: 'skipped', reason: 'REQUEST_QUOTA_EXCEEDED' };
  schedule.pendingFor = scheduledFor;
  schedule.quotaRevision = task.botRevision;
  const day = 86_400_000;
  schedule.dispatchAt = Math.min(now - now % day + day, chatScheduleDeadline(scheduledFor));
  saveClock(tx, team, plan.ref, schedule);
}

export async function failScheduledPreparation(tx, team, taskDoc, failure, now) {
  const task = taskDoc.data();
  if (!task.scheduledOccurrence || task.state !== 'queued' || task.epoch !== 0) return { state: task.state };
  if (task.deadline <= now) return { state: 'expired' };
  const ref = team.collection('conversations').doc(task.conversationId).collection('chatSchedules').doc(task.scheduledOccurrence.scheduleId);
  const schedule = (await tx.get(ref)).data();
  if (!schedule || schedule.sharedBotId !== task.sharedBotId || schedule.activeTaskId !== taskDoc.id
    || schedule.revision !== task.scheduleRevision || schedule.status !== 'active') fail(409, 'TASK_REVOKED');
  if (failure === 'retry') {
    if (schedule.lastRun?.taskId === taskDoc.id && schedule.lastRun.reason !== 'WORKSPACE_PREPARATION_RETRY')
      tx.update(ref, { 'lastRun.reason': 'WORKSPACE_PREPARATION_RETRY' });
    return { state: 'queued' };
  }
  retireUnstarted(tx, taskDoc, schedule, now, 'failed');
  schedule.lastRun = { ...schedule.lastRun, reason: 'WORKSPACE_PREPARATION_FAILED' };
  clearPending(schedule);
  schedule.status = 'paused';
  schedule.revision++;
  delete schedule.nextRunAt;
  delete schedule.dispatchAt;
  saveClock(tx, team, ref, schedule);
  return { state: 'failed' };
}

function retryDelay(attempts) {
  return Math.min(maxWaitBackoff, 2 ** Math.min(attempts - 1, 5) * minute);
}

/**
 * The owner's host hears only of the runs it ends itself. A run the service ends (a held reply approved, rejected or expired,
 * a cancellation) makes the plans of its Chat that waited for it due at once, through the feed the owner's clock watches.
 */
export async function wakeChatSchedulesOnTaskChange(db, teamId, taskId, before, after, now) {
  if (!before?.conversationId || !activeTaskStates.includes(before.state) || activeTaskStates.includes(after?.state)) return;
  const team = db.collection('teams').doc(teamId);
  const waiting = team.collection('conversations').doc(before.conversationId).collection('chatSchedules')
    .where('waitTaskId', '==', taskId).orderBy(FieldPath.documentId()).select().limit(pageSize);
  // Clock updates can remove rows from the query. Resume by ID only after the whole page settles.
  let afterId;
  for (;;) {
    const { docs } = await (afterId ? waiting.startAfter(afterId) : waiting).get();
    await pooled(docs, doc => db.runTransaction(async tx => {
      const schedule = (await tx.get(doc.ref)).data();
      if (schedule?.status !== 'active' || schedule.waitTaskId !== taskId || !(schedule.dispatchAt > now)) return;
      schedule.dispatchAt = now;
      saveClock(tx, team, doc.ref, schedule);
    }));
    if (docs.length < pageSize) return;
    afterId = docs.at(-1).id;
  }
}

/** Admission is driven by one authenticated host and one clock from its feed. */
export async function claimChatSchedule(tx, team, { store, bot, deployment, maintainer, payload, now, root }) {
  const chatRef = team.collection('conversations').doc(payload.conversationId);
  const ref = chatRef.collection('chatSchedules').doc(payload.scheduleId);
  const [doc, chat] = await tx.getAll(ref, chatRef);
  const schedule = doc.data();
  if (!schedule || schedule.sharedBotId !== bot.identity.sharedBotId
    || !sameMember(schedule.maintainer, bot.identity.maintainer)
    || schedule.maintainerSince !== (bot.lastHandoverRevision ?? 0)) return { plan: null, now };
  const current = taskId => ({ plan: hostPlan(schedule), clockVersion: schedule.clockVersion, now, ...(taskId ? { taskId } : {}) });
  if (schedule.status !== 'active' || schedule.revision !== payload.expectedRevision || schedule.clockVersion !== payload.expectedClockVersion)
    return current();
  const reconsiderQuota = schedule.quotaRevision !== undefined && schedule.quotaRevision !== bot.identity.revision;
  let releasedLock, releasedActive;
  if (!reconsiderQuota && schedule.dispatchAt > now) {
    if (!schedule.waitTaskId || schedule.waitTaskId !== payload.releasedTaskId) return current();
    releasedLock = await tx.get(team.collection('chatExecutionLocks').doc(digest([schedule.sharedBotId, chat.id])));
    if (releasedLock.get('taskId') === schedule.waitTaskId && releasedLock.get('until') > now) return current();
    if (schedule.waitTaskId === schedule.activeTaskId) {
      releasedActive = await tx.get(team.collection('tasks').doc(schedule.activeTaskId));
      const active = releasedActive.data();
      if (active && activeTaskStates.includes(taskView(active, now).state)) return current();
    }
  }
  let cron;
  const calendar = () => cron ??= chatCron(schedule.cron, schedule.timeZone);
  const scheduledFor = dueChatScheduleSlot(reconsiderQuota || releasedLock ? { ...schedule, dispatchAt: now } : schedule, now, calendar);
  if (scheduledFor !== payload.scheduledFor) return current();
  let firstUnconsumed = schedule.pendingFor ?? schedule.nextRunAt;
  if (schedule.nextRunAt <= now) schedule.nextRunAt = calendar().next(now);
  const save = taskId => {
    saveClock(tx, team, ref, schedule);
    return current(taskId);
  };
  if (scheduledFor === null) {
    const task = releasedActive ?? (schedule.activeTaskId ? await tx.get(team.collection('tasks').doc(schedule.activeTaskId)) : undefined);
    if (task?.exists && taskView(task.data(), now).state === 'expired'
      && retireUnstarted(tx, task, schedule, now, 'expired')) {
      const slot = task.get('scheduledOccurrence.scheduledFor');
      if (Number.isSafeInteger(slot)) recordMissed(schedule, calendar(), slot, slot, 'SCHEDULE_CATCHUP_EXPIRED');
    }
    schedule.dispatchAt = schedule.nextRunAt;
    clearPending(schedule);
    return save();
  }
  const creator = schedule.creator;
  const creatorMaintainsBot = creator.uid === maintainer.id;
  const [source, ...related] = await tx.getAll(
    chatRef.collection('messages').doc(schedule.sourceMessageId),
    ...(!creatorMaintainsBot ? [team.collection('members').doc(creator.uid)] : []),
    ...(schedule.activeTaskId && !releasedActive ? [team.collection('tasks').doc(schedule.activeTaskId)] : []));
  const [member, prior] = creatorMaintainsBot ? [maintainer, related[0]] : related;
  const task = releasedActive ?? prior;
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
    await checkTarget(tx, team, chatRef, c, schedule, member, bot, maintainer);
    if (now >= chatScheduleDeadline(scheduledFor)) result = { state: 'skipped', reason: 'SCHEDULE_CATCHUP_EXPIRED' };
    else if (activeTaskStates.includes(taskState) && !canReplace)
      result = { state: 'busy', reason: 'SCHEDULE_ALREADY_RUNNING', waitTaskId: task.id };
    else result = await store.enqueueScheduledOccurrence(tx, team, chat, schedule, scheduledFor, now, bot, deployment, releasedLock);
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
  const { retryAt, waitTaskId, ...outcome } = result;
  const attempt = { scheduledFor, ...outcome };
  if (result.state === 'skipped' && !retryAt) {
    const reason = firstUnconsumed === scheduledFor || result.reason === 'SCHEDULE_CATCHUP_EXPIRED'
      ? result.reason : 'SCHEDULE_MISSED';
    recordMissed(schedule, calendar(), firstUnconsumed, scheduledFor, reason);
  } else if (firstUnconsumed < scheduledFor) {
    recordMissed(schedule, calendar(), firstUnconsumed, calendar().latest(scheduledFor - minute), 'SCHEDULE_COALESCED');
  }
  const waiting = result.state === 'offline' || result.state === 'busy';
  const attempts = waiting ? (schedule.waitAttempts ?? 0) + 1 : 0;
  clearPending(schedule);
  if (waiting) {
    schedule.pendingRun = attempt;
    if (!schedule.lastRun || ['busy', 'offline'].includes(schedule.lastRun.state)) schedule.lastRun = attempt;
    else if (schedule.lastRun.taskId === task?.id && task?.exists && !expiry && !replaced) schedule.lastRun.state = taskState;
  } else {
    schedule.lastRun = attempt;
  }
  switch (outcome.state) {
    case 'offline':
    case 'busy':
      schedule.pendingFor = scheduledFor;
      schedule.waitAttempts = attempts;
      if (waitTaskId) schedule.waitTaskId = waitTaskId;
      schedule.dispatchAt = Math.min(retryAt ?? Infinity, chatScheduleDeadline(scheduledFor),
        now + retryDelay(attempts));
      break;
    case 'paused':
      // An expired occurrence was already retired as expired above.
      if (!expiry) retireUnstarted(tx, task, schedule, now);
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
      schedule.dispatchAt = schedule.nextRunAt;
      break;
    default: throw new Error('Invalid chat schedule admission result');
  }
  return save(outcome.state === 'queued' ? outcome.taskId : undefined);
}
