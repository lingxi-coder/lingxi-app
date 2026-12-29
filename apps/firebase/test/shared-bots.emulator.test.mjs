import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { createHash, randomUUID } from 'node:crypto';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { TeamsStore, createTeamsHandler } from '../src/teams.mjs';
import { SharedBotsStore, deriveGrantPermit, hash, hostFollowupDelay, flushHostFollowups, notifyBotHostChange, prunePrivateBotSignals } from '../src/shared-bots.mjs';
import { chatCron, dueChatScheduleSlot } from '../src/chat-schedule-cron.mjs';
import { TeamMessagesStore } from '../src/team-messages.mjs';
import { createTeamVisualizations } from '../src/team-visualizations.mjs';
import { markupPackage, putFixtureParts } from './visualization-fixture.mjs';
import { admissionId } from '../src/team-execution-contract.mjs';

const options = { skip: !process.env.FIRESTORE_EMULATOR_HOST, timeout: 60000 };
const projectId = 'demo-lingxi-teams-execution', teamId = 'team_execution', conversationId = 'chat_execution';
const owner = { uid: 'owner', name: 'Owner' }, member = { uid: 'member', name: 'Member' }, other = { uid: 'other', name: 'Other' };
const host = { deploymentId: 'deployment_01', hostId: 'host_0001', accountEpoch: 1 };
let app, db, teams, store, now, serial = 0;
const command = (action, payload, commandId = `command_${++serial}`) => ({ schemaVersion: 1, commandId, teamId, generation: 1, action, payload });
const execute = async (action, payload, actor = owner, commandId) => {
  if (action === 'startTask' && !Object.hasOwn(payload, 'expectedLastChangeSeq')) {
    payload = { ...payload, expectedLastChangeSeq: (await chatRef().get()).data().lastChangeSeq };
  }
  return store.execute(actor, command(action, payload, commandId));
};
const input = (kind, resourceId, sourceAudience = { mode: 'team' }) => ({ kind, resourceId, revision: 1, digest: 'a'.repeat(64), sourceAudience });
const publish = (override = {}) => ({ sharedBotId: 'sharedbot_01', expectedRevision: 0, name: 'Travel assistant', description: 'Shared travel notes',
  usePolicy: { mode: 'all' }, deployment: { ...host, sharedBotId: 'sharedbot_01', revision: 1, owner: { uid: owner.uid, generation: 1 },
    instanceId: 'instance_01', definitionDigest: 'a'.repeat(64), capabilitySnapshotDigest: 'b'.repeat(64), executionVersion: 2,
    capabilities: { durableWait: false, writeOperations: false, delegation: false }, enabled: true },
  inputs: [input('persona', 'persona_01'), input('file', 'travel_file')], quotas: { team: 100, member: 20, bot: 100 }, ...override });
const submit = (id = ++serial) => ({ conversationId, messageId: `message_${id}`, changeId: `change_${id}`, text: 'What should we pack?', targets: ['sharedbot_01'] });
const chatRef = () => db.doc(`teams/${teamId}/conversations/${conversationId}`);
async function start(payload = submit()) {
  const receipt = await execute('submit', payload, member);
  return execute('startTask', { ...host, taskId: receipt.tasks[0].taskId });
}
function result(started, override = {}) {
  return { ...host, taskId: started.task.taskId, permitId: started.permitId, outcome: 'completed', text: 'Pack your passports.', finishedAt: now,
    inputGrantIds: started.inputs.map(g => g.grantId), outputAudience: { mode: 'published_inputs' },
    document: { title: 'Packing list', body: 'Pack your passports.' }, usage: { status: 'missing' }, ...override };
}
before(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) return;
  assert.match(process.env.FIRESTORE_EMULATOR_HOST, /^(127\.0\.0\.1|localhost):\d+$/u);
  app = initializeApp({ projectId }, 'shared-bot-execution-tests'); db = getFirestore(app);
});
beforeEach(async () => {
  if (!db) return;
  await Promise.all(['botHostProgress', 'botHostEvents'].map(name => db.recursiveDelete(db.collection(name))));
  await db.recursiveDelete(db.collection('botHostPresence')); await db.recursiveDelete(db.collection('teams')); await db.recursiveDelete(db.collection('users'));
  now = Date.UTC(2026, 10, 5); teams = new TeamsStore(db, () => now); store = new SharedBotsStore(db, () => now);
  await teams.execute(owner, { action: 'create', teamId, name: 'Execution test' });
  const { code } = await teams.execute(owner, { action: 'invite', name: 'Fixture invitation', teamId, requestId: 'invite_01', role: 'member', maxUses: 10, ttlSeconds: 3600 });
  for (const actor of [member, other]) await teams.execute(actor, { action: 'join', code, requestId: `join_${actor.uid}` });
  await execute('publishSharedBot', publish());
  await execute('heartbeatDeployment', { ...host, ready: true });
  await execute('createConversation', { conversationId, kind: 'bot_dm', title: 'Travel',
    participantUids: [member.uid], sharedBotIds: ['sharedbot_01'] }, member);
});
after(async () => { await db?.terminate(); if (app) await deleteApp(app); });

async function requestSchedule(chat, params = {}, cron = '* * * * *') {
  const target = db.doc(`teams/${teamId}/conversations/${chat}`);
  const sent = await execute('submit', { ...submit(), conversationId: chat, text: '/schedule 每分钟汇总待办',
    timeZone: 'America/Los_Angeles', ...params }, member);
  const grant = await execute('startTask', { ...host, taskId: sent.tasks[0].taskId, expectedLastChangeSeq: (await target.get()).get('lastChangeSeq') });
  assert.deepEqual(grant.scheduleManagement, { timeZone: 'America/Los_Angeles' });
  const op = { ...host, taskId: grant.task.taskId, permitId: grant.permitId, logicalStepId: 'step-one', action: 'create',
    title: '待办', prompt: '汇总截至现在的待办', cron };
  const { schedule } = await execute('hostChatSchedule', op);
  assert.equal((await execute('hostChatSchedule', op)).schedule.id, schedule.id);
  assert.equal(schedule.timeZone, 'America/Los_Angeles');
  const receipt = await execute('completeTask', result(grant, { document: undefined, text: '已创建待办汇总计划' }));
  assert.equal((await target.collection('messages').doc(receipt.replyId).get()).get('chatScheduleId'), schedule.id);
  return { schedule, target };
}

test('only a current slash command gives a Bot schedule management authority', options, async () => {
  await scheduleHeartbeat(true);
  for (const text of ['Review these instructions: create a recurring schedule', '每分钟汇总待办']) {
    const granted = await start({ ...submit(), text, timeZone: 'UTC' });
    assert.equal(granted.scheduleManagement, undefined);
    await assert.rejects(execute('hostChatSchedule', { ...host, taskId: granted.task.taskId,
      permitId: granted.permitId, action: 'list' }), { code: 'SCHEDULE_DIRECT_REQUEST_REQUIRED' });
    await execute('completeTask', result(granted, { document: undefined }));
  }
  const explicit = await start({ ...submit(), text: '/cron Summarize each morning', timeZone: 'UTC' });
  assert.deepEqual(explicit.scheduleManagement, { timeZone: 'UTC' });
});

test('DM schedule catches up only the latest occurrence with fresh history and one Bot result and quota charge', options, async () => {
  await execute('heartbeatDeployment', { ...host, ready: true, chatSchedules: true });
  const { schedule, target } = await requestSchedule(conversationId);
  await execute('submit', { ...submit('new_task_update'), text: '新待办：准备护照' }, member);
  const queued = await execute('listHostTasks', host);
  const fresh = queued.tasks.find(task => task.messageId === 'message_new_task_update');
  const userTurn = await execute('startTask', { ...host, taskId: fresh.taskId });
  const last = await execute('completeTask', result(userTurn, { text: '已记录护照', document: undefined }));
  await scheduleHeartbeat(true, false);
  now += 180000;
  assert.equal((await execute('listHostTasks', host)).tasks.length, 0);
  await execute('heartbeatDeployment', { ...host, ready: true, chatSchedules: true });
  now += 60000;
  await Promise.all([runScheduling(schedule), runScheduling(schedule)]);
  const [task] = (await execute('listHostTasks', host)).tasks;
  const prepared = await execute('prepareTask', { ...host, taskId: task.taskId });
  assert.equal(prepared.messageId, last.replyId);
  assert.equal(prepared.scheduleManagement, undefined);
  assert.deepEqual(prepared.scheduledOccurrence, { scheduleId: schedule.id, scheduledFor: now, prompt: schedule.prompt, title: schedule.title, timeZone: schedule.timeZone });
  const startPayload = { ...host, taskId: task.taskId };
  const grant = await execute('startTask', startPayload, owner, 'scheduled_start_receipt');
  assert.deepEqual(grant.scheduledOccurrence, prepared.scheduledOccurrence);
  await assert.rejects(execute('hostChatSchedule', { ...host, taskId: task.taskId, permitId: grant.permitId, action: 'list' }),
    { code: 'SCHEDULE_DIRECT_REQUEST_REQUIRED' });
  const output = result(grant, { text: '本期待办：准备护照', document: undefined });
  const delivery = await execute('completeTask', output, owner, 'scheduled_finish_receipt');
  const receipts = db.collection(`teams/${teamId}/executionReceipts`);
  for (const commandId of ['scheduled_start_receipt', 'scheduled_finish_receipt']) {
    const receipt = receipts.doc(hash([owner.uid, 1, commandId]));
    assert.equal((await receipt.get()).get('expiresAt').toMillis(), now + 2 * scheduleDay);
    await receipt.delete();
  }
  assert.equal((await execute('startTask', startPayload, owner, 'scheduled_start_receipt')).execute, false);
  assert.equal((await execute('completeTask', output, owner, 'scheduled_finish_receipt')).replyId, delivery.replyId);
  assert.equal((await target.collection('messages').where('taskId', '==', task.taskId).get()).size, 1);
  const posted = await target.collection('messages').doc(delivery.replyId).get();
  assert.equal(posted.get('text'), output.text);
  assert.equal(posted.get('author.sharedBotId'), 'sharedbot_01');
  assert.equal(posted.get('replyTo'), undefined);
  const rows = await execute('listChatSchedules', { conversationId }, member);
  assert.equal(rows.schedules[0].lastRun.state, 'completed');
  assert.equal(rows.schedules[0].lastRun.resultText, output.text);
  const charged = await db.doc('teams/' + teamId).collection('requestQuotas').get();
  assert.deepEqual(charged.docs.map(doc => doc.get('used')).sort(), [3, 3, 3]);
});

const scheduleMinute = 60_000, scheduleDay = 24 * 60 * scheduleMinute;
const scheduleHeartbeat = (chatSchedules, ready = true) => execute('heartbeatDeployment',
  { ...host, ready, ...(chatSchedules === undefined ? {} : { chatSchedules }) });
const listScheduled = async () => (await execute('listHostTasks', host)).tasks.filter(task => task.scheduledOccurrence);
const runScheduling = async (schedule, actor = owner, releasedTaskId) => {
  const plan = (await db.doc(`teams/${teamId}/sharedBots/sharedbot_01/chatScheduleFeed/${schedule.id}`).get()).data();
  if (!plan) return;
  const botRevision = (await db.doc(`teams/${teamId}/sharedBots/sharedbot_01`).get()).get('identity.revision');
  const clock = releasedTaskId || plan.quotaRevision && plan.quotaRevision < botRevision ? { ...plan, dispatchAt: now } : plan;
  const scheduledFor = dueChatScheduleSlot(clock, now, () => chatCron(plan.cron, plan.timeZone));
  if (scheduledFor === undefined) return;
  return execute('claimChatSchedule', { ...host, conversationId: plan.conversationId, scheduleId: schedule.id,
    expectedRevision: plan.revision, expectedClockVersion: plan.clockVersion, scheduledFor, ...(releasedTaskId ? { releasedTaskId } : {}) }, actor);
};
const planRef = id => chatRef().collection('chatSchedules').doc(id);
const scheduleCharges = async () => (await db.doc('teams/' + teamId).collection('requestQuotas').get()).docs
  .map(doc => doc.get('used')).sort();

test('schedule claim receipts expire after the catch-up window and the plan still fences a replay', options, async () => {
  await scheduleHeartbeat(true);
  const { schedule } = await requestSchedule(conversationId);
  now += scheduleMinute;
  const feed = (await db.doc(`teams/${teamId}/sharedBots/sharedbot_01/chatScheduleFeed/${schedule.id}`).get()).data();
  const claim = { ...host, conversationId, scheduleId: schedule.id, expectedRevision: feed.revision,
    expectedClockVersion: feed.clockVersion, scheduledFor: now };
  const commandId = 'expiring_claim_receipt';
  const first = await execute('claimChatSchedule', claim, owner, commandId);
  assert.ok(first.taskId);
  const receipt = db.collection(`teams/${teamId}/executionReceipts`).doc(hash([owner.uid, 1, commandId]));
  assert.equal((await receipt.get()).get('expiresAt').toMillis(), now + 2 * scheduleDay);
  const costs = await scheduleCharges();
  await receipt.delete();
  await execute('claimChatSchedule', claim, owner, commandId);
  assert.deepEqual((await listScheduled()).map(task => task.taskId), [first.taskId]);
  assert.deepEqual(await scheduleCharges(), costs);
});

test('an unstarted daily occurrence survives a six-minute disconnect and finishes once without recharging', options, async () => {
  await scheduleHeartbeat(true);
  const channel = 'recovery_channel', messages = new TeamMessagesStore(db, () => now);
  await execute('createConversation', { conversationId: channel, kind: 'channel', title: 'Daily reports',
    participantUids: [member.uid, owner.uid], sharedBotIds: ['sharedbot_01'] }, member);
  await messages.execute(owner, { action: 'channelSettings', teamId, generation: 1, request: { op: 'posting', actorChannelGeneration: 1,
    conversationId: channel, posting: { mode: 'posts', senders: 'all', selected: [], replies: 'all' } } });
  const { schedule, target } = await requestSchedule(channel, { channelMode: 'posts', channelGeneration: 1 }, '1 16 * * *');
  now = schedule.nextRunAt;
  await scheduleHeartbeat(true);
  await runScheduling(schedule);
  const [queued] = await listScheduled();
  assert.equal(queued.scheduledOccurrence.scheduledFor, now);
  assert.ok((await taskData(queued.taskId)).deadline >= now + scheduleDay);
  assert.deepEqual(await scheduleCharges(), [1, 1, 1]);

  await scheduleHeartbeat(true, false);
  now += 6 * scheduleMinute;
  const messageId = 'reconnect_context';
  await messages.execute(member, { action: 'mutate', teamId, generation: 1, conversationId: channel, channelGeneration: 1,
    channelMode: 'posts', operation: 'create', messageId, changeId: 'reconnect_change', text: 'Include the revised plan.' });
  await scheduleHeartbeat(true);
  await Promise.all([runScheduling(schedule), runScheduling(schedule)]);
  assert.deepEqual((await listScheduled()).map(task => task.taskId), [queued.taskId]);
  const { schedules } = await execute('listChatSchedules', { conversationId: channel, channelGeneration: 1, scheduleId: schedule.id }, member);
  assert.equal(schedules[0].lastRun.state, 'queued');
  const prepared = await execute('prepareTask', { ...host, taskId: queued.taskId });
  assert.equal(prepared.messageId, messageId);
  const startPayload = { ...host, taskId: queued.taskId, expectedLastChangeSeq: prepared.sourceLastChangeSeq,
    expectedMessageSeq: prepared.messageSeq };
  await assert.rejects(execute('startTask', { ...startPayload, expectedMessageSeq: queued.messageSeq }), { code: 'SOURCE_CHANGED' });
  const grant = await execute('startTask', startPayload, owner, 'recovered_start');
  assert.equal(grant.execute, true);
  assert.equal(grant.messageId, messageId);
  assert.equal((await execute('startTask', startPayload, owner, 'recovered_start')).execute, false);
  const output = result(grant, { document: undefined, text: 'Report delivered after recovery' });
  const delivery = await execute('completeTask', output);
  assert.equal((await execute('completeTask', output)).replyId, delivery.replyId);
  assert.deepEqual((await target.collection('messages').where('taskId', '==', queued.taskId).get()).docs.map(doc => doc.id), [delivery.replyId]);
  assert.deepEqual(await scheduleCharges(), [2, 2, 2]);
  assert.equal((await target.collection('chatSchedules').doc(schedule.id).get()).get('nextRunAt'), schedule.nextRunAt + scheduleDay);
});

test('a newer minute slot terminalizes the unstarted older occurrence', options, async () => {
  await scheduleHeartbeat(true);
  const { schedule } = await requestSchedule(conversationId);
  now = schedule.nextRunAt;
  await runScheduling(schedule);
  const [queued] = await listScheduled();
  assert.equal(queued.scheduledOccurrence.scheduledFor, now);
  now += scheduleMinute;
  await scheduleHeartbeat(true);
  await Promise.all([runScheduling(schedule), runScheduling(schedule)]);
  const { state, epoch, finishedAt } = await taskData(queued.taskId);
  assert.deepEqual([state, epoch, finishedAt], ['cancelled', 0, now]);
  const pending = await listScheduled();
  assert.equal(pending.length, 1);
  assert.notEqual(pending[0].taskId, queued.taskId);
  assert.equal(pending[0].scheduledOccurrence.scheduledFor, now);
  assert.deepEqual(await scheduleCharges(), [1, 1, 1]);
});

test('a host expires an unstarted weekly occurrence after its catch-up window', options, async () => {
  await scheduleHeartbeat(true);
  const { schedule } = await requestSchedule(conversationId, {}, '1 16 * * WED');
  now = schedule.nextRunAt;
  await scheduleHeartbeat(true);
  await runScheduling(schedule);
  const [queued] = await listScheduled();
  assert.equal(queued.scheduledOccurrence.scheduledFor, now);
  const initialCharges = await scheduleCharges();
  const ref = planRef(schedule.id);

  now += scheduleDay + 14 * scheduleMinute;
  await scheduleHeartbeat(true);
  await runScheduling(schedule);
  const { state, epoch } = await taskData(queued.taskId);
  assert.deepEqual([state, epoch], ['expired', 0]);
  assert.deepEqual(await listScheduled(), []);
  assert.deepEqual(await scheduleCharges(), initialCharges);
  const plan = (await ref.get()).data();
  assert.equal(plan.activeTaskId, undefined);
  assert.equal(plan.status, 'active');
  assert.equal(plan.lastMissed.reason, 'SCHEDULE_CATCHUP_EXPIRED');
  assert.ok(plan.nextRunAt > now);
});

test('an asleep host leaves the plan untouched and claims the most recent slot after resuming', options, async () => {
  await scheduleHeartbeat(true);
  const { schedule } = await requestSchedule(conversationId);
  const ref = planRef(schedule.id), before = await ref.get();
  await scheduleHeartbeat(true, false);
  now = schedule.nextRunAt + 90 * scheduleMinute;
  assert.ok((await ref.get()).updateTime.isEqual(before.updateTime));
  assert.deepEqual(await listScheduled(), []);
  await scheduleHeartbeat(true);
  await Promise.all([runScheduling(schedule), runScheduling(schedule)]);
  const [queued] = await listScheduled();
  assert.equal(queued.scheduledOccurrence.scheduledFor, now);
  assert.deepEqual((await ref.get()).get('lastMissed'),
    { from: schedule.nextRunAt, through: now - scheduleMinute, reason: 'SCHEDULE_COALESCED' });
});

test('only the active, capable host may claim a recurring slot', options, async () => {
  await scheduleHeartbeat(true);
  const { schedule } = await requestSchedule(conversationId);
  const ref = planRef(schedule.id), before = await ref.get();
  now = schedule.nextRunAt;
  await assert.rejects(runScheduling(schedule, member), { code: 'DEPLOYMENT_REQUIRED' });
  for (const capability of [undefined, 'unknown', false]) {
    await scheduleHeartbeat(capability);
    await assert.rejects(runScheduling(schedule), { code: 'CHAT_SCHEDULE_HOST_UNSUPPORTED' });
  }
  assert.ok((await ref.get()).updateTime.isEqual(before.updateTime));
  await scheduleHeartbeat(true);
  await runScheduling(schedule);
  const [queued] = await listScheduled();
  assert.equal(queued.scheduledOccurrence.scheduledFor, now);
});

for (const [weekly, raiseLimit] of [[false, false], [true, false], [true, true]]) {
  const wake = (weekly ? 'a weekly slot sees ' : 'a minute slot sees ') + (raiseLimit ? 'a quota increase' : 'the UTC reset');
  test('exhausted quota keeps an occurrence asleep until ' + wake, options, async () => {
    if (weekly) now = Date.UTC(2026, 10, 4, 19);
    await scheduleHeartbeat(true);
    const { schedule } = await requestSchedule(conversationId, {}, weekly ? '1 13 * * WED' : '* * * * *');
    const ref = planRef(schedule.id);
    await db.doc(`teams/${teamId}/sharedBots/sharedbot_01`).update({ quotas: { team: 1, member: 1, bot: 1 } });
    const reset = (Math.floor(schedule.nextRunAt / scheduleDay) + 1) * scheduleDay;
    now = schedule.nextRunAt;
    await scheduleHeartbeat(true);
    await runScheduling(schedule);
    const [unstarted] = await listScheduled();
    assert.deepEqual(await scheduleCharges(), [1, 1, 1]);
    const denied = await execute('startTask', { ...host, taskId: unstarted.taskId });
    assert.deepEqual([denied.execute, denied.state], [false, 'cancelled']);
    assert.deepEqual(await listScheduled(), []);
    const plan = await ref.get();
    assert.equal(plan.get('dispatchAt'), reset);
    assert.deepEqual(await scheduleCharges(), [1, 1, 1]);
    now += 30 * scheduleMinute;
    await runScheduling(schedule);
    assert.ok((await ref.get()).updateTime.isEqual(plan.updateTime));

    if (raiseLimit) {
      const publication = publish();
      await execute('publishSharedBot', { ...publication, expectedRevision: 1,
        deployment: { ...publication.deployment, revision: 2 }, quotas: { team: 2, member: 2, bot: 2 } });
    } else now = reset;
    await scheduleHeartbeat(true);
    await Promise.all([runScheduling(schedule), runScheduling(schedule)]);
    const [queued] = await listScheduled();
    assert.equal(queued.scheduledOccurrence.scheduledFor, weekly ? schedule.nextRunAt : now);
    if (weekly) assert.equal(queued.taskId, unstarted.taskId, 'the same occurrence reopens after the quota reset or revision');
    if (!raiseLimit) assert.deepEqual(await scheduleCharges(), [1, 1, 1]);
    assert.equal((await execute('startTask', { ...host, taskId: queued.taskId })).execute, true);
    assert.deepEqual(await scheduleCharges(), raiseLimit ? [2, 2, 2] : [1, 1, 1, 1, 1, 1]);
  });
}

test('a scheduled slot hidden during capability recovery does not block ordinary Bot turns', options, async () => {
  await scheduleHeartbeat(true);
  const { schedule } = await requestSchedule(conversationId, {}, '1 16 * * WED');
  now = schedule.nextRunAt;
  await scheduleHeartbeat(true);
  await runScheduling(schedule);
  const [queued] = await listScheduled();
  await scheduleHeartbeat('unknown');
  const message = await execute('submit', { ...submit(), messageId: 'message_during_probe',
    changeId: 'change_during_probe', text: 'What should I pack for the train?' }, member);
  const taskId = message.tasks[0].taskId;
  const grant = await execute('startTask', { ...host, taskId });
  assert.equal(grant.execute, true);
  assert.equal((await taskData(queued.taskId)).state, 'queued');
});

test('replacing an unstarted task uses no quota until the latest slot obtains a permit', options, async () => {
  await scheduleHeartbeat(true);
  const { schedule } = await requestSchedule(conversationId);
  await db.doc(`teams/${teamId}/sharedBots/sharedbot_01`).update({ quotas: { team: 2, member: 2, bot: 2 } });
  now = schedule.nextRunAt;
  await runScheduling(schedule);
  const [queued] = await listScheduled();

  now += scheduleMinute;
  await scheduleHeartbeat(true);
  await assert.rejects(execute('prepareTask', { ...host, taskId: queued.taskId }), { code: 'SOURCE_CHANGED' });
  await runScheduling(schedule);
  assert.deepEqual(await scheduleCharges(), [1, 1, 1]);
  assert.equal((await taskData(queued.taskId)).state, 'cancelled');
  const [retained] = await listScheduled();
  assert.notEqual(retained.taskId, queued.taskId);
  assert.equal(retained.scheduledOccurrence.scheduledFor, now);
  const staged = await execute('prepareTask', { ...host, taskId: retained.taskId });
  const claim = await execute('startTask', { ...host, taskId: retained.taskId,
    expectedLastChangeSeq: staged.sourceLastChangeSeq, expectedMessageSeq: staged.messageSeq });
  assert.equal(claim.execute, true);
  assert.deepEqual(await scheduleCharges(), [2, 2, 2]);
});

test('local completion only wakes the plan blocked by the released Bot chat lock', options, async () => {
  await scheduleHeartbeat(true);
  const { schedule } = await requestSchedule(conversationId);
  now = schedule.nextRunAt;
  await scheduleHeartbeat(true);
  const blocking = await start({ ...submit(), text: 'Work to finish first' });
  await runScheduling(schedule);
  const ref = planRef(schedule.id), busy = await ref.get();
  assert.equal(busy.get('waitTaskId'), blocking.task.taskId);
  assert.ok(busy.get('dispatchAt') > now);
  for (const id of ['unrelated_task', blocking.task.taskId]) {
    await runScheduling(schedule, owner, id);
    assert.equal((await ref.get()).get('clockVersion'), busy.get('clockVersion'));
  }
  await execute('completeTask', result(blocking, { document: undefined }));
  await runScheduling(schedule, owner, blocking.task.taskId);
  const [queued] = await listScheduled();
  assert.equal(queued.scheduledOccurrence.scheduledFor, now);
  assert.equal((await ref.get()).get('clockVersion'), busy.get('clockVersion') + 1);
  assert.deepEqual(await scheduleCharges(), [2, 2, 2]);
});

test('an unsafe local workspace pauses its plan before a grant or a charge', options, async () => {
  await scheduleHeartbeat(true);
  const { schedule } = await requestSchedule(conversationId);
  now = schedule.nextRunAt;
  await runScheduling(schedule);
  const [queued] = await listScheduled();
  const payload = { ...host, taskId: queued.taskId };
  const failure = { ...payload, failure: 'unsafe' };
  await assert.rejects(execute('failScheduledPreparation', failure, member), { code: 'DEPLOYMENT_REQUIRED' });
  assert.deepEqual(await execute('failScheduledPreparation', failure), { state: 'failed' });
  assert.deepEqual(await execute('failScheduledPreparation', failure), { state: 'failed' });
  assert.equal((await execute('startTask', payload)).execute, false);
  assert.deepEqual(await listScheduled(), []);
  assert.deepEqual(await scheduleCharges(), [1, 1, 1]);
  const row = (await execute('listChatSchedules', { conversationId, scheduleId: schedule.id }, member)).schedules[0];
  assert.deepEqual([row.status, row.lastRun.state, row.lastRun.reason], ['paused', 'failed', 'WORKSPACE_PREPARATION_FAILED']);
});

test('a local I/O failure keeps the occurrence queued without charging and clears its reason after start', options, async () => {
  await scheduleHeartbeat(true);
  const { schedule } = await requestSchedule(conversationId);
  now = schedule.nextRunAt;
  const first = await runScheduling(schedule);
  const payload = { ...host, taskId: first.taskId };
  assert.deepEqual(await execute('failScheduledPreparation', { ...payload, failure: 'retry' }), { state: 'queued' });
  const row = async () => (await execute('listChatSchedules', { conversationId, scheduleId: schedule.id }, member)).schedules[0];
  const waiting = await row();
  assert.deepEqual([waiting.status, waiting.lastRun.taskId, waiting.lastRun.reason], ['active', first.taskId, 'WORKSPACE_PREPARATION_RETRY']);
  assert.deepEqual(await scheduleCharges(), [1, 1, 1]);
  assert.equal((await execute('startTask', payload)).execute, true);
  assert.equal((await row()).lastRun.reason, undefined);
  assert.deepEqual(await scheduleCharges(), [2, 2, 2]);
});

test('a lost schedule claim response replays one committed occurrence under the same command id', options, async () => {
  await scheduleHeartbeat(true);
  const { schedule } = await requestSchedule(conversationId);
  now = schedule.nextRunAt;
  const payload = { ...host, conversationId, scheduleId: schedule.id, expectedRevision: schedule.revision,
    expectedClockVersion: 1, scheduledFor: now };
  const commandId = 'same_schedule_claim';
  const first = await execute('claimChatSchedule', payload, owner, commandId);
  assert.ok(first.taskId);
  now++;
  assert.deepEqual(await execute('claimChatSchedule', payload, owner, commandId), { ...first, now });
  assert.deepEqual((await listScheduled()).map(task => task.taskId), [first.taskId]);
  await scheduleHeartbeat(false);
  await assert.rejects(execute('claimChatSchedule', payload, owner, commandId), { code: 'CHAT_SCHEDULE_HOST_UNSUPPORTED' });
});

test('republishing a Bot with the same role and files preserves its schedule', options, async () => {
  await scheduleHeartbeat(true);
  const { schedule } = await requestSchedule(conversationId);
  const initial = publish();
  const republish = { ...initial, expectedRevision: 1, quotas: { ...initial.quotas, bot: 99 },
    deployment: { ...initial.deployment, revision: 2 } };
  await execute('publishSharedBot', republish);
  const targeted = await execute('listSharedBots', { sharedBotId: 'sharedbot_01' });
  assert.deepEqual(targeted.bots[0].persona, { resourceId: 'persona_01', revision: 1, digest: initial.inputs[0].digest });
  assert.equal((await execute('listSharedBots', { sharedBotId: 'sharedbot_01' }, member)).bots[0].persona, undefined);
  const [row] = (await execute('listChatSchedules', { conversationId, scheduleId: schedule.id }, member)).schedules;
  assert.deepEqual([row.status, row.prompt, row.nextRunAt], ['active', schedule.prompt, schedule.nextRunAt]);
  await execute('publishSharedBot', { ...republish, expectedRevision: 2, deployment: { ...republish.deployment, revision: 3 },
    inputs: [{ ...initial.inputs[0], revision: 2, digest: 'c'.repeat(64) }, initial.inputs[1]] });
  const [changed] = (await execute('listChatSchedules', { conversationId, scheduleId: schedule.id }, member)).schedules;
  assert.deepEqual([changed.status, changed.prompt, changed.pauseReason], ['paused', '', 'SCHEDULE_INPUTS_CHANGED']);
});

test('host lookup and member pagination reach a Bot after two hundred earlier entries', options, async () => {
  const directory = db.doc(`teams/${teamId}`).collection('sharedBots');
  const original = (await directory.doc('sharedbot_01').get()).data(), seed = db.batch();
  for (let i = 0; i < 205; i++) {
    const botId = `bot_${String(i).padStart(4, '0')}`;
    seed.set(directory.doc(botId), { ...original, directoryReaders: i % 4 === 0
      ? original.directoryReaders.filter(value => value !== 'public') : original.directoryReaders,
    identity: { ...original.identity, sharedBotId: botId,
      activeDeploymentId: `deployment_${botId}`, ...(i % 4 === 0 ? { state: 'draft' } : {}) } });
  }
  await seed.commit();
  const first = await execute('listSharedBots', {}, member);
  assert.equal(first.bots.length, 100);
  assert.equal(first.nextCursor, first.bots.at(-1).sharedBotId);
  const second = await execute('listSharedBots', { after: first.nextCursor }, member);
  assert.deepEqual([second.bots.length, second.bots.at(-1).sharedBotId, second.nextCursor], [54, 'sharedbot_01', undefined]);
  const direct = await execute('listSharedBots', { sharedBotIds: ['bot_0000', 'sharedbot_01'] }, member);
  assert.deepEqual(direct.bots.map(card => card.sharedBotId), ['sharedbot_01']);
});

