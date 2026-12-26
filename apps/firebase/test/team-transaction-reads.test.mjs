import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { hash, SharedBotsStore } from '../src/shared-bots.mjs';
import { readAttachmentParts } from '../src/team-attachments.mjs';
import { validateVoiceRead } from '../src/bot-voice-replies.mjs';
import { deliverDatasetTaskOutput } from '../src/dataset-task-delivery.mjs';
import { wakeChatSchedulesOnTaskChange } from '../src/chat-schedules.mjs';
import { confirmVisualizationBindings, confirmVisualizationDelivery } from '../src/team-visualization-contract.mjs';
import { sweepVisualizations } from '../src/team-visualization-storage.mjs';
import { createTeamVisualizations } from '../src/team-visualizations.mjs';
import { createTeamsHandler, teamsHttpRequest } from '../src/teams.mjs';
import { markupPackage } from './visualization-fixture.mjs';

const teamPath = 'teams/team_demo', chatPath = teamPath + '/conversations/channel_demo';
const owner = { uid: 'owner', generation: 1 }, alice = { uid: 'alice', generation: 1 };
const bot = { grants: [], identity: { sharedBotId: 'bot_demo', teamId: 'team_demo', schemaVersion: 1, maintainer: owner,
  revision: 1, state: 'published', usePolicy: { mode: 'all' }, activeDeploymentId: 'deploy_demo' } };
const task = { sharedBotId: 'bot_demo', deploymentId: 'deploy_demo', requester: alice, conversationId: 'channel_demo',
  channelGeneration: 1, messageId: 'request_1', messageSeq: 1, changeId: 'change_1', inputLastChangeSeq: 1, botRevision: 1, inputGrantIds: [] };

// The query hook supplies each test's pages. Keep complete document reads and field masks observable.
function fixture() {
  const rows = new Map(), batches = [], writes = [];
  const db = { doc, collection, runTransaction: fn => fn(tx) };
  function doc(path) {
    const id = path.split('/').at(-1);
    return { path, id, firestore: db, get parent() { return collection(path.slice(0, -id.length - 1)); },
      collection: name => collection(path + '/' + name) };
  }
  function collection(path, options = {}) {
    return { path, id: path.split('/').at(-1), ...options,
      get parent() { return doc(path.slice(0, path.lastIndexOf('/'))); },
      doc: id => doc(path + '/' + id),
      where() { return this; }, orderBy() { return this; },
      select(...fields) { return collection(path, { ...options, fields }); },
      limit(size) { return collection(path, { ...options, size }); },
      startAfter(after) { return collection(path, { ...options, after }); },
      get() { return db.query(this); },
    };
  }
  function snapshot(ref) {
    const original = rows.get(ref.path), value = structuredClone(original);
    const updateTime = { original, isEqual: other => other.original === original };
    return { ref, id: ref.id, exists: value !== undefined, updateTime, data: () => value, get: key => value?.[key] };
  }
  const set = (ref, value) => { rows.set(ref.path, value); writes.push(ref.path); };
  const tx = {
    async get(ref) {
      if (ref.where) return ref.get();
      batches.push([ref.path]);
      return snapshot(ref);
    },
    async getAll(...refs) {
      if (refs.at(-1)?.fieldMask) db.mask = refs.pop().fieldMask;
      batches.push(refs.map(ref => ref.path));
      return refs.map(snapshot);
    },
    set, create: set, update: (ref, value) => set(ref, { ...rows.get(ref.path), ...value }),
    delete: ref => rows.delete(ref.path),
  };
  const chat = { kind: 'channel', channelMemberGenerations: { 'user:alice': 1, 'user:owner': 1 }, memberUids: ['alice', 'owner'], participants: ['user:alice', 'user:owner', 'shared_bot:bot_demo'], lastChangeSeq: 1 };
  rows.set(teamPath, { state: 'active' });
  rows.set(chatPath, chat);
  rows.set(chatPath + '/messages/request_1', { seq: 1, changeId: 'change_1', author: { kind: 'user', uid: 'alice' } });
  rows.set(teamPath + '/sharedBots/bot_demo', bot);
  for (const person of [owner, alice]) rows.set(teamPath + '/members/' + person.uid, { generation: person.generation });
  return { db, rows, chat, snapshot, team: doc(teamPath), tx, batches, writes, store: new SharedBotsStore(db) };
}

test('queue shares the conversation and members across 100 tasks, with fresh per-task checks on retry', async () => {
  const { store, team, rows, tx, db, batches, snapshot, chat } = fixture();
  chat.autoReply = { targets: [task.sharedBotId] };
  const refs = Array.from({ length: 100 }, (_, i) => {
    const ref = team.collection('tasks').doc('queued_' + i);
    rows.set(ref.path, { ...task, messageId: 'source_' + i, messageSeq: i, optional: true, epoch: 0 });
    rows.set(chatPath + '/messages/source_' + i, { seq: i, changeId: task.changeId });
    return ref;
  });
  db.query = () => ({ docs: refs.map(snapshot), size: refs.length });
  const check = () => store.earlierQueued(tx, team, { ...task, messageSeq: 101 }, bot, 5, true);
  const before = await check();
  assert.deepEqual([before.superseded.length, before.retired.length, before.blocked], [100, 0, false]);
  assert.equal(batches.length, 1);
  assert.equal(batches[0].length, 102);
  assert.equal(new Set(batches[0]).size, 102);
  rows.get(refs[3].path).requester = owner;
  rows.get(teamPath + '/members/owner').generation++;
  rows.get(chatPath + '/messages/source_6').recalled = true;
  rows.get(refs[11].path).optional = false;
  const after = await check();
  assert.deepEqual(after.retired.map(item => item.ref.id), ['queued_3', 'queued_6']);
  assert.equal(after.superseded.length, 97);
  assert.equal(after.blocked, true);
  assert.equal(batches[1].length, 103);
});

