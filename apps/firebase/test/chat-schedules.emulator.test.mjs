import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { applyChatSchedule, claimChatSchedule, wakeChatSchedulesOnTaskChange } from '../src/chat-schedules.mjs';
import { chatCron, dueChatScheduleSlot } from '../src/chat-schedule-cron.mjs';

const emulator = { skip: !process.env.FIRESTORE_EMULATOR_HOST };
const start = Date.UTC(2026, 11, 4, 12), minute = 60_000, day = 24 * 60 * minute;
const creator = { uid: 'creator', generation: 1 }, admin = { uid: 'mod', generation: 3 }, reader = { uid: 'reader', generation: 2 };
const owner = { uid: 'publisher', generation: 1 }, sharedBotId = 'shared_bot_alpha', conversationId = 'channel_alpha';
const host = { taskId: 'host_task_01', intentId: 'create_step', messageId: 'source_msg', sharedBotId,
  readers: [creator, admin, reader, owner], channelReaders: [creator, admin, reader].map(({ uid }) => ({ uid, generation: 1 })) };
const create = { action: 'create', title: 'Daily report', prompt: 'Summarize the channel', cron: '* * * * *', timeZone: 'America/New_York' };
let app, db, team, chat, command = 0;
before(() => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) return;
  assert.match(process.env.FIRESTORE_EMULATOR_HOST, /^(127\.0\.0\.1|localhost):\d+$/);
  app = initializeApp({ projectId: 'demo-lingxi-chat-schedules' }, 'chat-schedules'); db = getFirestore(app);
  team = db.doc('teams/team_schedule'); chat = team.collection('conversations').doc(conversationId);
});
after(async () => { await db?.terminate(); if (app) await deleteApp(app); });
beforeEach(async () => {
  if (!db) return;
  await db.recursiveDelete(team);
  const batch = db.batch();
  batch.set(team, { state: 'active' });
  for (const person of [creator, admin, reader, owner]) batch.set(team.collection('members').doc(person.uid), { generation: person.generation, role: 'member' });
  batch.set(team.collection('sharedBots').doc(sharedBotId), { grants: [], identity: { sharedBotId, teamId: team.id, schemaVersion: 1,
    maintainer: owner, revision: 1, state: 'published', usePolicy: { mode: 'all' }, activeDeploymentId: 'deployment_alpha' } });
  batch.set(chat, { kind: 'channel', memberUids: [creator.uid, admin.uid, reader.uid, owner.uid],
    participants: ['user:creator', 'user:mod', 'user:reader', 'shared_bot:' + sharedBotId],
    channelMemberGenerations: { 'user:creator': 1, 'user:mod': 1, 'user:reader': 1 },
    posting: { mode: 'posts', senders: 'all', replies: 'all', selected: [] },
    channelGrants: { 'user:mod': { generation: 3, duties: ['manageBots'] } } });
  batch.set(chat.collection('messages').doc(host.messageId), { author: { kind: 'user', uid: creator.uid }, changeId: 'change_01', postId: 'post_root' });
  batch.set(chat.collection('messages').doc('post_root'), { channelPost: true });
  await batch.commit();
});
const call = (input, options = {}) => db.runTransaction(tx => applyChatSchedule(tx, team,
  { input, identity: creator, channelGeneration: 1, conversationId, commandId: 'test_' + ++command, now: start, ...options }));
const createOne = (overrides = {}) => call({ ...create, ...overrides }, { host }).then(response => response.schedule);
const change = (s, action, fields = {}) => ({ action, expectedRevision: s.revision, scheduleId: s.id, ...fields });
const stored = id => chat.collection('chatSchedules').doc(id);
const list = identity => call({ action: 'list' }, { identity }).then(result => result.schedules);
const feedRef = id => team.collection('sharedBots').doc(sharedBotId).collection('chatScheduleFeed').doc(id);
const claim = async (schedule, store, now, scheduledFor) => {
  const feed = (await feedRef(schedule.id).get()).data();
  const slot = scheduledFor ?? dueChatScheduleSlot(feed, now, () => chatCron(feed.cron, feed.timeZone)) ?? null;
  return db.runTransaction(async tx => {
    const [root, bot, maintainer] = await tx.getAll(team, team.collection('sharedBots').doc(sharedBotId), team.collection('members').doc(owner.uid));
    return claimChatSchedule(tx, team, { root, bot: bot.data(), maintainer, store, now,
      payload: { conversationId: schedule.conversationId, scheduleId: schedule.id, expectedRevision: feed.revision,
        expectedClockVersion: feed.clockVersion, scheduledFor: slot } });
  });
};