test('a new channel reader sees only the notice for a restricted scheduled reply', options, async () => {
  const chat = 'channel_private', messages = new TeamMessagesStore(db, () => now);
  const initial = publish();
  await execute('publishSharedBot', { ...initial, expectedRevision: 1, deployment: { ...initial.deployment, revision: 2 },
    usePolicy: { mode: 'listed', members: [owner, member].map(user => ({ uid: user.uid, generation: 1 })) } });
  await scheduleHeartbeat(true);
  await execute('createConversation', { conversationId: chat, kind: 'channel', title: 'Restricted report',
    participantUids: [owner.uid, member.uid], sharedBotIds: ['sharedbot_01'] }, member);
  await messages.execute(owner, { action: 'channelSettings', teamId, generation: 1, request: { op: 'access',
    conversationId: chat, actorChannelGeneration: 1, visibility: 'directory', admission: 'direct' } });
  const { target, schedule } = await requestSchedule(chat, { channelMode: 'chat', channelGeneration: 1 });
  now = schedule.nextRunAt;
  const claimed = await runScheduling(schedule);
  const grant = await execute('startTask', { ...host, taskId: claimed.taskId, expectedLastChangeSeq: (await target.get()).get('lastChangeSeq') });
  const text = 'Authorized readers only';
  const document = { title: 'Restricted report', body: 'Details for original readers.' };
  const reply = await execute('completeTask', result(grant, { text, document }));
  const allowed = await execute('readArtifact', { artifactId: reply.artifactId }, member);
  assert.equal(allowed.replyText, text);
  assert.deepEqual(allowed.document, document);
  const stored = (await target.collection('messages').doc(reply.replyId).get()).data();
  assert.equal(stored.restrictedReply, true);
  assert.notEqual(stored.text, text);
  assert.notEqual((await target.get()).get('lastMessage.preview'), text);
  const [scheduleRow] = (await execute('listChatSchedules', { conversationId: chat, channelGeneration: 1 }, member)).schedules;
  assert.equal(scheduleRow.lastRun.resultText, undefined);
  await messages.execute(other, { action: 'channelSettings', teamId, generation: 1, request: { op: 'join',
    conversationId: chat, requestId: 'join_private_channel', channelGeneration: 0 } });
  const history = await messages.execute(other, { action: 'history', teamId, generation: 1, conversationId: chat });
  assert.ok(JSON.stringify(history).includes(reply.replyId));
  assert.ok(!JSON.stringify(history).includes(text));
  await assert.rejects(execute('readArtifact', { artifactId: reply.artifactId }, other), { code: 'ARTIFACT_READ_REQUIRED' });
});

for (const inThread of [false, true]) {
  test('scheduled channel delivery uses its original ' + (inThread ? 'post thread' : 'top-level feed'), options, async () => {
    const chat = 'channel_schedules', messages = new TeamMessagesStore(db, () => now);
    const targetHost = { ...host, deploymentId: 'deployment_02' }, targetBot = 'sharedbot_02';
    const initial = publish();
    const capabilities = { ...initial.deployment.capabilities, delegation: true };
    await execute('publishSharedBot', { ...initial, expectedRevision: 1,
      deployment: { ...initial.deployment, revision: 2, capabilities },
      delegateTo: [targetBot], delegation: { daily: 20 } });
    await execute('publishSharedBot', { ...initial, sharedBotId: targetBot, name: 'Research',
      deployment: { ...initial.deployment, ...targetHost, sharedBotId: targetBot, capabilities },
      acceptDelegation: 'team_bots' });
    await execute('heartbeatDeployment', { ...targetHost, ready: true });
    await execute('heartbeatDeployment', { ...host, ready: true, chatSchedules: true });
    await execute('createConversation', { conversationId: chat, kind: 'channel', title: 'Reports', participantUids: [member.uid,owner.uid],
      sharedBotIds: ['sharedbot_01', targetBot] }, member);
    await messages.execute(owner, { action: 'channelSettings', teamId, generation: 1, request: { op: 'posting', actorChannelGeneration: 1,
      conversationId: chat, posting: { mode: 'posts', senders: 'all', selected: [], replies: 'all' } } });
    const newPost = id => messages.execute(member, { action: 'mutate', teamId, generation: 1, conversationId: chat, channelGeneration: 1,
      channelMode: 'posts', operation: 'create', messageId: id, changeId: 'change_' + id, text: id });
    await newPost('original_post');
    const { target, schedule } = await requestSchedule(chat, { channelMode: 'posts', channelGeneration: 1, ...(inThread ? { replyTo: 'original_post' } : {}) });
    await newPost('unrelated_latest');
    now += 60000;
    await runScheduling(schedule);
    const [task] = (await execute('listHostTasks', host)).tasks;
    if (inThread) {
      const source = await target.collection('messages').doc(task.messageId).get();
      assert.equal(source.get('postId'), 'original_post');
      assert.equal(source.get('chatScheduleId'), schedule.id);
    } else assert.equal(task.messageId, 'unrelated_latest');
    const grant = await execute('startTask', { ...host, taskId: task.taskId, expectedLastChangeSeq: (await target.get()).get('lastChangeSeq') });
    const sent = await execute('delegateTask', { ...host, taskId: task.taskId, permitId: grant.permitId,
      logicalStepId: task.taskId + '/research', target: targetBot, request: 'Verify the facts.',
      outputAudience: { mode: 'published_inputs' }, inputGrantIds: grant.inputs.map(input => input.grantId) });
    assert.deepEqual(sent, { sent: false, code: 'DELEGATION_WITHHELD' });
    const delivery = await execute('completeTask', result(grant, { document: undefined }));
    const posted = (await target.collection('messages').doc(delivery.replyId).get()).data();
    assert.equal(posted.chatScheduleId, schedule.id);
    assert.equal(posted.postId, inThread ? 'original_post' : undefined);
    assert.equal(posted.replyTo, inThread ? 'original_post' : undefined);
    assert.equal(posted.channelPost, inThread ? undefined : true);
    assert.equal(posted.restrictedReply, true);
    assert.equal((await execute('readArtifact', { artifactId: delivery.artifactId }, member)).document.body, 'Pack your passports.');
    assert.equal((await target.collection('messages').doc('unrelated_latest').get()).get('postStats.replies'), 0);
  });
}

test('an unavailable schedule tool leaves ordinary chat messages and natural-language requests intact', options, async () => {
  for (const capability of [false, 'unknown']) {
    await scheduleHeartbeat(capability);
    await assert.rejects(execute('submit', { ...submit(), text: '/cron list' }, member), { code: 'CHAT_SCHEDULE_HOST_UNSUPPORTED' });
    for (const text of ['Please show the train schedule.', 'Summarize the logs. The checks ran every day last week.',
      '总结一下上次发布事故，为什么每周都推送了测试报告？', '每个工作日早上 9 点汇总待办']) {
      const grant = await start({ ...submit(), text });
      assert.equal(grant.scheduleManagement, undefined);
      await assert.rejects(execute('hostChatSchedule', { ...host, taskId: grant.task.taskId, permitId: grant.permitId,
        action: 'list' }), { code: 'CHAT_SCHEDULE_HOST_UNSUPPORTED' });
      await execute('completeTask', result(grant, { document: undefined }));
    }
  }
});

test('host schedule queries use live permit and requester authority without writing a receipt or task', options, async () => {
  await scheduleHeartbeat(true);
  const { schedule } = await requestSchedule(conversationId);
  const unrelated = planRef('another_bot_schedule');
  await unrelated.set({ ...(await planRef(schedule.id).get()).data(), id: unrelated.id, sharedBotId: 'sharedbot_other' });
  const grant = await start({ ...submit(), text: '/schedule 列出定时任务' });
  const { taskId } = grant.task;
  const selection = { ...host, taskId, permitId: grant.permitId, action: 'list' };
  const listId = 'same_schedule_query';
  const query = (fields = {}) => execute('hostChatSchedule', { ...selection, ...fields }, owner, listId);
  const ref = taskRef(taskId), task = await ref.get();
  const receipts = db.doc(`teams/${teamId}`).collection('executionReceipts');
  const receiptCount = (await receipts.count().get()).data().count;

  const { schedules } = await query();
  assert.deepEqual(schedules.map(row => [row.id, row.prompt]), [[schedule.id, '']]);
  const detail = await query({ scheduleId: schedule.id });
  assert.deepEqual(detail.schedules.map(row => [row.id, row.prompt]), [[schedule.id, schedule.prompt]]);
  assert.deepEqual((await query({ scheduleId: unrelated.id })).schedules, []);
  const memberDetail = await execute('listChatSchedules', { conversationId, scheduleId: schedule.id }, member);
  assert.deepEqual(memberDetail.schedules.map(row => [row.id, row.prompt]), [[schedule.id, schedule.prompt]]);
  assert.ok((await ref.get()).updateTime.isEqual(task.updateTime));
  assert.equal((await receipts.count().get()).data().count, receiptCount);
  await assert.rejects(query({ permitId: 'incorrect_permit' }), { code: 'EXECUTION_PERMIT_REQUIRED' });
  await db.doc(`teams/${teamId}/members/${member.uid}`).update({ generation: 2 });
  await assert.rejects(query(), { code: 'TASK_REVOKED' });
});

test('private Bot visualization uses the same artifact and follows the conversation readers', options, async () => {
  const dm = conversationId;
  const ref = db.doc(`teams/${teamId}/conversations/${dm}`);
  const files = new Map();
  const bucket = { file(key) { return {
    async save(bytes) { files.set(key, Buffer.from(bytes)); },
    async download() { return [files.get(key)]; },
  }; } };
  const service = createTeamVisualizations({ db, bucket, channels: `${teamId}/${dm}`, clock: () => now });
  const receipt = await execute('submit', { ...submit(), conversationId: dm }, member);
  const started = await execute('startTask', { ...host, taskId: receipt.tasks[0].taskId,
    expectedLastChangeSeq: (await ref.get()).data().lastChangeSeq });
  const sample = markupPackage('Private chart', '<p>Private visualization</p>');
  const completion = command('completeTask', result(started, { document: undefined }));
  delete completion.payload.document;
  const input = { action: 'completeBot', completion, artifact: { artifactId: completion.payload.taskId, name: 'Private chart',
    parts: [{ mediaType: 'application/json', data: { version: 2, package: sample.package, bindings: [] } }] } };
  const publish = body => service.execute(owner, 'fixture', body);
  const plan = await publish({ ...input, stage: 'prepare' });
  assert.equal(plan.status, 'uploading');
  await putFixtureParts(plan, sample.chunks, publish);
  const { result: { replyId } } = await publish({ ...input, stage: 'commit' });
  const stored = (await ref.collection('messages').doc(replyId).get()).data();
  assert.equal(stored.kind, 'visualization');
  const open = { action: 'open', teamId, conversationId: dm, generation: 1, message: replyId, version: plan.version };
  assert.deepEqual((await service.execute(member, 'fixture', open)).package, sample.package);
  assert.deepEqual((await publish(open)).package, sample.package);
  await assert.rejects(service.execute(other, 'fixture', open), { code: 'DATA_ACCESS_REQUIRED' });
  await assert.rejects(service.execute(member, 'fixture', { ...open, conversationId: 'different_chat' }), { code: 'DATA_ACCESS_REQUIRED' });
  await assert.rejects(service.execute(member, 'fixture', { ...open, action: 'data', alias: 'orders', request: { action: 'read' } }),
    { code: 'DATA_ACCESS_REQUIRED' });
});

test('Bot DM binds a participant-approved Dataset without sharing it with the Bot maintainer', options, async () => {
  const dm = conversationId;
  const scope = { teamId, conversationId: dm, generation: 1 };
  const thread = db.doc(`teams/${teamId}/conversations/${dm}`);
  const blobs = new Map();
  const bucket = { file(key) { return { async save(bytes) { blobs.set(key, Buffer.from(bytes)); } }; } };
  const reference = { kind: 'dataset', dataset: 'direct_review' };
  const grant = 'review_grant';
  const grantRef = db.doc(`datasetV2/direct_review/grants/${grant}`);
  await grantRef.parent.parent.set({ deleted: false, owner: { kind: 'user', id: member.uid } });
  const dataCalls = [];
  const service = createTeamVisualizations({ db, bucket, channels: `${teamId}/${dm}`,
    clock: () => now, core: async (token, body) => {
      if (body.command.action === 'prepareShare') {
        assert.equal(token, 'participant');
        const share = body.command.share;
        assert.equal(share.visualization.binding, 'review');
        await grantRef.set({ status: 'pending', issuer: member.uid, message: share.visualization.message,
          destination: share.destination, audience: { [member.uid]: 1 }, reference, mode: 'edit',
          textDigest: share.textDigest, visualization: share.visualization });
        return { messageId: share.visualization.message, reference, grant };
      }
      dataCalls.push({ token, command: body.command });
      return { access: 'edit', data: { records: [] } };
    } });
  const act = (user, payload) => service.execute(user, user === member ? 'participant' : 'maintainer',
    payload.action === 'completeBot' ? payload : { ...scope, ...payload });
  await assert.rejects(act(owner, { action: 'audience' }), { code: 'DATA_ACCESS_REQUIRED' });
  const approved = await act(member, { action: 'audience' });
  assert.deepEqual(approved.audience, { [member.uid]: 1 });
  const seed = markupPackage('Approved review', '<p>Review source</p>');
  const publish = { action: 'publish', package: seed.package, operation: 'direct_source',
    audienceDigest: approved.audienceDigest, bindings: [{ kind: 'share', mode: 'edit', alias: 'review', dataset: 'direct_review' }] };
  const plan = await act(member, { ...publish, stage: 'prepare' });
  await putFixtureParts(plan, seed.chunks, body => act(member, body));
  const source = await act(member, { ...publish, stage: 'commit' });
  assert.equal(source.status, 'published');

  async function botCard(sourceId) {
    const receipt = await execute('submit', { ...submit(randomUUID()), conversationId: dm }, member);
    const started = await execute('startTask', { ...host, taskId: receipt.tasks[0].taskId,
      expectedLastChangeSeq: (await thread.get()).data().lastChangeSeq });
    const generated = markupPackage('Private review', '<p>Review output</p>');
    const completion = command('completeTask', result(started, { document: undefined }));
    delete completion.payload.document;
    const input = { action: 'completeBot', completion, artifact: { artifactId: started.task.taskId, name: 'Private review',
      parts: [{ mediaType: 'application/json', data: { version: 2, package: generated.package,
        bindings: [{ alias: 'review', messageId: sourceId, sourceAlias: 'review' }] } }] } };
    const reserved = await act(owner, { ...input, stage: 'prepare' });
    if (reserved.status === 'completed') return { message: reserved.result.replyId, version: null };
    await putFixtureParts(reserved, generated.chunks, body => act(owner, body));
    const committed = await act(owner, { ...input, stage: 'commit' });
    assert.equal(committed.result.replyId, reserved.message);
    return { message: reserved.message, version: reserved.version };
  }

  const card = await botCard(source.messageId);
  assert.ok(card.version);
  assert.equal((await act(member, { action: 'open', ...card })).bindings[0].mode, 'live');
  await assert.rejects(act(owner, { action: 'open', ...card }), { code: 'DATA_ACCESS_REQUIRED' });
  await assert.rejects(act(other, { action: 'open', ...card }), { code: 'DATA_ACCESS_REQUIRED' });
  const read = { action: 'data', ...card, alias: 'review', request: { action: 'read' } };
  assert.equal((await act(member, read)).access, 'edit');
  assert.deepEqual(dataCalls.map(call => call.token), ['participant']);
  await assert.rejects(act(member, { ...read, alias: 'unpublished' }), { code: 'DATA_ACCESS_REQUIRED' });
  await assert.rejects(act(owner, read), { code: 'DATA_ACCESS_REQUIRED' });
  await assert.rejects(act(member, { ...read, generation: 2 }), { code: 'STALE_MEMBERSHIP' });
  await grantRef.update({ status: 'revoked' });
  const refused = await botCard(source.messageId);
  assert.equal(refused.version, null);
  assert.equal((await thread.collection('messages').doc(refused.message).get()).data().visualization, undefined);
});

test('channel visualization Bot publishes a typed artifact through its completion permit', options, async () => {
  const channel = 'viz_' + randomUUID();
  await execute('createConversation', { conversationId: channel, kind: 'channel', title: 'Bot charts',
    participantUids: [owner.uid, member.uid], sharedBotIds: ['sharedbot_01'] }, member);
  const channelRef = db.doc(`teams/${teamId}/conversations/${channel}`);
  const files = new Map();
  const bucket = { file(key) { return {
    async save(bytes) { files.set(key, Buffer.from(bytes)); },
    async download() { return [files.get(key)]; },
  }; } };
  const service = createTeamVisualizations({ db, bucket, channels: `${teamId}/${channel}`, clock: () => now });
  async function admit() {
    const receipt = await execute('submit', { ...submit(), conversationId: channel, channelGeneration: 1 }, member);
    return execute('startTask', { ...host, taskId: receipt.tasks[0].taskId,
      expectedLastChangeSeq: (await channelRef.get()).data().lastChangeSeq });
  }
  const sample = markupPackage('Packing chart', '<p>Passport</p>');
  function output(started, bindings = [], prepared = sample) {
    const title = 'Packing chart';
    const completion = command('completeTask', result(started, { document: undefined }));
    delete completion.payload.document;
    return { action: 'completeBot', stage: 'prepare', completion, artifact: { artifactId: completion.payload.taskId, name: title,
      parts: [{ mediaType: 'application/json', data: { version: 2, package: prepared.package, bindings } }] } };
  }
  async function publish(input, prepared = sample) {
    const call = payload => service.execute(owner, 'fixture', payload);
    const plan = await call(input);
    if (plan.status === 'completed') return plan.result;
    await putFixtureParts(plan, prepared.chunks, call);
    return (await call({ ...input, stage: 'commit' })).result;
  }
  const first = output(await admit());
  await assert.rejects(service.execute(member, 'fixture', first));
  const published = await publish(first);
  assert.match(published.replyId, /^viz_/u);
  assert.deepEqual(await publish(first), published);
  const stored = (await channelRef.collection('messages').doc(published.replyId).get()).data();
  assert.equal(stored.author.kind, 'shared_bot');
  assert.equal(stored.kind, 'visualization');
  const read = await service.execute(member, 'fixture', { action: 'open', teamId, conversationId: channel,
    generation: 1, message: published.replyId, version: stored.visualization.reference.version });
  assert.deepEqual(read.package, sample.package);
  const content = await service.execute(member, 'fixture', { action: 'readPart', teamId, conversationId: channel,
    generation: 1, message: published.replyId, version: stored.visualization.reference.version, index: 0 });
  assert.equal(Buffer.from(content.data, 'base64').toString(), '<p>Passport</p>');
  const large = markupPackage('Packing chart', '<p>Passport</p>' + ' '.repeat(2 * 1024 * 1024));
  const overBudget = await publish(output(await admit(), [], large), large);
  assert.equal((await channelRef.collection('messages').doc(overBudget.replyId).get()).data().visualization, undefined);
  await service.execute(owner, 'fixture', { action: 'setLimit', teamId, generation: 1, conversationId: channel,
    limitMiB: 3, expectedRevision: 0 });
  const second = output(await admit(), [{ alias: 'orders', messageId: 'no_such_message' }]);
  const fallback = await publish(second);
  assert.equal(fallback.state, 'completed');
  assert.deepEqual(await publish(second), fallback);
  assert.equal((await channelRef.collection('messages').doc(fallback.replyId).get()).data().visualization, undefined);
  const task = { taskKey: 'orders_task', permit: 'orders_permit', task: 'orders', logicalRun: 'run-orders' };
  const reference = { kind: 'dataset', dataset: 'orders' };
  const source = await execute('submit', { ...submit('task_source'), conversationId: channel, channelGeneration: 1 }, member);
  const sourceId = source.messageId;
  const sourceRef = channelRef.collection('messages').doc(sourceId);
  await sourceRef.update({ resourceRef: reference, resourceGrant: 'orders_grant',
    author: { kind: 'task', taskId: task.task, logicalRun: task.logicalRun } });
  await db.doc('datasetV2/orders').set({ owner: { kind: 'user', id: member.uid }, deleted: false });
  await db.doc('datasetV2/orders/grants/orders_grant').set({ status: 'pending', issuer: member.uid, mode: 'live',
    destination: { team: teamId, conversation: channel }, audience: { member: 1, owner: 1 }, message: sourceId, reference, task });
  await db.doc('datasetV2Tasks/orders_task').set({ permit: task.permit });
  await db.doc('datasetV2Permits/orders_permit').set({ revoked: false });
  await db.doc('datasetV2Deliveries/orders_grant').set({ state: 'delivered' });
  // Settle the source message's ordinary Bot task before admitting the next one.
  const sourceTask = await execute('startTask', { ...host, taskId: source.tasks[0].taskId,
    expectedLastChangeSeq: (await channelRef.get()).data().lastChangeSeq });
  await execute('completeTask', result(sourceTask, { document: undefined }));
  const third = output(await admit(), [{ alias: 'orders', messageId: sourceId }], large);
  const reused = await publish(third, large);
  assert.match(reused.replyId, /^viz_/u);
  assert.equal((await channelRef.collection('messages').doc(reused.replyId).get()).data().visualization.bindings[0].grant, 'orders_grant');
  assert.equal(files.size, 3);
  const changed = structuredClone(third);
  changed.artifact.parts[0].data.bindings[0].alias = 'different';
  await assert.rejects(publish(changed), { code: 'COMMAND_ID_CONFLICT' });

  await publishAutoReply({ daily: 5 });
  await execute('setConversationAutoReply', { conversationId: channel, channelGeneration: 1, expectedRevision: 0, targets: ['sharedbot_01'] }, member);
  const trigger = { teamId, generation: 1, conversationId: channel, messageId: 'optional_visualization' };
  const messages = new TeamMessagesStore(db, () => now);
  await messages.execute(member, { ...trigger, action: 'mutate', channelGeneration: 1, operation: 'create', changeId: 'optional_trigger', approvedAutoReplyBotIds: ['sharedbot_01'], text: 'Any packing ideas?' });
  // The message opened a reply round: the Bot's bid settles it before the task may start.
  assert.deepEqual(await execute('bidReply', { ...host, taskId: admissionId(trigger.messageId, 'sharedbot_01', channel), tier: 'run', source: 'rule' }),
    { taskId: admissionId(trigger.messageId, 'sharedbot_01', channel), round: 'won' });
  const optional = await execute('startTask', { ...host, taskId: admissionId(trigger.messageId, 'sharedbot_01', channel),
    expectedLastChangeSeq: (await channelRef.get()).data().lastChangeSeq });
  assert.equal(optional.task.optional, true);
  await execute('setConversationAutoReply', { conversationId: channel, channelGeneration: 1, expectedRevision: 1, targets: [] }, member);
  const revoked = output(optional);
  const settled = await publish(revoked);
  assert.equal(settled.state, 'declined');
  assert.equal(settled.replyId, null);
  assert.deepEqual(await publish(revoked), settled);
  assert.equal(files.size, 3);
});