test('channel audiences retain only current team and channel admissions with participant access', async () => {
  const { store, tx, team, chat, rows } = fixture();
  const people = Array.from({ length: 190 }, (_, i) => ({ uid: 'member_' + i, generation: 1 }));
  for (const person of people) {
    rows.set(teamPath + '/members/' + person.uid, { generation: 1 });
    chat.memberUids.push(person.uid);
    chat.participants.push('user:' + person.uid);
    chat.channelMemberGenerations['user:' + person.uid] = person.generation;
  }
  const audience = { readers: [alice, ...people], channelReaders: [alice, ...people] };
  const gate = () => store.outputGate(tx, team, { ...task, channelInputAudience: audience }, bot,
    { inputGrantIds: [], outputAudience: { mode: 'published_inputs' } });
  assert.deepEqual((await gate()).readers, audience.readers);
  rows.get(teamPath + '/members/member_0').generation++;
  chat.channelMemberGenerations['user:member_1'] = 2;
  chat.participants = chat.participants.filter(id => id !== 'user:member_2');
  rows.delete(teamPath + '/members/member_3');
  const filtered = await gate();
  assert.deepEqual(filtered.readers, [alice, ...people.slice(4)]);
  assert.equal(filtered.allowed, true);
  audience.channelReaders.shift();
  assert.equal((await gate()).allowed, false);
  audience.readers.push({ uid: 'owner', generation: 1, extra: true });
  await assert.rejects(gate(), { code: 'TASK_REVOKED' });
});

test('reply, voice and scheduled gates read each source and member once per attempt and recheck on retry', async () => {
  const { store, tx, team, rows, batches, chat, db } = fixture();
  const source = chatPath + '/messages/' + task.messageId;
  const requester = teamPath + '/members/' + task.requester.uid;
  const payload = { inputGrantIds: [], outputAudience: { mode: 'published_inputs' } };
  function assertOnce() {
    const paths = batches.splice(0).flat();
    for (const path of [chatPath, source, requester, teamPath + '/members/owner']) {
      assert.equal(paths.filter(value => value === path).length, 1, path);
    }
  }
  const completed = { ...task, taskId: 'running', state: 'completed', replyId: 'reply', maintainer: owner };
  rows.set(teamPath + '/tasks/running', completed);
  const message = { taskId: 'running', author: { kind: 'shared_bot', sharedBotId: task.sharedBotId }, changeId: 'reply_change', text: 'ok' };
  const upload = { conversationId: task.conversationId, messageId: completed.replyId, botVoice: {
    taskId: completed.taskId, changeId: message.changeId, textDigest: createHash('sha256').update(message.text).digest('hex'),
  } };
  assert.equal((await store.outputGate(tx, team, task, bot, payload)).allowed, true);
  assertOnce();
  await validateVoiceRead(store, tx, team, upload, message);
  assertOnce();
  const file = { attachmentId: 'voice_sample', byteLength: 20, sha256: 'sample' };
  rows.set(chatPath + '/messages/reply', { ...message, attachments: [file] });
  rows.set(teamPath + '/uploads/' + file.attachmentId, { ...file, ...upload, state: 'attached' });
  const read = () => readAttachmentParts(store, { tx, team, identity: alice,
    command: { payload: { attachmentId: file.attachmentId, metadataOnly: true } } });
  assert.equal((await read()).attachmentId, file.attachmentId);
  assertOnce();
  rows.get(chatPath + '/messages/reply').recalled = true;
  await assert.rejects(read(), { code: 'ATTACHMENT_REVOKED' });
  batches.length = 0;
  rows.set(chatPath + '/chatSchedules/plan', { creator: alice, maintainer: owner, sharedBotId: task.sharedBotId,
    sourceMessageId: task.messageId, sourceChangeId: task.changeId });
  const scheduled = { ...completed, epoch: 1, scheduledOccurrence: { scheduleId: 'plan' } };
  assert.equal((await store.outputGate(tx, team, scheduled, bot, payload)).allowed, true);
  assertOnce();
  chat.lastChangeSeq++;
  db.query = () => ({ empty: false });
  assert.equal((await store.outputGate(tx, team, task, bot, payload)).sourceCurrent, false);
  assertOnce();
  rows.get(source).recalled = true;
  await assert.rejects(validateVoiceRead(store, tx, team, upload, message), { code: 'TASK_REVOKED' });
  rows.get(source).recalled = false;
  rows.get(requester).generation++;
  await assert.rejects(store.outputGate(tx, team, scheduled, bot, payload), { code: 'TASK_REVOKED' });
});