test('create and management receipts are scoped, idempotent and recheck live authority', emulator, async () => {
  const original = await createOne();
  assert.deepEqual(await createOne(), original);
  const replay = await call({ ...create, title: 'Recovered wording', prompt: 'Another paraphrase',
    cron: '0 8 * * *', timeZone: 'Asia/Tokyo' }, { host: { ...host, intentId: 'repeated_tool_call' } });
  assert.deepEqual(replay.schedule, original);
  assert.equal((await chat.collection('chatSchedules').get()).size, 1);
  assert.deepEqual((await stored(original.id).get()).data().maintainer, owner);
  assert.equal((await stored(original.id).get()).get('postId'), 'post_root');
  await assert.rejects(call({ ...create, prompt: 'changed intent' }, { host }), { code: 'COMMAND_ID_CONFLICT' });
  assert.deepEqual((await list(reader)).map(s => [s.id, s.canManage, s.canDisable]), [[original.id, false, false]]);
  await assert.rejects(call(change(original, 'cancel'), { identity: reader }), { code: 'SCHEDULE_MANAGEMENT_DENIED' });
  await assert.rejects(call(change(original, 'update', { title: 'Rewrite' }), { identity: admin }), { code: 'SCHEDULE_MANAGEMENT_DENIED' });
  const pause = change(original, 'pause'), asMod = { identity: admin, commandId: 'mod_pause' };
  assert.equal((await call(pause, asMod)).schedule.status, 'paused');
  assert.equal((await call(pause, asMod)).schedule.revision, 2);
  await assert.rejects(call(change(original, 'update', { title: 'Late' })), { code: 'SCHEDULE_REVISION_CONFLICT' });
  await chat.update({ channelGrants: {} });
  await assert.rejects(call(pause, asMod), { code: 'SCHEDULE_MANAGEMENT_DENIED' });
  const [paused] = await list(creator);
  const { schedule: resumed } = await call(change(paused, 'resume'), { now: start + 10 * minute });
  assert.equal(resumed.nextRunAt, start + 11 * minute);
  const { schedule: updated } = await call(change(resumed, 'update', { title: 'New title', timeZone: 'Asia/Kathmandu' }));
  assert.equal(updated.timeZone, 'Asia/Kathmandu');
  assert.equal((await call(change(updated, 'cancel'))).schedule.canManage, false);
  assert.equal((await list(creator))[0].status, 'cancelled');
});

test('scope, source and generation checks gate list and create', emulator, async () => {
  await assert.rejects(call(create), { code: 'SCHEDULE_HUMAN_REQUEST_REQUIRED' });
  await assert.rejects(call({ ...create, timeZone: undefined }, { host }), { code: 'TIME_ZONE_REQUIRED' });
  await assert.rejects(call({ action: 'list' }, { channelGeneration: 2 }), { code: 'STALE_CHANNEL_MEMBERSHIP' });
  await assert.rejects(call({ action: 'list' }, { identity: { ...creator, generation: 2 } }), { code: 'STALE_MEMBERSHIP' });
  await assert.rejects(call({ action: 'list' }, { identity: owner }), { code: 'CONVERSATION_REQUIRED' });
  await chat.collection('messages').doc(host.messageId).update({ author: { kind: 'shared_bot', sharedBotId } });
  await assert.rejects(createOne(), { code: 'SCHEDULE_HUMAN_REQUEST_REQUIRED' });
  await chat.update({ kind: 'group' });
  await assert.rejects(list(creator), { code: 'SCHEDULE_CHAT_UNSUPPORTED' });
  await assert.rejects(db.runTransaction(tx => applyChatSchedule(tx, db.doc('services/service_alpha'),
    { identity: creator, input: { action: 'list' }, conversationId })), { code: 'SERVICE_SCOPE_UNSUPPORTED' });
});

