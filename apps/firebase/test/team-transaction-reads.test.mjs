import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { hash, SharedBotsStore } from '../src/shared-bots.mjs';
import { wakeChatSchedulesOnTaskChange } from '../src/chat-schedules.mjs';
import { confirmVisualizationBindings, confirmVisualizationDelivery } from '../src/team-visualization-contract.mjs';
import { sweepVisualizations } from '../src/team-visualization-storage.mjs';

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
    const value = structuredClone(rows.get(ref.path));
    return { ref, id: ref.id, exists: value !== undefined, data: () => value, get: key => value?.[key] };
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
    const sweep = () => sweepVisualizations(db, bucket, 1);
    if (failDelete || failState) {
      await assert.rejects(sweep(), AggregateError);
      assert.equal(rows.get(quota).bytes, 100);
      assert.equal(!!rows.get(publication).partsDeleted, count === 81);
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