test('dataset deliveries reuse same-team reads, verify a different owner separately and keep retry and revocation semantics', async () => {
  for (const mode of ['same', 'other', 'personal', 'demoted', 'stale', 'pair', 'cross-demoted']) {
    const { db, rows, batches, chat } = fixture();
    chat.kind = 'group';
    chat.lastSeq = 1;
    const cross = mode === 'other' || mode === 'cross-demoted';
    const ownerPath = cross ? 'teams/origin' : teamPath;
    const id = 'delivery', deliveryPath = 'datasetV2Deliveries/' + id, dataset = 'report';
    const record = { dataset, state: 'pending', messageId: 'resource', issuer: owner.uid,
      reference: { kind: 'dataset', dataset }, destination: { team: 'team_demo', conversation: 'channel_demo' },
      task: { permit: 'permit', taskKey: 'task', task: 'daily', logicalRun: 'run' }, text: 'Report', planDigest: 'plan' };
    rows.set(deliveryPath, record);
    rows.set('datasetV2/report', { deleted: false, owner: mode === 'personal' ? { kind: 'user', id: owner.uid }
      : { kind: 'team', id: cross ? 'origin' : 'team_demo' } });
    rows.set('datasetV2/report/grants/' + id, { ...record, message: record.messageId, audience: { alice: 1, owner: 1 },
      textDigest: createHash('sha256').update(record.text).digest('base64url') });
    rows.set('datasetV2Permits/permit', { revoked: false, uid: owner.uid, dataset, digest: 'plan', plan: { expires: 1000 } });
    rows.set('datasetV2Tasks/task', { deleted: false, permit: 'permit' });
    rows.set(ownerPath, { state: 'active', kind: mode === 'pair' ? 'pair' : 'team' });
    rows.set(ownerPath + '/members/owner', { generation: mode === 'stale' ? 2 : 1, role: mode.endsWith('demoted') ? 'member' : 'owner' });
    const run = () => deliverDatasetTaskOutput(db, id, () => 500);
    const delivered = ['same', 'other', 'personal'].includes(mode);
    const expected = delivered ? 'delivered' : 'approvalChanged';
    assert.equal(await run(), expected, mode);
    const paths = batches.splice(0).flat();
    assert.equal(new Set(paths).size, paths.length, mode);
    assert.equal(paths.includes('teams/origin/members/owner'), cross);
    assert.equal(rows.has(chatPath + '/messages/resource'), delivered);
    assert.equal(await run(), expected);
    assert.deepEqual(batches, [[deliveryPath]]);
  }
});

test('history projects only metadata, keeps newest first and still checks access', async () => {
  const { store, db, tx, team, rows } = fixture();
  const root = teamPath + '/artifacts/report';
  rows.set(root, { readers: [alice], conversationId: task.conversationId, sharedBotId: task.sharedBotId, botRevision: 1, revision: 2 });
  db.query = query => {
    assert.equal(query.path, root + '/revisions');
    assert.deepEqual(query.fields, ['revision', 'parentRevision', 'digest', 'document.title', 'author', 'createdAt', 'sourceTaskId']);
    return { docs: [1, 2].map(revision => ({ data: () => ({ revision, document: { title: 'Title ' + revision } }) })) };
  };
  const list = () => store.artifactRevisions({ tx, team, identity: alice, command: { payload: { artifactId: 'report' } } });
  const result = await list();
  assert.deepEqual(result.revisions.map(row => row.title), ['Title 2', 'Title 1']);
  assert.ok(!db.mask.includes('document') && db.mask.includes('revokedAt'));
  rows.get(root).revokedAt = 1;
  await assert.rejects(list(), { code: 'ARTIFACT_READ_REQUIRED' });
});

test('host scheduling reuses source and post reads across authorization, output and schedule creation', async () => {
  for (const posts of [false, true]) {
    const { store, db, tx, team, chat, rows, snapshot, batches } = fixture();
    const source = rows.get(chatPath + '/messages/request_1');
    if (posts) {
      chat.posting = { mode: 'posts', senders: 'all', replies: 'all' };
      source.postId = 'post_root';
      rows.set(chatPath + '/messages/post_root', { channelPost: true });
    }
    store.checkHost = async () => ({ bot, deployment: { chatSchedules: true } });
    rows.set(teamPath + '/tasks/active', { ...task, state: 'running', permitDigest: hash('example'), deadline: 900, scheduleManagement: {} });
    const create = () => store.hostChatSchedule({ tx, team, identity: owner, now: 10,
      verified: { member: snapshot(db.doc(teamPath + '/members/owner')), root: snapshot(team) },
      command: { payload: { action: 'create', taskId: 'active', permitId: 'example', deploymentId: 'deploy_demo', logicalStepId: 'step1',
        title: 'Report', prompt: 'Summarize', cron: '* * * * *', timeZone: 'UTC' } } });
    assert.equal((await create()).schedule.status, 'active');
    const paths = batches.flat();
    assert.equal(new Set(paths).size, paths.length);
    assert.ok(paths.includes(chatPath + '/messages/request_1'));
    assert.ok(!paths.includes(teamPath + '/members/owner'));
    if (posts) {
      rows.get(chatPath + '/messages/post_root').recalled = true;
      await assert.rejects(create(), { code: 'TASK_REVOKED' });
    }
    source.recalled = true;
    await assert.rejects(create(), { code: 'TASK_REVOKED' });
  }
});

test('schedule wake pages by ID, limits concurrent transactions and rechecks changed rows before writing', async () => {
  const { db, tx, rows, writes } = fixture();
  const ids = Array.from({ length: 120 }, (_, i) => String(i).padStart(3, '0'));
  const path = id => chatPath + '/chatSchedules/' + id;
  for (const id of ids) rows.set(path(id), { id, status: 'active', sharedBotId: 'bot_demo', maintainer: owner,
    clockVersion: 3, dispatchAt: 500, waitTaskId: 'previous' });
  const pages = [];
  db.query = query => {
    assert.deepEqual(query.fields, []);
    const page = ids.filter(id => !query.after || id > query.after).slice(0, query.size);
    pages.push(page.length);
    if (pages.length === 2) {
      rows.get(path(page[0])).status = 'cancelled';
      rows.get(path(page[1])).waitTaskId = 'different';
      rows.get(path(page[2])).dispatchAt = 50;
    }
    return { docs: page.map(id => ({ id, ref: db.doc(path(id)) })) };
  };
  let active = 0, peak = 0;
  db.runTransaction = async fn => {
    peak = Math.max(peak, ++active);
    await setImmediate();
    try { return await fn(tx); } finally { active--; }
  };
  const wake = () => wakeChatSchedulesOnTaskChange(db, 'team_demo', 'previous',
    { conversationId: task.conversationId, state: 'waiting' }, { state: 'completed' }, 100);
  await wake();
  assert.equal(pages.reduce((a, b) => a + b, 0), 120);
  assert.ok(Math.max(...pages) <= 20);
  assert.ok(peak > 1 && peak <= 8);
  assert.equal(writes.length, 117 * 2);
  assert.equal(rows.get(path('119')).clockVersion, 4);
  assert.equal(rows.get(path('119')).dispatchAt, 100);
  await wake();
  assert.equal(writes.length, 117 * 2);
});