test('saved schedule text needs original readership, matching inputs and live Bot grants', emulator, async () => {
  const botRef = team.collection('sharedBots').doc(sharedBotId);
  const grant = { resourceId: 'sensitive_file', kind: 'file', revision: 1, digest: 'a'.repeat(64), publisher: owner,
    usePolicy: { mode: 'all' }, sourceAudience: { mode: 'team' } };
  await botRef.update({ grants: [grant] });
  const { schedule } = await call(create, { host: { ...host, readers: [creator, owner, admin] } });
  const selected = { action: 'list', scheduleId: schedule.id };
  const [visible] = await list(admin);
  assert.equal(visible.prompt, create.prompt);
  for (const query of [selected, { action: 'list' }, { action: 'list', summary: true }]) {
    const { schedules: [hidden] } = await call(query, { identity: reader });
    assert.deepEqual([hidden.title, hidden.prompt], ['', '']);
  }
  await botRef.update({ grants: [{ ...grant, sourceAudience: { mode: 'listed', members: [creator, owner] } }] });
  const { schedules: [revoked] } = await call(selected, { identity: admin });
  assert.deepEqual([revoked.title, revoked.prompt, revoked.canDisable], ['', '', true]);
  assert.equal((await list(creator))[0].prompt, create.prompt);
  await botRef.update({ grants: [] });
  const [ended] = await list(creator);
  assert.deepEqual([ended.status, ended.prompt, ended.nextRunAt, ended.pauseReason], ['paused', '', undefined, 'SCHEDULE_INPUTS_CHANGED']);
  await assert.rejects(call(change(ended, 'update', { prompt: 'Rewrite' })), { code: 'SCHEDULE_INPUTS_CHANGED' });
});

test('a Bot handover invalidates existing clocks even after that maintainer takes it back', emulator, async () => {
  const schedule = await createOne();
  const botRef = team.collection('sharedBots').doc(sharedBotId);
  assert.equal((await feedRef(schedule.id).get()).get('ownerSince'), 0);
  await botRef.update({ 'identity.maintainer': admin, 'identity.revision': 2, lastHandoverRevision: 2 });
  for (const recipient of [admin, owner]) {
    await botRef.update({ 'identity.maintainer': recipient, 'identity.revision': 3, lastHandoverRevision: 3 });
    const [row] = await list(creator);
    assert.deepEqual([row.status, row.nextRunAt, row.pauseReason, row.canManage, row.canDisable],
      ['paused', undefined, 'SCHEDULE_MAINTAINER_CHANGED', false, true]);
    await assert.rejects(call(change(row, 'update', { title: 'Rewrite' })), { code: 'SCHEDULE_MAINTAINER_CHANGED' });
  }
  assert.equal((await call(change(schedule, 'cancel'))).schedule.status, 'cancelled');
});

test('leaving and rejoining the channel does not restore saved instructions', emulator, async () => {
  const schedule = await createOne();
  assert.equal((await list(reader))[0].prompt, create.prompt);
  await chat.update({ [`channelMemberGenerations.user:${reader.uid}`]: 2 });
  const { schedules: [row] } = await call({ action: 'list', scheduleId: schedule.id },
    { identity: reader, channelGeneration: 2 });
  assert.deepEqual([row.title, row.prompt], ['', '']);
});

test('pair Bot DM supports schedules for its human participant and top-level messages keep no post anchor', emulator, async () => {
  await team.update({ kind: 'pair' });
  await chat.set({ kind: 'bot_dm', sharedBotId, participants: ['user:creator', 'shared_bot:' + sharedBotId], memberUids: ['creator', 'publisher'] });
  await chat.collection('messages').doc(host.messageId).set({ author: { kind: 'user', uid: creator.uid }, changeId: 'change_01' });
  const { schedule } = await call(create, { host, channelGeneration: undefined });
  assert.equal((await stored(schedule.id).get()).get('postId'), undefined);
  await assert.rejects(call({ action: 'list' }, { identity: owner, channelGeneration: undefined }), { code: 'CONVERSATION_REQUIRED' });
});