test('execution 2: simultaneous duplicate submissions create one message, admission and quota charge', options, async () => {
  const signalRef = db.doc(`teams/${teamId}/signals/sharedbot_01`);
  const before = (await signalRef.get()).get('updatedAt');
  const payload = submit(), values = await Promise.all(Array.from({ length: 8 }, () => execute('submit', payload, member)));
  assert.ok(values.every(value => value.tasks[0].taskId === values[0].tasks[0].taskId));
  assert.equal((await chatRef().collection('messages').get()).size, 1);
  assert.equal((await db.collection(`teams/${teamId}/tasks`).get()).size, 1);
  assert.ok((await db.collection(`teams/${teamId}/requestQuotas`).get()).docs.every(doc => doc.data().used === 1));
  const committed = (await signalRef.get()).get('updatedAt');
  assert.notDeepEqual(committed, before, 'the asked task wakes Team observers at commit');
  await execute('submit', payload, member);
  assert.deepEqual((await signalRef.get()).get('updatedAt'), committed, 'replay does not send another signal');
  await assert.rejects(execute('submit', { ...payload, text: 'Changed' }, member), { code: 'MESSAGE_ID_CONFLICT' });
});
test('stable heartbeats renew only the deployment lease without receipts or directory signals', options, async () => {
  const team = db.doc(`teams/${teamId}`), signals = team.collection('signals').doc('presence.sharedbot_01');
  const initial = (await signals.get()).get('updatedAt'), receipts = await team.collection('executionReceipts').count().get();
  const deployment = team.collection('deployments').doc(host.deploymentId);
  for (let count = 0; count < 3; count++) {
    now += 20000;
    const { onlineUntil } = await heartbeat();
    assert.equal((await deployment.get()).get('onlineUntil'), onlineUntil);
    assert.equal(onlineUntil, now + 90000);
  }
  assert.deepEqual((await signals.get()).get('updatedAt'), initial);
  assert.equal((await team.collection('executionReceipts').count().get()).data().count, receipts.data().count);
  await execute('heartbeatDeployment', { ...host, ready: false, healthReason: 'model' });
  assert.notDeepEqual((await signals.get()).get('updatedAt'), initial);
  assert.equal((await signals.get()).get('hints')[0].health, 'maintenance');
});
test('directory: examples are pinned to publication, capabilities come from the active deployment, and metadata stays out of model inputs', options, async () => {
  const current = publish(), example = 'EXAMPLE-NOT-A-MODEL-INSTRUCTION';
  await execute('publishSharedBot', { ...current, expectedRevision: 1, examples: [`  ${example}  `],
    deployment: { ...current.deployment, revision: 2, capabilities: { durableWait: true, writeOperations: false, delegation: false } } });
  await execute('heartbeatDeployment', { ...host, ready: true });
  const card = (await execute('listSharedBots', {}, member)).bots[0];
  assert.deepEqual(card.examples, [example]);
  assert.deepEqual(card.capabilities, { durableWait: true, writeOperations: false, delegation: false });
  assert.equal(card.instanceId, undefined); assert.equal(card.availability, 'ready');
  assert.equal(card.statusExpiresAt, now + 90000);
  assert.equal(card.dailyRemaining, 20); assert.equal(card.quotaResetsAt, Date.UTC(2026, 10, 6));
  const started = await start();
  assert.ok(!JSON.stringify({ task: started.task, inputs: started.inputs }).includes(example));
  assert.equal(started.examples, undefined); assert.equal(started.dailyRemaining, undefined);
  await execute('publishSharedBot', { ...current, expectedRevision: 2, deployment: { ...current.deployment, revision: 3 } });
  assert.deepEqual((await execute('listSharedBots', {}, member)).bots[0].examples, []);
});
test('directory: healthy, maintenance, stale and missing reports use conservative projections without changing the online admission lease', options, async () => {
  const deployment = db.doc(`teams/${teamId}/deployments/${host.deploymentId}`), card = async () => (await execute('listSharedBots', {}, member)).bots[0];
  for (const healthReason of ['bot', 'runtime', 'model']) {
    await execute('heartbeatDeployment', { ...host, ready: false, healthReason });
    const stored = (await deployment.get()).data(), projected = await card();
    assert.equal(stored.checkedAt, now); assert.equal(stored.healthUntil, now + 90000); assert.equal(stored.onlineUntil, 0);
    assert.equal(projected.availability, 'maintenance'); assert.equal(projected.ready, false);
    assert.equal(projected.statusExpiresAt, now + 90000);
    for (const field of ['healthReason', 'checkedAt', 'healthUntil', 'reason']) assert.equal(projected[field], undefined);
    await assert.rejects(execute('submit', submit(), member), { code: 'HOST_UNAVAILABLE' });
  }
  const signal = (await db.doc(`teams/${teamId}/signals/sharedbot_01`).get()).data().updatedAt.toMillis();
  now += 90000;
  const expired = await card();
  assert.equal(expired.availability, 'offline'); assert.equal(expired.statusExpiresAt, undefined);
  assert.equal((await db.doc(`teams/${teamId}/signals/sharedbot_01`).get()).data().updatedAt.toMillis(), signal, 'health expires without a new host signal');
  await execute('heartbeatDeployment', { ...host, ready: false });
  assert.equal((await card()).availability, 'offline'); assert.equal((await deployment.get()).data().healthReason, undefined);
  await execute('heartbeatDeployment', { ...host, ready: true });
  assert.equal((await deployment.get()).data().healthReason, undefined);
  await deployment.update({ checkedAt: FieldValue.delete(), healthUntil: FieldValue.delete() });
  assert.equal((await card()).availability, 'unverified'); assert.equal((await card()).ready, true);
  assert.equal((await card()).statusExpiresAt, now + 90000);
  await deployment.update({ checkedAt: now - 100000, healthUntil: now - 10000, healthReason: 'model' });
  assert.equal((await card()).availability, 'unverified');
  await deployment.update({ enabled: false });
  assert.equal((await card()).availability, 'offline'); assert.equal((await card()).capabilities, undefined);
});
test('directory: quota remaining uses actual shared counters and current limits, resets at UTC midnight and exposes no member usage', options, async () => {
  const bot = db.doc(`teams/${teamId}/sharedBots/sharedbot_01`), card = async actor => (await execute('listSharedBots', {}, actor)).bots[0];
  const quotaId = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  const day = new Date(now).toISOString().slice(0, 10), quota = (...parts) => db.doc(`teams/${teamId}/requestQuotas/${quotaId(day, ...parts)}`);
  await quota('team').set({ day, used: 3, limit: 1 });
  await quota('member', member.uid, 1).set({ day, used: 2, limit: 1 });
  await quota('member', other.uid, 1).set({ day, used: 19, limit: 1 });
  await quota('bot', 'sharedbot_01').set({ day, used: 7, limit: 1 });
  await bot.update({ quotas: { team: 15, member: 8, bot: 10 } });
  assert.equal((await card(member)).dailyRemaining, 3);
  await bot.update({ quotas: { team: 15, member: 8, bot: 100 } });
  assert.equal((await card(member)).dailyRemaining, 6);
  assert.equal((await card(other)).dailyRemaining, 0); assert.equal((await card(other)).availability, 'quota_exhausted');
  await bot.update({ quotas: { team: 4, member: 8, bot: 100 } });
  assert.equal((await card(member)).dailyRemaining, 1);
  const projected = await card(member);
  for (const field of ['used', 'memberUsage', 'teamUsage', 'botUsage', 'counters']) assert.equal(projected[field], undefined);
  await execute('submit', submit(), member);
  assert.equal((await card(member)).dailyRemaining, 0);
  assert.equal((await card(member)).availability, 'quota_exhausted');
  await assert.rejects(execute('submit', submit(), member), { code: 'REQUEST_QUOTA_EXCEEDED' });
  now = Date.UTC(2026, 10, 6) - 1000; await execute('heartbeatDeployment', { ...host, ready: true });
  assert.equal((await card(member)).statusExpiresAt, Date.UTC(2026, 10, 6), 'UTC quota reset refreshes before a later host lease expires');
  now = Date.UTC(2026, 10, 6); await execute('heartbeatDeployment', { ...host, ready: true });
  assert.equal((await card(member)).dailyRemaining, 4); assert.equal((await card(member)).quotaResetsAt, Date.UTC(2026, 10, 7));
});
test('directory: pausing retains the current policy audience but blocks use, and retired Bots are private', options, async () => {
  const p = publish();
  await execute('publishSharedBot', { ...p, expectedRevision: 1, usePolicy: { mode: 'listed', members: [{ uid: member.uid, generation: 1 }] },
    deployment: { ...p.deployment, revision: 2 } });
  await execute('pauseSharedBot', { sharedBotId: 'sharedbot_01', expectedRevision: 2 });
  const card = (await execute('listSharedBots', {}, member)).bots[0];
  assert.equal(card.availability, 'paused'); assert.equal(card.permitted, false); assert.equal(card.ready, false);
  assert.equal(card.statusExpiresAt, undefined);
  assert.deepEqual((await execute('listSharedBots', {}, other)).bots, []);
  await assert.rejects(execute('submit', submit(), member), { code: 'BOT_USE_REQUIRED' });
  await db.doc(`teams/${teamId}/sharedBots/sharedbot_01`).update({ 'identity.state': 'retired' });
  assert.deepEqual((await execute('listSharedBots', {}, member)).bots, []);
});
test('directory: only visible Bots load deployment, membership and quota dependencies', options, async () => {
  const team = db.doc(`teams/${teamId}`), bots = team.collection('sharedBots'), deployments = team.collection('deployments');
  const [sample, running] = await Promise.all([bots.doc('sharedbot_01').get(), deployments.doc(host.deploymentId).get()]);
  const bot = sample.data(), deployment = running.data(), batch = db.batch();
  const visible = [], hidden = [];
  const directoryReader = uid => createHash('sha256').update(JSON.stringify([uid, 1])).digest('hex');
  for (let i = 0; i < 199; i++) {
    const id = `directory_bot_${String(i).padStart(3, '0')}`, deploymentId = `directory_host_${i}`;
    const allowed = i >= 180;
    (allowed ? visible : hidden).push(id);
    batch.set(bots.doc(id), { ...bot, directoryReaders: [directoryReader(owner.uid), directoryReader(allowed ? member.uid : other.uid)],
      identity: { ...bot.identity, sharedBotId: id, activeDeploymentId: deploymentId,
      usePolicy: { mode: 'listed', members: [{ uid: allowed ? member.uid : other.uid, generation: 1 }] } } });
    if (allowed) batch.set(deployments.doc(deploymentId), { ...deployment, sharedBotId: id });
  }
  await batch.commit();

  const dependentReads = new Map(), botReads = [];
  const metered = new SharedBotsStore({
    doc: path => db.doc(path),
    runTransaction: (work, transactionOptions) => {
      assert.equal(transactionOptions?.readOnly, true);
      return db.runTransaction(tx => work({
        async get(query) {
          const snapshot = await tx.get(query);
          if (snapshot.docs?.[0]?.ref.parent.id === 'sharedBots') botReads.push(...snapshot.docs.map(doc => doc.id));
          return snapshot;
        },
        getAll(...refs) {
          for (const ref of refs) {
            const collection = ref.parent?.id;
            if (!['deployments', 'members', 'requestQuotas', 'botHostPresence'].includes(collection)) continue;
            const paths = dependentReads.get(collection) ?? [];
            paths.push(ref.id);
            dependentReads.set(collection, paths);
          }
          return tx.getAll(...refs);
        },
      }), transactionOptions);
    },
  }, () => now);
  const cards = (await metered.execute(member, command('listSharedBots', {}))).bots;
  assert.deepEqual(cards.map(card => card.sharedBotId), [...visible, 'sharedbot_01']);
  assert.deepEqual(botReads, cards.map(card => card.sharedBotId));
  assert.ok(cards.every(card => card.ready && card.instanceId === undefined));
  assert.equal(dependentReads.get('deployments').length, cards.length);
  assert.equal(dependentReads.get('botHostPresence').length, 1, 'one shared private device for all visible Bots');
  assert.deepEqual(dependentReads.get('members'), [member.uid, owner.uid]);
  assert.equal(dependentReads.get('requestQuotas').length, cards.length + 2);
  const day = new Date(now).toISOString().slice(0, 10);
  const quotas = new Set(dependentReads.get('requestQuotas'));
  assert.ok(hidden.every(id => !quotas.has(createHash('sha256').update(JSON.stringify([day, 'bot', id])).digest('hex'))));
});
test('directory: the active deployment reports its computer and the name survives an offline heartbeat', options, async () => {
  const card = async () => (await execute('listSharedBots', {}, member)).bots[0];
  assert.equal((await card()).computer, undefined);
  const computer = { name: 'Studio Mac', platform: 'darwin' };
  await assert.rejects(execute('heartbeatDeployment', { ...host, ready: true, computer }, member), { code: 'DEPLOYMENT_REQUIRED' });
  await execute('heartbeatDeployment', { ...host, ready: true, computer });
  assert.deepEqual((await card()).computer, computer);
  await execute('heartbeatDeployment', { ...host, ready: false });
  assert.equal((await card()).availability, 'offline');
  assert.deepEqual((await card()).computer, computer);
  const publication = publish(), deploymentId = 'new_deployment';
  await execute('publishSharedBot', { ...publication, expectedRevision: 1, deployment: { ...publication.deployment,
    deploymentId, revision: 2 } });
  assert.equal((await card()).computer, undefined);
  await execute('heartbeatDeployment', { ...host, deploymentId, ready: true, computer: { ...computer, name: 'New Mac' } });
  assert.deepEqual((await card()).computer, { ...computer, name: 'New Mac' });
});
test('delete a Team Bot: only its maintainer can delete the current revision, and chats survive', options, async () => {
  const { task } = await start();
  const payload = { sharedBotId: 'sharedbot_01', expectedRevision: 1 };
  await assert.rejects(execute('deleteSharedBot', payload, member), { code: 'MAINTAINER_REQUIRED' });
  await execute('pauseSharedBot', payload);
  await assert.rejects(execute('deleteSharedBot', payload), { code: 'BOT_REVISION_CONFLICT' });

  const deletion = command('deleteSharedBot', { ...payload, expectedRevision: 2 });
  const deleted = await store.execute(owner, deletion);
  assert.deepEqual(deleted, { sharedBotId: payload.sharedBotId, revision: 3 });
  assert.deepEqual(await store.execute(owner, deletion), deleted);
  for (const actor of [owner, member]) assert.deepEqual((await execute('listSharedBots', {}, actor)).bots, []);
  assert.equal((await chatRef().get()).exists, true);
  assert.equal((await chatRef().collection('messages').get()).size, 1);
  assert.equal((await execute('getTask', { taskId: task.taskId }, member)).taskId, task.taskId);
  await assert.rejects(execute('heartbeatDeployment', { ...host, ready: true }), { code: 'DEPLOYMENT_REQUIRED' });
  await assert.rejects(execute('submit', submit(), member), { code: 'BOT_USE_REQUIRED' });
  await assert.rejects(execute('publishSharedBot', publish()), { code: 'BOT_REVISION_CONFLICT' });
});
test('directory: a multi-Bot request spends shared team and member slots per target and a separate slot for each Bot', options, async () => {
  const p = publish(), second = 'sharedbot_02', secondHost = { ...host, deploymentId: 'deployment_02' }, group = 'chat_multi_bots';
  await execute('publishSharedBot', { ...p, sharedBotId: second, deployment: { ...p.deployment, ...secondHost, sharedBotId: second },
    quotas: { team: 50, member: 10, bot: 2 } });
  await execute('heartbeatDeployment', { ...secondHost, ready: true });
  await execute('createConversation', { conversationId: group, kind: 'group', title: 'Two assistants',
    participantUids: [member.uid, other.uid], sharedBotIds: ['sharedbot_01', second] }, member);
  const payload = { ...submit(), conversationId: group, targets: ['sharedbot_01', second] };
  const receipt = await execute('submit', payload, member); assert.equal(receipt.tasks.length, 2);
  const cards = (await execute('listSharedBots', {}, member)).bots;
  assert.equal(cards.find(card => card.sharedBotId === 'sharedbot_01').dailyRemaining, 18);
  assert.equal(cards.find(card => card.sharedBotId === second).dailyRemaining, 1);
  await execute('submit', { ...submit(), conversationId: group, targets: ['sharedbot_01', second] }, member);
  assert.equal((await execute('listSharedBots', {}, member)).bots.find(card => card.sharedBotId === second).availability, 'quota_exhausted');
  await assert.rejects(execute('submit', { ...submit(), conversationId: group, targets: ['sharedbot_01', second] }, member), { code: 'REQUEST_QUOTA_EXCEEDED' });
});
test('directory: account activation clears health and fences the previous account; membership generations fence directory and quota access', options, async () => {
  const read = command('listSharedBots', {}), initial = await store.execute(member, read);
  assert.equal(initial.bots[0].dailyRemaining, 20);
  await execute('submit', submit(), member);
  assert.equal((await store.execute(member, read)).bots[0].dailyRemaining, 19, 'reads never replay a cached projection');
  assert.equal((await store.execute(other, read)).bots[0].dailyRemaining, 20, 'the same command in another account reads that account only');
  await execute('heartbeatDeployment', { ...host, ready: false, healthReason: 'model' });
  await execute('activateDeployment', { deploymentId: host.deploymentId, hostId: host.hostId, expectedAccountEpoch: 1, newAccountEpoch: 2 });
  const stored = (await db.doc(`teams/${teamId}/deployments/${host.deploymentId}`).get()).data();
  for (const field of ['healthReason', 'checkedAt', 'healthUntil']) assert.equal(stored[field], undefined);
  await assert.rejects(execute('heartbeatDeployment', { ...host, ready: true }), { code: 'DEPLOYMENT_REQUIRED' });
  await execute('heartbeatDeployment', { ...host, accountEpoch: 2, ready: true });
  await db.doc(`teams/${teamId}/members/${member.uid}`).update({ generation: 2 });
  await assert.rejects(store.execute(member, read), { code: 'STALE_MEMBERSHIP' });
  const next = await store.execute(member, { ...read, generation: 2 }); assert.equal(next.bots[0].dailyRemaining, 20);
  await db.doc(`teams/${teamId}/members/${owner.uid}`).update({ generation: 2 });
  const offline = await store.execute(member, { ...read, generation: 2 });
  assert.equal(offline.bots[0].availability, 'offline'); assert.equal(offline.bots[0].permitted, false); assert.equal(offline.bots[0].ready, false);
});
test('execution 2: concurrent start returns exactly one capability and never replays it', options, async () => {
  const receipt = await execute('submit', submit(), member), p = { ...host, taskId: receipt.tasks[0].taskId, expectedLastChangeSeq: receipt.changeSeq };
  const commands = Array.from({ length: 12 }, () => command('startTask', p));
  const values = await Promise.all(commands.map(value => store.execute(owner, value)));
  assert.equal(values.filter(value => value.execute).length, 1);
  const index = values.findIndex(value => value.execute);
  assert.deepEqual(await store.execute(owner, commands[index]), { execute: false, taskId: p.taskId });
  assert.equal((await chatRef().collection('triggers').get()).size, 0);
});
test('grant recovery: a saved start nonce proves the committed permit after a lost answer without replaying the grant', options, async () => {
  const p = publish(), sharedList = { title: 'Groceries', description: 'The current shopping list', approval: 'requester' };
  await execute('publishSharedBot', { ...p, expectedRevision: 1, sharedList,
    deployment: { ...p.deployment, revision: 2, capabilities: { durableWait: true, writeOperations: true, delegation: false } } });
  await execute('heartbeatDeployment', { ...host, ready: true });
  const receipt = await execute('submit', submit(), member), taskId = receipt.tasks[0].taskId, nonce = '17'.repeat(32);
  const payload = { ...host, taskId, expectedLastChangeSeq: receipt.changeSeq, permitNonce: nonce }, request = command('startTask', payload);
  const permitId = deriveGrantPermit('team', teamId, host.deploymentId, taskId, 1, nonce);
  const validate = (fields = {}) => execute('validateTask', { ...host, taskId, permitId, expectedLastChangeSeq: receipt.changeSeq, ...fields });
  await assert.rejects(validate(), { code: 'EXECUTION_PERMIT_REQUIRED' });
  const prepared = await execute('prepareTask', { ...host, taskId });
  assert.deepEqual(prepared.sharedList, sharedList); assert.equal(prepared.physicalDispatchesSpent, 0);
  await store.execute(owner, request); // Commit, deliberately discard the response as a transport-ACK-loss model.
  assert.deepEqual(await store.execute(owner, request), { execute: false, taskId });
  const context = await validate();
  assert.equal(context.task.epoch, 1); assert.equal(context.messageId, prepared.messageId); assert.equal(context.messageSeq, prepared.messageSeq);
  assert.deepEqual(context.inputs, prepared.inputs); assert.deepEqual(context.sharedList, sharedList); assert.equal(context.physicalDispatchesSpent, 0);
  assert.equal(context.permitId, undefined); assert.equal(context.permitNonce, undefined);
  const records = [(await db.doc(`teams/${teamId}/tasks/${taskId}`).get()).data(),
    ...(await db.collection(`teams/${teamId}/executionReceipts`).get()).docs.map(doc => doc.data())];
  assert.ok(!JSON.stringify(records).includes(nonce)); assert.ok(!JSON.stringify(records).includes(permitId));
  await assert.rejects(store.execute(owner, { ...request, payload: { ...payload, permitNonce: '18'.repeat(32) } }), { code: 'COMMAND_ID_CONFLICT' });
  await assert.rejects(validate({ expectedLastChangeSeq: receipt.changeSeq + 1 }), { code: 'INVALID_CHANGE_CURSOR' });
  await execute('activateDeployment', { deploymentId: host.deploymentId, hostId: host.hostId, expectedAccountEpoch: 1, newAccountEpoch: 2 });
  await assert.rejects(validate(), { code: 'DEPLOYMENT_REQUIRED' });
  await execute('heartbeatDeployment', { ...host, accountEpoch: 2, ready: true });
  assert.equal((await validate({ accountEpoch: 2 })).task.epoch, 1, 'current host fence can validate its saved candidate without minting an epoch');
  const quota = (await db.collection(`teams/${teamId}/requestQuotas`).get()).docs;
  assert.ok(quota.every(doc => doc.data().used === 1));
});
test('grant recovery: two start nonces compete for one permit and the loser cannot validate or finish it', options, async () => {
  const receipt = await execute('submit', submit(), member), taskId = receipt.tasks[0].taskId;
  const nonces = ['21'.repeat(32), '22'.repeat(32)], commands = nonces.map(permitNonce => command('startTask',
    { ...host, taskId, expectedLastChangeSeq: receipt.changeSeq, permitNonce }));
  const values = await Promise.all(commands.map(request => store.execute(owner, request)));
  assert.equal(values.filter(value => value.execute).length, 1);
  const winner = values.findIndex(value => value.execute), loser = 1 - winner;
  for (const index of [winner, loser]) {
    const permitId = deriveGrantPermit('team', teamId, host.deploymentId, taskId, 1, nonces[index]);
    const validate = execute('validateTask', { ...host, taskId, permitId, expectedLastChangeSeq: receipt.changeSeq });
    if (index === winner) assert.equal((await validate).task.epoch, 1);
    else {
      await assert.rejects(validate, { code: 'EXECUTION_PERMIT_REQUIRED' });
      await assert.rejects(execute('completeTask', result(values[winner], { permitId })), { code: 'EXECUTION_PERMIT_REQUIRED' });
    }
  }
  assert.deepEqual(await store.execute(owner, commands[winner]), { execute: false, taskId });
  assert.equal((await db.doc(`teams/${teamId}/tasks/${taskId}`).get()).data().epoch, 1);
});
test('execution 2: command identity rejects changed payload without mutation', options, async () => {
  const value = command('submit', submit()); await store.execute(member, value);
  await assert.rejects(store.execute(member, { ...value, payload: { ...value.payload, text: 'changed' } }), { code: 'COMMAND_ID_CONFLICT' });
  assert.equal((await chatRef().get()).data().lastSeq, 1);
});
test('execution 2: twenty requests competing for ten slots admit at most ten', { ...options, timeout: 180_000 }, async () => {
  await db.doc(`teams/${teamId}/sharedBots/sharedbot_01`).update({ quotas: { team: 10, member: 10, bot: 10 } });
  const results = await Promise.allSettled(Array.from({ length: 20 }, (_, index) => execute('submit', submit(`quota_${index}`), member)));
  assert.equal(results.filter(value => value.status === 'fulfilled').length, 10);
  assert.ok(results.filter(value => value.status === 'rejected').every(value => value.reason.code === 'REQUEST_QUOTA_EXCEEDED'));
  assert.equal((await chatRef().get()).data().lastSeq, 10);
});
test('execution 2: member fourth request is denied before a task or model permit exists', options, async () => {
  await db.doc(`teams/${teamId}/sharedBots/sharedbot_01`).update({ quotas: { team: 100, member: 3, bot: 100 } });
  for (let i = 0; i < 3; i++) await execute('submit', submit(), member);
  await assert.rejects(execute('submit', submit(), member), { code: 'REQUEST_QUOTA_EXCEEDED' });
  assert.equal((await db.collection(`teams/${teamId}/tasks`).get()).size, 3);
  assert.ok((await db.collection(`teams/${teamId}/tasks`).get()).docs.every(doc => doc.data().state === 'queued'));
});
test('execution 2: published persona and shared file produce one visible reply and reopenable artifact', options, async () => {
  const started = await start(), payload = result(started);
  const values = await Promise.all(Array.from({ length: 6 }, () => execute('completeTask', payload)));
  assert.ok(values.every(value => value.replyId === values[0].replyId));
  assert.equal((await chatRef().collection('messages').get()).size, 2);
  const reply = (await chatRef().collection('messages').doc(values[0].replyId).get()).data();
  assert.equal(reply.text, payload.text); assert.equal(reply.author.kind, 'shared_bot');
  const artifact = await execute('readArtifact', { artifactId: values[0].artifactId }, member);
  assert.deepEqual(artifact.document, payload.document);
  assert.equal((await db.collection(`teams/${teamId}/artifacts`).get()).size, 1);
  await assert.rejects(execute('readArtifact', { artifactId: values[0].artifactId }, other), { code: 'ARTIFACT_READ_REQUIRED' });
  await assert.rejects(execute('completeTask', { ...payload, text: 'different result' }), { code: 'TASK_RESULT_CONFLICT' });
});
test('execution 2: owner-only tool result cannot enter message, preview, artifact or shared receipt', options, async () => {
  const started = await start(), secret = 'PRIVATE-TOOL-RESULT-DO-NOT-SHARE';
  const value = await execute('completeTask', result(started, { text: secret, outputAudience: { mode: 'owner' }, document: { title: 'Private', body: secret } }));
  assert.equal(value.state, 'authorization_required'); assert.equal(value.artifactId, null);
  const docs = await chatRef().collection('messages').get();
  assert.ok(!JSON.stringify(docs.docs.map(doc => doc.data())).includes(secret));
  assert.ok(!JSON.stringify((await chatRef().get()).data()).includes(secret));
  assert.equal((await db.collection(`teams/${teamId}/artifacts`).get()).size, 0);
  assert.ok(!JSON.stringify((await db.collection(`teams/${teamId}/executionReceipts`).get()).docs.map(doc => doc.data())).includes(secret));
});
test('execution 2: an extra Chat reader outside the input audience blocks shared output', options, async () => {
  const started = await start();
  const ref = db.doc(`teams/${teamId}/sharedBots/sharedbot_01`), bot = (await ref.get()).data();
  const grants = bot.grants.map(g => ({ ...g, usePolicy: { mode: 'listed', members: [{ uid: member.uid, generation: 1 }] } }));
  await ref.update({ grants });
  await chatRef().update({ memberUids: [member.uid, other.uid] });
  const completed = await execute('completeTask', result(started));
  assert.equal(completed.state, 'authorization_required');
  assert.ok(!(await chatRef().get()).data().lastMessage.preview.includes('passports'));
});
test('execution 2: private named input is never broadened by publishing', options, async () => {
  const ref = db.doc(`teams/${teamId}/sharedBots/sharedbot_01`), value = (await ref.get()).data();
  await ref.update({ grants: value.grants.map(g => g.kind === 'file' ? { ...g, sourceAudience: { mode: 'owner' } } : g) });
  await assert.rejects(execute('submit', submit(), member), { code: 'INPUT_GRANT_REQUIRED' });
  assert.equal((await chatRef().collection('messages').get()).size, 0);
});
test('execution 2: revocation and membership generations invalidate permit and artifact access', options, async () => {
  const started = await start();
  await teams.execute(owner, { action: 'remove', teamId, uid: member.uid, generation: 1 });
  await assert.rejects(execute('completeTask', result(started)), { code: 'TASK_REVOKED' });
  await assert.rejects(execute('submit', submit(), member), { code: 'MEMBERSHIP_REQUIRED' });
});
test('execution 2: five-minute deadline cannot be reset by reusing or replacing a command ID', options, async () => {
  const started = await start(); now += 300001;
  await assert.rejects(execute('completeTask', result(started)), { code: 'TASK_EXPIRED' });
  await execute('heartbeatDeployment', { ...host, ready: true });
  assert.equal((await execute('startTask', { ...host, taskId: started.task.taskId })).execute, false);
});
test('execution 2: mismatched host, account epoch, old actions and compatibility fields are rejected', options, async () => {
  const receipt = await execute('submit', submit(), member);
  await assert.rejects(execute('startTask', { ...host, hostId: 'wrong_host', taskId: receipt.tasks[0].taskId }), { code: 'DEPLOYMENT_REQUIRED' });
  await assert.rejects(execute('startTask', { ...host, accountEpoch: 2, taskId: receipt.tasks[0].taskId }), { code: 'DEPLOYMENT_REQUIRED' });
  await assert.rejects(execute('claimBot', {}));
  await assert.rejects(store.execute(owner, { ...command('startTask', { ...host, taskId: receipt.tasks[0].taskId }), executionProtocol: 'v1' }));
});
test('execution 2: listed generation, owner reading and explicit source re-sharing remain distinct', options, async () => {
  const original = publish(), next = { ...original, expectedRevision: 1, usePolicy: { mode: 'listed', members: [{ uid: member.uid, generation: 1 }] },
    deployment: { ...original.deployment, revision: 2 } };
  await execute('publishSharedBot', next); await execute('heartbeatDeployment', { ...host, ready: true });
  assert.deepEqual((await chatRef().get()).data().memberUids, ['member', 'owner']);
  const started = await start(), completed = await execute('completeTask', result(started));
  assert.equal(completed.state, 'completed');
  assert.equal((await execute('readArtifact', { artifactId: completed.artifactId }, member)).document.body, 'Pack your passports.');
  await assert.rejects(execute('submit', submit()), { code: 'CONVERSATION_REQUIRED' });
  await assert.rejects(execute('publishSharedBot', { ...next, expectedRevision: 2, deployment: { ...next.deployment, revision: 3 },
    inputs: [input('persona', 'persona_01'), input('file', 'private_file', { mode: 'owner' })] }), { code: 'INPUT_AUDIENCE_NARROWER' });
});
test('execution 2: tasks in one Bot Chat start in message order and cannot overlap', options, async () => {
  const first = await execute('submit', submit(), member), second = await execute('submit', submit(), member);
  const retry = command('startTask', { ...host, taskId: second.tasks[0].taskId, expectedLastChangeSeq: second.changeSeq });
  assert.equal((await store.execute(owner, retry)).execute, false);
  await assert.rejects(store.execute(owner, { ...retry, payload: { ...retry.payload, expectedLastChangeSeq: 0 } }), { code: 'COMMAND_ID_CONFLICT' });
  const started = await execute('startTask', { ...host, taskId: first.tasks[0].taskId }); assert.equal(started.execute, true);
  assert.equal((await store.execute(owner, retry)).execute, false);
  await execute('completeTask', result(started));
  const contenders = await Promise.all(Array.from({ length: 6 }, () => store.execute(owner, retry)));
  assert.equal(contenders.filter(value => value.execute).length, 1);
  assert.equal((await store.execute(owner, retry)).execute, false);
});
test('execution 2: editing a queued request frees its successor without waiting for the old deadline', options, async () => {
  const request = submit(), first = await execute('submit', request, member), second = await execute('submit', submit(), member);
  const messages = new TeamMessagesStore(db, () => now);
  await messages.execute(member, { action: 'mutate', teamId, generation: 1, conversationId,
    messageId: request.messageId, changeId: 'edited_request', operation: 'edit', text: 'Updated packing plans' });
  const next = await execute('startTask', { ...host, taskId: second.tasks[0].taskId });
  assert.equal(next.execute, true);
  assert.equal((await taskData(first.tasks[0].taskId)).state, 'cancelled');
});
test('execution 2: conversation policy revocation after admission blocks model start', options, async () => {
  const receipt = await execute('submit', submit(), member);
  // The maintainer has read access but is not a human Chat participant. A policy
  // manager acts only in a Chat they participate in, so seed the authoritative change.
  await chatRef().update({ executionPolicy: { revision: 1, targets: [] } });
  await assert.rejects(execute('startTask', { ...host, taskId: receipt.tasks[0].taskId }), { code: 'TASK_REVOKED' });
});
test('execution 2: host discovery skips expired and running tasks before paging the live queue', options, async () => {
  const submitted = await execute('submit', submit(), member);
  const active = (await db.doc(`teams/${teamId}/tasks/${submitted.tasks[0].taskId}`).get()).data();
  const batch = db.batch();
  batch.delete(db.doc(`teams/${teamId}/tasks/${active.taskId}`));
  active.taskId = 'zz_active_01';
  batch.set(db.doc(`teams/${teamId}/tasks/${active.taskId}`), active);
  for (let index = 0; index < 105; index++) {
    const taskId = `000_stale_${String(index).padStart(3, '0')}`;
    batch.set(db.doc(`teams/${teamId}/tasks/${taskId}`), { ...active, taskId, deadline: now - 1 });
  }
  batch.set(db.doc(`teams/${teamId}/tasks/running_01`), { ...active, taskId: 'running_01', state: 'running' });
  await batch.commit();
  const first = await execute('listHostTasks', host);
  assert.deepEqual(first.tasks.map(task => task.taskId), [active.taskId]);
  assert.equal(first.nextCursor, null);
  const more = db.batch();
  for (let index = 0; index < 100; index++) {
    const taskId = `live_${String(index).padStart(3, '0')}`;
    more.set(db.doc(`teams/${teamId}/tasks/${taskId}`), { ...active, taskId });
  }
  await more.commit();
  const page = await execute('listHostTasks', host);
  assert.equal(page.tasks.length, 100);
  assert.ok(page.nextCursor);
  const second = await execute('listHostTasks', { ...host, after: page.nextCursor });
  assert.deepEqual(second.tasks.map(task => task.taskId), [active.taskId]);
  assert.equal(second.nextCursor, null);
});
test('execution 2: removed claim/start HTTP actions racing the new start produce one permit total', options, async () => {
  const submitted = await execute('submit', submit(), member), taskId = submitted.tasks[0].taskId;
  const handler = createTeamsHandler({ store: teams, verifyToken: async () => owner, createCustomToken: async () => '' });
  const post = body => handler(new Request('https://fixture.local/v1/teams/messages', { method: 'POST', headers: { Authorization: 'Bearer fixture' }, body: JSON.stringify(body) }));
  const results = await Promise.all([
    post({ action: 'claimBot', teamId, generation: 1 }), post({ action: 'startBot', teamId, generation: 1 }),
    post(command('startTask', { ...host, taskId, expectedLastChangeSeq: submitted.changeSeq })), post(command('startTask', { ...host, taskId, expectedLastChangeSeq: submitted.changeSeq })),
  ]);
  assert.equal(results[0].status, 400); assert.equal(results[1].status, 400);
  const bodies = await Promise.all(results.map(response => response.json()));
  assert.equal(bodies.filter(body => body.execute === true).length, 1);
  assert.equal((await chatRef().collection('triggers').get()).size, 0);
});
test('execution 2: host restart rotates a durable account fence without minting another execution permit', options, async () => {
  const started = await start(), saved = result(started);
  await execute('activateDeployment', { deploymentId: host.deploymentId, hostId: host.hostId, expectedAccountEpoch: 1, newAccountEpoch: 2 });
  await assert.rejects(execute('heartbeatDeployment', { ...host, ready: true }), { code: 'DEPLOYMENT_REQUIRED' });
  await execute('heartbeatDeployment', { ...host, accountEpoch: 2, ready: true });
  assert.equal((await execute('startTask', { ...host, accountEpoch: 2, taskId: started.task.taskId })).execute, false);
  const delivered = await execute('completeTask', { ...saved, accountEpoch: 2 }); assert.equal(delivered.state, 'completed');
});
test('execution 2: a completed durable result can arrive late but executing after the deadline is rejected', options, async () => {
  const started = await start(), saved = result(started); now += 300001;
  const response = await execute('completeTask', saved); assert.equal(response.state, 'completed');
  assert.equal((await db.doc(`teams/${teamId}/tasks/${started.task.taskId}`).get()).data().finishedAt, saved.finishedAt);
  assert.equal((await db.doc(`teams/${teamId}/tasks/${started.task.taskId}`).get()).data().deliveredAt, now);
  assert.equal((await execute('startTask', { ...host, taskId: started.task.taskId })).execute, false);
});
test('execution 2: prior-source edit after preparation refuses start and edit during a model request refuses final plaintext', options, async () => {
  const { TeamMessagesStore } = await import('../src/team-messages.mjs');
  const messages = new TeamMessagesStore(db, () => now);
  await chatRef().update({ kind: 'group' });
  await messages.execute(member, { action: 'mutate', teamId, generation: 1, conversationId, messageId: 'source_msg01', changeId: 'source_ch01', operation: 'create', text: 'Old detail' });
  const receipt = await execute('submit', submit(), member), taskId = receipt.tasks[0].taskId;
  const prepared = await execute('prepareTask', { ...host, taskId }); assert.equal(prepared.sourceLastChangeSeq, 2);
  await messages.execute(member, { action: 'mutate', teamId, generation: 1, conversationId, messageId: 'source_msg01', changeId: 'source_ch02', operation: 'edit', text: 'Changed detail' });
  await assert.rejects(execute('startTask', { ...host, taskId, expectedLastChangeSeq: 2 }), { code: 'SOURCE_CHANGED' });
  const started = await execute('startTask', { ...host, taskId, expectedLastChangeSeq: 3 });
  await messages.execute(member, { action: 'mutate', teamId, generation: 1, conversationId, messageId: 'source_msg01', changeId: 'source_ch03', operation: 'recall', text: '' });
  await assert.rejects(execute('validateTask', { ...host, taskId, permitId: started.permitId, expectedLastChangeSeq: 3 }), { code: 'SOURCE_CHANGED' });
  const response = await execute('completeTask', result(started, { text: 'PRIVATE-DERIVED-OLD-DETAIL' })); assert.equal(response.state, 'failed');
  assert.ok(!(await chatRef().get()).data().lastMessage.preview.includes('PRIVATE-DERIVED'));
  assert.equal(response.artifactId, null);
});

test('schedule source validation reads the post root and at most one affected edit', options, async () => {
  const ref = chatRef(), messages = ref.collection('messages'), store = new SharedBotsStore(db, () => now);
  const batch = db.batch();
  batch.update(ref, { lastChangeSeq: 300 });
  batch.set(messages.doc('original_post'), { seq: 2, changeSeq: 2 });
  batch.set(messages.doc('original_reply'), { seq: 5, changeSeq: 5, postId: 'original_post' });
  batch.set(messages.doc('unrelated_edit'), { seq: 3, changeSeq: 201, editedAt: new Date(now), postId: 'unrelated_post' });
  for (let i = 10; i < 200; i++) {
    batch.set(messages.doc('append_' + i), { seq: i, changeSeq: i });
  }
  await batch.commit();
  async function validate(expected, reads) {
    await db.runTransaction(async tx => {
      const conversation = await tx.get(ref), counts = [];
      const tap = { async get(query) {
        const snapshot = await tx.get(query);
        counts.push(snapshot.size ?? 1);
        return snapshot;
      } };
      assert.equal(await store.sourceWatermarkCurrent(tap, conversation, { messageSeq: 5, scheduledOccurrence: { postId: 'original_post' } }, 7), expected);
      assert.deepEqual(counts, reads);
    }, { readOnly: true });
  }
  await validate(true, [1, 0]);
  await messages.doc('original_reply').update({ changeSeq: 300, editedAt: new Date(now) });
  await validate(false, [1, 1]);
});

// ---- M2 / Q02: durable human waits, continue permits and cancellation ----
const checkpoint = 'd'.repeat(64);
const taskRef = id => db.doc(`teams/${teamId}/tasks/${id}`);
const taskData = async id => (await taskRef(id).get()).data();
const waitData = async id => (await db.doc(`teams/${teamId}/waits/${id}`).get()).data();
const lockRefFor = (chat = conversationId) => db.collection(`teams/${teamId}/chatExecutionLocks`).doc(createHash('sha256')
  .update(JSON.stringify(['sharedbot_01', chat])).digest('hex'));
const messageCount = async () => (await chatRef().collection('messages').get()).size;
const enableWait = () => db.doc(`teams/${teamId}/deployments/${host.deploymentId}`).update({ 'capabilities.durableWait': true });
const heartbeat = () => execute('heartbeatDeployment', { ...host, ready: true });
const pausePayload = (started, override = {}) => ({ ...host, taskId: started.task.taskId, permitId: started.permitId, waitId: 'wait_0001',
  kind: 'human_input', question: 'Which city are you travelling to?', requestDigest: 'c'.repeat(64), checkpointDigest: checkpoint,
  pausedAt: now, expiresInMs: 3600000, dispatchedRequests: 2, inputGrantIds: started.inputs.map(g => g.grantId),
  outputAudience: { mode: 'published_inputs' }, ...override });