test('direct cards use one fresh audience, including the Bot maintainer only where intended', async () => {
  for (const byBot of [false, true]) {
    const { team, tx, rows, batches } = fixture();
    const reference = { kind: 'pageVersion', page: 'viz_demo', version: 'a'.repeat(64) };
    const input = { teamId: team.id, conversationId: task.conversationId, generation: 1, messageId: reference.page };
    const thread = { kind: byBot ? 'bot_dm' : 'dm', memberUids: ['owner', 'alice'],
      participants: ['user:alice', byBot ? 'shared_bot:bot_demo' : 'user:owner'] };
    const uid = byBot ? 'owner' : 'alice';
    const spec = { reference, title: 'Card', bindings: [] };
    const row = { uid, title: spec.title, status: 'pending', message: reference.page, version: reference.version,
      destination: { team: team.id, conversation: task.conversationId }, bindings: [], expiresAt: 10, bytes: 1,
      audience: { alice: 1, owner: 1 }, directRequester: alice, package: { parts: ['a'] }, uploaded: [0],
      ...(byBot ? { taskId: 'task' } : {}) };
    rows.set('teamVisualizations/' + reference.page + '/versions/' + reference.version, row);
    const deliver = () => confirmVisualizationDelivery(tx, team, thread, input, uid, spec, 1,
      byBot ? { taskId: 'task', requester: alice } : undefined);
    assert.equal(typeof (await deliver()), 'function');
    assert.deepEqual(batches[1], [teamPath + '/members/owner', teamPath + '/members/alice']);
    assert.equal(batches.length, 2);
    const member = rows.get(teamPath + '/members/alice');
    member.generation++;
    await assert.rejects(deliver(), { code: 'DATA_SHARE_CHANGED' });
    member.generation--;
    thread.participants = ['user:owner'];
    await assert.rejects(deliver(), { code: 'DATA_SHARE_CHANGED' });
  }
});

test('independent visualization bindings share parent documents and recheck every chain next transaction', async () => {
  const { tx, db, rows, batches } = fixture();
  const dataset = 'datasetV2/report', reference = { kind: 'dataset', dataset: 'report' };
  const destination = { team: 'team_demo', conversation: 'channel_demo' };
  const audience = { alice: 1, owner: 1 };
  rows.set(dataset, { owner: { kind: 'user', id: 'owner' }, deleted: false });
  const items = ['left', 'right'].map(alias => ({ alias, reference, grant: alias, mode: 'live' }));
  for (const id of ['left', 'right', 'parent', 'other']) {
    const leaf = id === 'left' || id === 'right', issuer = leaf ? 'alice' : 'owner';
    rows.set(dataset + '/grants/' + id, { issuer, reference, destination, audience, status: 'active', message: id,
      mode: 'live', ...(leaf ? { parent: 'parent' } : { reshare: true }) });
    rows.set(chatPath + '/messages/' + id, { author: { kind: 'user', uid: issuer }, resourceGrant: id, resourceRef: reference });
  }
  const verify = () => confirmVisualizationBindings(tx, db.doc(chatPath), audience, 'alice', 'viz_demo', 'a'.repeat(64), 'Card', items);
  await verify();
  assert.deepEqual(batches[0], [dataset, dataset + '/grants/left', dataset + '/grants/right']);
  assert.equal(batches.flat().length, new Set(batches.flat()).size);
  rows.get(dataset + '/grants/right').parent = 'other';
  await verify();
  rows.get(dataset + '/grants/other').status = 'revoked';
  await assert.rejects(verify(), { code: 'DATA_SHARE_CHANGED' });
});