test('offline and busy claims coalesce; duplicate host claims charge one task per slot', emulator, async () => {
  const schedule = await createOne(), ref = stored(schedule.id), charges = team.collection('fixture').doc('charges');
  let online = false;
  const engine = { async enqueueScheduledOccurrence(tx, team, _chat, schedule, scheduledFor, now) {
    if (!online) return { state: 'offline', reason: 'HOST_UNAVAILABLE' };
    const taskId = schedule.id + scheduledFor;
    const prior = (await tx.get(charges)).data()?.count ?? 0;
    tx.create(team.collection('tasks').doc(taskId), { state: 'running', deadline: now + day, conversationId, sharedBotId,
      scheduledOccurrence: { scheduleId: schedule.id } });
    tx.set(charges, { count: prior + 1 });
    return { state: 'queued', taskId };
  } };
  const tick = time => claim(schedule, engine, time);
  await tick(start + minute);
  assert.equal((await ref.get()).get('lastRun.state'), 'offline');
  await tick(start + 40 * minute);
  assert.equal((await ref.get()).get('pendingFor'), start + 40 * minute);
  assert.deepEqual((await list(creator))[0].lastMissed,
    { from: start + minute, through: start + 39 * minute, reason: 'SCHEDULE_COALESCED' });
  online = true;
  const admittedAt = (await ref.get()).get('dispatchAt');
  await Promise.all([tick(admittedAt), tick(admittedAt)]);
  assert.equal((await charges.get()).get('count'), 1);
  assert.equal((await list(creator))[0].lastRun.state, 'running');
  const firstId = (await ref.get()).get('activeTaskId'), busyAt = admittedAt + minute;
  await tick(busyAt);
  const [busy] = await list(creator);
  assert.deepEqual(busy.pendingRun, { scheduledFor: busyAt, state: 'busy', reason: 'SCHEDULE_ALREADY_RUNNING' });
  assert.equal(busy.lastRun.taskId, firstId);
  assert.deepEqual(busy.lastMissed, { from: start + minute, through: admittedAt - minute, reason: 'SCHEDULE_COALESCED' });
  const running = team.collection('tasks').doc(firstId);
  await running.update({ state: 'completed' });
  online = false;
  const offlineAt = (await ref.get()).get('dispatchAt');
  assert.ok(offlineAt > busyAt);
  await tick(offlineAt);
  const [offline] = await list(creator);
  assert.equal(offline.pendingRun.state, 'offline');
  assert.deepEqual(offline.lastRun, { scheduledFor: admittedAt, state: 'completed', taskId: firstId });
  online = true;
  const recoveredAt = Math.max(busyAt + 2 * minute, (await ref.get()).get('dispatchAt'));
  await tick(recoveredAt);
  assert.equal((await charges.get()).get('count'), 2);
  assert.equal((await ref.get()).get('lastRun.scheduledFor'), recoveredAt);
  const [after] = await list(creator);
  assert.equal(after.pendingRun, undefined);
  assert.deepEqual(after.lastMissed,
    { from: busyAt, through: recoveredAt - minute, reason: 'SCHEDULE_COALESCED' },
    'the admitted slot separates the two missed intervals');
});

test('a delayed weekly tick outside the catch-up window does not charge; revoked thread root pauses later runs', emulator, async () => {
  const schedule = await createOne({ cron: '1 12 * * FRI', timeZone: 'UTC' }), ref = stored(schedule.id);
  const engine = { enqueueScheduledOccurrence: () => assert.fail('unexpected admission') };
  await claim(schedule, engine, start + 2 * day);
  assert.equal((await ref.get()).get('lastRun.reason'), 'SCHEDULE_CATCHUP_EXPIRED');
  const expired = { from: start + minute, through: start + minute, reason: 'SCHEDULE_CATCHUP_EXPIRED' };
  assert.deepEqual((await list(creator))[0].lastMissed, expired);
  await chat.collection('messages').doc('post_root').update({ recalled: true });
  await claim(schedule, engine, start + 7 * day + minute);
  const value = (await ref.get()).data();
  assert.deepEqual([value.status, value.lastRun.reason, value.nextRunAt], ['paused', 'CHANNEL_POST_REQUIRED', undefined]);
  assert.deepEqual(value.lastMissed, expired);
});