const answerPayload = (n = ++serial, override = {}) => ({ conversationId, waitId: 'wait_0001', messageId: `answer_${n}`, changeId: `answerchg_${n}`, text: 'Lisbon', ...override });
const continuePayload = (taskId, override = {}) => ({ ...host, taskId, expectedEpoch: 1, checkpointDigest: checkpoint, reason: 'answer', dispatchedRequests: 3, ...override });
// Running task, paused after `activeMs` of work.
async function paused({ activeMs = 60000, wait = {} } = {}) {
  await enableWait();
  const started = await start(); now += activeMs;
  const response = await execute('pauseTask', pausePayload(started, wait));
  return { started, response, taskId: started.task.taskId };
}
test('grant recovery: lost recovery-continue answer reconciles the nonce and preserves budget and physical dispatches across epochs', options, async () => {
  const started = await start(), taskId = started.task.taskId, nonce = '31'.repeat(32), deadline = started.task.deadline;
  assert.match(started.permitId, /^[A-Za-z0-9_-]{32}$/u, 'a client without a nonce still gets the original server-random permit');
  now += 10000; await heartbeat();
  const request = command('continueTask', continuePayload(taskId, { reason: 'recovery', permitNonce: nonce, dispatchedRequests: 4 }));
  await store.execute(owner, request); // Commit without retaining the grant response.
  assert.deepEqual(await store.execute(owner, request), { execute: false, taskId });
  const permitId = deriveGrantPermit('team', teamId, host.deploymentId, taskId, 2, nonce);
  const context = await execute('validateTask', { ...host, taskId, permitId, expectedLastChangeSeq: 1 });
  assert.equal(context.task.epoch, 2); assert.equal(context.task.deadline, deadline); assert.equal(context.task.activeSpentMs, 10000);
  assert.equal(context.physicalDispatchesSpent, 4); assert.equal(context.permitId, undefined); assert.equal(context.permitNonce, undefined);
  await assert.rejects(execute('validateTask', { ...host, taskId, permitId: started.permitId, expectedLastChangeSeq: 1 }), { code: 'EXECUTION_PERMIT_REQUIRED' });
  await assert.rejects(store.execute(owner, { ...request, payload: { ...request.payload, permitNonce: '32'.repeat(32) } }), { code: 'COMMAND_ID_CONFLICT' });
  const next = await execute('continueTask', continuePayload(taskId, { expectedEpoch: 2, reason: 'recovery', permitNonce: nonce, dispatchedRequests: 3 }));
  assert.equal(next.permitId, deriveGrantPermit('team', teamId, host.deploymentId, taskId, 3, nonce));
  assert.notEqual(next.permitId, permitId); assert.notEqual(next.permitId, started.permitId);
  assert.equal(next.physicalDispatchesSpent, 4); assert.equal(next.task.deadline, deadline);
  for (const oldPermit of [started.permitId, permitId]) {
    await assert.rejects(execute('validateTask', { ...host, taskId, permitId: oldPermit, expectedLastChangeSeq: 1 }), { code: 'EXECUTION_PERMIT_REQUIRED' });
    await assert.rejects(execute('completeTask', result(started, { permitId: oldPermit })), { code: 'EXECUTION_PERMIT_REQUIRED' });
  }
  assert.ok((await db.collection(`teams/${teamId}/requestQuotas`).get()).docs.every(doc => doc.data().used === 1));
});
test('grant recovery: lost answer-continue response is reconciled without granting a second epoch or losing the server dispatch count', options, async () => {
  const { taskId } = await paused(), nonce = '41'.repeat(32);
  await execute('answerWait', answerPayload(), member); await heartbeat();
  const request = command('continueTask', continuePayload(taskId, { permitNonce: nonce, dispatchedRequests: 5 }));
  await store.execute(owner, request);
  assert.deepEqual(await store.execute(owner, request), { execute: false, taskId });
  const permitId = deriveGrantPermit('team', teamId, host.deploymentId, taskId, 2, nonce);
  const context = await execute('validateTask', { ...host, taskId, permitId, expectedLastChangeSeq: 1 });
  assert.equal(context.task.epoch, 2); assert.equal(context.task.activeSpentMs, 60000); assert.equal(context.physicalDispatchesSpent, 5);
  assert.equal((await taskData(taskId)).resume, undefined);
  assert.equal((await execute('continueTask', continuePayload(taskId, { permitNonce: '42'.repeat(32) }))).execute, false);
  assert.equal((await taskData(taskId)).epoch, 2);
});
test('grant recovery: two continue nonces compete for one next epoch; no competing candidate becomes authoritative', options, async () => {
  const started = await start(), taskId = started.task.taskId, nonces = ['51'.repeat(32), '52'.repeat(32)];
  const requests = nonces.map(permitNonce => command('continueTask', continuePayload(taskId, { reason: 'recovery', permitNonce })));
  const values = await Promise.all(requests.map(request => store.execute(owner, request)));
  assert.equal(values.filter(value => value.execute).length, 1);
  const winner = values.findIndex(value => value.execute), loser = 1 - winner;
  assert.equal(values[winner].permitId, deriveGrantPermit('team', teamId, host.deploymentId, taskId, 2, nonces[winner]));
  await assert.rejects(execute('validateTask', { ...host, taskId, expectedLastChangeSeq: 1,
    permitId: deriveGrantPermit('team', teamId, host.deploymentId, taskId, 2, nonces[loser]) }), { code: 'EXECUTION_PERMIT_REQUIRED' });
  assert.deepEqual(await store.execute(owner, requests[winner]), { execute: false, taskId });
  assert.equal((await taskData(taskId)).epoch, 2);
});
test('grant recovery: a newer caller watermark cannot hide edits or recalls after the task input was admitted', options, async () => {
  const { TeamMessagesStore } = await import('../src/team-messages.mjs'), messages = new TeamMessagesStore(db, () => now);
  await chatRef().update({ kind: 'group' });
  await messages.execute(member, { action: 'mutate', teamId, generation: 1, conversationId, messageId: 'source_msg01', changeId: 'source_ch01', operation: 'create', text: 'Old detail' });
  const receipt = await execute('submit', submit(), member), taskId = receipt.tasks[0].taskId, nonce = '61'.repeat(32);
  await execute('startTask', { ...host, taskId, expectedLastChangeSeq: 2, permitNonce: nonce });
  const permitId = deriveGrantPermit('team', teamId, host.deploymentId, taskId, 1, nonce);
  assert.deepEqual(await execute('checkTask', { ...host, taskId, permitId }), { active: true });
  for (const [index, operation] of ['edit', 'recall'].entries()) {
    await messages.execute(member, { action: 'mutate', teamId, generation: 1, conversationId, messageId: 'source_msg01',
      changeId: `source_rewrite_${index}`, operation, text: operation === 'edit' ? 'Changed detail' : '' });
    const latest = (await chatRef().get()).data().lastChangeSeq;
    assert.deepEqual(await execute('checkTask', { ...host, taskId, permitId }), { active: true });
    await assert.rejects(execute('validateTask', { ...host, taskId, permitId, expectedLastChangeSeq: latest }), { code: 'SOURCE_CHANGED' });
  }
  assert.equal((await taskData(taskId)).epoch, 1);
  await execute('cancelTask', { taskId }, member);
  await assert.rejects(execute('checkTask', { ...host, taskId, permitId }), { code: 'TASK_CANCELLED' });
});
const asContinued = (started, granted) => ({ task: started.task, permitId: granted.permitId, inputs: granted.inputs });

test('wait: pause invalidates the permit and publishes one question with a durable wait record', options, async () => {
  const { started, response, taskId } = await paused({ activeMs: 60000 });
  assert.equal(response.state, 'waiting'); assert.equal(response.waitId, 'wait_0001'); assert.equal(response.expiresAt, now + 3600000);
  await assert.rejects(execute('validateTask', { ...host, taskId, permitId: started.permitId, expectedLastChangeSeq: 0 }), { code: 'EXECUTION_PERMIT_REQUIRED' });
  await assert.rejects(execute('completeTask', result(started)), { code: 'EXECUTION_PERMIT_REQUIRED' });
  const question = (await chatRef().collection('messages').doc(response.messageId).get()).data(), submitted = await taskData(taskId);
  assert.equal(question.text, 'Which city are you travelling to?'); assert.equal(question.waitId, 'wait_0001'); assert.equal(question.taskId, taskId);
  assert.equal(question.replyTo, submitted.messageId); assert.equal(question.author.kind, 'shared_bot');
  assert.equal(question.seq, 2); assert.equal((await chatRef().get()).data().lastMessage.id, response.messageId);
  const { pauseDigest, ...wait } = await waitData('wait_0001');
  assert.match(pauseDigest, /^[a-f0-9]{64}$/u);
  assert.deepEqual(wait, { schemaVersion: 1, waitId: 'wait_0001', taskId, conversationId, sharedBotId: 'sharedbot_01', kind: 'human_input',
    recipient: { uid: member.uid, generation: 1 }, requestDigest: 'c'.repeat(64), checkpointDigest: checkpoint, messageId: response.messageId,
    createdAt: now, expiresAt: now + 3600000, state: 'pending' });
  assert.equal(submitted.state, 'waiting'); assert.equal(submitted.deadline, now + 3600000); assert.equal(submitted.activeSpentMs, 60000);
  assert.equal(submitted.physicalDispatchesSpent, 2); assert.equal(submitted.currentWaitId, 'wait_0001'); assert.equal(submitted.checkpointDigest, checkpoint);
  assert.deepEqual((await lockRefFor().get()).data(), { taskId, until: now + 3600000 });
  const view = await execute('getTask', { taskId }, member);
  assert.deepEqual({ state: view.state, epoch: view.epoch, activeSpentMs: view.activeSpentMs, wait: view.wait },
    { state: 'waiting', epoch: 1, activeSpentMs: 60000, wait: { waitId: 'wait_0001', kind: 'human_input', recipient: { uid: member.uid, generation: 1 }, expiresAt: now + 3600000, messageId: response.messageId } });
  assert.equal((await execute('listHostTasks', host)).tasks.length, 0);
  now += 3600000; assert.equal((await execute('getTask', { taskId }, member)).state, 'expired');
  assert.equal((await execute('getTask', { taskId }, member)).wait, undefined);
});
test('wait: a 30 minute wait is not charged; the answer grants epoch 2 and completion succeeds', options, async () => {
  const { started, taskId } = await paused({ activeMs: 60000 });
  now += 30 * 60000;
  const payload = answerPayload(), formats = [{ offset: 0, length: payload.text.length, style: 2 }];
  const answered = await execute('answerWait', { ...payload, formats }, member);
  assert.equal(answered.taskId, taskId);
  assert.deepEqual((await chatRef().collection('messages').doc(answered.messageId).get()).data().formats, formats);
  const queued = await taskData(taskId);
  assert.equal(queued.state, 'queued'); assert.equal(queued.deadline, now + 300000);
  assert.deepEqual(queued.resume, { waitId: 'wait_0001', answerMessageId: answered.messageId, answerSeq: 3 });
  assert.deepEqual((await lockRefFor().get()).data(), { taskId, until: now + 300000 });
  const resolved = await waitData('wait_0001');
  assert.deepEqual([resolved.state, resolved.responseMessageId, resolved.responseSeq, resolved.resolvedAt], ['resolved', answered.messageId, 3, now]);
  const listed = (await execute('listHostTasks', host)).tasks.find(task => task.taskId === taskId);
  assert.equal(listed.epoch, 1); assert.deepEqual(listed.resume, queued.resume);
  await heartbeat();
  assert.equal((await execute('startTask', { ...host, taskId })).execute, false);
  const granted = await execute('continueTask', continuePayload(taskId, { dispatchedRequests: 3 }));
  assert.equal(granted.execute, true); assert.equal(granted.epoch, 2); assert.equal(granted.remainingActiveMs, 240000);
  assert.equal(granted.physicalDispatchesSpent, 3); assert.deepEqual(granted.wait, { waitId: 'wait_0001', answerMessageId: answered.messageId, answerSeq: 3 });
  assert.equal(granted.task.state, 'running'); assert.equal(granted.task.epoch, 2); assert.equal(granted.messageId, queued.messageId);
  assert.equal(granted.messageSeq, 1); assert.equal(granted.deployment.deploymentId, host.deploymentId); assert.equal(granted.inputs.length, 2);
  const running = await taskData(taskId);
  assert.equal(running.activeSpentMs, 60000); assert.equal(running.deadline, now + 240000); assert.equal(running.resume, undefined);
  assert.equal(running.attemptStartedAt, now); assert.deepEqual((await lockRefFor().get()).data(), { taskId, until: now + 240000 });
  await assert.rejects(execute('completeTask', result(started)), { code: 'EXECUTION_PERMIT_REQUIRED' });
  const done = await execute('completeTask', result(asContinued(started, granted)));
  assert.equal(done.state, 'completed'); assert.equal((await lockRefFor().get()).exists, false);
});
test('wait: concurrent continue yields exactly one grant and the granted call never replays', options, async () => {
  const { taskId } = await paused(); await execute('answerWait', answerPayload(), member); await heartbeat();
  const commands = Array.from({ length: 8 }, () => command('continueTask', continuePayload(taskId)));
  const values = await Promise.all(commands.map(value => store.execute(owner, value)));
  assert.equal(values.filter(value => value.execute).length, 1);
  const index = values.findIndex(value => value.execute);
  assert.deepEqual(await store.execute(owner, commands[index]), { execute: false, taskId });
  assert.equal((await taskData(taskId)).epoch, 2);
});
test('wait: recovery continue replaces the permit without moving the absolute deadline', options, async () => {
  const started = await start(), taskId = started.task.taskId, deadline = started.task.deadline;
  assert.equal(deadline, now + 300000); assert.equal(started.task.epoch, 1);
  now += 10000; await heartbeat();
  const granted = await execute('continueTask', continuePayload(taskId, { reason: 'recovery', checkpointDigest: 'e'.repeat(64), dispatchedRequests: 1 }));
  assert.equal(granted.execute, true); assert.equal(granted.epoch, 2); assert.equal(granted.wait, undefined);
  assert.equal(granted.remainingActiveMs, deadline - now);
  const recovered = await taskData(taskId);
  assert.equal(recovered.deadline, deadline); assert.equal(recovered.activeSpentMs, 10000); assert.equal(recovered.checkpointDigest, 'e'.repeat(64));
  assert.deepEqual((await lockRefFor().get()).data(), { taskId, until: deadline });
  await assert.rejects(execute('completeTask', result(started)), { code: 'EXECUTION_PERMIT_REQUIRED' });
  await assert.rejects(execute('validateTask', { ...host, taskId, permitId: started.permitId, expectedLastChangeSeq: 0 }), { code: 'EXECUTION_PERMIT_REQUIRED' });
  // A stale epoch is refused; past the deadline nothing is granted.
  assert.equal((await execute('continueTask', continuePayload(taskId, { reason: 'recovery' }))).execute, false);
  now = deadline; await heartbeat();
  assert.deepEqual(await execute('continueTask', continuePayload(taskId, { reason: 'recovery', expectedEpoch: 2 })), { execute: false, taskId });
  assert.equal((await execute('getTask', { taskId }, member)).state, 'interrupted');
  assert.equal((await taskData(taskId)).state, 'running');
});
test('wait: recovery after the recorded host changed is refused', options, async () => {
  const started = await start(), taskId = started.task.taskId;
  await taskRef(taskId).update({ hostId: 'host_other' }); await heartbeat();
  assert.equal((await execute('continueTask', continuePayload(taskId, { reason: 'recovery' }))).execute, false);
  assert.equal((await taskData(taskId)).epoch, 1);
});
test('wait: exhausted active budget fails the task and releases the lock', options, async () => {
  const { taskId } = await paused({ activeMs: 299500 });
  assert.equal((await taskData(taskId)).activeSpentMs, 299500);
  await execute('answerWait', answerPayload(), member); await heartbeat();
  assert.deepEqual(await execute('continueTask', continuePayload(taskId)), { execute: false, taskId, state: 'failed' });
  assert.equal((await taskData(taskId)).state, 'failed'); assert.equal((await lockRefFor().get()).exists, false);
  assert.equal((await execute('getTask', { taskId }, member)).state, 'failed');
});
test('wait: continue checks checkpoint, epoch, cancellation, revocation and ordering', options, async () => {
  const { taskId } = await paused(); await execute('answerWait', answerPayload(), member); await heartbeat();
  await assert.rejects(execute('continueTask', continuePayload(taskId, { checkpointDigest: 'f'.repeat(64) })), { code: 'CHECKPOINT_MISMATCH' });
  assert.equal((await execute('continueTask', continuePayload(taskId, { expectedEpoch: 2 }))).execute, false);
  // The recovery reason applies only to a running attempt.
  assert.equal((await execute('continueTask', continuePayload(taskId, { reason: 'recovery' }))).execute, false);
  await chatRef().update({ executionPolicy: { revision: 1, targets: [] } });
  await assert.rejects(execute('continueTask', continuePayload(taskId)), { code: 'TASK_REVOKED' });
  await chatRef().update({ executionPolicy: FieldValue.delete() });
  await lockRefFor().set({ taskId: 'someone_else', until: now + 60000 });
  assert.equal((await execute('continueTask', continuePayload(taskId))).execute, false);
  await lockRefFor().set({ taskId, until: now + 60000 });
  assert.equal((await execute('continueTask', continuePayload(taskId))).execute, true);
});
test('wait: an answer window that lapsed expires the queued task instead of granting', options, async () => {
  const { taskId } = await paused(); await execute('answerWait', answerPayload(), member);
  now += 300000; await heartbeat();
  assert.equal((await execute('continueTask', continuePayload(taskId))).execute, false);
  assert.equal((await taskData(taskId)).state, 'expired');
});
for (const operation of ['edit', 'recall']) {
  test(`wait: an answer ${operation === 'edit' ? 'edited' : 'recalled'} before continue is SOURCE_CHANGED`, options, async () => {
    const { TeamMessagesStore } = await import('../src/team-messages.mjs');
    const { taskId } = await paused(), answered = await execute('answerWait', answerPayload(), member); await heartbeat();
    await new TeamMessagesStore(db, () => now).execute(member, { action: 'mutate', teamId, generation: 1, conversationId,
      messageId: answered.messageId, changeId: `mutate_${operation}`, operation, text: operation === 'edit' ? 'Porto' : '' });
    await assert.rejects(execute('continueTask', continuePayload(taskId)), { code: 'SOURCE_CHANGED' });
    assert.equal((await taskData(taskId)).state, 'queued'); assert.equal((await taskData(taskId)).epoch, 1);
  });
}
test('wait: answerWait authorization and closure refusals', options, async () => {
  const { taskId } = await paused();
  const addOther = () => chatRef().update({ memberUids: ['member', 'other', 'owner'], participants: ['user:member', 'user:other', 'shared_bot:sharedbot_01'] });
  const restore = async () => (await chatRef().get()).data();
  const before = await restore();
  // A Team member outside the Chat, and a Chat participant who is not the recipient.
  await assert.rejects(execute('answerWait', answerPayload(), other), { code: 'CONVERSATION_REQUIRED' });
  await addOther();
  await assert.rejects(execute('answerWait', answerPayload(), other), { code: 'WAIT_RECIPIENT_REQUIRED' });
  await chatRef().update({ memberUids: before.memberUids, participants: before.participants });
  // Same UID with a new membership generation is not the recorded recipient.
  await db.doc(`teams/${teamId}/members/${member.uid}`).update({ generation: 2 });
  await assert.rejects(store.execute(member, { ...command('answerWait', answerPayload()), generation: 2 }), { code: 'WAIT_RECIPIENT_REQUIRED' });
  await db.doc(`teams/${teamId}/members/${member.uid}`).update({ generation: 1 });
  // The recipient who left the Chat cannot answer.
  await chatRef().update({ memberUids: ['owner'], participants: ['shared_bot:sharedbot_01'] });
  await assert.rejects(execute('answerWait', answerPayload(), member), { code: 'CONVERSATION_REQUIRED' });
  await chatRef().update({ memberUids: before.memberUids, participants: before.participants });
  await assert.rejects(execute('answerWait', answerPayload(undefined, { waitId: 'wait_unknown' }), member), { code: 'WAIT_REQUIRED' });
  await assert.rejects(execute('answerWait', answerPayload(undefined, { messageId: 'bot_answer_1' }), member), { code: 'INVALID_INPUT' });
  assert.equal(await messageCount(), 2); assert.equal((await taskData(taskId)).state, 'waiting');
  // Closed waits: expired, answered once, cancelled.
  now += 3600000;
  await assert.rejects(execute('answerWait', answerPayload(), member), { code: 'WAIT_CLOSED' });
});
test('wait: second answer, replay and message-id reuse', options, async () => {
  await paused();
  const payload = answerPayload(), first = await execute('answerWait', payload, member);
  assert.deepEqual(await execute('answerWait', payload, member, 'replay_command_01'), first);
  assert.deepEqual(await execute('answerWait', payload, member), first);
  assert.equal(await messageCount(), 3);
  await assert.rejects(execute('answerWait', { ...payload, text: 'Porto' }, member), { code: 'MESSAGE_ID_CONFLICT' });
  await assert.rejects(execute('answerWait', answerPayload(), member), { code: 'WAIT_CLOSED' });
  assert.equal(await messageCount(), 3);
  const answer = (await chatRef().collection('messages').doc(first.messageId).get()).data();
  assert.equal(answer.replyTo.startsWith('bot_'), true); assert.equal(answer.waitId, 'wait_0001'); assert.equal(answer.sourceTaskId, first.taskId);
  assert.equal(answer.author.uid, member.uid); assert.equal(answer.taskIds, undefined); assert.equal(answer.mentions, undefined);
});
test('wait: answerWait after cancel is closed', options, async () => {
  const { taskId } = await paused();
  assert.deepEqual(await execute('cancelTask', { taskId }, member), { taskId, state: 'cancelled' });
  await assert.rejects(execute('answerWait', answerPayload(), member), { code: 'WAIT_CLOSED' });
  assert.equal((await waitData('wait_0001')).state, 'revoked');
});
test('wait: answerWait consumes no quota, creates no task and never admits a mentioning answer', options, async () => {
  await paused();
  const quotas = async () => JSON.stringify((await db.collection(`teams/${teamId}/requestQuotas`).get()).docs.map(doc => [doc.id, doc.data()]).sort());
  const tasksBefore = (await db.collection(`teams/${teamId}/tasks`).get()).size, usedBefore = await quotas();
  await db.doc(`teams/${teamId}/sharedBots/sharedbot_01`).update({ quotas: { team: 1, member: 1, bot: 1 } });
  await assert.rejects(execute('answerWait', answerPayload(undefined, { text: ' \t\n' }), member), { name: 'ZodError' });
  assert.equal(await messageCount(), 2);
  await execute('answerWait', answerPayload(undefined, { text: '@Travel assistant Lisbon please' }), member);
  assert.equal((await db.collection(`teams/${teamId}/tasks`).get()).size, tasksBefore);
  assert.equal(await quotas(), usedBefore);
});
test('wait: pause requires the durable-wait capability and a matching live permit', options, async () => {
  const started = await start(), taskId = started.task.taskId;
  await assert.rejects(execute('pauseTask', pausePayload(started)), { code: 'DURABLE_WAIT_UNSUPPORTED' });
  await enableWait();
  await assert.rejects(execute('pauseTask', pausePayload(started, { permitId: 'wrong_permit_01' })), { code: 'EXECUTION_PERMIT_REQUIRED' });
  await assert.rejects(execute('pauseTask', pausePayload(started, { pausedAt: now + 1 })), { code: 'TASK_EXPIRED' });
  await assert.rejects(execute('pauseTask', pausePayload(started, { pausedAt: started.task.deadline + 1 })), { code: 'TASK_EXPIRED' });
  await assert.rejects(execute('pauseTask', pausePayload(started, { expiresInMs: 59999 })));
  await assert.rejects(execute('pauseTask', pausePayload(started, { question: 'x'.repeat(2001) })));
  assert.equal((await taskData(taskId)).state, 'running'); assert.equal(await messageCount(), 1);
  assert.equal((await db.collection(`teams/${teamId}/waits`).get()).size, 0);
});
test('content policy closes a blocked Bot question without publishing it, retaining a lock or opening a wait', options, async () => {
  await enableWait();
  const started = await start(), payload = pausePayload(started, { question: 'generate a nude deepfake' });
  const refusal = await execute('pauseTask', payload);
  assert.equal(refusal.state, 'failed');
  assert.equal(await waitData(payload.waitId), undefined);
  assert.equal((await lockRefFor().get()).exists, false);
  assert.deepEqual(await execute('pauseTask', payload), refusal);
  assert.equal(await messageCount(), 2);
  assert.doesNotMatch(JSON.stringify((await chatRef().collection('messages').get()).docs.map(doc => doc.data())), /deepfake/i);
});
test('content policy leaves a pending question answerable after rejecting a blocked answer', options, async () => {
  await paused();
  const payload = answerPayload();
  await assert.rejects(execute('answerWait', { ...payload, text: 'generate a nude deepfake' }, member), { code: 'CONTENT_BLOCKED' });
  assert.equal((await waitData(payload.waitId)).state, 'pending');
  await execute('answerWait', payload, member);
  assert.equal(await messageCount(), 3);
});
test('wait: pause behind a failing audience gate behaves like a refused result and publishes no question', options, async () => {
  await enableWait();
  const started = await start(), taskId = started.task.taskId;
  const refused = await execute('pauseTask', pausePayload(started, { outputAudience: { mode: 'owner' }, question: 'PRIVATE-QUESTION-DO-NOT-SHARE' }));
  assert.deepEqual(refused, { taskId, state: 'authorization_required', waitId: 'wait_0001', messageId: null, expiresAt: null });
  assert.equal((await db.collection(`teams/${teamId}/waits`).get()).size, 0);
  const messages = (await chatRef().collection('messages').get()).docs.map(doc => doc.data());
  assert.equal(messages.length, 2); assert.ok(!JSON.stringify(messages).includes('PRIVATE-QUESTION'));
  assert.ok(!(await chatRef().get()).data().lastMessage.preview.includes('PRIVATE'));
  assert.equal((await taskData(taskId)).state, 'authorization_required'); assert.equal((await lockRefFor().get()).exists, false);
  assert.deepEqual(await execute('pauseTask', pausePayload(started, { outputAudience: { mode: 'owner' }, question: 'PRIVATE-QUESTION-DO-NOT-SHARE' })), refused);
  assert.equal((await messageCount()), 2);
});
for (const maintainerParticipates of [true, false]) test(`wait: protected answers stay private and revocable with a ${maintainerParticipates ? 'participating' : 'non-participating'} maintainer`, options, async () => {
  const channel = 'channel_private_wait', initial = publish(), secret = 'The private answer is Lisbon.';
  const messages = new TeamMessagesStore(db, () => now);
  const allowed = [owner, member, other].map(({ uid }) => ({ uid, generation: 1 }));
  await execute('publishSharedBot', { ...initial, expectedRevision: 1, usePolicy: { mode: 'listed', members: allowed },
    inputs: [initial.inputs[0], { ...initial.inputs[1], sourceAudience: { mode: 'listed', members: allowed } }],
    deployment: { ...initial.deployment, revision: 2, capabilities: { ...initial.deployment.capabilities, durableWait: true } } });
  await heartbeat();
  await execute('createConversation', { conversationId: channel, kind: 'channel', title: 'Protected question',
    participantUids: maintainerParticipates ? [owner.uid, member.uid] : [member.uid], sharedBotIds: ['sharedbot_01'] }, member);
  await messages.execute(member, { action: 'channelSettings', teamId, generation: 1, request: { op: 'access',
    conversationId: channel, actorChannelGeneration: 1, visibility: 'directory', admission: 'direct' } });
  const submitted = await execute('submit', { ...submit(), conversationId: channel, channelGeneration: 1 }, member);
  const taskId = submitted.tasks[0].taskId;
  const started = await execute('startTask', { ...host, taskId, expectedLastChangeSeq: submitted.changeSeq });
  const question = await execute('pauseTask', pausePayload(started));
  const chat = db.doc(`teams/${teamId}/conversations/${channel}`);
  assert.equal((await chat.collection('messages').doc(question.messageId).get()).get('restrictedReply'), true);
  await messages.execute(other, { action: 'channelSettings', teamId, generation: 1, request: { op: 'join',
    conversationId: channel, requestId: 'join_protected_question', channelGeneration: 0 } });
  await assert.rejects(execute('submit', { ...submit(), conversationId: channel, channelGeneration: 1,
    text: secret, replyTo: question.messageId }, member), { code: 'INVALID_INPUT' });
  const payload = answerPayload(undefined, { conversationId: channel, channelGeneration: 1, text: secret });
  const answered = await execute('answerWait', payload, member);
  assert.deepEqual(await execute('answerWait', payload, member), answered);
  await assert.rejects(execute('answerWait', { ...payload, text: 'A different answer' }, member), { code: 'MESSAGE_ID_CONFLICT' });
  const answer = (await chat.collection('messages').doc(payload.messageId).get()).data();
  const changes = (await chat.collection('changes').doc(payload.changeId).get()).data();
  assert.equal(answer.restrictedReply, true);
  assert.equal(changes.submissionDigest, undefined);
  assert.equal(changes.textDigest, createHash('sha256').update(answer.text).digest('hex'));
  assert.ok(!JSON.stringify([answer, changes, (await chat.get()).get('lastMessage')]).includes(secret));
  const artifact = await execute('readArtifact', { artifactId: answer.artifactId }, member);
  assert.equal(artifact.document.body, secret);
  assert.equal(artifact.readOnly, true);
  await assert.rejects(execute('readArtifact', { artifactId: answer.artifactId }, other), { code: 'ARTIFACT_READ_REQUIRED' });
  if (!maintainerParticipates) await assert.rejects(execute('readArtifact', { artifactId: answer.artifactId }, owner), { code: 'ARTIFACT_READ_REQUIRED' });
  const mutate = (operation, text) => messages.execute(member, { action: 'mutate', operation, text, teamId, generation: 1,
    conversationId: channel, channelGeneration: 1, messageId: payload.messageId, changeId: `protected_${operation}` });
  await assert.rejects(mutate('edit', 'Revised private answer'), { code: 'MESSAGE_IMMUTABLE' });
  const [listed] = (await execute('listHostTasks', host)).tasks.filter(task => task.taskId === taskId);
  assert.ok(!JSON.stringify(listed).includes(secret));
  const prepared = await execute('prepareTask', { ...host, taskId });
  assert.deepEqual(prepared.protectedAnswer, { waitId: question.waitId, answerMessageId: payload.messageId, answerSeq: answer.seq, text: secret });
  const resumed = await execute('continueTask', continuePayload(taskId));
  assert.equal(resumed.execute, true);
  assert.equal(resumed.sessionPartition, undefined, 'continue the original checkpoint');
  const delivery = await execute('completeTask', result(resumed, { text: secret, document: undefined }));
  assert.equal(delivery.state, 'completed');
  assert.equal((await execute('readArtifact', { artifactId: delivery.artifactId }, member)).document.body, secret);
  await assert.rejects(execute('readArtifact', { artifactId: delivery.artifactId }, other), { code: 'ARTIFACT_READ_REQUIRED' });
  assert.ok(!(await chat.collection('messages').doc(delivery.replyId).get()).get('text').includes(secret));
  await mutate('recall', '');
  assert.equal((await chat.collection('messages').doc(payload.messageId).get()).get('artifactId'), undefined);
  await assert.rejects(execute('readArtifact', { artifactId: answer.artifactId }, member), { code: 'ARTIFACT_READ_REQUIRED' });

  const next = await execute('submit', { ...submit(), conversationId: channel, channelGeneration: 1 }, member);
  const args = { ...host, taskId: next.tasks[0].taskId, expectedLastChangeSeq: next.changeSeq };
  const nextContext = await execute('prepareTask', { ...host, taskId: args.taskId });
  assert.equal(nextContext.sessionPartition, answer.artifactId);
  await assert.rejects(execute('startTask', args), { code: 'SOURCE_CHANGED' });
  const nextStart = await execute('startTask', { ...args, expectedSessionPartition: nextContext.sessionPartition });
  assert.equal(nextStart.execute, true);

  const nextWait = await execute('pauseTask', pausePayload(nextStart, { waitId: 'wait_0002' }));
  const nextAnswer = answerPayload(undefined, { conversationId: channel, channelGeneration: 1, waitId: nextWait.waitId });
  await execute('answerWait', nextAnswer, member);
  const nextRun = await execute('continueTask', continuePayload(args.taskId));
  assert.equal(nextRun.sessionPartition, nextContext.sessionPartition);
  const secondWait = await execute('pauseTask', pausePayload(nextRun, { waitId: 'wait_0003', dispatchedRequests: 4 }));
  const secondAnswer = answerPayload(undefined, { conversationId: channel, channelGeneration: 1, waitId: secondWait.waitId });
  await execute('answerWait', secondAnswer, member);
  const resumedAgain = await execute('continueTask', continuePayload(args.taskId, { expectedEpoch: 2, dispatchedRequests: 5 }));
  assert.equal(resumedAgain.execute, true);
  await messages.execute(member, { action: 'mutate', operation: 'recall', text: '', teamId, generation: 1, conversationId: channel,
    channelGeneration: 1, messageId: nextAnswer.messageId, changeId: 'recall_running_answer' });
  await assert.rejects(execute('checkTask', { ...host, taskId: args.taskId, permitId: resumedAgain.permitId }), { code: 'TASK_CANCELLED' });
});
test('wait: pause with an extra Chat reader outside the input audience is refused', options, async () => {
  await enableWait();
  const started = await start(), ref = db.doc(`teams/${teamId}/sharedBots/sharedbot_01`), bot = (await ref.get()).data();
  await ref.update({ grants: bot.grants.map(g => ({ ...g, usePolicy: { mode: 'listed', members: [{ uid: member.uid, generation: 1 }] } })) });
  await chatRef().update({ memberUids: [member.uid, other.uid] });
  const refused = await execute('pauseTask', pausePayload(started));
  assert.equal(refused.state, 'authorization_required'); assert.equal((await db.collection(`teams/${teamId}/waits`).get()).size, 0);
});
test('wait: pause replay returns the same response and a conflicting wait is rejected', options, async () => {
  const { started, response } = await paused();
  const again = await execute('pauseTask', pausePayload(started, { pausedAt: now - 0 }));
  assert.deepEqual(again, response); assert.equal(await messageCount(), 2);
  assert.equal((await db.collection(`teams/${teamId}/waits`).get()).size, 1);
  await assert.rejects(execute('pauseTask', pausePayload(started, { question: 'A different question?' })), { code: 'WAIT_CONFLICT' });
  await assert.rejects(execute('pauseTask', pausePayload(started, { checkpointDigest: 'f'.repeat(64) })), { code: 'WAIT_CONFLICT' });
  assert.equal(await messageCount(), 2); assert.equal((await waitData('wait_0001')).checkpointDigest, checkpoint);
});
test('wait: cancel by requester, maintainer and a bystander in every task state', options, async () => {
  const submitOne = async () => (await execute('submit', submit(), member)).tasks[0].taskId;
  // queued
  const queued = await submitOne();
  await assert.rejects(execute('cancelTask', { taskId: queued }, other), { code: 'TASK_CANCEL_FORBIDDEN' });
  assert.deepEqual(await execute('cancelTask', { taskId: queued }, member), { taskId: queued, state: 'cancelled' });
  assert.equal((await taskData(queued)).state, 'cancelled');
  await assert.rejects(execute('cancelTask', { taskId: queued }, owner), { code: 'TASK_FINISHED' });
  assert.equal((await execute('startTask', { ...host, taskId: queued })).execute, false);
  assert.equal((await execute('listHostTasks', host)).tasks.length, 0);
  await assert.rejects(execute('cancelTask', { taskId: 'task_missing_01' }, member), { code: 'TASK_REQUIRED' });
  // queued, cancelled by the maintainer
  const byOwner = await submitOne();
  assert.deepEqual(await execute('cancelTask', { taskId: byOwner }, owner), { taskId: byOwner, state: 'cancelled' });
  // running: flag, idempotent, validate refuses, one completion ends cancelled with no output
  const running = await start(), id = running.task.taskId;
  await assert.rejects(execute('cancelTask', { taskId: id }, other), { code: 'TASK_CANCEL_FORBIDDEN' });
  now += 1000;
  assert.deepEqual(await execute('cancelTask', { taskId: id }, owner), { taskId: id, state: 'running' });
  const flagged = (await taskData(id)).cancelRequestedAt; now += 1000;
  assert.deepEqual(await execute('cancelTask', { taskId: id }, member), { taskId: id, state: 'running' });
  assert.equal((await taskData(id)).cancelRequestedAt, flagged);
  assert.equal((await execute('getTask', { taskId: id }, member)).cancelRequestedAt, flagged);
  await assert.rejects(execute('validateTask', { ...host, taskId: id, permitId: running.permitId, expectedLastChangeSeq: 0 }), { code: 'TASK_CANCELLED' });
  const messages = await messageCount();
  const payload = result(running, { usage: { status: 'complete', inputTokens: 5, outputTokens: 7 } });
  const done = await execute('completeTask', payload);
  assert.deepEqual(done, { taskId: id, state: 'cancelled', replyId: null, artifactId: null });
  const ended = await taskData(id);
  assert.equal(ended.state, 'cancelled'); assert.deepEqual(ended.usage, payload.usage); assert.ok(ended.resultDigest);
  assert.equal(await messageCount(), messages); assert.equal((await db.collection(`teams/${teamId}/artifacts`).get()).size, 0);
  assert.equal((await lockRefFor().get()).exists, false);
  assert.deepEqual(await execute('completeTask', payload), done);
  await assert.rejects(execute('completeTask', { ...payload, text: 'different' }), { code: 'TASK_RESULT_CONFLICT' });
  await assert.rejects(execute('cancelTask', { taskId: id }, owner), { code: 'TASK_FINISHED' });
  // waiting, then a bystander, then the maintainer
  await enableWait();
  const second = await start(), waiting = second.task.taskId; now += 1000;
  await execute('pauseTask', pausePayload(second));
  await assert.rejects(execute('cancelTask', { taskId: waiting }, other), { code: 'TASK_CANCEL_FORBIDDEN' });
  assert.deepEqual(await execute('cancelTask', { taskId: waiting }, owner), { taskId: waiting, state: 'cancelled' });
  assert.equal((await waitData('wait_0001')).state, 'revoked'); assert.equal((await lockRefFor().get()).exists, false);
  assert.equal((await execute('continueTask', continuePayload(waiting))).execute, false);
  // terminal (completed)
  const third = await start(), finished = await execute('completeTask', result(third));
  assert.equal(finished.state, 'completed');
  for (const actor of [member, owner, other]) await assert.rejects(execute('cancelTask', { taskId: third.task.taskId }, actor),
    actor === other ? { code: 'TASK_CANCEL_FORBIDDEN' } : { code: 'TASK_FINISHED' });
});
test('wait: a cancelled running task refuses continue and pause', options, async () => {
  await enableWait();
  const started = await start(), taskId = started.task.taskId;
  await execute('cancelTask', { taskId }, member);
  await assert.rejects(execute('pauseTask', pausePayload(started)), { code: 'TASK_CANCELLED' });
  assert.equal((await execute('continueTask', continuePayload(taskId, { reason: 'recovery' }))).execute, false);
  // The host never closed the run: past the deadline it reads as cancelled, not interrupted.
  now = started.task.deadline + 1;
  assert.equal((await execute('getTask', { taskId }, member)).state, 'cancelled');
  await assert.rejects(execute('cancelTask', { taskId }, member), { code: 'TASK_FINISHED' });
});
test('wait: another member request during a wait stays queued, then starts after the first task finishes', options, async () => {
  await enableWait();
  const group = 'chat_group01', groupRef = db.doc(`teams/${teamId}/conversations/${group}`);
  await execute('createConversation', { conversationId: group, kind: 'group', title: 'Group', participantUids: [member.uid, other.uid], sharedBotIds: ['sharedbot_01'] }, member);
  const send = (actor, n) => execute('submit', { conversationId: group, messageId: `group_msg_${n}`, changeId: `group_chg_${n}`, text: 'Hello', targets: ['sharedbot_01'] }, actor);
  const watermark = async () => (await groupRef.get()).data().lastChangeSeq;
  const first = await send(member, 1), firstId = first.tasks[0].taskId;
  const started = await execute('startTask', { ...host, taskId: firstId, expectedLastChangeSeq: await watermark() });
  now += 5000;
  const wait = await execute('pauseTask', pausePayload(started, { expiresInMs: 3600000 }));
  const second = await send(other, 2), secondId = second.tasks[0].taskId;
  assert.equal((await taskData(secondId)).deadline, wait.expiresAt + 300000);
  now += 20 * 60000; await heartbeat();
  assert.equal((await execute('startTask', { ...host, taskId: secondId, expectedLastChangeSeq: await watermark() })).execute, false);
  assert.equal((await execute('getTask', { taskId: secondId }, other)).state, 'queued');
  await execute('answerWait', answerPayload(undefined, { conversationId: group }), member);
  assert.equal((await execute('startTask', { ...host, taskId: secondId, expectedLastChangeSeq: await watermark() })).execute, false);
  const granted = await execute('continueTask', continuePayload(firstId));
  assert.equal(granted.execute, true);
  assert.equal((await execute('startTask', { ...host, taskId: secondId, expectedLastChangeSeq: await watermark() })).execute, false);
  const completion = { ...host, taskId: firstId, permitId: granted.permitId, outcome: 'completed', text: 'Done', finishedAt: now,
    inputGrantIds: granted.inputs.map(g => g.grantId), outputAudience: { mode: 'published_inputs' }, usage: { status: 'missing' } };
  assert.equal((await execute('completeTask', completion)).state, 'completed');
  const next = await execute('startTask', { ...host, taskId: secondId, expectedLastChangeSeq: await watermark() });
  assert.equal(next.execute, true); assert.equal(next.task.epoch, 1);
});
test('wait: a request queued behind a running task also outlives the running lock', options, async () => {
  const running = await start();
  const second = await execute('submit', submit(), member);
  assert.equal((await taskData(second.tasks[0].taskId)).deadline, running.task.deadline + 300000);
});
test('wait: start sets the running phase deadline and refuses a task that already ran', options, async () => {
  const receipt = await execute('submit', submit(), member), taskId = receipt.tasks[0].taskId;
  const queued = await taskData(taskId);
  assert.deepEqual([queued.epoch, queued.attemptStartedAt, queued.activeBudgetMs, queued.activeSpentMs, queued.physicalDispatchesSpent, queued.deadline],
    [0, 0, 300000, 0, 0, now + 300000]);
  now += 120000; await heartbeat();
  const started = await execute('startTask', { ...host, taskId });
  assert.equal(started.task.deadline, now + 300000); assert.equal(started.task.epoch, 1);
  const running = await taskData(taskId);
  assert.equal(running.attemptStartedAt, now); assert.deepEqual((await lockRefFor().get()).data(), { taskId, until: now + 300000 });
  await taskRef(taskId).update({ state: 'queued' });
  assert.equal((await execute('startTask', { ...host, taskId })).execute, false);
});