test('publication advances independent snapshots together before preparing any grants', async () => {
  const { db, rows } = fixture();
  const operations = new Map(), advanced = [], prepared = [];
  let active = 0, peak = 0, ready = false;
  const core = async (token, { dataset, operation, command }) => {
    assert.equal(token, 'token');
    if (operations.has(dataset)) assert.equal(operation, operations.get(dataset));
    operations.set(dataset, operation);
    const reference = { kind: 'snapshot', dataset, snapshot: 'fixed-' + dataset };
    if (command.action === 'startSnapshot') {
      peak = Math.max(peak, ++active);
      await setImmediate();
      active--;
      return { ready: false, reference };
    }
    if (command.action === 'advanceSnapshot') {
      assert.equal(command.snapshot, reference.snapshot);
      advanced.push(dataset);
      return { ready: ready || dataset === 'fast', reference };
    }
    assert.equal(command.action, 'prepareShare');
    const { share } = command;
    const grant = 'grant_' + dataset, message = share.visualization.message;
    const target = share.mode === 'pinned' ? reference : { kind: 'dataset', dataset };
    if (share.mode === 'pinned') assert.deepEqual(share.reference, reference);
    prepared.push(dataset);
    rows.set('datasetV2/' + dataset, { owner: { kind: 'user', id: 'owner' }, deleted: false });
    rows.set('datasetV2/' + dataset + '/grants/' + grant, { ...share, reference: target, message,
      issuer: 'owner', status: 'pending', audience: { owner: 1, alice: 1 } });
    return { grant, reference: target, messageId: message };
  };
  const service = createTeamVisualizations({ db, bucket: {}, core, channels: '*' });
  const call = body => service.execute(owner, 'token', { teamId: 'team_demo', conversationId: 'channel_demo', generation: 1, ...body });
  const { audienceDigest } = await call({ action: 'audience' });
  const prepare = { action: 'publish', stage: 'prepare', operation: 'multi', audienceDigest,
    package: markupPackage('Table', '<p>Table</p>').package,
    bindings: ['live', 'slow', 'fast', 'existing'].map(dataset => ({ kind: 'share', alias: dataset, dataset,
      mode: dataset === 'live' ? 'live' : 'pinned',
      ...(dataset === 'existing' ? { reference: { kind: 'snapshot', dataset, snapshot: 'fixed-existing' } } : {}) })) };
  assert.deepEqual(await call(prepare), { status: 'building' });
  assert.equal(peak, 2);
  assert.deepEqual(advanced.sort(), ['fast', 'slow']);
  assert.deepEqual(prepared, []);
  ready = true;
  const plan = await call(prepare);
  assert.equal(plan.status, 'uploading');
  assert.deepEqual(await call(prepare), plan);
  assert.deepEqual(prepared, ['live', 'slow', 'fast', 'existing']);
  assert.equal(new Set(operations.values()).size, 4);
});

test('open and state batch the viewer document with card authority and still enforce recall and versions', async () => {
  const { db, rows, batches } = fixture();
  const service = createTeamVisualizations({ db, bucket: {}, channels: '*' });
  const message = 'viz_demo', version = 'a'.repeat(64);
  const publication = 'teamVisualizations/' + message + '/versions/' + version;
  const card = chatPath + '/messages/' + message;
  rows.set(publication, { status: 'active', audience: { owner: 1, alice: 1 }, channelReaders: { owner: 1, alice: 1 },
    destination: { team: 'team_demo', conversation: 'channel_demo' }, package: { parts: ['one'] }, uploaded: [0] });
  rows.set(card, { visualization: { reference: { page: message, version }, bindings: [] } });
  const call = (action, user = owner) => {
    batches.length = 0;
    return service.execute(user, 'token', { teamId: 'team_demo', conversationId: 'channel_demo', generation: 1,
      message, version, action, ...(action === 'state' ? { expected: 0, state: { modelContent: null, privateContent: 'mine' } } : {}) });
  };
  assert.equal((await call('state')).version, 1);
  const statePath = batches[1][2];
  assert.ok(statePath.startsWith(publication + '/viewerState/'));
  assert.equal(batches.length, 2);
  assert.deepEqual(batches[1], [publication, card, statePath]);
  assert.equal((await call('open')).state.privateContent, 'mine');
  assert.equal(batches.length, 2);
  assert.deepEqual(batches[1], [publication, card, statePath]);
  assert.equal((await call('open', alice)).state.version, 0);
  await assert.rejects(call('state'), { code: 'DATA_CONFLICT' });
  rows.get(card).recalled = true;
  rows.get(statePath).json = 'must not parse before authorization';
  for (const action of ['open', 'state']) await assert.rejects(call(action), { code: 'DATA_ACCESS_REQUIRED' });
  await assert.rejects(call('open', { uid: 'outsider' }), { code: 'DATA_ACCESS_REQUIRED' });
  assert.equal(batches.length, 1);
});

test('resuming an upload reads the audience once and still rejects changes before renewal', async () => {
  const { db, rows, batches } = fixture();
  let now = 1;
  const service = createTeamVisualizations({ db, bucket: {}, channels: '*', clock: () => now });
  const call = body => service.execute(owner, 'token', { teamId: 'team_demo', conversationId: 'channel_demo', generation: 1, ...body });
  const { audienceDigest } = await call({ action: 'audience' });
  const prepare = { action: 'publish', stage: 'prepare', operation: 'resume', audienceDigest,
    package: markupPackage('Table', '<p>Table</p>').package };
  const plan = await call(prepare);
  assert.deepEqual(plan.missing, [0]);
  const job = 'teamVisualizationCleanup/' + plan.message + '_' + plan.version;
  const deadline = rows.get(job).expiresAt;
  now++;
  batches.length = 0;
  assert.deepEqual(await call(prepare), plan);
  assert.equal(batches.flat().filter(path => path === teamPath + '/members/alice').length, 1);
  assert.equal(rows.get(job).expiresAt, deadline + 1);
  await assert.rejects(call({ ...prepare, stage: 'commit' }), { code: 'VISUALIZATION_UPLOAD_INCOMPLETE' });
  now++;
  rows.get(teamPath + '/members/alice').generation++;
  await assert.rejects(call(prepare), { code: 'DATA_SHARE_CHANGED' });
  assert.equal(rows.get(job).expiresAt, deadline + 1);
  rows.get(teamPath + '/members/alice').generation--;
  now = deadline + 1;
  await assert.rejects(call(prepare), { code: 'DATA_SHARE_CHANGED' });
});