test('creator leave/rejoin invalidates creation-era management and pauses queued recurrence', emulator, async () => {
  const schedule = await createOne();
  await chat.update({ channelMemberGenerations: { 'user:creator': 2 } });
  await claim(schedule, {}, start + minute);
  const { schedules } = await call({ action: 'list' }, { channelGeneration: 2 });
  assert.equal(schedules[0].status, 'paused');
  assert.equal(schedules[0].lastRun.reason, 'STALE_CHANNEL_MEMBERSHIP');
  await assert.rejects(call(change({ ...schedule, revision: 2 }, 'resume'), { channelGeneration: 2 }), { code: 'SCHEDULE_MANAGEMENT_DENIED' });
});

test('pause retires the queued first start in the same transaction; a granted continuation survives cancel', emulator, async () => {
  const schedule = await createOne(), ref = stored(schedule.id), task = team.collection('tasks').doc('scheduled_task');
  await ref.update({ activeTaskId: task.id, lastRun: { taskId: task.id, state: 'queued', scheduledFor: start + minute } });
  await task.set({ state: 'queued', epoch: 0, scheduledOccurrence: { scheduleId: schedule.id } });
  const { schedule: paused } = await call(change(schedule, 'pause'));
  assert.equal((await task.get()).get('state'), 'cancelled');
  assert.equal(paused.lastRun.state, 'cancelled');
  const { schedule: active } = await call(change(paused, 'resume'));
  await task.set({ state: 'queued', epoch: 2, scheduledOccurrence: { scheduleId: schedule.id } });
  await ref.update({ activeTaskId: task.id });
  await call(change(active, 'cancel'));
  assert.equal((await task.get()).get('state'), 'queued');
});

test('identical human message ids in different chats produce distinct schedule and occurrence identities', emulator, async () => {
  const other = team.collection('conversations').doc('channel_beta');
  await other.set((await chat.get()).data());
  for (const id of [host.messageId, 'post_root']) await other.collection('messages').doc(id).set((await chat.collection('messages').doc(id).get()).data());
  const a = await createOne();
  const { schedule: b } = await call(create, { conversationId: other.id, host });
  assert.notEqual(a.id, b.id);
});

test('automatic pause for a revoked source also retires an unstarted prior occurrence', emulator, async () => {
  const schedule = await createOne(), ref = stored(schedule.id), task = team.collection('tasks').doc('queued_task');
  await task.set({ state: 'queued', epoch: 0, scheduledOccurrence: { scheduleId: schedule.id } });
  await ref.update({ activeTaskId: task.id });
  await chat.collection('messages').doc(host.messageId).update({ recalled: true });
  await claim(schedule, {}, start + minute);
  const paused = (await ref.get()).data();
  assert.deepEqual([paused.status, paused.activeTaskId, paused.lastRun.reason], ['paused', undefined, 'SCHEDULE_SOURCE_CHANGED']);
  assert.equal((await task.get()).get('state'), 'cancelled');
});

test('automatic pause keeps an expired unstarted prior occurrence expired', emulator, async () => {
  const schedule = await createOne(), ref = stored(schedule.id), task = team.collection('tasks').doc('expired_task');
  await task.set({ state: 'queued', epoch: 0, deadline: start, scheduledOccurrence: { scheduleId: schedule.id, scheduledFor: start - minute } });
  await ref.update({ activeTaskId: task.id });
  await chat.collection('messages').doc(host.messageId).update({ recalled: true });
  await claim(schedule, {}, start + minute);
  assert.equal((await ref.get()).get('status'), 'paused');
  assert.equal((await task.get()).get('state'), 'expired');
});