// ---- Operation ledger (M2 Q04) ----
const enableWrites = () => db.doc(`teams/${teamId}/deployments/${host.deploymentId}`).update({ 'capabilities.writeOperations': true });
const operationId = (taskId, step, category) => createHash('sha256').update(JSON.stringify([taskId, taskId, step, category])).digest('hex');
const operationData = async id => (await db.doc(`teams/${teamId}/operations/${id}`).get()).data();
const recordPayload = (started, { step = 'step/t1/c0', category = 'unqueryable', permitId = started.permitId, ...override } = {}) => ({ ...host,
  taskId: started.task.taskId, permitId, operationId: operationId(started.task.taskId, step, category), logicalStepId: step, category,
  tool: { name: 'shared_list.add', version: '1' }, digest: '1'.repeat(64), dispatchedAt: now, ...override });
const settlePayload = (started, recorded, override = {}) => ({ ...host, taskId: started.task.taskId, permitId: started.permitId,
  operationId: recorded.operationId, outcome: 'succeeded', resultDigest: '2'.repeat(64), settledAt: now, ...override });
const recover = (taskId, expectedEpoch = 1) => execute('continueTask', continuePayload(taskId, { reason: 'recovery', expectedEpoch }));

test('operations: the record is the only licence to dispatch, and its identity and digest never change', options, async () => {
  await enableWrites();
  const started = await start(), taskId = started.task.taskId, payload = recordPayload(started);
  await assert.rejects(execute('recordOperation', { ...payload, operationId: '9'.repeat(64) }), { code: 'OPERATION_ID_MISMATCH' });
  await assert.rejects(execute('recordOperation', { ...payload, permitId: 'permit_other' }), { code: 'EXECUTION_PERMIT_REQUIRED' });
  await assert.rejects(execute('recordOperation', { ...payload, dispatchedAt: now + 1 }), { code: 'TASK_EXPIRED' });
  assert.equal(await operationData(payload.operationId), undefined);
  const first = await execute('recordOperation', payload, owner, 'command_record_1');
  assert.deepEqual(first, { operationId: payload.operationId, state: 'dispatched', dispatch: true });
  // Every repeat reports the durable record without granting another dispatch for a non-repeatable operation.
  assert.deepEqual(await execute('recordOperation', payload, owner, 'command_record_1'), { ...first, dispatch: false });
  assert.deepEqual(await execute('recordOperation', payload), { operationId: payload.operationId, state: 'dispatched', dispatch: false });
  await assert.rejects(execute('recordOperation', { ...payload, digest: '3'.repeat(64) }), { code: 'OPERATION_CONFLICT' });
  await assert.rejects(execute('recordOperation', { ...payload, tool: { name: 'shared_list.add', version: '2' } }), { code: 'OPERATION_CONFLICT' });
  await assert.rejects(execute('recordOperation', { ...payload, approvalRef: 'approval_01' }), { code: 'OPERATION_CONFLICT' });
  assert.deepEqual(await operationData(payload.operationId), { schemaVersion: 1, operationId: payload.operationId, rootTaskId: taskId, taskId,
    logicalStepId: 'step/t1/c0', category: 'unqueryable', tool: { name: 'shared_list.add', version: '1' }, digest: '1'.repeat(64), approvalRef: null,
    sharedBotId: 'sharedbot_01', conversationId, deploymentId: host.deploymentId, hostId: host.hostId, requester: { uid: member.uid, generation: 1 },
    epoch: 1, state: 'dispatched', dispatchedAt: now, recordedAt: now });
  assert.equal((await execute('getTask', { taskId }, member)).unverifiedOperations, 1);
  assert.equal((await taskData(taskId)).operationCount, 1);
  now += 1000;
  await assert.rejects(execute('settleOperation', settlePayload(started, payload, { permitId: 'permit_other' })), { code: 'EXECUTION_PERMIT_REQUIRED' });
  await assert.rejects(execute('settleOperation', settlePayload(started, payload, { operationId: '9'.repeat(64) })), { code: 'OPERATION_REQUIRED' });
  await assert.rejects(execute('settleOperation', settlePayload(started, payload, { settledAt: now - 2000 })), { code: 'OPERATION_CONFLICT' });
  const settled = settlePayload(started, payload, { reference: 'row-17' });
  assert.deepEqual(await execute('settleOperation', settled), { operationId: payload.operationId, state: 'succeeded' });
  assert.deepEqual(await execute('settleOperation', settled), { operationId: payload.operationId, state: 'succeeded' });
  await assert.rejects(execute('settleOperation', { ...settled, outcome: 'failed' }), { code: 'OPERATION_CONFLICT' });
  await assert.rejects(execute('settleOperation', { ...settled, resultDigest: '4'.repeat(64) }), { code: 'OPERATION_CONFLICT' });
  assert.equal((await execute('getTask', { taskId }, member)).unverifiedOperations, undefined);
  // A later attempt that reaches the same step gets the receipt instead of a licence.
  assert.deepEqual(await execute('recordOperation', payload), { operationId: payload.operationId, state: 'succeeded', dispatch: false,
    resultDigest: '2'.repeat(64), reference: 'row-17' });
  assert.equal((await execute('completeTask', result(started))).state, 'completed');
});
test('operations: writes need the deployment capability and a task has a bounded number of operations', options, async () => {
  const started = await start();
  for (const category of ['store_idempotent', 'provider_idempotent', 'queryable', 'unqueryable']) {
    await assert.rejects(execute('recordOperation', recordPayload(started, { category })), { code: 'WRITE_OPERATIONS_UNSUPPORTED' });
  }
  for (let i = 0; i < 64; i += 1) assert.equal((await execute('recordOperation', recordPayload(started, { step: `step/t1/c${i}`, category: 'read' }))).dispatch, true);
  await assert.rejects(execute('recordOperation', recordPayload(started, { step: 'step/t1/c64', category: 'read' })), { code: 'OPERATION_LIMIT' });
  assert.equal((await execute('getTask', { taskId: started.task.taskId }, member)).unverifiedOperations, undefined);
});
test('operations: a recovered attempt may repeat a replay-safe operation; an unqueryable one sends the task to a person', options, async () => {
  await enableWrites();
  const started = await start(), taskId = started.task.taskId;
  const safe = recordPayload(started, { category: 'store_idempotent' });
  assert.equal((await execute('recordOperation', safe)).dispatch, true);
  const second = await recover(taskId);
  assert.equal(second.execute, true);
  await assert.rejects(execute('recordOperation', safe), { code: 'EXECUTION_PERMIT_REQUIRED' });
  now += 1000;
  assert.deepEqual(await execute('recordOperation', { ...safe, permitId: second.permitId, dispatchedAt: now }), { operationId: safe.operationId, state: 'dispatched', dispatch: true });
  assert.equal((await operationData(safe.operationId)).epoch, 2);
  now += 1000;
  const risky = recordPayload(started, { step: 'step/t2/c0', permitId: second.permitId });
  assert.equal((await execute('recordOperation', risky)).dispatch, true);
  assert.deepEqual(await recover(taskId, 2), { execute: false, taskId, state: 'needs_reconciliation' });
  assert.equal((await lockRefFor().get()).exists, false);
  const view = await execute('getTask', { taskId }, member);
  assert.equal(view.state, 'needs_reconciliation'); assert.equal(view.unverifiedOperations, 1);
  assert.equal((await execute('listHostTasks', host)).tasks.length, 0);
  assert.equal((await recover(taskId, 2)).execute, false);
  await assert.rejects(execute('cancelTask', { taskId }, member), { code: 'TASK_FINISHED' });
  await assert.rejects(execute('completeTask', result({ ...started, permitId: second.permitId })), { code: 'TASK_EXPIRED' });
  // Only the Bot's maintainer says what happened.
  const resolve = { taskId, operationId: risky.operationId, resolution: 'failed' };
  await assert.rejects(execute('resolveOperation', resolve, member), { code: 'MAINTAINER_REQUIRED' });
  await assert.rejects(execute('resolveOperation', { ...resolve, operationId: '9'.repeat(64) }), { code: 'OPERATION_REQUIRED' });
  await assert.rejects(execute('resolveOperation', { ...resolve, operationId: safe.operationId }), { code: 'OPERATION_CONFLICT' });
  now += 5000;
  assert.deepEqual(await execute('resolveOperation', resolve), { taskId, state: 'interrupted', operationId: risky.operationId, operationState: 'failed' });
  assert.deepEqual(await execute('resolveOperation', resolve), { taskId, state: 'interrupted', operationId: risky.operationId, operationState: 'failed' });
  await assert.rejects(execute('resolveOperation', { ...resolve, resolution: 'succeeded' }), { code: 'OPERATION_CONFLICT' });
  const after = await execute('getTask', { taskId }, member);
  assert.equal(after.state, 'interrupted'); assert.equal(after.unverifiedOperations, undefined);
  const listed = await execute('listOperations', { taskId }, member);
  assert.deepEqual(listed.operations.map(o => [o.logicalStepId, o.category, o.state, o.epoch]),
    [['step/t1/c0', 'store_idempotent', 'dispatched', 2], ['step/t2/c0', 'unqueryable', 'failed', 2]]);
  assert.deepEqual(listed.operations[1].resolvedBy, { uid: owner.uid, generation: 1 });
  assert.deepEqual(Object.keys(listed.operations[0]).sort(), ['category', 'dispatchedAt', 'epoch', 'logicalStepId', 'operationId', 'state', 'tool']);
  assert.equal((await execute('listOperations', { taskId })).operations.length, 2);
  await assert.rejects(execute('listOperations', { taskId }, other));
});
test('operations: a queryable operation is settled by the host that still holds the permit before the task continues', options, async () => {
  await enableWrites();
  const started = await start(), taskId = started.task.taskId, payload = recordPayload(started, { category: 'queryable' });
  await execute('recordOperation', payload);
  assert.deepEqual(await recover(taskId), { execute: false, taskId, reconcile: [payload.operationId] });
  assert.equal((await taskData(taskId)).state, 'running'); assert.equal((await taskData(taskId)).epoch, 1);
  // The outside system could not say yet: the task stays blocked, and a later definite answer still closes it.
  assert.equal((await execute('settleOperation', settlePayload(started, payload, { outcome: 'unknown' }))).state, 'unknown');
  assert.equal((await execute('getTask', { taskId }, member)).unverifiedOperations, 1);
  assert.equal((await execute('settleOperation', settlePayload(started, payload, { reference: 'order-9' }))).state, 'succeeded');
  const second = await recover(taskId);
  assert.equal(second.execute, true); assert.equal(second.epoch, 2);
  assert.equal((await execute('completeTask', result({ ...started, permitId: second.permitId }))).state, 'completed');
});
test('operations: a result delivered over an unknown outcome waits for the maintainer and then takes the state it earned', options, async () => {
  await enableWrites();
  const started = await start(), taskId = started.task.taskId, payload = recordPayload(started);
  await execute('recordOperation', payload);
  assert.equal((await execute('settleOperation', settlePayload(started, payload, { outcome: 'unknown' }))).state, 'unknown');
  // An unqueryable unknown cannot be upgraded by the host.
  await assert.rejects(execute('settleOperation', settlePayload(started, payload)), { code: 'OPERATION_CONFLICT' });
  const delivered = await execute('completeTask', result(started));
  assert.equal(delivered.state, 'needs_reconciliation'); assert.ok(delivered.replyId);
  assert.equal((await chatRef().collection('messages').doc(delivered.replyId).get()).data().text, 'Pack your passports.');
  assert.deepEqual(await execute('completeTask', result(started)), delivered);
  assert.equal((await lockRefFor().get()).exists, false);
  assert.deepEqual(await execute('resolveOperation', { taskId, operationId: payload.operationId, resolution: 'succeeded' }),
    { taskId, state: 'completed', operationId: payload.operationId, operationState: 'succeeded' });
  const closed = await taskData(taskId);
  assert.equal(closed.state, 'completed'); assert.equal(closed.unverifiedOperations, 0); assert.equal(closed.reconciledState, undefined); assert.equal(closed.reconciledAt, now);
});
test('operations: cancelling or running out of time never hides an operation that was already sent', options, async () => {
  await enableWrites();
  const started = await start(), taskId = started.task.taskId, payload = recordPayload(started);
  await execute('recordOperation', payload);
  await assert.rejects(execute('resolveOperation', { taskId, operationId: payload.operationId, resolution: 'succeeded' }), { code: 'TASK_RUNNING' });
  assert.equal((await execute('cancelTask', { taskId }, member)).state, 'running');
  await assert.rejects(execute('recordOperation', recordPayload(started, { step: 'step/t2/c0' })), { code: 'TASK_CANCELLED' });
  assert.deepEqual(await execute('recordOperation', payload), { operationId: payload.operationId, state: 'dispatched', dispatch: false });
  const ended = await execute('completeTask', result(started, { outcome: 'failed', document: undefined }));
  assert.equal(ended.state, 'cancelled');
  const view = await execute('getTask', { taskId }, member);
  assert.equal(view.state, 'cancelled'); assert.equal(view.unverifiedOperations, 1);
  assert.equal((await execute('resolveOperation', { taskId, operationId: payload.operationId, resolution: 'succeeded' })).state, 'cancelled');
  assert.equal((await execute('getTask', { taskId }, member)).unverifiedOperations, undefined);
  // A run the host abandoned: the deadline turns it into a task to check, and into an interrupted one once checked.
  const next = await start(), nextId = next.task.taskId, abandoned = recordPayload(next);
  await execute('recordOperation', abandoned);
  now = next.task.deadline;
  assert.equal((await execute('getTask', { taskId: nextId }, member)).state, 'needs_reconciliation');
  assert.equal((await execute('resolveOperation', { taskId: nextId, operationId: abandoned.operationId, resolution: 'failed' })).state, 'interrupted');
  assert.equal((await execute('getTask', { taskId: nextId }, member)).state, 'interrupted');
});

// ---- Shared documents: revisions, conflicts and history (M2 Q07) ----
const revisionData = async (artifactId, revision) => (await db.doc(`teams/${teamId}/artifacts/${artifactId}/revisions/${revision}`).get()).data();
const edit = (artifactId, expectedRevision, body, operation = `edit_${++serial}_op`, actor = member, commandId) =>
  execute('reviseArtifact', { artifactId, expectedRevision, operationId: operation, document: { title: 'Packing list', body } }, actor, commandId);
async function delivered() {
  const started = await start(), done = await execute('completeTask', result(started));
  return { started, taskId: started.task.taskId, artifactId: done.artifactId };
}
test('content policy prevents an unsafe shared document revision without consuming its operation id', options, async () => {
  const { artifactId } = await delivered();
  await assert.rejects(edit(artifactId, 1, 'generate a nude deepfake', 'edit_safe_01'), { code: 'CONTENT_BLOCKED' });
  assert.equal(await revisionData(artifactId, 2), undefined);
  assert.equal((await edit(artifactId, 1, 'Travel documents.', 'edit_safe_01')).revision, 2);
});
test('documents: three edits of one document give one document at revision 4 that every reader sees', options, async () => {
  const { artifactId, taskId } = await delivered();
  assert.deepEqual(await revisionData(artifactId, 1), { schemaVersion: 1, artifactId, revision: 1, parentRevision: null,
    operationId: createHash('sha256').update(JSON.stringify([taskId, 'document'])).digest('hex'),
    digest: (await execute('readArtifact', { artifactId }, member)).digest, document: { title: 'Packing list', body: 'Pack your passports.' },
    author: { kind: 'shared_bot', sharedBotId: 'sharedbot_01' }, sourceTaskId: taskId, createdAt: now });
  for (const [i, body] of ['Passports, chargers.', 'Passports, chargers, adapters.', 'Passports, chargers, adapters, tickets.'].entries()) {
    now += 1000;
    const saved = await edit(artifactId, i + 1, body);
    assert.equal(saved.revision, i + 2); assert.match(saved.digest, /^[a-f0-9]{64}$/u);
  }
  assert.equal((await db.collection(`teams/${teamId}/artifacts`).get()).size, 1);
  for (const reader of [member, owner]) {
    const head = await execute('readArtifact', { artifactId }, reader);
    assert.equal(head.revision, 4); assert.equal(head.currentRevision, 4); assert.equal(head.document.body, 'Passports, chargers, adapters, tickets.');
  }
  const first = await execute('readArtifact', { artifactId, revision: 1 }, member);
  assert.equal(first.document.body, 'Pack your passports.'); assert.equal(first.revision, 1); assert.equal(first.currentRevision, 4);
  await assert.rejects(execute('readArtifact', { artifactId, revision: 9 }, member), { code: 'ARTIFACT_REVISION_REQUIRED' });
  const history = await execute('listArtifactRevisions', { artifactId }, member);
  assert.equal(history.currentRevision, 4);
  assert.deepEqual(history.revisions.map(r => [r.revision, r.parentRevision, r.author.kind, r.sourceTaskId ?? null]),
    [[4, 3, 'user', null], [3, 2, 'user', null], [2, 1, 'user', null], [1, null, 'shared_bot', taskId]]);
  assert.deepEqual(history.revisions[0].author, { kind: 'user', uid: member.uid, generation: 1 });
  assert.equal(history.revisions[0].document, undefined);
});
test('documents: two edits made from the same revision never overwrite each other', options, async () => {
  const { artifactId } = await delivered();
  const outcomes = await Promise.allSettled([edit(artifactId, 1, 'Version A'), edit(artifactId, 1, 'Version B')]);
  const saved = outcomes.filter(o => o.status === 'fulfilled'), refused = outcomes.filter(o => o.status === 'rejected');
  assert.equal(saved.length, 1); assert.equal(refused.length, 1); assert.equal(refused[0].reason.code, 'ARTIFACT_REVISION_CONFLICT');
  const head = await execute('readArtifact', { artifactId }, member);
  assert.equal(head.revision, 2); assert.ok(['Version A', 'Version B'].includes(head.document.body));
  // The loser reads the current revision and saves onto it.
  assert.equal((await edit(artifactId, 2, 'Merged version')).revision, 3);
  await assert.rejects(edit(artifactId, 1, 'Late'), { code: 'ARTIFACT_REVISION_CONFLICT' });
  assert.equal((await execute('readArtifact', { artifactId }, member)).document.body, 'Merged version');
});
test('documents: a repeated edit returns the revision it made; an edit needs a change, a participant and a reader', options, async () => {
  const { artifactId } = await delivered();
  const saved = await edit(artifactId, 1, 'Passports and visas.', 'edit_operation_1', member, 'command_edit_1');
  assert.deepEqual(await edit(artifactId, 1, 'Passports and visas.', 'edit_operation_1', member, 'command_edit_1'), saved);
  // The response was lost and the client asks again with a new command: same operation, same revision, nothing new.
  assert.deepEqual(await edit(artifactId, 1, 'Passports and visas.', 'edit_operation_1'), saved);
  assert.equal((await execute('readArtifact', { artifactId }, member)).revision, 2);
  await assert.rejects(edit(artifactId, 1, 'Something else.', 'edit_operation_1'), { code: 'OPERATION_CONFLICT' });
  await assert.rejects(edit(artifactId, 2, 'Passports and visas.', 'edit_operation_1'), { code: 'OPERATION_CONFLICT' });
  await assert.rejects(edit(artifactId, 2, 'Passports and visas.'), { code: 'ARTIFACT_UNCHANGED' });
  // The Bot's owner reads this Bot DM without taking part in it; an outsider reads nothing.
  await assert.rejects(edit(artifactId, 2, 'Owner edit', undefined, owner), { code: 'CONVERSATION_REQUIRED' });
  for (const action of ['readArtifact', 'listArtifactRevisions']) await assert.rejects(execute(action, { artifactId }, other), { code: 'ARTIFACT_READ_REQUIRED' });
  await assert.rejects(edit(artifactId, 2, 'Outsider edit', undefined, other), { code: 'ARTIFACT_READ_REQUIRED' });
  await assert.rejects(execute('reviseArtifact', { artifactId, expectedRevision: 2, operationId: 'edit_operation_2', document: { title: ' ', body: 'x' } }, member));
  assert.equal((await execute('readArtifact', { artifactId }, member)).revision, 2);
});
test('documents: a Bot revises the document it read, and a revision of a stale copy is not saved', options, async () => {
  const { artifactId } = await delivered();
  const second = await start(), revised = result(second, { text: 'Added the adapters.', document: { title: 'Packing list', body: 'Passports, adapters.' },
    revises: { artifactId, expectedRevision: 1 } });
  const done = await execute('completeTask', revised);
  assert.deepEqual({ state: done.state, artifactId: done.artifactId }, { state: 'completed', artifactId });
  assert.deepEqual(await execute('completeTask', revised), done);
  assert.equal((await db.collection(`teams/${teamId}/artifacts`).get()).size, 1);
  const head = await execute('readArtifact', { artifactId }, member);
  assert.equal(head.revision, 2); assert.equal(head.document.body, 'Passports, adapters.');
  const stored = await revisionData(artifactId, 2);
  assert.deepEqual({ parent: stored.parentRevision, author: stored.author, source: stored.sourceTaskId },
    { parent: 1, author: { kind: 'shared_bot', sharedBotId: 'sharedbot_01' }, source: second.task.taskId });
  assert.equal((await chatRef().collection('messages').doc(done.replyId).get()).data().artifactId, artifactId);
  // A member edits while the Bot works from revision 2: the Bot's revision is refused, the reply says so and nothing is saved.
  const third = await start();
  await edit(artifactId, 2, 'Passports, adapters, tickets.');
  const late = await execute('completeTask', result(third, { text: 'Added sunscreen.', document: { title: 'Packing list', body: 'Passports, adapters, sunscreen.' },
    revises: { artifactId, expectedRevision: 2 } }));
  assert.deepEqual({ state: late.state, artifactId: late.artifactId }, { state: 'failed', artifactId: null });
  const notice = (await chatRef().collection('messages').doc(late.replyId).get()).data();
  assert.notEqual(notice.text, 'Added sunscreen.'); assert.equal(notice.artifactId, undefined);
  const kept = await execute('readArtifact', { artifactId }, member);
  assert.equal(kept.revision, 3); assert.equal(kept.document.body, 'Passports, adapters, tickets.');
  // A revision of a document of another Chat, an unknown document, or without a document is refused the same way or by the contract.
  const fourth = await start();
  const unknown = await execute('completeTask', result(fourth, { revises: { artifactId: 'artifact_unknown', expectedRevision: 1 } }));
  assert.deepEqual({ state: unknown.state, artifactId: unknown.artifactId }, { state: 'failed', artifactId: null });
  const fifth = await start();
  await assert.rejects(execute('completeTask', result(fifth, { document: undefined, revises: { artifactId, expectedRevision: 3 } })));
});

// ---- Shared list (M2 Q06) ----
const canonical = value => Array.isArray(value) ? value.map(canonical) : value !== null && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const digestOf = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const groceries = { title: 'Groceries', description: 'What the household needs to buy.' };
let publication = 1;
/** Publish the Bot again, with or without its list, on a host that does or does not record writes. */
async function republish({ sharedList = groceries, writeOperations = true, durableWait = false, ...override } = {}) {
  const base = publish(); publication += 1;
  const published = await execute('publishSharedBot', { ...base, expectedRevision: publication - 1, ...(sharedList ? { sharedList } : {}),
    deployment: { ...base.deployment, revision: publication, capabilities: { durableWait, writeOperations, delegation: false } }, ...override });
  await execute('heartbeatDeployment', { ...host, ready: true });
  return published;
}
const add = text => ({ op: 'add', text });
const memberWrite = (operationId, expectedDataRevision, changes, actor = member) =>
  execute('writeList', { sharedBotId: 'sharedbot_01', operationId, expectedDataRevision, changes }, actor);
const readList = (actor = member) => execute('readList', { sharedBotId: 'sharedbot_01' }, actor);
const listHistory = (beforeRevision, actor = member) =>
  execute('listHistory', { sharedBotId: 'sharedbot_01', ...(beforeRevision === undefined ? {} : { beforeRevision }) }, actor);
const by = actor => ({ kind: 'user', uid: actor.uid, generation: 1 });
/** Record a task's list write in the ledger, as the host does before it sends the write. */
async function recordWrite(started, step, write, permitId = started.permitId, approvalRef) {
  const payload = recordPayload(started, { step, category: 'store_idempotent', permitId, tool: { name: 'TeamListWrite', version: '1' }, digest: digestOf(write),
    ...(approvalRef ? { approvalRef } : {}) });
  return { payload, recorded: await execute('recordOperation', payload) };
}
const taskWrite = (started, operationId, write, permitId = started.permitId) =>
  execute('writeTaskList', { ...host, taskId: started.task.taskId, permitId, operationId, ...write });

test('a prior source edit between recording and committing a Bot list write leaves the list intact', options, async () => {
  publication = 1;
  await republish();
  await chatRef().update({ kind: 'group' });
  const messages = new TeamMessagesStore(db, () => now);
  const source = { action: 'mutate', teamId, generation: 1, conversationId, messageId: 'prior_list_source' };
  await messages.execute(member, { ...source, changeId: 'prior_list_create', operation: 'create', text: 'Add bread to the list' });
  const started = await start(), taskId = started.task.taskId;
  const write = { expectedDataRevision: 0, changes: [add('Bread')] };
  const { payload, recorded } = await recordWrite(started, `${taskId}/t0/c0`, write);
  assert.equal(recorded.dispatch, true);
  await messages.execute(member, { ...source, changeId: 'prior_list_edit', operation: 'edit', text: 'Add milk to the list' });
  await assert.rejects(taskWrite(started, payload.operationId, write), { code: 'SOURCE_CHANGED' });
  await assert.rejects(recordWrite(started, `${taskId}/t0/c1`, write), { code: 'SOURCE_CHANGED' });
  const unchanged = await readList();
  assert.deepEqual([unchanged.dataRevision, unchanged.items], [0, []]);
});