test('binary visualization parts share upload validation, authorization and hashes with JSON clients', async () => {
  const { db, rows, batches } = fixture();
  const endpoint = 'https://fixture.test/v1/teams/visualizations';
  const octets = 'application/octet-stream', metadata = 'X-Lingxi-Visualization-Part';
  const scope = { teamId: 'team_demo', conversationId: 'channel_demo', generation: 1 };
  let saved, onDownload;
  const bucket = { file: () => ({
    async save(bytes) { saved = Buffer.from(bytes); },
    async download() { onDownload?.(); return [saved]; },
  }) };
  const visualizations = createTeamVisualizations({ db, bucket, channels: '*' });
  const handler = createTeamsHandler({ visualizations, verifyToken: async uid => ({ uid }) });
  const send = (headers, bytes) => handler(teamsHttpRequest(endpoint, 'POST', { Authorization: 'Bearer owner', ...headers }, bytes));
  const json = (body, headers) => send(headers, Buffer.from(JSON.stringify({ ...scope, ...body })));
  const sample = markupPackage('Table', '<p>订单</p>');
  const { audienceDigest } = await (await json({ action: 'audience' })).json();
  const prepare = await json({ action: 'publish', stage: 'prepare', operation: 'binary', audienceDigest, package: sample.package });
  assert.match(prepare.headers.get('Accept-Post'), /application\/octet-stream/u);
  const { message, version, binaryParts } = await prepare.json();
  assert.equal(binaryParts, undefined);
  const locator = { ...scope, message, version, index: 0 };
  const put = { ...locator, action: 'putPart' };
  const upload = (bytes, body = put, headers) => send({ 'Content-Type': octets, [metadata]: JSON.stringify(body), ...headers }, bytes);
  const part = sample.chunks[0];
  assert.equal((await upload(Buffer.alloc(part.length))).status, 400);
  assert.equal((await upload(part.subarray(1))).status, 400);
  assert.equal((await upload(Buffer.alloc(2 * 1024 * 1024 + 1))).status, 413);
  assert.equal((await upload(part, { ...put, data: part.toString('base64') })).status, 400);
  assert.equal((await upload(part, { ...put, action: 'readPart' })).status, 400);
  assert.equal((await upload(part, put, { Authorization: 'Bearer alice' })).status, 403);
  assert.equal(saved, undefined);
  assert.deepEqual(await (await upload(part)).json(), { ok: true });
  assert.deepEqual(saved, part);
  assert.deepEqual(await (await json({ ...put, data: part.toString('base64') })).json(), { ok: true });
  const read = { ...locator, action: 'readPart' };
  const binaryRead = () => json(read, { Accept: octets + ', application/json' });
  assert.equal((await binaryRead()).status, 403);
  const publication = 'teamVisualizations/' + message + '/versions/' + version;
  rows.get(publication).status = 'active';
  const card = chatPath + '/messages/' + message;
  rows.set(card, { visualization: { reference: { page: message, version } } });
  batches.length = 0;
  const download = await binaryRead();
  const authority = [teamPath, chatPath, teamPath + '/members/owner', publication, card];
  assert.deepEqual(batches, [authority, authority]);
  assert.equal(download.headers.get('Content-Type'), octets);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), part);
  assert.deepEqual(await (await json(read)).json(), { data: part.toString('base64') });
  saved[0] ^= 1;
  assert.equal((await binaryRead()).status, 503);
  saved[0] ^= 1;
  onDownload = () => { rows.get(teamPath + '/members/owner').generation++; };
  assert.equal((await binaryRead()).status, 409);
  rows.get(teamPath + '/members/owner').generation--;
  onDownload = () => { rows.get(card).visualization.reference.version = 'f'.repeat(64); };
  assert.equal((await binaryRead()).status, 403);
  rows.get(card).visualization.reference.version = version;
  onDownload = () => { rows.get(card).recalled = true; };
  const withdrawn = await binaryRead();
  assert.equal(withdrawn.status, 403);
  assert.deepEqual(await withdrawn.json(), { error: { code: 'DATA_ACCESS_REQUIRED' } });
});

test('a failed cleanup page defers retries, advances to other work and preserves replacement jobs', async () => {
  const { db, rows, snapshot, writes } = fixture();
  const quota = teamPath + '/privateSettings/visualizations';
  rows.set(quota, { bytes: 210 });
  const jobs = Array.from({ length: 21 }, (_, index) => {
    const message = 'viz_' + String(index).padStart(2, '0');
    const job = 'teamVisualizationCleanup/' + message + '_v1';
    rows.set(job, { team: 'team_demo', message, version: 'v1', expiresAt: index });
    rows.set('teamVisualizations/' + message + '/versions/v1',
      { uid: 'alice', bytes: 10, status: 'recalled', package: { parts: ['part'] } });
    return job;
  });
  let now = 30, failing = true;
  db.query = query => {
    if (query.path.endsWith('/viewerState')) return { docs: [] };
    assert.equal(query.path, 'teamVisualizationCleanup');
    const docs = jobs.filter(path => rows.has(path) && rows.get(path).expiresAt <= now)
      .map(path => snapshot(db.doc(path))).filter(doc => !query.after || doc.data().expiresAt > query.after.data().expiresAt)
      .sort((a, b) => a.data().expiresAt - b.data().expiresAt);
    return { docs: docs.slice(0, query.size) };
  };
  const bucket = { file: path => ({ async delete() {
    if (!failing || path.includes('/viz_20/')) return;
    if (path.includes('/viz_01/')) rows.set(jobs[1], { ...rows.get(jobs[1]), retired: true });
    if (path.includes('/viz_02/')) rows.set(jobs[2], { ...rows.get(jobs[2]), expiresAt: now + 900_000 });
    throw new Error('storage failure');
  } }) };
  const sweep = () => sweepVisualizations(db, bucket, now);
  await assert.rejects(sweep(), error => error instanceof AggregateError && error.errors.length === 20);
  assert.equal(rows.has(jobs[20]), false);
  assert.equal(rows.get(quota).bytes, 200);
  assert.equal(rows.get(jobs[0]).attempts, 1);
  assert.ok(rows.get(jobs[0]).expiresAt > now + 300_000);
  assert.equal(rows.get(jobs[1]).attempts, undefined);
  assert.equal(rows.get(jobs[1]).retired, true);
  assert.equal(rows.get(jobs[2]).expiresAt, now + 900_000);
  now += 600_000;
  await assert.rejects(sweep(), AggregateError);
  assert.equal(rows.get(jobs[0]).attempts, 2);
  assert.ok(rows.get(jobs[0]).expiresAt > now + 600_000);
  now += 1_200_000;
  failing = false;
  await sweep();
  await sweep();
  assert.equal(rows.get(quota).bytes, 0);
  assert.equal(writes.filter(path => path === quota).length, 21);
  assert.equal(jobs.some(path => rows.has(path)), false);
});