test('latest result previews the current published reply in this chat, honoring edits, recalls, and task ownership', emulator, async () => {
  const schedule = await createOne();
  const task = team.collection('tasks').doc('scheduled_run'), reply = chat.collection('messages').doc('actual_reply');
  await stored(schedule.id).update({ lastRun: { taskId: task.id, state: 'queued', scheduledFor: start } });
  await task.set({ state: 'completed', conversationId, sharedBotId, visibility: 'asked', replyId: reply.id,
    scheduledOccurrence: { scheduleId: schedule.id } });
  await reply.set({ text: '😀'.repeat(241) + 'done', taskId: task.id, author: { kind: 'shared_bot', sharedBotId } });
  const preview = async () => (await list(reader))[0].lastRun.resultText;
  assert.equal(await preview(), '😀'.repeat(240));
  await reply.update({ text: '  revised\nreport  ' });
  assert.equal(await preview(), 'revised report');
  const pause = change(schedule, 'pause'), operation = { commandId: 'pause_preview' };
  assert.equal((await call(pause, operation)).schedule.lastRun.resultText, 'revised report');
  await reply.update({ text: 'latest report' });
  assert.equal((await call(pause, operation)).schedule.lastRun.resultText, 'latest report');
  assert.equal((await stored(schedule.id).get()).get('lastRun.resultText'), undefined);
  await task.update({ state: 'awaiting_approval' });
  assert.equal(await preview(), undefined);
  await task.update({ state: 'completed', conversationId: 'another_chat' });
  assert.equal(await preview(), undefined);
  await task.update({ conversationId });
  await reply.update({ 'author.sharedBotId': 'another_bot' });
  assert.equal(await preview(), undefined);
  await reply.update({ 'author.sharedBotId': sharedBotId, taskId: 'another_run' });
  assert.equal(await preview(), undefined);
  await reply.update({ taskId: task.id, recalled: true });
  assert.equal(await preview(), undefined);
});

test('list pages sharing a creation timestamp have stable order and full prompt is available by id', emulator, async () => {
  const schedule = await createOne(), value = (await stored(schedule.id).get()).data();
  const pageIds = Array.from({ length: 101 }, (_, i) => 'page_schedule_' + String(i).padStart(3, '0'));
  const expectedIds = ['page_schedule_newest', ...pageIds, 'page_schedule_oldest'];
  const batch = db.batch();
  batch.delete(stored(schedule.id));
  for (const id of pageIds.toReversed()) batch.set(stored(id), { ...value, id, status: 'cancelled' });
  batch.set(stored(expectedIds[0]), { ...value, id: expectedIds[0], createdAt: start + 1 });
  batch.set(stored(expectedIds.at(-1)), { ...value, id: expectedIds.at(-1), createdAt: start - 1 });
  await batch.commit();

  const received = [], asReader = { identity: reader };
  let after, firstCursor;
  do {
    const page = await call({ action: 'list', summary: true, ...(after ? { after } : {}) }, asReader);
    assert.ok(page.schedules.length > 0);
    assert.ok(page.schedules.every(row => row.prompt === '' && !row.canManage));
    received.push(...page.schedules.map(row => row.id));
    assert.ok(received.length <= expectedIds.length);
    after = page.nextCursor;
    if (after) {
      const last = page.schedules.at(-1).id;
      assert.equal(after, `${last === expectedIds[0] ? start + 1 : start}:${last}`);
      firstCursor ??= after;
    }
  } while (after);
  assert.ok(firstCursor, 'the histories require multiple pages');
  assert.deepEqual(received, expectedIds);

  const scheduleId = pageIds.at(-1);
  const taskId = 'page_result_task', replyId = 'page_result_msg';
  await stored(scheduleId).update({ lastRun: { taskId, state: 'queued', scheduledFor: start } });
  await team.collection('tasks').doc(taskId).set({ state: 'completed', conversationId, sharedBotId, replyId,
    visibility: 'asked', scheduledOccurrence: { scheduleId } });
  const reply = chat.collection('messages').doc(replyId);
  await reply.set({ taskId, text: 'Current report', author: { kind: 'shared_bot', sharedBotId } });
  const detail = () => call({ action: 'list', scheduleId }, asReader);
  const { schedules } = await detail();
  assert.deepEqual(schedules.map(row => [row.id, row.status, row.revision, row.prompt, row.lastRun.resultText]),
    [[scheduleId, 'cancelled', schedule.revision, value.prompt, 'Current report']]);
  await reply.update({ text: '  Edited   report  ' });
  assert.equal((await detail()).schedules[0].lastRun.resultText, 'Edited report');
  await reply.update({ recalled: true });
  assert.equal((await detail()).schedules[0].lastRun.resultText, undefined);

  await chat.update({ participants: ['user:creator', 'user:mod', 'shared_bot:' + sharedBotId] });
  await assert.rejects(detail(), { code: 'CONVERSATION_REQUIRED' });
  await assert.rejects(call({ action: 'list', summary: true, after: firstCursor }, asReader), { code: 'CONVERSATION_REQUIRED' });
});