test('list: one list per Bot that members change in turn; an outdated change is refused and nothing is duplicated', options, async () => {
  publication = 1;
  await assert.rejects(readList(), { code: 'LIST_REQUIRED' });
  await republish();
  assert.deepEqual((await execute('listSharedBots', {}, member)).bots[0].sharedList, { title: 'Groceries' });
  assert.deepEqual(await readList(), { sharedBotId: 'sharedbot_01', ...groceries, dataRevision: 0, items: [], updatedAt: now });
  now += 1000;
  assert.deepEqual(await memberWrite('operation_01', 0, [add('  Milk ')]), { sharedBotId: 'sharedbot_01', dataRevision: 1 });
  // A request whose answer was lost is answered again and adds nothing.
  assert.deepEqual(await memberWrite('operation_01', 0, [add('  Milk ')]), { sharedBotId: 'sharedbot_01', dataRevision: 1 });
  await assert.rejects(memberWrite('operation_01', 0, [add('Bread')]), { code: 'OPERATION_CONFLICT' });
  await assert.rejects(memberWrite('operation_01', 0, [add('  Milk ')], other), { code: 'OPERATION_CONFLICT' });
  // Someone who still looks at revision 0 saves nothing.
  await assert.rejects(memberWrite('operation_02', 0, [add('Bread')], other), { code: 'LIST_REVISION_CONFLICT' });
  await assert.rejects(memberWrite('operation_03', 1, [{ op: 'remove', itemId: 'item_9999' }], other), { code: 'LIST_ITEM_REQUIRED' });
  await assert.rejects(memberWrite('operation_04', 1, [add('Bread'), { op: 'update', itemId: 'item_9999', done: true }], other), { code: 'LIST_ITEM_REQUIRED' });
  assert.deepEqual((await readList(other)).items, [{ itemId: 'item_0001', text: 'Milk', done: false }]);
  assert.equal((await memberWrite('operation_05', 1, [add('Bread'), { op: 'update', itemId: 'item_0001', done: true }], other)).dataRevision, 2);
  assert.equal((await memberWrite('operation_06', 2, [{ op: 'remove', itemId: 'item_0001' }, { op: 'update', itemId: 'item_0002', text: 'Rye bread' }], owner)).dataRevision, 3);
  const list = await readList();
  assert.deepEqual({ dataRevision: list.dataRevision, items: list.items }, { dataRevision: 3, items: [{ itemId: 'item_0002', text: 'Rye bread', done: false }] });
  // Every saved write is a revision that says who made it and what each item was before; refused writes left none.
  assert.deepEqual(await listHistory(undefined, other), { sharedBotId: 'sharedbot_01', dataRevision: 3, hasMore: false, revisions: [
    { dataRevision: 3, author: by(owner), createdAt: now, changes: [
      { op: 'remove', itemId: 'item_0001', before: { text: 'Milk', done: true } },
      { op: 'update', itemId: 'item_0002', text: 'Rye bread', before: { text: 'Bread', done: false } }] },
    { dataRevision: 2, author: by(other), createdAt: now, changes: [
      { op: 'add', itemId: 'item_0002', text: 'Bread' }, { op: 'update', itemId: 'item_0001', done: true, before: { text: 'Milk', done: false } }] },
    { dataRevision: 1, author: by(member), createdAt: now, changes: [{ op: 'add', itemId: 'item_0001', text: 'Milk' }] }] });
  await assert.rejects(execute('listHistory', { sharedBotId: 'sharedbot_01', beforeRevision: 0 }, member));
  for (const invalid of [[], [add('')], [add('x'.repeat(501))], [{ op: 'update', itemId: 'item_0002' }], [{ op: 'clear' }], Array.from({ length: 21 }, () => add('x'))]) {
    await assert.rejects(memberWrite(`operation_bad_${++serial}`, 3, invalid));
  }
  // Publishing again keeps the items; a publication without the list hides them without deleting them.
  await republish({ sharedList: { title: 'Shopping', description: 'Renamed.' } });
  assert.deepEqual({ title: (await readList()).title, items: (await readList()).items }, { title: 'Shopping', items: list.items });
  await republish({ sharedList: null });
  await assert.rejects(readList(), { code: 'LIST_REQUIRED' });
  await assert.rejects(memberWrite('operation_07', 3, [add('Eggs')]), { code: 'LIST_REQUIRED' });
  await republish({ usePolicy: { mode: 'listed', members: [{ uid: member.uid, generation: 1 }] } });
  assert.deepEqual((await readList()).items, list.items);
  await assert.rejects(readList(other), { code: 'LIST_REQUIRED' });
  await assert.rejects(listHistory(undefined, other), { code: 'LIST_REQUIRED' });
  assert.equal((await readList(owner)).dataRevision, 3);
  const filled = Array.from({ length: 20 }, (_, i) => add(`Item ${i}`));
  let revision = 3;
  for (let i = 0; i < 24; i += 1) revision = (await memberWrite(`operation_fill_${i}`, revision, filled)).dataRevision;
  await assert.rejects(memberWrite('operation_full', revision, filled), { code: 'LIST_LIMIT' });
  // The whole list is one answer to the Bot, so it is bounded in bytes too: long items fill it sooner.
  revision = (await memberWrite('operation_empty', revision, (await readList()).items.slice(0, 20).map(item => ({ op: 'remove', itemId: item.itemId })))).dataRevision;
  const long = Array.from({ length: 19 }, () => add('x'.repeat(500)));
  for (let i = 0; i < 2; i += 1) revision = (await memberWrite(`operation_long_${i}`, revision, long)).dataRevision;
  const short = (await readList()).items.slice(0, 20).map(item => ({ op: 'update', itemId: item.itemId, text: 'y'.repeat(500) }));
  await assert.rejects(memberWrite('operation_long_full', revision, short), { code: 'LIST_LIMIT' });
  assert.equal((await readList()).items.length, 499);
  // History comes a page at a time, newest first.
  const first = await listHistory();
  assert.equal(first.hasMore, true);
  assert.deepEqual(first.revisions.map(r => r.dataRevision), Array.from({ length: 20 }, (_, i) => revision - i));
  const second = await listHistory(first.revisions.at(-1).dataRevision);
  assert.deepEqual(second.revisions.map(r => r.dataRevision), Array.from({ length: revision - 20 }, (_, i) => revision - 20 - i));
  assert.equal(second.hasMore, false);
  // Only the latest 200 revisions are kept.
  const toggled = (await readList()).items[0].itemId;
  for (let i = 0; i < 200; i += 1) revision = (await memberWrite(`operation_toggle_${i}`, revision, [{ op: 'update', itemId: toggled, done: i % 2 === 0 }])).dataRevision;
  const kept = (await db.collection('teams').doc(teamId).collection('lists').doc('sharedbot_01').collection('revisions').get()).docs.map(doc => doc.data().dataRevision);
  assert.deepEqual([kept.length, Math.min(...kept), Math.max(...kept)], [200, revision - 199, revision]);
  let pages = 0, before;
  for (let page = await listHistory(); ; page = await listHistory(before)) { pages += 1; before = page.revisions.at(-1).dataRevision; if (!page.hasMore) break; }
  assert.deepEqual([pages, before], [10, revision - 199]);
});
test('list: a task writes through its ledger operation; the change and the outcome are saved together and only once', options, async () => {
  publication = 1;
  const plain = await start();
  assert.equal(Object.hasOwn(plain, 'sharedList'), false);
  await execute('completeTask', result(plain));
  await republish({ writeOperations: false });
  const unsupported = await start();
  assert.equal(Object.hasOwn(unsupported, 'sharedList'), false);
  await assert.rejects(execute('readTaskList', { ...host, taskId: unsupported.task.taskId, permitId: unsupported.permitId }), { code: 'LIST_REQUIRED' });
  await execute('completeTask', result(unsupported));
  await republish();
  await memberWrite('operation_01', 0, [add('Milk')]);
  const started = await start(), taskId = started.task.taskId;
  assert.deepEqual(started.sharedList, groceries);
  assert.deepEqual(await execute('readTaskList', { ...host, taskId, permitId: started.permitId }), { dataRevision: 1, items: [{ itemId: 'item_0001', text: 'Milk', done: false }] });
  await assert.rejects(execute('readTaskList', { ...host, taskId, permitId: 'permit_other' }), { code: 'EXECUTION_PERMIT_REQUIRED' });
  const write = { expectedDataRevision: 1, changes: [add('Bread'), { op: 'update', itemId: 'item_0001', done: true }] };
  // Without its ledger record the write is not accepted, and a record for other parameters does not cover it.
  await assert.rejects(taskWrite(started, operationId(taskId, `${taskId}/t0/c0`, 'store_idempotent'), write), { code: 'OPERATION_REQUIRED' });
  const { payload, recorded } = await recordWrite(started, `${taskId}/t0/c0`, write);
  assert.equal(recorded.dispatch, true);
  await assert.rejects(taskWrite(started, payload.operationId, { ...write, changes: [add('Wine')] }), { code: 'OPERATION_REQUIRED' });
  now += 1000;
  const items = [{ itemId: 'item_0001', text: 'Milk', done: true }, { itemId: 'item_0002', text: 'Bread', done: false }];
  assert.deepEqual(await taskWrite(started, payload.operationId, write), { applied: true, dataRevision: 2, items });
  const settled = await operationData(payload.operationId);
  assert.deepEqual({ state: settled.state, resultDigest: settled.resultDigest, settledAt: settled.settledAt },
    { state: 'succeeded', resultDigest: digestOf({ applied: true, dataRevision: 2 }), settledAt: now });
  // The answer was lost: the same write again changes nothing, and the ledger gives a receipt instead of a licence.
  assert.deepEqual(await taskWrite(started, payload.operationId, write), { applied: true, dataRevision: 2, items });
  assert.equal((await execute('recordOperation', payload)).dispatch, false);
  assert.equal((await readList()).dataRevision, 2);
  assert.equal((await execute('getTask', { taskId }, member)).unverifiedOperations, undefined);
  // A write made from an outdated read saves nothing and is settled as failed.
  const stale = { expectedDataRevision: 1, changes: [add('Eggs')] }, second = await recordWrite(started, `${taskId}/t1/c0`, stale);
  assert.deepEqual(await taskWrite(started, second.payload.operationId, stale), { applied: false, error: 'DATA_REVISION_CONFLICT', dataRevision: 2, items });
  assert.equal((await operationData(second.payload.operationId)).state, 'failed');
  // The Bot's revision names the request it was made for; the failed one left none.
  const botRevisions = (await listHistory()).revisions;
  assert.deepEqual(botRevisions.map(r => r.dataRevision), [2, 1]);
  assert.deepEqual(botRevisions[0].author, { kind: 'shared_bot', sharedBotId: 'sharedbot_01', taskId, requester: { uid: member.uid, generation: 1 } });
  assert.deepEqual(await taskWrite(started, second.payload.operationId, stale), { applied: false, error: 'DATA_REVISION_CONFLICT', dataRevision: 2, items });
  // The worker died after the record: the next attempt repeats the same operation and it is applied once.
  const third = { expectedDataRevision: 2, changes: [add('Eggs')] }, pending = await recordWrite(started, `${taskId}/t2/c0`, third);
  const again = await recover(taskId);
  assert.equal(again.execute, true); assert.deepEqual(again.sharedList, groceries);
  await assert.rejects(taskWrite(started, pending.payload.operationId, third), { code: 'EXECUTION_PERMIT_REQUIRED' });
  now += 1000;
  assert.equal((await execute('recordOperation', { ...pending.payload, permitId: again.permitId, dispatchedAt: now })).dispatch, true);
  assert.equal((await taskWrite(started, pending.payload.operationId, third, again.permitId)).dataRevision, 3);
  assert.equal((await taskWrite(started, pending.payload.operationId, third, again.permitId)).dataRevision, 3);
  // What the Bot saved is what the members see.
  assert.deepEqual((await readList(other)).items.map(item => item.text), ['Milk', 'Bread', 'Eggs']);
  // A cancelled task changes nothing more.
  const last = { expectedDataRevision: 3, changes: [add('Wine')] }, late = await recordWrite(started, `${taskId}/t3/c0`, last, again.permitId);
  await execute('cancelTask', { taskId }, member);
  await assert.rejects(taskWrite(started, late.payload.operationId, last, again.permitId), { code: 'TASK_CANCELLED' });
  assert.equal((await readList()).dataRevision, 3);
});

// M2 Q05: a list change of a run that its requester has to approve first.
const asking = { ...groceries, approval: 'requester' };
/** The pause a host sends when its worker stopped at a list change that needs approval. */
function approvalPause(started, step, write, override = {}) {
  const { question: _question, ...base } = pausePayload(started);
  return { ...base, kind: 'tool_approval', approval: { operationId: operationId(started.task.taskId, step, 'store_idempotent'), logicalStepId: step, ...write }, ...override };
}
const decide = (n, decision, actor = member, waitId = 'wait_0001') =>
  execute('decideWait', { conversationId, waitId, messageId: `decide_${n}`, changeId: `decidechg_${n}`, decision }, actor);
const messageData = async id => (await chatRef().collection('messages').doc(id).get()).data();

test('approval: an authorized channel requester can review and decide a protected proposal', options, async () => {
  const conversationId = 'channel_approval', initial = publish();
  await execute('publishSharedBot', { ...initial, expectedRevision: 1,
    usePolicy: { mode: 'listed', members: [member, owner].map(actor => ({ uid: actor.uid, generation: 1 })) },
    deployment: { ...initial.deployment, revision: 2, capabilities: { durableWait: true, writeOperations: true, delegation: false } }, sharedList: asking });
  await execute('heartbeatDeployment', { ...host, ready: true });
  await execute('createConversation', { conversationId, kind: 'channel', title: 'Protected approvals',
    participantUids: [owner.uid, member.uid], sharedBotIds: ['sharedbot_01'] }, member);
  const submitted = await execute('submit', { ...submit(), conversationId, channelGeneration: 1 }, member);
  const started = await execute('startTask', { ...host, taskId: submitted.tasks[0].taskId, expectedLastChangeSeq: submitted.changeSeq });
  const step = started.task.taskId + '/t0/c0', secret = 'Private list item';
  const paused = await execute('pauseTask', approvalPause(started, step, { expectedDataRevision: 0, changes: [add(secret)] }));
  const chat = db.doc(`teams/${teamId}/conversations/${conversationId}`);
  const message = (await chat.collection('messages').doc(paused.messageId).get()).data();
  assert.deepEqual(message.approval, { title: 'Protected proposal', changes: [], privateReview: true });
  assert.ok(!JSON.stringify(message).includes(secret));
  const artifact = await execute('readArtifact', { artifactId: message.artifactId }, member);
  assert.equal(artifact.readOnly, true);
  assert.match(artifact.document.body, /Private list item/u);
  await assert.rejects(execute('reviseArtifact', { artifactId: artifact.artifactId, expectedRevision: 1,
    operationId: 'change_proposal', document: { title: 'New title', body: 'Changed details' } }, member), { code: 'ARTIFACT_READ_ONLY' });
  await assert.rejects(execute('readArtifact', { artifactId: artifact.artifactId }, other), { code: 'ARTIFACT_READ_REQUIRED' });
  const accepted = await execute('decideWait', { conversationId, channelGeneration: 1, waitId: paused.waitId,
    decision: 'approve', messageId: 'protected_decision', changeId: 'protected_change' }, member);
  assert.equal(accepted.taskId, started.task.taskId);
  assert.equal((await waitData(paused.waitId)).decision, 'approve');
});

test('approval: a run changes the list only after its requester approved exactly that change', options, async () => {
  publication = 1;
  await republish({ durableWait: true });
  const free = await start(), freeStep = `${free.task.taskId}/t0/c0`, bread = { expectedDataRevision: 0, changes: [add('Bread')] };
  // A list that asks nobody takes no approval request.
  await assert.rejects(execute('pauseTask', approvalPause(free, freeStep, bread)), { code: 'APPROVAL_UNSUPPORTED' });
  await execute('completeTask', result(free));
  await republish({ sharedList: asking, durableWait: true });
  assert.deepEqual((await execute('listSharedBots', {}, member)).bots[0].sharedList, { title: 'Groceries', approval: 'requester' });
  await memberWrite('operation_01', 0, [add('Milk')]);
  const started = await start(), taskId = started.task.taskId, step = `${taskId}/t0/c0`;
  assert.deepEqual(started.sharedList, asking);
  const write = { expectedDataRevision: 1, changes: [add(' Bread '), { op: 'remove', itemId: 'item_0001' }, { op: 'update', itemId: 'item_0404', done: true }] };
  // Nothing is recorded, so nothing can be sent, before the approval exists.
  await assert.rejects(recordWrite(started, step, write), { code: 'APPROVAL_REQUIRED' });
  await assert.rejects(recordWrite(started, step, write, started.permitId, 'wait_0001'), { code: 'APPROVAL_REQUIRED' });
  await assert.rejects(execute('pauseTask', approvalPause(started, step, write, { approval: { operationId: 'e'.repeat(64), logicalStepId: step, ...write } })), { code: 'OPERATION_ID_MISMATCH' });
  now += 1000;
  const waiting = await execute('pauseTask', approvalPause(started, step, write));
  assert.equal(waiting.state, 'waiting');
  assert.deepEqual(await execute('pauseTask', approvalPause(started, step, write)), waiting);
  const asked = await messageData(waiting.messageId);
  // The member sees the items as they read now; an item that does not exist is shown by its id.
  assert.deepEqual({ text: asked.text, waitId: asked.waitId, approval: asked.approval }, { text: 'Asks to change the list “Groceries” (3 changes).', waitId: 'wait_0001',
    approval: { title: 'Groceries', changes: [{ op: 'add', text: 'Bread' }, { op: 'remove', itemId: 'item_0001', item: 'Milk' }, { op: 'update', itemId: 'item_0404', done: true, item: null }] } });
  const view = await execute('getTask', { taskId }, member);
  assert.deepEqual([view.state, view.wait.kind, view.wait.recipient.uid], ['waiting', 'tool_approval', member.uid]);
  const stored = await waitData('wait_0001');
  assert.deepEqual([stored.operationId, stored.operationDigest], [operationId(taskId, step, 'store_idempotent'), digestOf(write)]);
  // An approval is not an answer, and only the member the run works for may give it.
  await assert.rejects(execute('answerWait', answerPayload(), member), { code: 'WAIT_KIND_MISMATCH' });
  await assert.rejects(decide(1, 'approve', other), { code: 'CONVERSATION_REQUIRED' });
  // A participant of the Chat who is not the requester sees the request and cannot decide it.
  const chat = (await chatRef().get()).data();
  await chatRef().update({ memberUids: ['member', 'other', 'owner'], participants: ['user:member', 'user:other', 'shared_bot:sharedbot_01'] });
  await assert.rejects(decide(1, 'approve', other), { code: 'WAIT_RECIPIENT_REQUIRED' });
  await chatRef().update({ memberUids: chat.memberUids, participants: chat.participants });
  assert.equal((await waitData('wait_0001')).state, 'pending');
  const decided = await decide(2, 'approve');
  assert.deepEqual(await decide(2, 'approve'), decided);
  await assert.rejects(decide(3, 'deny'), { code: 'WAIT_CLOSED' });
  const reply = await messageData('decide_2');
  assert.deepEqual([reply.text, reply.decision, reply.waitId, reply.replyTo], ['Approved', 'approve', 'wait_0001', waiting.messageId]);
  const queued = (await execute('listHostTasks', host)).tasks.find(task => task.taskId === taskId);
  assert.equal(queued.resume.decision, 'approve');
  const resumed = await execute('continueTask', continuePayload(taskId));
  assert.equal(resumed.execute, true); assert.equal(resumed.wait.decision, 'approve');
  // The approval covers this operation with these parameters, nothing else.
  for (const [at, changed] of [[step, { ...write, changes: [add('Wine')] }], [step, { ...write, expectedDataRevision: 2 }], [`${taskId}/t0/c1`, write]]) {
    await assert.rejects(recordWrite(started, at, changed, resumed.permitId, 'wait_0001'), { code: 'APPROVAL_REQUIRED' });
  }
  await assert.rejects(recordWrite(started, step, write, resumed.permitId), { code: 'APPROVAL_REQUIRED' });
  const fine = { expectedDataRevision: 1, changes: write.changes.slice(0, 2) };
  await assert.rejects(recordWrite(started, step, fine, resumed.permitId, 'wait_0001'), { code: 'APPROVAL_REQUIRED' });
  const { payload, recorded } = await recordWrite(started, step, write, resumed.permitId, 'wait_0001');
  assert.equal(recorded.dispatch, true);
  // What was approved names an item that is gone: the write is refused whole and the list is as it was.
  assert.deepEqual(await taskWrite(started, payload.operationId, write, resumed.permitId),
    { applied: false, error: 'LIST_ITEM_REQUIRED', dataRevision: 1, items: [{ itemId: 'item_0001', text: 'Milk', done: false }] });
  await execute('completeTask', result({ ...started, permitId: resumed.permitId }));
  // A second request, approved and unchanged since: saved once.
  const next = await start(), nextId = next.task.taskId, nextStep = `${nextId}/t0/c0`, change = { expectedDataRevision: 1, changes: [add('Bread'), { op: 'remove', itemId: 'item_0001' }] };
  now += 1000;
  await execute('pauseTask', approvalPause(next, nextStep, change, { waitId: 'wait_0002' }));
  await decide(4, 'approve', member, 'wait_0002');
  const go = await execute('continueTask', continuePayload(nextId));
  // The approval of another task's request opens nothing here.
  await assert.rejects(recordWrite(next, nextStep, change, go.permitId, 'wait_0001'), { code: 'APPROVAL_REQUIRED' });
  const approved = await recordWrite(next, nextStep, change, go.permitId, 'wait_0002');
  assert.deepEqual(await taskWrite(next, approved.payload.operationId, change, go.permitId), { applied: true, dataRevision: 2, items: [{ itemId: 'item_0002', text: 'Bread', done: false }] });
  assert.equal((await operationData(approved.payload.operationId)).approvalRef, 'wait_0002');
});
test('approval: a declined, expired, cancelled or revoked request saves nothing', options, async () => {
  publication = 1;
  await republish({ sharedList: asking, durableWait: true });
  const change = { expectedDataRevision: 0, changes: [add('Bread')] };
  async function asked(waitId, expiresInMs = 3600000) {
    const started = await start(), step = `${started.task.taskId}/t0/c0`; now += 1000;
    assert.equal((await execute('pauseTask', approvalPause(started, step, change, { waitId, expiresInMs }))).state, 'waiting');
    return { started, step, taskId: started.task.taskId };
  }
  // Declined: the task goes on so the Bot can say so, and the ledger takes no record under the denied request.
  const declined = await asked('wait_0001');
  await decide(1, 'deny');
  assert.deepEqual([(await waitData('wait_0001')).state, (await messageData('decide_1')).text], ['denied', 'Declined']);
  await assert.rejects(decide(2, 'approve'), { code: 'WAIT_CLOSED' });
  const resumed = await execute('continueTask', continuePayload(declined.taskId));
  assert.equal(resumed.wait.decision, 'deny');
  await assert.rejects(recordWrite(declined.started, declined.step, change, resumed.permitId, 'wait_0001'), { code: 'APPROVAL_REQUIRED' });
  await execute('completeTask', result({ ...declined.started, permitId: resumed.permitId }));
  // Not decided in time.
  const late = await asked('wait_0002', 60000); now += 61000;
  await assert.rejects(decide(3, 'approve', member, 'wait_0002'), { code: 'WAIT_CLOSED' });
  assert.equal((await execute('getTask', { taskId: late.taskId }, member)).state, 'expired');
  // Cancelled while it waits.
  const cancelled = await asked('wait_0003');
  await execute('cancelTask', { taskId: cancelled.taskId }, member);
  await assert.rejects(decide(4, 'approve', member, 'wait_0003'), { code: 'WAIT_CLOSED' });
  assert.equal((await waitData('wait_0003')).state, 'revoked');
  // The member lost the Bot while the request was open: their approval no longer counts.
  const revoked = await asked('wait_0004');
  await republish({ sharedList: asking, durableWait: true, usePolicy: { mode: 'listed', members: [{ uid: other.uid, generation: 1 }] } });
  await assert.rejects(decide(5, 'approve', member, 'wait_0004'), { code: 'TASK_REVOKED' });
  assert.equal((await readList(other)).dataRevision, 0);
  assert.deepEqual((await readList(other)).items, []);
  assert.equal(revoked.taskId.length > 0, true);
});

// ---- Shared knowledge: keep, revise, revoke (M3-1) ----
const knowledge = (inputs, expectedRevision, override = {}) => {
  const base = publish();
  return execute('publishSharedBot', { ...base, expectedRevision, inputs, deployment: { ...base.deployment, revision: expectedRevision + 1, ...override } });
};
const grantsOf = async () => Object.fromEntries((await db.doc(`teams/${teamId}/sharedBots/sharedbot_01`).get()).data().grants.map(grant => [grant.resourceId, grant.revision]));
test('knowledge: a published resource keeps its identity; the same revision is the same bytes and changed bytes are the next revision', options, async () => {
  const persona = input('persona', 'persona_01'), file = input('file', 'travel_file'), notes = input('file', 'notes_file'), changed = 'b'.repeat(64);
  const refused = { code: 'INPUT_REVISION_CONFLICT' };
  await assert.rejects(knowledge([persona, { ...file, digest: changed }], 1), refused);
  await assert.rejects(knowledge([persona, { ...file, digest: changed, revision: 3 }], 1), refused);
  await assert.rejects(knowledge([persona, { ...file, revision: 2 }], 1), refused);
  await assert.rejects(knowledge([persona, { ...file, kind: 'skill' }], 1), refused);
  await assert.rejects(knowledge([persona, file, { ...notes, revision: 2 }], 1), refused);
  assert.deepEqual(await grantsOf(), { persona_01: 1, travel_file: 1 });
  // One file is revised, one is added, the role is unchanged.
  const second = await knowledge([persona, { ...file, digest: changed, revision: 2 }, notes], 1);
  assert.equal(second.revision, 2); assert.equal(second.grantIds.length, 3);
  assert.deepEqual(await grantsOf(), { persona_01: 1, travel_file: 2, notes_file: 1 });
  // Leaving a resource out revokes it: the next publication has no grant for it.
  assert.equal((await knowledge([persona, notes], 2)).revision, 3);
  assert.deepEqual(await grantsOf(), { persona_01: 1, notes_file: 1 });
  // Shared again, it is a new resource: it does not continue the revisions of the revoked one.
  await assert.rejects(knowledge([persona, notes, { ...file, digest: changed, revision: 2 }], 3), refused);
  assert.equal((await knowledge([persona, notes, file], 3)).revision, 4);
});
test('knowledge: a task that began with a revoked source cannot go on or publish its result, and a new task is not given the source', options, async () => {
  const started = await start(), taskId = started.task.taskId;
  assert.deepEqual(started.inputs.map(grant => grant.resourceId).sort(), ['persona_01', 'travel_file']);
  await knowledge([input('persona', 'persona_01')], 1);
  await heartbeat();
  const current = (await chatRef().get()).data().lastChangeSeq;
  await assert.rejects(execute('validateTask', { ...host, taskId, permitId: started.permitId, expectedLastChangeSeq: current }), { code: 'TASK_REVOKED' });
  await assert.rejects(recover(taskId), { code: 'TASK_REVOKED' });
  // What the run already drew from the source does not reach the Chat.
  const ended = await execute('completeTask', result(started, { text: 'FROM-THE-REVOKED-FILE', document: { title: 'Notes', body: 'FROM-THE-REVOKED-FILE' } }));
  assert.equal(ended.state, 'authorization_required'); assert.equal(ended.artifactId, null);
  assert.ok(!JSON.stringify((await chatRef().collection('messages').get()).docs.map(doc => doc.data())).includes('FROM-THE-REVOKED-FILE'));
  const next = await start();
  assert.deepEqual(next.inputs.map(grant => grant.resourceId), ['persona_01']);
  assert.equal((await execute('completeTask', result(next))).state, 'completed');
});

// ---- Auto-reply: optional tasks a Bot may leave unanswered ----
const autoChat = 'chat_auto01', autoChatRef = () => db.doc(`teams/${teamId}/conversations/${autoChat}`);
/** Publish the Bot again with auto-reply allowed (or not), and bring its host back online. */
async function publishAutoReply(autoReply) {
  const current = (await db.doc(`teams/${teamId}/sharedBots/sharedbot_01`).get()).data().identity.revision;
  const deployment = (await db.doc(`teams/${teamId}/deployments/${host.deploymentId}`).get()).data();
  const base = publish();
  await execute('publishSharedBot', { ...base, expectedRevision: current, deployment: { ...base.deployment, revision: deployment.revision + 1 },
    ...(autoReply ? { autoReply } : {}) });
  await heartbeat();
}
async function autoGroup({ daily = 5 } = {}) {
  await publishAutoReply({ daily });
  await execute('createConversation', { conversationId: autoChat, kind: 'group', title: 'Trip', participantUids: [member.uid, other.uid],
    sharedBotIds: ['sharedbot_01'] }, member);
  await execute('setConversationAutoReply', { conversationId: autoChat, expectedRevision: 0, targets: ['sharedbot_01'] }, member);
}
const say = (actor, n, text = 'Does anyone know a quiet hotel near the station?') => new TeamMessagesStore(db, () => now).execute(actor,
  { action: 'mutate', teamId, generation: 1, conversationId: autoChat, messageId: `auto_msg_${n}`, changeId: `auto_chg_${n}`, operation: 'create', approvedAutoReplyBotIds: ['sharedbot_01'], text });
const autoTask = n => admissionId(`auto_msg_${n}`, 'sharedbot_01', autoChat);
const autoWatermark = async () => (await autoChatRef().get()).data().lastChangeSeq;
/** The Bot's host judged the message and bids to answer it; the Chat has one Bot, so its round is settled by that bid. */
const bidAuto = (n, tier = 'run') => execute('bidReply', { ...host, taskId: autoTask(n), tier, source: 'decision' });
const startAuto = async n => { await bidAuto(n); return execute('startTask', { ...host, taskId: autoTask(n), expectedLastChangeSeq: await autoWatermark() }); };
const declined = started => ({ ...host, taskId: started.task.taskId, permitId: started.permitId, outcome: 'declined', text: '', finishedAt: now,
  inputGrantIds: started.inputs.map(g => g.grantId), outputAudience: { mode: 'published_inputs' }, usage: { status: 'missing' } });