test('visualization cleanup checkpoints successful part deletion across viewer pages and interrupted retries', async () => {
  for (const count of [79, 80, 81, 160]) {
    const { db, rows, snapshot, writes } = fixture();
    const job = 'teamVisualizationCleanup/viz_v1', publication = 'teamVisualizations/viz/versions/v1';
    const quota = teamPath + '/privateSettings/visualizations';
    rows.set(job, { team: 'team_demo', message: 'viz', version: 'v1', expiresAt: 0 });
    rows.set(publication, { uid: 'alice', bytes: 40, status: 'recalled', package: { parts: Array(25).fill('part') } });
    rows.set(quota, { bytes: 100 });
    const states = Array.from({ length: count }, (_, i) => publication + '/viewerState/' + i);
    for (const state of states) rows.set(state, {});
    let failState = count === 81, failDelete = count === 79;
    db.query = query => {
      if (query.path === 'teamVisualizationCleanup') return { docs: rows.has(job) ? [snapshot(db.doc(job))] : [] };
      assert.equal(query.path, publication + '/viewerState');
      assert.deepEqual(query.fields, []);
      if (failState) { failState = false; throw new Error('page interrupted'); }
      return { docs: states.filter(state => rows.has(state)).slice(0, query.size).map(path => snapshot(db.doc(path))) };
    };
    let active = 0, peak = 0, calls = 0;
    const bucket = { file: path => ({ async delete({ ignoreNotFound }) {
      assert.equal(ignoreNotFound, true);
      calls++;
      peak = Math.max(peak, ++active);
      await setImmediate();
      active--;
      if (failDelete && path.endsWith('/2')) { failDelete = false; throw new Error('storage interrupted'); }
    } }) };
    let now = 1;
    const sweep = () => sweepVisualizations(db, bucket, now);
    if (failDelete || failState) {
      await assert.rejects(sweep(), AggregateError);
      assert.equal(rows.get(quota).bytes, 100);
      assert.equal(!!rows.get(publication).partsDeleted, count === 81);
      now = rows.get(job).expiresAt;
      assert.ok(now > 1);
      if (count === 79) calls = 0;
    }
    await sweep();
    if (count > 80) {
      assert.equal(rows.get(quota).bytes, 100);
      assert.equal(states.filter(path => rows.has(path)).length, count - 80);
      await sweep();
    }
    await sweep();
    assert.equal(calls, 25);
    assert.ok(peak > 1 && peak <= 8);
    assert.equal(rows.get(publication).status, 'recalled');
    assert.equal(rows.get(quota).bytes, 60);
    assert.equal(writes.filter(path => path === quota).length, 1);
    assert.equal(states.some(path => rows.has(path)), false);
    assert.equal(rows.has(job), false);
  }
});

for (const count of [100, 101, 102, 202]) test(`a ${count}-message optional Bot DM burst drains in bounded pages`, async () => {
  const { store, team, rows, tx, db, snapshot, chat } = fixture();
  Object.assign(chat, { kind: 'bot_dm', sharedBotId: task.sharedBotId, lastChangeSeq: count });
  const refs = Array.from({ length: count }, (_, index) => {
    const ref = team.collection('tasks').doc('queued_' + index);
    const { channelGeneration, ...dm } = task;
    rows.set(ref.path, { ...dm, taskId: ref.id, messageId: 'source_' + index, messageSeq: index + 1,
      optional: true, epoch: 0, state: 'queued', deadline: 300000, activeBudgetMs: 300000 });
    rows.set(chatPath + '/messages/source_' + index, { seq: index + 1, changeId: task.changeId });
    return ref;
  });
  const queued = () => refs.slice(0, -1).filter(ref => rows.get(ref.path).state === 'queued');
  db.query = query => {
    const docs = queued().slice(0, query.size).map(snapshot);
    return { docs, size: docs.length };
  };
  store.checkHost = async () => ({ bot, deployment: { ready: true, onlineUntil: 90000 } });
  const start = () => store.start({ tx, team, identity: owner, now: 5, command: {
    payload: { ...task, taskId: refs.at(-1).id, expectedLastChangeSeq: count },
  } });
  if (count > 101) {
    const mandatory = rows.get(refs[3].path);
    mandatory.optional = false;
    assert.equal((await start()).execute, false);
    assert.equal(queued().length, count - 1, 'a mandatory request must go first');
    mandatory.optional = true;
    const key = teamPath + '/chatExecutionLocks/' + hash([task.sharedBotId, task.conversationId]);
    rows.set(key, { taskId: 'busy', until: 20 });
    assert.equal((await start()).execute, false);
    assert.equal(queued().length, count - 1, 'a live lock cannot consume its successors');
    rows.delete(key);
  }
  for (let remaining = count - 1; remaining > 100; remaining -= 100) {
    assert.equal((await start()).execute, false);
    assert.equal(queued().length, remaining - 100);
  }
  assert.equal((await start()).execute, true);
  assert.equal(queued().length, 0);
  assert.equal((await start()).execute, false);
});