test('only the requested plan clock advances and the active feed contains no prompt', emulator, async () => {
  const a = await createOne();
  await chat.collection('messages').doc('other_source').set({ author: { kind: 'user', uid: creator.uid }, changeId: 'other_change' });
  const { schedule: b } = await call(create, { host: { ...host, messageId: 'other_source', intentId: 'other_intent' } });
  const rule = (await feedRef(a.id).get()).data();
  assert.deepEqual(rule, { id: a.id, conversationId, revision: 1, clockVersion: 1, cron: create.cron, timeZone: create.timeZone,
    nextRunAt: a.nextRunAt, dispatchAt: a.nextRunAt, ownerUid: owner.uid, ownerGeneration: owner.generation, ownerSince: 0 });
  const unrelated = await stored(b.id).get();
  const store = { async enqueueScheduledOccurrence(tx, root, _chat, plan, scheduledFor) {
    const taskId = plan.id + scheduledFor;
    tx.create(root.collection('tasks').doc(taskId), { state: 'queued', epoch: 0, deadline: scheduledFor + day,
      scheduledOccurrence: { scheduleId: plan.id, scheduledFor } });
    return { state: 'queued', taskId };
  } };
  await claim(a, store, start + minute, start + 2 * minute); // A caller cannot pre-claim a future slot.
  assert.equal((await team.collection('tasks').get()).size, 0);
  await claim(a, store, start + minute);
  assert.equal((await team.collection('tasks').get()).size, 1);
  assert.ok((await stored(b.id).get()).updateTime.isEqual(unrelated.updateTime));
  assert.equal((await feedRef(a.id).get()).get('nextRunAt'), start + 2 * minute);
  assert.equal((await feedRef(a.id).get()).get('clockVersion'), 2);
  await call(change(a, 'pause'));
  assert.equal((await feedRef(a.id).get()).exists, false);
  assert.equal((await feedRef(b.id).get()).exists, true);
});

test('a run the service ends makes the plans of its Chat that waited for it due at once, through the feed', emulator, async () => {
  const schedule = await createOne(), ref = stored(schedule.id);
  // Every admitted occurrence is held for approval, which only the service ends.
  const engine = { async enqueueScheduledOccurrence(tx, team, _chat, schedule, scheduledFor, now) {
    const taskId = schedule.id + scheduledFor;
    tx.create(team.collection('tasks').doc(taskId), { state: 'awaiting_approval', deadline: now + day, conversationId, sharedBotId,
      scheduledOccurrence: { scheduleId: schedule.id, scheduledFor } });
    return { state: 'queued', taskId };
  } };
  await claim(schedule, engine, start + minute);
  const heldId = (await ref.get()).get('activeTaskId'), busyAt = start + 2 * minute;
  await claim(schedule, engine, busyAt);
  const waiting = (await ref.get()).data();
  assert.deepEqual([waiting.waitTaskId, waiting.pendingFor], [heldId, busyAt]);
  assert.ok(waiting.dispatchAt > busyAt);
  const held = team.collection('tasks').doc(heldId), before = (await held.get()).data(), wakeAt = busyAt + 1000;
  await wakeChatSchedulesOnTaskChange(db, team.id, heldId, { ...before, state: 'running' }, before, wakeAt);
  assert.equal((await ref.get()).get('dispatchAt'), waiting.dispatchAt, 'a run still active wakes nothing');
  await held.update({ state: 'completed' });
  await wakeChatSchedulesOnTaskChange(db, team.id, heldId, before, (await held.get()).data(), wakeAt);
  const [woken, feed] = [(await ref.get()).data(), (await feedRef(schedule.id).get()).data()];
  assert.deepEqual([woken.dispatchAt, feed.dispatchAt, feed.clockVersion], [wakeAt, wakeAt, waiting.clockVersion + 1]);
  await claim(schedule, engine, wakeAt);
  const admitted = (await ref.get()).data();
  assert.equal(admitted.activeTaskId, schedule.id + busyAt, 'the slot that waited runs as soon as its Chat is free');
  assert.equal(admitted.waitTaskId, undefined);
});