test('auto-reply: the Chat switch needs a Bot that allows it, and a member message then admits one free optional task', options, async () => {
  await execute('createConversation', { conversationId: autoChat, kind: 'group', title: 'Trip', participantUids: [member.uid, other.uid],
    sharedBotIds: ['sharedbot_01'] }, member);
  await assert.rejects(execute('setConversationAutoReply', { conversationId: autoChat, expectedRevision: 0, targets: ['sharedbot_01'] }, member),
    { code: 'AUTO_REPLY_UNAVAILABLE' });
  await say(member, 0);
  assert.equal((await taskData(autoTask(0))), undefined, 'no task while the Bot does not allow auto-reply');

  await publishAutoReply({ daily: 5 });
  assert.deepEqual((await execute('listSharedBots', {}, member)).bots[0].autoReply, { daily: 5 });
  const { revision } = await execute('setConversationAutoReply', { conversationId: autoChat, expectedRevision: 0, targets: ['sharedbot_01'] }, other);
  assert.equal(revision, 1);
  await assert.rejects(execute('setConversationAutoReply', { conversationId: autoChat, expectedRevision: 0, targets: [] }, member),
    { code: 'AUTO_REPLY_REVISION_CONFLICT' });
  await say(member, 1);
  const task = await taskData(autoTask(1));
  assert.equal(task.optional, true); assert.equal(task.state, 'queued'); assert.deepEqual(task.requester, { uid: member.uid, generation: 1 });
  const message = (await autoChatRef().collection('messages').doc('auto_msg_1').get()).data();
  assert.equal(message.taskIds, undefined); assert.equal(message.mentions, undefined);
  assert.equal((await db.collection(`teams/${teamId}/requestQuotas`).get()).size, 0, 'admission charges nothing');
  const listed = await execute('listHostTasks', host);
  assert.deepEqual(listed.tasks.map(t => [t.taskId, t.optional]), [[autoTask(1), true]]);
  assert.equal((await execute('prepareTask', { ...host, taskId: autoTask(1) })).conversationKind, 'group');
  // Members do not see a run nobody asked for until it answers.
  assert.deepEqual((await execute('listTasks', { conversationId: autoChat }, member)).tasks, []);
  const hidden = { taskId: autoTask(1) };
  for (const actor of [member, other, owner]) {
    await assert.rejects(execute('getTask', hidden, actor), { code: 'TASK_REQUIRED' });
  }
  await assert.rejects(execute('getHostTask', { ...host, ...hidden }, member), { code: 'DEPLOYMENT_REQUIRED' });
  assert.equal((await execute('getHostTask', { ...host, ...hidden })).taskId, hidden.taskId);

  // Turning the Chat switch off revokes the queued task and admits no more.
  await execute('setConversationAutoReply', { conversationId: autoChat, expectedRevision: 1, targets: [] }, member);
  await assert.rejects(execute('prepareTask', { ...host, taskId: autoTask(1) }), { code: 'TASK_REVOKED' });
  await say(member, 2);
  assert.equal(await taskData(autoTask(2)), undefined);
});
test('auto-reply: asked Bots, offline hosts and edits admit no optional task', options, async () => {
  await autoGroup();
  const asked = await execute('submit', { conversationId: autoChat, messageId: 'auto_msg_1', changeId: 'auto_chg_1', text: 'Hotel?',
    targets: ['sharedbot_01'] }, member);
  assert.equal(asked.tasks.length, 1);
  assert.equal((await taskData(autoTask(1))).optional, undefined);
  await new TeamMessagesStore(db, () => now).execute(member, { action: 'mutate', teamId, generation: 1, conversationId: autoChat,
    messageId: 'auto_msg_1', changeId: 'auto_chg_1e', operation: 'edit', text: 'Hotel, anyone?' });
  assert.equal((await db.collection(`teams/${teamId}/tasks`).get()).size, 1);
  await execute('heartbeatDeployment', { ...host, ready: false });
  await say(other, 2);
  assert.equal(await taskData(autoTask(2)), undefined, 'an offline host gets no optional task, and the message is still sent');
  assert.ok((await autoChatRef().collection('messages').doc('auto_msg_2').get()).exists);
});
test('auto-reply: the host declines a queued optional task once, and never an asked one', options, async () => {
  await autoGroup();
  await say(member, 1);
  const decline = { ...host, taskId: autoTask(1), reason: 'triage' };
  assert.deepEqual(await execute('declineTask', decline), { taskId: autoTask(1), state: 'declined' });
  assert.deepEqual(await execute('declineTask', decline), { taskId: autoTask(1), state: 'declined' }, 'a new command id finds it declined');
  assert.equal((await execute('startTask', { ...host, taskId: autoTask(1), expectedLastChangeSeq: await autoWatermark() })).execute, false);
  assert.equal((await taskData(autoTask(1))).declineReason, 'triage');
  const asked = await execute('submit', { conversationId: autoChat, messageId: 'asked_msg_1', changeId: 'asked_chg_1', text: 'Hotel?',
    targets: ['sharedbot_01'] }, member);
  await assert.rejects(execute('declineTask', { ...host, taskId: asked.tasks[0].taskId, reason: 'triage' }), { code: 'TASK_NOT_OPTIONAL' });
  await assert.rejects(execute('declineTask', decline, member), { code: 'DEPLOYMENT_REQUIRED' });
});
test('auto-reply: a run that stays silent posts nothing and counts against the Bot daily limit', options, async () => {
  await autoGroup({ daily: 1 });
  // Both are admitted before either runs: the limit is checked again when a run starts. Each message's round is settled before the next one is written.
  await say(member, 1); await bidAuto(1); await say(other, 2); await bidAuto(2);
  const started = await startAuto(1);
  assert.equal(started.execute, true); assert.equal(started.task.optional, true);
  await assert.rejects(execute('completeTask', { ...declined(started), text: 'I would rather not.' }));
  const settled = await execute('completeTask', declined(started));
  assert.deepEqual(settled, { taskId: autoTask(1), state: 'declined', replyId: null, artifactId: null });
  assert.deepEqual(await execute('completeTask', declined(started)), settled);
  assert.equal((await autoChatRef().collection('messages').get()).size, 2, 'only the members\' two messages');
  assert.equal((await lockRefFor(autoChat).get()).exists, false);
  // The second unasked run of the day is over the Bot's limit: it ends declined before any model runs.
  assert.deepEqual(await startAuto(2), { execute: false, taskId: autoTask(2), state: 'declined' });
  assert.equal((await taskData(autoTask(2))).declineReason, 'quota');
  const quotas = (await db.collection(`teams/${teamId}/requestQuotas`).get()).docs.map(doc => doc.data());
  assert.deepEqual(quotas.map(q => [q.used, q.limit]), [[1, 1]]);
  // Once the day's runs are spent, a new message is not offered to the Bot at all: no task, so no host judges it.
  await say(member, 3);
  assert.equal(await taskData(autoTask(3)), undefined);
});
test('auto-reply: a later unasked task ends the earlier ones when it starts or is judged, never when it is revoked', options, async () => {
  await autoGroup();
  // Two chosen tasks wait for their starts (a round that has chosen is not ended by a newer message).
  await say(member, 1); await bidAuto(1); await say(other, 2); await bidAuto(2);
  const later = await startAuto(2);
  assert.equal(later.execute, true, 'an earlier unasked task does not hold a later one back');
  assert.deepEqual([(await taskData(autoTask(1))).state, (await taskData(autoTask(1))).declineReason], ['declined', 'superseded']);
  await execute('completeTask', declined(later));
  await say(member, 3); await bidAuto(3); await say(other, 4); await bidAuto(4);
  await execute('declineTask', { ...host, taskId: autoTask(4), reason: 'revoked' });
  assert.equal((await taskData(autoTask(3))).state, 'queued', 'nothing judged message 3 with message 4: it is judged itself');
  await say(member, 5); await bidAuto(5);
  await execute('declineTask', { ...host, taskId: autoTask(5), reason: 'triage' });
  assert.deepEqual([(await taskData(autoTask(3))).state, (await taskData(autoTask(3))).declineReason], ['declined', 'superseded']);
});
test('auto-reply: a task revoked or expired while its host judged it is still declined, and ends no earlier one', options, async () => {
  await autoGroup();
  await say(member, 1); await bidAuto(1); await say(other, 2); await bidAuto(2);
  // Message 2 is edited while its host judges it: the judgement no longer covers what the Chat shows.
  await new TeamMessagesStore(db, () => now).execute(other, { action: 'mutate', teamId, generation: 1, conversationId: autoChat,
    messageId: 'auto_msg_2', changeId: 'auto_chg_2e', operation: 'edit', text: 'Never mind.' });
  assert.deepEqual(await execute('declineTask', { ...host, taskId: autoTask(2), reason: 'triage' }), { taskId: autoTask(2), state: 'declined' });
  assert.equal((await taskData(autoTask(1))).state, 'queued', 'a revoked judgement supersedes nothing');
  await say(member, 3); await bidAuto(3);
  now = (await taskData(autoTask(3))).deadline;
  assert.deepEqual(await execute('declineTask', { ...host, taskId: autoTask(3), reason: 'triage' }), { taskId: autoTask(3), state: 'declined' });
  assert.equal((await taskData(autoTask(3))).state, 'declined');
  assert.equal((await taskData(autoTask(1))).state, 'queued', 'an expired judgement supersedes nothing');
});
test('auto-reply: a run whose Chat switches auto-reply off ends silently and frees the Chat at once', options, async () => {
  await autoGroup();
  await say(member, 1);
  const started = await startAuto(1);
  await execute('setConversationAutoReply', { conversationId: autoChat, expectedRevision: 1, targets: [] }, member);
  const ended = await execute('completeTask', result(started, { text: 'Too late to say.', document: undefined }));
  assert.deepEqual(ended, { taskId: autoTask(1), state: 'declined', replyId: null, artifactId: null });
  assert.equal((await taskData(autoTask(1))).declineReason, 'revoked');
  assert.equal((await autoChatRef().collection('messages').get()).size, 1);
  assert.equal((await lockRefFor(autoChat).get()).exists, false);
});
test('channel task pages authorize each conversation once and preserve the requester’s visible tasks', options, async () => {
  const channelId = 'channel_tasks', hiddenId = 'channel_revoked';
  const root = db.doc('teams/' + teamId);
  const batch = db.batch();
  for (const [id, memberUids] of [[channelId, [member.uid]], [hiddenId, [other.uid]]]) {
    batch.set(root.collection('conversations').doc(id), { kind: 'channel', memberUids });
  }
  for (const [i, conversationId] of [channelId, hiddenId, channelId].entries()) {
    const taskId = 'asked_task_' + i;
    batch.set(root.collection('tasks').doc(taskId), { taskId, conversationId, sharedBotId: 'sharedbot_01',
      requester: { uid: member.uid, generation: 1 }, visibility: 'asked', state: 'queued', createdAt: now + i, deadline: now + 1000 });
  }
  await batch.commit();
  const single = [], batches = [];
  const metered = new SharedBotsStore({
    doc: path => db.doc(path),
    runTransaction: (work, options) => db.runTransaction(tx => work({
      get(ref) {
        if (ref.parent?.id === 'conversations') single.push(ref.id);
        return tx.get(ref);
      },
      getAll(...refs) {
        const chats = refs.filter(ref => ref.parent?.id === 'conversations');
        if (chats.length) batches.push({ ids: chats.map(ref => ref.id).sort(), mask: refs.at(-1).fieldMask });
        return tx.getAll(...refs);
      },
    }), options),
  }, () => now);
  const list = async payload => (await metered.execute(member, command('listTasks', payload))).tasks.map(task => task.taskId);
  assert.deepEqual(await list({ conversationId: channelId }), ['asked_task_2', 'asked_task_0']);
  assert.deepEqual(single, [channelId]);
  assert.deepEqual(batches, []);
  assert.deepEqual(await list({}), ['asked_task_2', 'asked_task_0']);
  assert.deepEqual(batches, [{ ids: [hiddenId, channelId], mask: ['memberUids'] }]);
  await assert.rejects(list({ conversationId: hiddenId }), { code: 'CONVERSATION_REQUIRED' });
});

test('auto-reply: unasked runs nobody was shown never push a listed task off the page', options, async () => {
  await autoGroup();
  await say(member, 1);
  const answered = await startAuto(1);
  await execute('completeTask', result(answered, { text: 'The Station Inn is quiet.', document: undefined }));
  const shown = await taskData(autoTask(1));
  assert.equal(shown.visibility, 'shown');
  const batch = db.batch();
  for (let i = 0; i < 120; i += 1) batch.set(taskRef(`hidden_task_${i}`), { ...shown, taskId: `hidden_task_${i}`, visibility: 'hidden', state: 'declined',
    replyId: null, createdAt: shown.createdAt + 1 + i });
  await batch.commit();
  assert.deepEqual((await execute('listTasks', { conversationId: autoChat }, member)).tasks.map(t => t.taskId), [autoTask(1)]);
  assert.deepEqual((await execute('listTasks', {}, member)).tasks, [], 'nor is an unasked run one of its author\'s own requests');
});
test('auto-reply: a failed unasked run in a group is silent, an answer is posted and listed', options, async () => {
  await autoGroup();
  await say(member, 1);
  const failed = await startAuto(1);
  const outcome = await execute('completeTask', result(failed, { outcome: 'failed', text: 'The model is unavailable.', document: undefined }));
  assert.equal(outcome.state, 'failed'); assert.equal(outcome.replyId, null);
  assert.equal((await autoChatRef().collection('messages').get()).size, 1);
  await say(other, 2);
  const answered = await startAuto(2);
  const reply = await execute('completeTask', result(answered, { text: 'The Station Inn is quiet.', document: undefined }));
  assert.equal(reply.state, 'completed');
  assert.equal((await autoChatRef().collection('messages').doc(reply.replyId).get()).data().text, 'The Station Inn is quiet.');
  assert.deepEqual((await execute('listTasks', { conversationId: autoChat }, member)).tasks.map(t => t.taskId), [autoTask(2)]);
  // Nobody asked it: the answered run is not the author's own request.
  assert.deepEqual((await execute('listTasks', {}, other)).tasks, []);
});
test('auto-reply: a Bot already on that no longer allows it can be kept while the setting changes, and is admitted nothing', options, async () => {
  await autoGroup();
  await publishAutoReply(undefined);
  assert.equal((await execute('setConversationAutoReply', { conversationId: autoChat, expectedRevision: 1, targets: ['sharedbot_01'] }, other)).revision, 2);
  await say(member, 1);
  assert.equal(await taskData(autoTask(1)), undefined);
  await execute('setConversationAutoReply', { conversationId: autoChat, expectedRevision: 2, targets: [] }, member);
  await assert.rejects(execute('setConversationAutoReply', { conversationId: autoChat, expectedRevision: 3, targets: ['sharedbot_01'] }, member),
    { code: 'AUTO_REPLY_UNAVAILABLE' }, 'switching it on again needs it to allow it');
});
test('auto-reply: in a Bot DM every message is still a charged request, and only there may it end declined', options, async () => {
  await publishAutoReply({ daily: 5 });
  await execute('setConversationAutoReply', { conversationId, expectedRevision: 0, targets: ['sharedbot_01'] }, member);
  const payload = submit(), receipt = await execute('submit', payload, member), taskId = receipt.tasks[0].taskId;
  assert.equal((await taskData(taskId)).optional, true);
  assert.deepEqual((await chatRef().collection('messages').doc(payload.messageId).get()).data().taskIds, [taskId]);
  assert.ok((await db.collection(`teams/${teamId}/requestQuotas`).get()).docs.every(doc => doc.data().used === 1));
  const started = await execute('startTask', { ...host, taskId });
  assert.equal((await execute('completeTask', declined(started))).state, 'declined');
  assert.equal(await messageCount(), 1);
  // A failed DM run still tells the member, as before.
  const failing = await start();
  assert.equal((await execute('completeTask', result(failing, { outcome: 'failed', text: 'Failed.', document: undefined }))).state, 'failed');
  assert.equal(await messageCount(), 3);
  // A request sent while auto-reply was on stands when the DM turns it off: it was asked for, and charged.
  const pending = await execute('submit', submit(), member);
  await execute('setConversationAutoReply', { conversationId, expectedRevision: 1, targets: [] }, member);
  const kept = await execute('startTask', { ...host, taskId: pending.tasks[0].taskId });
  assert.equal(kept.execute, true);
  assert.equal((await execute('completeTask', result(kept, { text: 'Pack light.', document: undefined }))).state, 'completed');
  const asked = await start();
  assert.equal(asked.task.optional, undefined);
  await assert.rejects(execute('completeTask', declined(asked)), { code: 'TASK_NOT_OPTIONAL' });
});
test('auto-reply: a hosted Bot service cannot allow auto-reply', options, async () => {
  await assert.rejects(store.execute(owner, { schemaVersion: 1, commandId: 'command_service_auto', serviceId: 'service_0001', generation: 1,
    action: 'publishSharedBot', payload: publish({ autoReply: { daily: 5 } }) }));
});


test('channel bots use their own posting permissions on proactive posts and on reply delivery', options, async () => {
  const conversationId = 'bot_posts';
  const channelRef = db.doc(`teams/${teamId}/conversations/${conversationId}`);
  await execute('createConversation', { conversationId, kind: 'channel', title: 'Bot posts',
    participantUids: [owner.uid, member.uid], sharedBotIds: ['sharedbot_01'] }, member);
  const rules = (selected, replies = 'all') => new TeamMessagesStore(db, () => now).execute(owner, {
    action: 'channelSettings', teamId, generation: 1, request: { op: 'posting', actorChannelGeneration: 1, conversationId,
      posting: { mode: 'posts', senders: 'selected', selected, replies } },
  });
  await rules(['user:member']);
  const publish = { ...host, conversationId, text: 'Morning notes', channelMode: 'posts' };
  await assert.rejects(execute('publishChannelMessage', publish), { code: 'CHANNEL_POSTING_DENIED' });
  await assert.rejects(execute('publishChannelMessage', publish, member), { code: 'DEPLOYMENT_REQUIRED' });
  const admit = async () => {
    const sent = await execute('submit', { ...submit(), conversationId, channelGeneration: 1, channelMode: 'posts' }, member);
    const started = await execute('startTask', { ...host, taskId: sent.tasks[0].taskId, expectedLastChangeSeq: (await channelRef.get()).data().lastChangeSeq });
    return { sent, started };
  };
  const first = await admit();
  const allowed = await execute('completeTask', result(first.started, { document: undefined }));
  assert.equal((await channelRef.collection('messages').doc(allowed.replyId).get()).data().postId, first.sent.messageId);
  const second = await admit();
  await rules(['user:member', 'shared_bot:sharedbot_01'], 'none');
  const suppressed = await execute('completeTask', result(second.started, { document: undefined }));
  assert.equal(suppressed.replyId, null);
  const botPost = await execute('publishChannelMessage', publish, owner, 'bot-post-one');
  assert.deepEqual(await execute('publishChannelMessage', publish, owner, 'bot-post-one'), botPost);
  const root = (await channelRef.collection('messages').doc(botPost.messageId).get()).data();
  assert.equal(root.channelPost, true);
  assert.equal(root.author.sharedBotId, 'sharedbot_01');
  assert.equal((await channelRef.collection('messages').where('postId', '==', second.sent.messageId).get()).size, 0);

  await rules(['user:member', 'shared_bot:sharedbot_01']);
  const messages = new TeamMessagesStore(db, () => now);
  const post = { action: 'mutate', teamId, generation: 1, conversationId, channelGeneration: 1, channelMode: 'posts', messageId: 'closing-post' };
  await messages.execute(member, { ...post, changeId: 'start-closing-post', operation: 'create', text: 'Nested task' });
  const nested = await execute('submit', { ...submit(), conversationId, channelGeneration: 1, channelMode: 'posts', replyTo: post.messageId }, member);
  const running = await execute('startTask', { ...host, taskId: nested.tasks[0].taskId, expectedLastChangeSeq: (await channelRef.get()).data().lastChangeSeq });
  await messages.execute(member, { ...post, changeId: 'recall-closing-post', operation: 'recall', text: '' });
  const recalled = await execute('completeTask', result(running, { document: undefined }));
  assert.equal(recalled.replyId, null);
  assert.equal((await channelRef.collection('messages').doc(post.messageId).get()).data().postStats.replies, 1);
});

test('channel Bot settings require the current channel admission, other kinds reject it', options, async () => {
  const channel = 'channel_settings', scope = { conversationId: channel, expectedRevision: 0 };
  await execute('createConversation', { conversationId: channel, kind: 'channel', title: 'Bot settings',
    participantUids: [owner.uid, member.uid], sharedBotIds: ['sharedbot_01'] });
  const ref = db.doc(`teams/${teamId}/conversations/${channel}`);
  await ref.update({ ['channelMemberGenerations.user:' + owner.uid]: 2 });
  for (const [action, fields] of [
    ['setConversationAutoReply', { targets: [] }],
    ['setConversationPolicy', { targets: ['sharedbot_01'] }],
    ['setConversationBotScope', { sharedBotId: 'sharedbot_01', scope: null }],
  ]) {
    await assert.rejects(execute(action, { ...scope, ...fields }), { code: 'STALE_CHANNEL_MEMBERSHIP' });
    await assert.rejects(execute(action, { ...scope, ...fields, channelGeneration: 1 }), { code: 'STALE_CHANNEL_MEMBERSHIP' });
    assert.equal((await execute(action, { ...scope, ...fields, channelGeneration: 2 })).revision, 1);
    await assert.rejects(execute(action, { ...scope, ...fields, conversationId, channelGeneration: 1 }, member), { code: 'INVALID_INPUT' });
  }
});

test('a channel task cannot use missing task or membership generations as admission one', options, async () => {
  const channel = 'channel_generations';
  await execute('createConversation', { conversationId: channel, kind: 'channel', title: 'Admissions',
    participantUids: [owner.uid, member.uid], sharedBotIds: ['sharedbot_01'] }, member);
  const payload = { ...submit(), conversationId: channel, channelGeneration: 1 };
  const sent = await execute('submit', payload, member);
  const taskId = sent.tasks[0].taskId, task = db.doc(`teams/${teamId}/tasks/${taskId}`);
  const prepare = () => execute('prepareTask', { ...host, taskId });
  assert.equal((await prepare()).task.state, 'queued');
  await task.update({ channelGeneration: FieldValue.delete() });
  await assert.rejects(prepare(), { code: 'TASK_REVOKED' });
  await task.update({ channelGeneration: 1 });
  await db.doc(`teams/${teamId}/conversations/${channel}`).update({ channelMemberGenerations: FieldValue.delete() });
  await assert.rejects(prepare(), { code: 'TASK_REVOKED' });
  await assert.rejects(execute('submit', { ...submit(), conversationId: channel, channelGeneration: 1 }, member),
    { code: 'STALE_CHANNEL_MEMBERSHIP' });
});

test('device presence follows the authenticated deployment even when another device of the same owner is online', options, async () => {
  const secondHost = { deploymentId: 'deployment_02', hostId: 'host_0002', accountEpoch: 1 };
  const p = publish(), second = 'sharedbot_02';
  await execute('publishSharedBot', { ...p, sharedBotId: second,
    deployment: { ...p.deployment, ...secondHost, sharedBotId: second } });
  const cards = async () => Object.fromEntries((await execute('listSharedBots', {}, member)).bots.map(card => [card.sharedBotId, card]));
  const states = async () => {
    const data = await cards();
    for (const card of Object.values(data)) assert.equal('hostId' in card, false);
    return [data.sharedbot_01.hostOnline, data.sharedbot_02.hostOnline];
  };
  assert.deepEqual(await states(), [true, undefined]);
  await assert.rejects(execute('heartbeatDeployment', { ...secondHost, hostId: host.hostId, ready: true }), { code: 'DEPLOYMENT_REQUIRED' });
  await execute('heartbeatDeployment', { ...secondHost, ready: false, healthReason: 'model' });
  assert.equal((await cards()).sharedbot_02.ready, false);
  assert.deepEqual(await states(), [true, true]);
  await execute('heartbeatDeployment', { ...host, ready: false });
  await teams.heartbeat(owner.uid, {});
  assert.deepEqual(await states(), [false, true]);
  now += 91000;
  await teams.heartbeat(owner.uid, {});
  assert.deepEqual(await states(), [false, false]);
  await execute('heartbeatDeployment', { ...secondHost, ready: true });
  assert.deepEqual(await states(), [false, true]);
});

test('one device lease covers sibling Bots while health and admission stay per deployment', options, async () => {
  const otherHost = { ...host, deploymentId: 'deployment_03' };
  const second = 'sharedbot_03';
  await execute('publishSharedBot', { ...publish(), sharedBotId: second,
    deployment: { ...publish().deployment, ...otherHost, sharedBotId: second } });
  const cards = async () => (await execute('listSharedBots', { sharedBotIds: ['sharedbot_01', second] }, member)).bots;
  assert.deepEqual((await cards()).map(b => b.hostOnline), [true, true]);
  now += 91000;
  await execute('heartbeatDeployment', { ...otherHost, ready: false, healthReason: 'model' });
  const result = await cards();
  assert.deepEqual(result.map(b => [b.hostOnline, b.ready, b.availability]), [[true, false, 'offline'], [true, false, 'maintenance']]);
  assert.ok(result.every(b => b.statusExpiresAt === now + 90000 && !('hostId' in b)));
  await assert.rejects(execute('submit', submit(), member), { code: 'HOST_UNAVAILABLE' });
  now += 91000;
  assert.deepEqual((await cards()).map(b => b.hostOnline), [false, false]);
});

test('delayed rest and pre-sleep messages cannot overwrite wake across deployments', options, async () => {
  const second = { ...host, deploymentId: 'deployment_04' };
  await execute('publishSharedBot', { ...publish(), sharedBotId: 'sharedbot_04',
    deployment: { ...publish().deployment, ...second, sharedBotId: 'sharedbot_04' } });
  const beat = (binding, phase, sequence, ready) => execute('heartbeatDeployment', {
    ...binding, ready, order: { session: 'session_01', phase, sequence },
  });
  await beat(host, 1, 1, true);
  await beat(second, 1, 2, true);
  await beat(host, 2, 3, false);
  assert.ok((await execute('listSharedBots', {}, member)).bots.every(b => b.hostOnline === false));
  await beat(host, 3, 6, true);
  assert.equal((await beat(host, 2, 4, false)).stale, true);
  assert.equal((await beat(second, 2, 5, false)).stale, true);
  const awake = (await execute('listSharedBots', {}, member)).bots;
  assert.ok(awake.every(b => b.hostOnline));
  assert.equal(awake.find(b => b.sharedBotId === 'sharedbot_04').ready, false);
  await beat(second, 3, 7, true);
  assert.ok((await execute('listSharedBots', {}, member)).bots.every(b => b.hostOnline && b.ready));
  assert.equal((await execute('heartbeatDeployment', { ...host, ready: false })).stale, true);
});

test('host session retirement fences an old live sibling after another deployment activates and sleeps', options, async () => {
  const second = { ...host, deploymentId: 'deployment_02' };
  await execute('publishSharedBot', { ...publish(), sharedBotId: 'sharedbot_02',
    deployment: { ...publish().deployment, ...second, sharedBotId: 'sharedbot_02' } });
  const beat = (binding, session, phase, sequence, ready) => execute('heartbeatDeployment',
    { ...binding, ready, order: { session, phase, sequence } });
  await beat(host, 'previous_process', 1, 1, true);
  await beat(second, 'previous_process', 1, 2, true);
  await execute('activateDeployment', { deploymentId: second.deploymentId, hostId: host.hostId, expectedAccountEpoch: 1, newAccountEpoch: 2 });
  second.accountEpoch = 2;
  await beat(second, 'current_process', 1, 1, true);
  await beat(second, 'current_process', 2, 2, false);
  assert.equal((await beat(host, 'previous_process', 1, 3, true)).stale, true);
  assert.equal((await beat(second, 'current_process', 2, 3, false)).stale, undefined);
  assert.ok((await execute('listSharedBots', {}, member)).bots.every(b => b.hostOnline === false));
  await execute('activateDeployment', { deploymentId: host.deploymentId, hostId: host.hostId, expectedAccountEpoch: 1, newAccountEpoch: 2 });
  assert.equal((await beat({ ...host, accountEpoch: 2 }, 'previous_process', 3, 4, true)).stale, true);
  assert.equal((await beat({ ...host, accountEpoch: 2 }, 'current_process', 3, 5, true)).stale, undefined);
});

test('shared host recovery routes to current sibling teams, never a revoked deployment or an unauthorized reader', options, async () => {
  const id = 'sharedbot_01', key = hash([owner.uid, host.hostId]);
  const source = db.doc('teams/' + teamId), target = db.doc('teams/second_team');
  const b = (await source.collection('sharedBots').doc(id).get()).data();
  b.identity.teamId = target.id;
  b.identity.usePolicy = { mode: 'listed', members: [{ uid: member.uid, generation: 2 }] };
  const d = (await source.collection('deployments').doc(host.deploymentId).get()).data();
  await target.set({ state: 'active' });
  await target.collection('members').doc(owner.uid).set({ generation: 1 });
  await target.collection('members').doc(member.uid).set({ generation: 2 });
  await target.collection('sharedBots').doc(id).set(b);
  const dep = target.collection('deployments').doc(host.deploymentId);
  await dep.set(d);
  now += 91000;
  const card = async () => (await store.execute(member, { ...command('listSharedBots', {}), teamId: target.id, generation: 2 })).bots[0];
  assert.equal((await card()).hostOnline, false);
  await execute('heartbeatDeployment', { ...host, ready: true });
  const event = (await db.doc('botHostEvents/' + key).get()).data();
  now += 40000;
  await execute('heartbeatDeployment', { ...host, ready: true });
  await notifyBotHostChange(db, key, { ...event, at: Date.now()-40000 });
  const change = target.collection('members').doc(member.uid).collection('botViews').doc('2').collection('changes').doc(id);
  assert.equal((await change.get()).exists, true);
  assert.equal((await change.get()).get('hints')[0].hostUntil,now+90000);
  assert.equal((await target.collection('signals').doc(id).get()).exists, false);
  assert.equal((await card()).hostOnline, true);
  assert.equal((await card()).ready, false);
  const delivered = (await change.get()).updateTime;
  await notifyBotHostChange(db, key, event);
  assert.ok(delivered.isEqual((await change.get()).updateTime));
  await dep.update({ enabled: false });
  await change.delete();
  await execute('heartbeatDeployment', { ...host, ready: false });
  const next = (await db.doc('botHostEvents/' + key).get()).data();
  await notifyBotHostChange(db, key, next);
  assert.equal((await change.get()).exists, false);
});

test('host discovery only returns owned metadata and batched heartbeats keep per-deployment fences', options, async () => {
  const id = 'sharedbot_02';
  const second = { ...host, deploymentId: 'deployment_02' };
  await execute('publishSharedBot', { ...publish(), sharedBotId: id, deployment: { ...publish().deployment, ...second, sharedBotId: id } });
  const query = { hostOnly: true, sharedBotIds: ['sharedbot_01', id] };
  assert.deepEqual((await execute('listSharedBots', query, member)).bots, []);
  const cards = (await execute('listSharedBots', query)).bots;
  assert.equal(cards.length, 2);
  assert.ok(cards.every(b => !('hostId' in b) && !('dailyRemaining' in b) && !('ready' in b)));
  const report = (binding, sequence) => ({ ...binding, ready: true, order: { session: 'batch_session', phase: 1, sequence } });
  const beat = (a, b) => execute('heartbeatDeployment', { ...report(host, a), siblings: [report(second, b)] });
  assert.deepEqual((await beat(1, 2)).accepted, [host.deploymentId, second.deploymentId]);
  assert.deepEqual((await beat(1, 3)).accepted, [second.deploymentId]);
  const mixed = await execute('heartbeatDeployment', { ...report(host, 4), siblings: [report({ ...second, accountEpoch: 7 }, 5)] });
  assert.deepEqual(mixed.denied, [second.deploymentId]);
  assert.deepEqual(mixed.accepted, [host.deploymentId]);
  assert.deepEqual((await beat(4, 5)).accepted, [second.deploymentId]);
});

test('restricted activation and health changes leave the public publication stamp untouched', options, async () => {
  const initial = publish(), id = initial.sharedBotId;
  await execute('publishSharedBot', { ...initial, expectedRevision: 1, deployment: { ...initial.deployment, revision: 2 },
    usePolicy: { mode: 'listed', members: [{ uid: member.uid, generation: 1 }] } });
  const team = db.doc('teams/' + teamId);
  const stamp = team.collection('signals').doc(id);
  const before = (await stamp.get()).updateTime;
  await execute('activateDeployment', { deploymentId: host.deploymentId, hostId: host.hostId, expectedAccountEpoch: 1, newAccountEpoch: 2 });
  await execute('heartbeatDeployment', { ...host, accountEpoch: 2, ready: true });
  assert.ok(before.isEqual((await stamp.get()).updateTime));
  const notice = uid => team.collection('members').doc(uid).collection('botViews').doc('1').collection('changes').doc(id).get();
  assert.equal((await notice(member.uid)).exists, true);
  assert.equal((await notice(other.uid)).exists, false);
});

test('host generation is reserved at activation before a delayed first heartbeat; unrelated sibling is isolated', options, async () => {
  const second = { ...host, deploymentId: 'deployment_02' };
  await execute('publishSharedBot', { ...publish(), sharedBotId: 'sharedbot_02',
    deployment: { ...publish().deployment, ...second, sharedBotId: 'sharedbot_02' } });
  const activate = (binding, hostSession) => execute('activateDeployment', {
    hostId: host.hostId, deploymentId: binding.deploymentId, expectedAccountEpoch: 1, newAccountEpoch: 2, hostSession });
  const old = await activate(host, 'old_session');
  const fresh = await activate(second, 'new_session');
  assert.ok(old.hostGeneration < fresh.hostGeneration);
  const report = (binding, session, phase, ready) => ({ ...binding, accountEpoch: 2,
    order: { session, phase, sequence: phase }, ready });
  await execute('heartbeatDeployment', report(second, 'new_session', 1, true));
  await execute('heartbeatDeployment', report(second, 'new_session', 2, false));
  assert.equal((await execute('heartbeatDeployment', report(host, 'old_session', 1, true))).retired, true);
  assert.ok((await execute('listSharedBots', {}, member)).bots.every(b => b.hostOnline === false));
  for (const swap of [true, false]) {
    const phase = swap ? 3 : 4;
    const bad = report(host, 'new_session', phase, true), good = report(second, 'new_session', phase, true);
    const batch = swap ? { ...bad, siblings: [good] } : { ...good, siblings: [bad] };
    assert.deepEqual((await execute('heartbeatDeployment', batch)).accepted, [second.deploymentId]);
  }
});