test('recall looks up only the conversation-scoped round and requires its message reference', async () => {
  const { recalled } = await import('../src/reply-rounds.mjs');
  const { replyRoundId } = await import('../src/team-execution-contract.mjs');
  const { team, tx, rows, batches, writes, chat } = fixture();
  const id = replyRoundId(task.conversationId, task.messageId);
  const path = teamPath + '/replyRounds/' + id;
  const round = { conversationId: task.conversationId, roundId: id, state: 'open', candidates: [] };
  rows.set(path, round);
  rows.set(teamPath + '/replyRounds/' + task.messageId, { ...round, roundId: task.messageId });
  const recall = async () => (await recalled(tx, team, task.conversationId, task.messageId, { seq: chat.lastChangeSeq })).write(10);
  await recall();
  assert.deepEqual(batches, [[path]]);
  assert.deepEqual(writes, []);
  round.messageId = task.messageId;
  await recall();
  assert.deepEqual(writes, [path]);
  assert.equal(rows.get(path).state, 'voided');
});

test('successful visualization sweeps advance past a full page and keep the two-page budget', async () => {
  for (const count of [19, 20, 21, 40, 41]) {
    const { db, rows, snapshot, writes } = fixture();
    const quota = teamPath + '/privateSettings/visualizations';
    rows.set(quota, { bytes: count * 10 });
    const jobs = Array.from({ length: count }, (_, i) => {
      const message = 'viz_' + String(i).padStart(2, '0');
      const path = 'teamVisualizationCleanup/' + message + '_v1';
      rows.set(path, { message, team: 'team_demo', version: 'v1', expiresAt: 1 });
      rows.set('teamVisualizations/' + message + '/versions/v1',
        { uid: 'alice', bytes: 10, status: 'recalled', package: { parts: [] } });
      return path;
    });
    let pages = 0, continuations = 0;
    db.query = query => {
      if (query.path.endsWith('/viewerState')) return { docs: [] };
      if (query.size === 1) return { empty: !jobs.some(path => rows.has(path)) };
      if (pages++) assert.equal(query.after.ref.path, jobs[19]);
      return { docs: jobs.filter(path => rows.has(path)).slice(0, query.size).map(path => snapshot(db.doc(path))) };
    };
    await sweepVisualizations(db, {}, 1, async () => { continuations++; });
    assert.equal(continuations, count > 40 ? 1 : 0);
    assert.equal(pages, count < 20 ? 1 : 2);
    assert.equal(writes.filter(path => path === quota).length, Math.min(40, count));
    assert.equal(rows.get(quota).bytes, Math.max(count - 40, 0) * 10);
    if (continuations) {
      const service = createTeamVisualizations({ db, bucket: {}, clock: () => 1 });
      for (let i = 0; i < 2; i++) { pages = 0; await service.resumeSweep(1); }
      assert.equal(rows.get(quota).bytes, 0);
      assert.equal(writes.filter(path => path === quota).length, count);
    }
  }
});

test('Bot publication reads projected generations only for its audience', async () => {
  async function publish(usePolicy, service = false) {
    const { db, rows, store, team, batches, tx, snapshot } = fixture();
    const members = [owner, alice, ...Array.from({ length: 198 }, (_, i) => ({ uid: 'other' + i, generation: 1 }))];
    for (const member of members) rows.set(teamPath + '/members/' + member.uid, { generation: 1, extra: 'not needed' });
    let teamReads = 0;
    db.query = query => {
      assert.equal(query.path, teamPath + '/members');
      assert.deepEqual(query.fields, ['generation']);
      teamReads++;
      return { docs: members.map(member => snapshot(db.doc(query.path + '/' + member.uid))) };
    };
    const sharedBotId = 'new_bot_1';
    await store.publish({ tx, team, identity: owner, now: 1, service, command: { payload: {
      sharedBotId, expectedRevision: 0, usePolicy, inputs: [{ kind: 'persona', resourceId: 'persona_1', revision: 1 }],
      deployment: { sharedBotId, deploymentId: 'new_deploy', owner, enabled: true, hostId: 'test_host' },
    } } });
    return { teamReads, mask: db.mask, memberReads: batches.flat().filter(path => path.includes('/members/')),
      audience: rows.get(teamPath + '/sharedBots/' + sharedBotId).grants[0].audience.length };
  }
  assert.deepEqual(await publish({ mode: 'listed', members: [] }),
    { teamReads: 0, mask: undefined, memberReads: [], audience: 0 });
  assert.deepEqual(await publish({ mode: 'listed', members: [alice] }),
    { teamReads: 0, mask: ['generation'], memberReads: [teamPath + '/members/alice'], audience: 1 });
  for (const member of [{ ...alice, generation: 2 }, { ...alice, uid: 'missing' }]) {
    await assert.rejects(publish({ mode: 'listed', members: [member] }), { code: 'CURRENT_RECIPIENT_REQUIRED' });
  }
  assert.deepEqual(await publish({ mode: 'all' }), { teamReads: 1, mask: undefined, memberReads: [], audience: 200 });
  assert.deepEqual(await publish({ mode: 'all' }, true), { teamReads: 0, mask: undefined, memberReads: [], audience: 1 });
});