test('a minute cron skips the pause, runs once after resume and ignores a delayed host claim after cancellation', emulator, async () => {
  const schedule = await createOne({ timeZone: 'UTC' });
  const paused = (await call(change(schedule, 'pause'))).schedule;
  await assert.rejects(call(change(schedule, 'resume')), { code: 'SCHEDULE_REVISION_CONFLICT' });
  const at = start + 3 * minute;
  const resumed = (await call(change(paused, 'resume'), { now: at })).schedule;
  const due = at + minute;
  assert.equal(resumed.nextRunAt, due);
  const tasks = team.collection('tasks');
  const engine = { async enqueueScheduledOccurrence(tx, root, _chat, row, scheduledFor, now) {
    const taskId = row.id + scheduledFor;
    tx.create(root.collection('tasks').doc(taskId), { state: 'running', deadline: now + day, conversationId, sharedBotId,
      scheduledOccurrence: { scheduleId: row.id, scheduledFor } });
    return { state: 'queued', taskId };
  } };
  await claim(resumed, engine, due - 1);
  assert.equal((await tasks.get()).size, 0);
  await claim(resumed, engine, due);
  await claim(resumed, engine, due);
  const [task] = (await tasks.get()).docs;
  assert.equal(task.get('scheduledOccurrence.scheduledFor'), due);
  await task.ref.update({ state: 'completed' });
  const [ran] = await list(creator);
  assert.deepEqual(ran.lastRun, { state: 'completed', taskId: task.id, scheduledFor: due });
  const feed = (await feedRef(ran.id).get()).data();
  const { schedule: cancelled } = await call(change(ran, 'cancel'), { now: due + 1 });
  assert.equal(cancelled.status, 'cancelled');
  await db.runTransaction(async tx => {
    const [root, bot, maintainer] = await tx.getAll(team, team.collection('sharedBots').doc(sharedBotId), team.collection('members').doc(owner.uid));
    return claimChatSchedule(tx, team, { root, bot: bot.data(), maintainer, store: engine, now: due + minute,
      payload: { conversationId, scheduleId: ran.id, expectedRevision: feed.revision,
        expectedClockVersion: feed.clockVersion, scheduledFor: due + minute } });
  });
  assert.deepEqual((await tasks.get()).docs.map(doc => doc.id), [task.id]);
  assert.equal((await list(creator))[0].status, 'cancelled');
});

test('handover never masks a removed or replaced input in schedule summaries or details', emulator, async () => {
  const bot = team.collection('sharedBots').doc(sharedBotId);
  const grant = { resourceId: 'report_file', revision: 1, kind: 'file', digest: 'a'.repeat(64), publisher: owner,
    sourceAudience: { mode: 'team' }, usePolicy: { mode: 'all' } };
  await bot.update({ grants: [grant] });
  const schedule = await createOne();
  const check = async visible => {
    for (const query of [{}, { summary: true }, { scheduleId: schedule.id }]) {
      const { schedules: [row] } = await call({ action: 'list', ...query }, { identity: reader });
      assert.deepEqual([row.title, row.prompt], [visible ? create.title : '', visible && !query.summary ? create.prompt : '']);
    }
  };
  await check(true);
  await bot.update({ 'identity.maintainer': admin, 'identity.revision': 2, lastHandoverRevision: 2 });
  await check(true);
  await bot.update({ grants: [] });
  await check(false);
  await bot.update({ 'identity.maintainer': owner, lastHandoverRevision: 0, grants: [{ ...grant, revision: 2 }] });
  await check(false);
  await bot.update({ 'identity.maintainer': admin, lastHandoverRevision: 3 });
  await check(false);
});