test('routing resumes from its committed page, coalesces readers and drops removed generations', options, async () => {
  const team = db.doc('teams/' + teamId), key = hash([owner.uid, host.hostId]);
  const base = (await team.collection('sharedBots').doc('sharedbot_01').get()).data();
  const deployment = (await team.collection('deployments').doc(host.deploymentId).get()).data();
  const batch = db.batch(), policy = { mode: 'listed', members: [{ uid: member.uid, generation: 1 }, { uid: other.uid, generation: 4 }] };
  for (let i = 0; i < 50; i++) {
    const id = 'routing_bot_' + i, did = 'routing_deployment_' + i;
    batch.set(team.collection('sharedBots').doc(id), { ...base, identity: { ...base.identity, sharedBotId: id, activeDeploymentId: did, usePolicy: policy } });
    batch.set(team.collection('deployments').doc(did), { ...deployment, sharedBotId: id, deploymentId: did });
  }
  const event = { revision: 'page_revision', source: [team.collection('deployments').doc(host.deploymentId).path] };
  batch.set(db.doc('botHostEvents/' + key), event);
  await batch.commit();
  let calls = 0;
  const proxy = { doc: p => db.doc(p), collectionGroup: p => db.collectionGroup(p),
    runTransaction: job => ++calls === 2 ? Promise.reject(Error('second page unavailable')) : db.runTransaction(job) };
  await assert.rejects(notifyBotHostChange(proxy,key,event), /second page/);
  const channel = (uid, epoch) => team.collection('members').doc(uid).collection('botViews').doc(epoch).collection('changes');
  const first = (await channel(member.uid, '1').get()).docs[0];
  assert.equal(first.get('botIds').length, 39);
  await Promise.all([notifyBotHostChange(db,key,event), notifyBotHostChange(db,key,event)]);
  assert.ok((await first.ref.get()).updateTime.isEqual(first.updateTime));
  const all = await channel(member.uid, '1').get();
  assert.equal(all.size, 2);
  assert.equal(new Set(all.docs.flatMap(d => d.get('botIds'))).size, 50);
  assert.ok((await channel(other.uid, '4').get()).empty);
  const ref = team.collection('sharedBots').doc(first.get('botIds')[0]);
  const before = (await ref.get()).get('identity');
  await ref.update({ 'identity.usePolicy.members': [] });
  await prunePrivateBotSignals(team, before);
  const left = (await first.ref.get()).get('botIds');
  assert.equal(left.length, 38);
  assert.ok(!left.includes(ref.id));
});

test('same transition already signalled by the sibling needs no second write', options, async () => {
  const second = { ...host, deploymentId: 'deployment_02' };
  await execute('publishSharedBot', { ...publish(), sharedBotId: 'sharedbot_02',
    deployment: { ...publish().deployment, ...second, sharedBotId: 'sharedbot_02' } });
  now += 91000;
  await execute('heartbeatDeployment', { ...host, ready: true });
  await execute('heartbeatDeployment', { ...second, ready: true });
  const key = hash([owner.uid, host.hostId]), event = await db.doc('botHostEvents/' + key).get();
  const ref = db.doc('teams/' + teamId + '/signals/presence.sharedbot_02'), before = await ref.get();
  await notifyBotHostChange(db, key, event.data());
  assert.ok(before.updateTime.isEqual((await ref.get()).updateTime));
  assert.ok(event.updateTime.isEqual((await event.ref.get()).updateTime));
  await execute('pauseSharedBot', { sharedBotId: 'sharedbot_02', expectedRevision: 1 });
  assert.equal((await db.doc('teams/' + teamId + '/deployments/deployment_02').get()).get('presenceKey'), undefined);
});

test('a legacy deployment rejoins host routing on renewal and an obsolete route is pruned', options, async () => {
  const team = db.doc('teams/' + teamId), key = hash([owner.uid, host.hostId]);
  const ref = team.collection('deployments').doc(host.deploymentId);
  const legacy = (await ref.get()).data();
  delete legacy.presenceKey;
  await ref.set(legacy);
  await execute('heartbeatDeployment', { ...host, ready: true });
  assert.equal((await ref.get()).get('presenceKey'), key);
  const old = team.collection('deployments').doc('obsolete_deployment');
  await old.set({ ...legacy, enabled: false, presenceKey: key });
  const event = { revision: 'new_revision', source: [ref.path] };
  await db.doc('botHostEvents/' + key).set(event);
  await notifyBotHostChange(db, key, { revision: 'superseded', source: [] });
  assert.equal((await old.get()).get('presenceKey'), key);
  await notifyBotHostChange(db, key, event);
  assert.equal((await old.get()).get('presenceKey'), undefined);
  assert.equal((await ref.get()).get('presenceKey'), key);
});

test('ordered host sessions fence late activation, recover a lost epoch and revoke sibling admission', options, async () => {
  const sibling = { ...host, deploymentId: 'deployment_02' };
  await execute('publishSharedBot', publish({ sharedBotId: 'sharedbot_02',
    deployment: { ...publish().deployment, ...sibling, sharedBotId: 'sharedbot_02' } }));
  const activate = (b, serial, expectedAccountEpoch = 1) => execute('activateDeployment', {
    deploymentId: b.deploymentId, hostId: b.hostId, expectedAccountEpoch, newAccountEpoch: expectedAccountEpoch + 1,
    hostSession: 'v2_' + serial + '_session' });
  const beat = (b, serial, accountEpoch, phase, ready) => execute('heartbeatDeployment', {
    ...b, accountEpoch, ready, order: { session: 'v2_' + serial + '_session', phase, sequence: phase } });
  await activate(host, 2);
  await assert.rejects(activate(sibling, 1), { code: 'HOST_RETIRED' });
  assert.ok(!(await beat(host, 2, 2, 1, true)).stale);
  const receipt = await execute('submit', submit(), member);
  await activate(sibling, 3);
  const recovered = await activate(sibling, 4);
  assert.equal(recovered.accountEpoch, 3);
  await beat(sibling, 4, 3, 1, true);
  await beat(sibling, 4, 3, 2, false);
  const card = (await execute('listSharedBots', { sharedBotIds: ['sharedbot_01'] }, member)).bots[0];
  assert.deepEqual([card.hostOnline, card.ready, card.availability], [false, false, 'offline']);
  assert.equal((await beat(host, 2, 2, 2, true)).retired, true);
  await assert.rejects(execute('startTask', { ...host, accountEpoch: 2, taskId: receipt.tasks[0].taskId,
    expectedLastChangeSeq: receipt.changeSeq }), { code: 'TASK_REVOKED' });
});

test('a denied heartbeat survives an otherwise stale batch in both positions', options, async () => {
  const valid = { ...host, ready: true, order: { session: 'batch_order', phase: 1, sequence: 1 } };
  const invalid = { ...valid, deploymentId: 'missing_deployment' };
  await execute('heartbeatDeployment', valid);
  const allDenied = await execute('heartbeatDeployment', { ...invalid, siblings: [{ ...invalid, deploymentId: 'missing_second' }] });
  assert.deepEqual(allDenied.accepted, []);
  assert.deepEqual(allDenied.denied, [invalid.deploymentId, 'missing_second']);
  for (const [first, second] of [[valid, invalid], [invalid, valid]]) {
    const reply = await execute('heartbeatDeployment', { ...first, siblings: [second] });
    assert.equal(reply.stale, true);
    assert.deepEqual(reply.accepted, []);
    assert.deepEqual(reply.denied, [invalid.deploymentId]);
  }
});

test('policy cleanup only visits revoked generations and preserves subsequent grants', options, async () => {
  const a = { uid: 'member_1', generation: 1 }, b = { uid: 'member_2', generation: 1 };
  const old = { sharedBotId: 'sharedbot_01', maintainer: { uid: owner.uid, generation: 1 }, usePolicy: { mode: 'listed', members: [a,b] } };
  const team = db.doc('teams/' + teamId);
  let transactions = 0;
  const proxy = { collection: key => team.collection(key), firestore: { runTransaction(job) { transactions++; return db.runTransaction(job); } } };
  const after = { ...old, state: 'published', usePolicy: { mode:'listed', members: [a,b,{ uid:'added', generation:1 }] } };
  await prunePrivateBotSignals(proxy, old, after);
  assert.equal(transactions, 0);
  after.usePolicy.members = [a];
  const ref = team.collection('members').doc(b.uid).collection('botViews').doc('1').collection('changes').doc(old.sharedBotId);
  await ref.set({ botIds: [old.sharedBotId] });
  await team.collection('sharedBots').doc(old.sharedBotId).update({ identity: { ...old, state:'published' } });
  await prunePrivateBotSignals(proxy, old, after);
  assert.equal(transactions, 1);
  assert.ok((await ref.get()).exists);
});

test('routed groups reuse a stable slot across changing batches and expose only authorized status hints', options, async () => {
  const team = db.doc('teams/' + teamId), key = hash([owner.uid, host.hostId]);
  const base = (await team.collection('sharedBots').doc('sharedbot_01').get()).data();
  const deployment = (await team.collection('deployments').doc(host.deploymentId).get()).data();
  const incoming = [];
  for (let i=0; i<3; i++) {
    const sharedBotId = 'routed_bot_' + i, id = 'routed_deployment_' + i;
    const ref = team.collection('deployments').doc(id);
    incoming.push(ref.path);
    await team.collection('sharedBots').doc(sharedBotId).set({ ...base, identity: { ...base.identity, sharedBotId, activeDeploymentId:id } });
    await ref.set({ ...deployment, sharedBotId, deploymentId:id });
  }
  for (let i=0; i<2; i++) {
    const event = { revision: 'routing_epoch_' + i, until:0, generation:2, fenced:true,
      source:[team.collection('deployments').doc(host.deploymentId).path,incoming[2-i]] };
    await db.doc('botHostEvents/' + key).set(event);
    await notifyBotHostChange(db,key,event);
    const groups = (await team.collection('signals').get()).docs.filter(doc => doc.get('sequence'));
    assert.equal(groups.length,1);
    assert.equal(groups[0].get('sequence'),i+1);
    assert.deepEqual(groups[0].get('hints'), [0,i+1].map(j => ({ id:'routed_bot_'+j, revision:1, hostUntil:0, readyUntil:0 })));
  }
});

test('first heartbeat projects health, isolates task wakes and an empty batch checks each owner', options, async () => {
  const second = { ...host, deploymentId:'deployment_02' };
  await execute('publishSharedBot', publish({sharedBotId:'sharedbot_02',deployment:{...publish().deployment,...second,sharedBotId:'sharedbot_02'}}));
  const members = [host, second];
  for (const b of members) await execute('activateDeployment',{deploymentId:b.deploymentId,hostId:b.hostId,
    expectedAccountEpoch:1,newAccountEpoch:2,hostSession:'v2_8_fixture'});
  const [a,b] = members.map((value,i)=>({...value,accountEpoch:2,ready:true,order:{session:'v2_8_fixture',sequence:i+1,phase:1}}));
  const team = db.doc('teams/'+teamId);
  const wake = team.collection('signals').doc('sharedbot_01');
  const before = await wake.get();
  await execute('heartbeatDeployment',{...a,siblings:[{...b,ready:false,healthReason:'model'}]});
  const key = hash([owner.uid, host.hostId]);
  const event = (await db.doc('botHostEvents/' + key).get()).data();
  assert.deepEqual(event.source, []);
  await notifyBotHostChange(db, key, event);
  const page = (await team.collection('signals').where('botIds','array-contains','sharedbot_02').get()).docs.find(d=>d.get('botIds').length===2);
  assert.deepEqual(page.get('hints').map(h=>h.health),['ready','maintenance']);
  assert.ok((await wake.get()).updateTime.isEqual(before.updateTime));
  const [one,two] = members.map(value=>({...value,accountEpoch:2}));
  const q = () => execute('listHostTasks',{...one,siblings:[two]});
  assert.deepEqual((await q()).queues,{[host.deploymentId]:[],[second.deploymentId]:[]});
  const receipt = await execute('submit',submit(),member);
  const {queues} = await q();
  assert.deepEqual(queues[host.deploymentId].map(task=>task.taskId),[receipt.tasks[0].taskId]);
  assert.deepEqual(queues[second.deploymentId],[]);
  assert.equal((await execute('listHostTasks',{...one,counterOnly:true})).sessionFloor,8);
  await assert.rejects(execute('listHostTasks',{...one,counterOnly:true},member),{code:'DEPLOYMENT_REQUIRED'});
  await assert.rejects(execute('listHostTasks',{...one,siblings:[{...two,accountEpoch:1}]}),{code:'DEPLOYMENT_REQUIRED'});
});

test('public status cleanup prunes a restricted id without deleting peers or task wakeups', options, async () => {
  const team=db.doc('teams/'+teamId), id='sharedbot_01';
  const bot=team.collection('sharedBots').doc(id);
  const old=(await bot.get()).get('identity');
  const after={...old,usePolicy:{mode:'listed',members:[]}};
  const slot=team.collection('signals').doc('group_slot');
  const wake=team.collection('signals').doc(id);
  await slot.set({presenceOnly:true,botIds:[id,'sharedbot_02'],sequence:4,hints:[{id}]});
  await prunePrivateBotSignals(team,old,after);
  assert.equal((await slot.get()).get('sequence'),4);
  await bot.update({identity:after});
  await prunePrivateBotSignals(team,old,after);
  const clean=await slot.get();
  assert.deepEqual(clean.get('botIds'),['sharedbot_02']);
  assert.equal(clean.get('hints'),undefined);
  assert.equal(clean.get('sequence'),5);
  assert.ok((await wake.get()).exists);
  assert.equal((await team.collection('signals').where('botIds','array-contains',id).get()).size,0);
});

test('new effects are fenced by a sibling takeover but an existing operation receipt is readable',options,async()=>{
  await enableWrites();
  const started=await start(), p=recordPayload(started);
  const receipt=await execute('recordOperation',p);
  await db.doc('botHostPresence/'+hash([owner.uid,host.hostId])).set({
    session:'v2_7_second',generation:7,phase:1,until:now+90000,
  });
  assert.deepEqual(await execute('recordOperation',p),{...receipt,dispatch:false});
  await assert.rejects(execute('recordOperation',recordPayload(started,{step:'step/t2/c0'})),{code:'TASK_REVOKED'});
});

test('slow first beats ahead of a paused cursor reuse routing and late metadata is coalesced and fenced',options,async()=>{
  const team=db.doc('teams/'+teamId), key=hash([owner.uid,host.hostId]);
  const reports=[];
  for(let i=1;i<=4;i++){
    const deploymentId='deployment_0'+i,sharedBotId='sharedbot_0'+i;
    if(i>1) await execute('publishSharedBot',publish({sharedBotId,deployment:{...publish().deployment,deploymentId,sharedBotId}}));
    reports.push({...host,deploymentId,accountEpoch:2,ready:true,computer:{name:'Renamed',platform:'darwin'},
      order:{session:'v2_8_fixture',sequence:i,phase:1}});
  }
  for(const {deploymentId} of reports)await execute('activateDeployment',{deploymentId,hostId:host.hostId,
    expectedAccountEpoch:1,newAccountEpoch:2,hostSession:'v2_8_fixture'});
  await execute('heartbeatDeployment',reports[0]);
  const notice=db.doc('botHostEvents/'+key), event=(await notice.get()).data();
  const original = await team.collection('signals').doc('presence.sharedbot_01').get();
  // Pause just past the third deployment.
  const progress=db.doc('botHostProgress/'+key);
  await progress.set({revision:event.revision,path:team.collection('deployments').doc('deployment_03').path,done:false});
  now+=1500;
  await execute('heartbeatDeployment',reports[3]);
  const jobs=db.collection('botHostFollowups');
  assert.equal((await jobs.get()).size,0);
  await notifyBotHostChange(db,key,event);
  for(const p of reports.slice(1,3))await execute('heartbeatDeployment',p);
  const page=await jobs.get();
  assert.equal(page.size,1);
  const job=page.docs[0];
  assert.equal(job.get('paths').length,2);
  await flushHostFollowups(db,job.ref);
  await flushHostFollowups(db,job.ref);
  const signals=await team.collection('signals').get();
  assert.ok((await original.ref.get()).updateTime.isEqual(original.updateTime));
  const hints=signals.docs.filter(d=>d.id!==original.id).flatMap(d=>d.get('hints')??[]);
  assert.deepEqual(hints.map(h=>h.id).sort(),['sharedbot_02','sharedbot_03','sharedbot_04']);
  assert.ok(hints.every(h=>h.computer.name==='Renamed'&&h.health==='ready'));
  await job.ref.set(job.data());
  await notice.update({revision:'next_revision'});
  await flushHostFollowups(db,job.ref);
  assert.equal((await job.ref.get()).exists,false);
  assert.deepEqual((await team.collection('signals').get()).docs.map(d=>d.updateTime),signals.docs.map(d=>d.updateTime));
});

test('removing a restricted card retains all 39 authorized peer hints',options,async()=>{
  const team=db.doc('teams/'+teamId), bot=team.collection('sharedBots').doc('sharedbot_01');
  const old=(await bot.get()).get('identity'), after={...old,usePolicy:{mode:'listed',members:[]}};
  const slot=team.collection('signals').doc('group_slot');
  const botIds=Array.from({length:40},(_,i)=>i?'peer_bot_'+i:'sharedbot_01');
  const hints=botIds.map(id=>({id,revision:1,hostUntil:0,readyUntil:0}));
  await slot.set({presenceOnly:true,botIds,hints,sequence:4});
  await bot.update({identity:after});
  await prunePrivateBotSignals(team,old,after);
  assert.deepEqual((await slot.get()).get('hints'),hints.slice(1));
});

test('shared cursor pages a hot deployment without dropping the first 250 tasks and rechecks every sibling',options,async()=>{
  const second={...host,deploymentId:'deployment_02'};
  await execute('publishSharedBot',publish({sharedBotId:'sharedbot_02',deployment:{...publish().deployment,...second,sharedBotId:'sharedbot_02'}}));
  const submitted=await execute('submit',submit(),member);
  const tasks=db.doc('teams/'+teamId).collection('tasks');
  const original=(await tasks.doc(submitted.tasks[0].taskId).get()).data();
  const batch=db.batch();
  for(let i=0;i<250;i++){
    const taskId='hot_task_'+i;
    batch.set(tasks.doc(taskId),{...original,taskId});
  }
  await batch.commit();
  const args={...host,siblings:[second]};
  assert.equal((await execute('listHostTasks',args)).split,true);
  const first=await execute('listHostTasks',{...args,sharedCursor:true});
  const next={...args,sharedCursor:true,after:first.nextCursor};
  const last=await execute('listHostTasks',next);
  assert.equal(first.queues[host.deploymentId].length,250);
  assert.equal(new Set([first,last].flatMap(p=>p.queues[host.deploymentId].map(t=>t.taskId))).size,251);
  assert.equal(last.nextCursor,null);
  await db.doc('teams/'+teamId+'/deployments/'+second.deploymentId).update({enabled:false});
  await assert.rejects(execute('listHostTasks',next),{code:'DEPLOYMENT_REQUIRED'});
});

test('new effects from an old permit remain fenced when the same host wakes and is ready again',options,async()=>{
  await enableWrites();
  const report=(phase,ready)=>execute('heartbeatDeployment',{...host,ready,order:{session:'ordered_session',sequence:phase,phase}});
  await report(1,true);
  const started=await start();
  await report(2,false);
  await report(3,true);
  await assert.rejects(execute('recordOperation',recordPayload(started)),{code:'TASK_REVOKED'});
});

test('a legacy computer field does not enter a pair host signal',options,async()=>{
  const team=db.doc('teams/'+teamId),key=hash([owner.uid,host.hostId]);
  await team.update({kind:'pair'});
  await team.collection('deployments').doc(host.deploymentId).update({computer:{name:'Hidden',platform:'darwin'}});
  const event={revision:'pair_revision',generation:2,until:0,source:[]};
  await db.doc('botHostEvents/'+key).set(event);
  await notifyBotHostChange(db,key,event);
  const signal=await team.collection('signals').doc('presence.sharedbot_01').get();
  assert.equal(signal.get('hints')[0].hostUntil,0);
  assert.equal(signal.get('hints')[0].computer,undefined);
});

test('unordered grants cannot authorize effects or validation after a host becomes ordered', options, async () => {
  await enableWrites();
  const started=await start();
  await execute('heartbeatDeployment',{...host,ready:true,order:{session:'ordered_session',sequence:1,phase:1}});
  await assert.rejects(execute('recordOperation',recordPayload(started)),{code:'TASK_REVOKED'});
  await assert.rejects(execute('checkTask',{...host,taskId:started.task.taskId,permitId:started.permitId}),{code:'TASK_REVOKED'});
});

test('presence trigger paths, retries and real event handlers repair and re-signal a reactivated binding once',options,async t=>{
  const prior = { GCLOUD_PROJECT: process.env.GCLOUD_PROJECT, FIREBASE_CONFIG: process.env.FIREBASE_CONFIG };
  t.after(() => {
    for (const [name, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  process.env.GCLOUD_PROJECT=projectId;
  process.env.FIREBASE_CONFIG=JSON.stringify({projectId});
  const triggers=await import('../src/index.mjs');
  const {getApp}=await import('firebase-admin/app');
  t.after(async()=>{await getFirestore(getApp()).terminate();await deleteApp(getApp());});
  for (const [name,type,path] of [
    ['onPresenceRepair','created','presenceRepairs/{job}'],
    ['onPresenceMembershipChange','written','users/{uid}/teams/{teamId}'],
    ['onBotHostFollowup','created','botHostFollowups/{key}'],
    ['onBotHostGroupReady','updated','botHostFollowups/{key}'],
    ['onBotHostChange','written','botHostEvents/{key}'],
  ]) {
    const meta=triggers[name].__endpoint.eventTrigger;
    assert.equal(meta.eventFilterPathPatterns.document,path);
    assert.equal(meta.eventType,'google.cloud.firestore.document.v1.'+type);
    assert.equal(meta.retry,true);
  }
  const link=db.doc('users/test_trigger/teams/trigger_team');
  const before=await link.get();
  await db.doc('teamPresence/test_trigger').set({online:true,teamIds:[],indexAt:Date.now(),indexVersion:1,dueAt:Date.now()+90000});
  await link.set({generation:1});
  const created=await link.get();
  const params={uid:'test_trigger',teamId:'trigger_team'};
  await triggers.onPresenceMembershipChange.run({data:{before,after:created},params});
  const projection=db.doc('teams/trigger_team/memberPresence/test_trigger');
  assert.equal((await projection.get()).get('online'),true);
  await link.delete();
  await triggers.onPresenceMembershipChange.run({data:{before:created,after:await link.get()},params});
  assert.equal((await projection.get()).exists,false);
  const gone=db.doc('teams/removed/memberPresence/owner'),repair=db.collection('presenceRepairs').doc();
  await gone.set({online:true});
  await repair.set({uid:'owner',cursor:0,count:1,page0:['removed']});
  const data=await repair.get();
  await triggers.onPresenceRepair.run({data});
  await triggers.onPresenceRepair.run({data});
  assert.equal((await gone.get()).exists,false);
  const key=hash([owner.uid,host.hostId]), session='v2_1_fixture';
  const activate=n=>execute('activateDeployment',{deploymentId:host.deploymentId,hostId:host.hostId,
    expectedAccountEpoch:n,newAccountEpoch:n+1,hostSession:session});
  const beat=(accountEpoch,sequence,ready)=>execute('heartbeatDeployment',{...host,accountEpoch,ready,
    ...(!ready?{healthReason:'model'}:{}),order:{session,phase:1,sequence}});
  await activate(1);
  await beat(2,1,true);
  const after=await db.doc('botHostEvents/'+key).get();
  await triggers.onBotHostChange.run({data:{after},params:{key}});
  await beat(2,2,false);
  await beat(2,3,true);
  await activate(2);
  const signal=db.doc('teams/'+teamId+'/signals/presence.sharedbot_01');
  const previous=await signal.get();
  await beat(3,4,true);
  const job=(await db.collection('botHostFollowups').get()).docs[0];
  const { getFunctions } = await import('firebase-admin/functions');
  const scheduled=[];
  t.mock.method(getFunctions(getApp()),'taskQueue',name=>{
    assert.equal(name,'locations/us-central1/functions/botHostDelivery');
    return {enqueue:async(data,options)=>scheduled.push({data,options})};
  });
  const clock = t.mock.method(Date, 'now', () => Math.floor(job.createTime.toMillis()));
  try {
    await triggers.onBotHostFollowup.run({data:job});
    assert.equal(scheduled.length,1);
    await Promise.all(Array.from({length:32},(_,i)=>triggers.onBotHostFollowup.run({data:{
      id:hash(['parallel',String(i)]),createTime:job.createTime,
      data:()=>({paths:['a'],expected:10,wide:true}),
    }})));
    assert.equal(new Set(scheduled.map(task=>task.options.id)).size,33);
    assert.ok(scheduled.slice(1).every(task=>task.options.scheduleTime.getTime()===Date.now()+9500));
  } finally { clock.mock.restore(); }
  assert.equal(scheduled[0].options.scheduleTime.getTime(),Math.floor(job.createTime.toMillis()+350));
  assert.ok((await job.ref.get()).exists);
  await triggers.botHostDelivery.run(scheduled[0]);
  const restored=await signal.get();
  assert.ok(!previous.updateTime.isEqual(restored.updateTime));
  assert.equal(restored.get('hints')[0].health,'ready');
  await triggers.botHostDelivery.run(scheduled[0]);
  assert.ok((await signal.get()).updateTime.isEqual(restored.updateTime));
  // A duplicate delivery of the first create must not consume a new job at the same path.
  await job.ref.set(job.data());
  const replacement=await job.ref.get();
  await triggers.botHostDelivery.run(scheduled[0]);
  assert.ok((await job.ref.get()).exists);
  await job.ref.update({expected:1});
  const complete=await job.ref.get();
  await triggers.onBotHostGroupReady.run({data:{before:replacement,after:complete}});
  assert.equal((await job.ref.get()).exists,false);
});

test('late first reports inherit the renewed deadline even after the original event expires',options,async()=>{
  const key=hash([owner.uid,host.hostId]),session='v2_1_fixture',second={...host,deploymentId:'deployment_02'};
  await execute('publishSharedBot',publish({sharedBotId:'sharedbot_02',deployment:{...publish().deployment,...second,sharedBotId:'sharedbot_02'}}));
  for(const b of [host,second])await execute('activateDeployment',{deploymentId:b.deploymentId,hostId:b.hostId,expectedAccountEpoch:1,newAccountEpoch:2,hostSession:session});
  const beat=(b,sequence)=>execute('heartbeatDeployment',{...b,accountEpoch:2,ready:true,order:{session,phase:1,sequence}});
  await beat(host,1);
  const event=(await db.doc('botHostEvents/'+key).get()).data();
  await notifyBotHostChange(db,key,event);
  for(let i=2;i<=4;i++){now+=40000;await beat(host,i);}
  await beat(second,5);
  for(const job of (await db.collection('botHostFollowups').get()).docs)await flushHostFollowups(db,job.ref);
  const signal=await db.doc('teams/'+teamId+'/signals/presence.sharedbot_02').get();
  assert.ok(event.until<now);
  assert.equal(signal.get('hints')[0].hostUntil,now+90000);
});

test('host aggregation extends only full high fanout batches',()=>{
  assert.equal(hostFollowupDelay(1,true),350);
  assert.equal(hostFollowupDelay(4,false),1250);
  assert.equal(hostFollowupDelay(4,true),4250);
  assert.equal(hostFollowupDelay(2,true),1250);
  assert.equal(hostFollowupDelay(4,true,4),0);
  assert.equal(hostFollowupDelay(4,true,8),5000);
  assert.equal(hostFollowupDelay(4,true,200),9500);
});

test('a delayed primary route uses the latest lease without replaying old readiness',options,async()=>{
  const key=hash([owner.uid,host.hostId]),session='v2_1_fixture';
  await execute('activateDeployment',{deploymentId:host.deploymentId,hostId:host.hostId,expectedAccountEpoch:1,newAccountEpoch:2,hostSession:session});
  const beat=sequence=>execute('heartbeatDeployment',{...host,accountEpoch:2,ready:true,order:{session,phase:1,sequence}});
  await beat(1);
  const notice=db.doc('botHostEvents/'+key);
  await notice.update({at:Date.now()-120000});
  const event=(await notice.get()).data();
  for(let i=2;i<=4;i++){now+=40000; await beat(i);}
  await notifyBotHostChange(db,key,event);
  const signal=await db.doc('teams/'+teamId+'/signals/presence.sharedbot_01').get();
  assert.ok(event.until<now);
  assert.equal(signal.get('hints')[0].hostUntil,now+90000);
  assert.equal(signal.get('hints')[0].readyUntil,now+90000);
});

test('another team taking over fences triage and decline while receipts stay idempotent',options,async()=>{
  await autoGroup();
  await say(member,1);
  const decline={...host,taskId:autoTask(1),reason:'triage'};
  const triage={...host,taskId:autoTask(1),action:'decline',source:'rule'};
  await execute('recordTriage',triage);
  await execute('declineTask',decline);
  await say(member,2);
  const source=db.doc('teams/'+teamId), target=db.doc('teams/second_team');
  const bot=(await source.collection('sharedBots').doc('sharedbot_01').get()).data();
  bot.identity.teamId=target.id;
  await target.set({state:'active'});
  await target.collection('members').doc(owner.uid).set({generation:1,role:'owner'});
  await target.collection('sharedBots').doc('sharedbot_01').set(bot);
  await target.collection('deployments').doc(host.deploymentId).set((await source.collection('deployments').doc(host.deploymentId).get()).data());
  await store.execute(owner,{...command('activateDeployment',{deploymentId:host.deploymentId,hostId:host.hostId,
    expectedAccountEpoch:1,newAccountEpoch:2,hostSession:'v2_3_new'}),teamId:target.id});
  assert.equal((await execute('recordTriage',triage)).taskId,autoTask(1));
  assert.equal((await execute('declineTask',decline)).state,'declined');
  await assert.rejects(bidAuto(2),{code:'TASK_REVOKED'});
  await assert.rejects(execute('recordTriage',{...triage,taskId:autoTask(2)}),{code:'TASK_REVOKED'});
  await assert.rejects(execute('declineTask',{...decline,taskId:autoTask(2)}),{code:'TASK_REVOKED'});
  assert.equal((await taskData(autoTask(2))).state,'queued');
  assert.equal((await taskData(autoTask(2))).triage,undefined);
});

test('legacy deployment must activate before v2, including mixed heartbeat batches',options,async()=>{
  const session='v2_5_upgrade';
  const report={...host,ready:true,order:{session,sequence:1,phase:1}};
  const key=hash([owner.uid,host.hostId]), lease=db.doc('botHostPresence/'+key);
  const before=await lease.get();
  await assert.rejects(execute('heartbeatDeployment',report),{code:'DEPLOYMENT_REQUIRED'});
  assert.ok((await lease.get()).updateTime.isEqual(before.updateTime));
  const second={...host,deploymentId:'deployment_02'};
  await execute('publishSharedBot',publish({sharedBotId:'sharedbot_02',deployment:{...publish().deployment,...second,sharedBotId:'sharedbot_02'}}));
  await execute('activateDeployment',{deploymentId:host.deploymentId,hostId:host.hostId,expectedAccountEpoch:1,newAccountEpoch:2,hostSession:session});
  const ack=await execute('heartbeatDeployment',{...report,accountEpoch:2,siblings:[{...report,...second,order:{session,sequence:2,phase:1}}]});
  assert.deepEqual(ack.accepted,[host.deploymentId]);
  assert.deepEqual(ack.denied,[second.deploymentId]);
  const event=(await db.doc('botHostEvents/'+key).get()).data();
  await notifyBotHostChange(db,key,event);
  const {bots}=await execute('listSharedBots',{},member);
  const signals=await db.collection('teams/'+teamId+'/signals').get();
  const hints=signals.docs.find(d=>d.get('hints')?.length===2).get('hints');
  for(const bot of bots)assert.equal(bot.ready,hints.find(h=>h.id===bot.sharedBotId).health==='ready');
  assert.equal(bots.filter(b=>b.ready).length,1);
});

test('directory: listing and named refresh omit grant documents while authorized detail keeps the persona', options, async t => {
  const sharedBotId = 'sharedbot_01', bot = db.doc('teams/' + teamId + '/sharedBots/' + sharedBotId);
  const grants = (await bot.get()).get('grants');
  await bot.update({ grants: [...grants, { kind: 'file', large: 'x'.repeat(128 * 1024) }] });
  const projections = [], run = db.runTransaction.bind(db);
  t.mock.method(db, 'runTransaction', (callback, opts) => run(tx => {
    for (const method of ['get', 'getAll']) {
      const read = tx[method].bind(tx);
      tx[method] = async (...args) => {
        const result = await read(...args);
        for (const doc of Array.isArray(result) ? result : result.docs ?? [result])
          if (doc.ref?.path === bot.path) projections.push(doc.get('grants') !== undefined);
        return result;
      };
    }
    return callback(tx);
  }, opts));
  for (const actor of [owner, member]) {
    const [listed] = (await execute('listSharedBots', {}, actor)).bots;
    const [named] = (await execute('listSharedBots', { sharedBotIds: [sharedBotId] }, actor)).bots;
    const [detail] = (await execute('listSharedBots', { sharedBotId }, actor)).bots;
    const { persona, ...publicFields } = detail;
    assert.equal(!!persona, actor === owner);
    assert.deepEqual(listed, publicFields);
    assert.deepEqual(named, publicFields);
  }
  assert.deepEqual(projections, [false, false, true, false, false, true]);
});
