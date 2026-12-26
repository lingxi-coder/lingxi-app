import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { TeamsStore, createTeamsHandler } from '../src/teams.mjs';
import { TeamMessagesStore } from '../src/team-messages.mjs';
import { HostedBotServices } from '../src/hosted-bot-service.mjs';
import { deriveGrantPermit } from '../src/shared-bots.mjs';
import { traceReads } from './transaction-reads.mjs';

const options = { skip: !process.env.FIRESTORE_EMULATOR_HOST, timeout: 60000 };
const projectId = 'demo-lingxi-hosted-service', serviceId = 's_travel_0001', sharedBotId = 'sharedbot_01';
const publisher = { uid: 'publisher', name: 'Pat Publisher' }, alice = { uid: 'alice', name: 'Alice' }, bob = { uid: 'bob', name: 'Bob' }, eve = { uid: 'eve', name: 'Eve' };
const host = { deploymentId: 'deployment_01', hostId: 'host_0001', accountEpoch: 1 };
let app, db, services, messages, now, serial = 0;
const service = (action, fields = {}, actor = publisher) => services.execute(actor, { action, ...(action === 'listServices' ? {} : { serviceId }), ...fields });
/** A ledger command in the service's scope. */
const ledger = (action, payload, actor, generation = 1, commandId = `command_${++serial}`) =>
  messages.execute(actor, { schemaVersion: 1, commandId, serviceId, generation, action, payload });
const read = (action, fields, actor, generation = 1) => messages.execute(actor, { action, serviceId, generation, ...fields });
const definition = (override = {}) => ({ sharedBotId, name: 'Travel helper', description: 'Answers travel questions', audience: { mode: 'public' },
  limits: { userConcurrent: 2, serviceConcurrent: 3 }, retention: 'Sessions are kept for 30 days.', ...override });
const publication = (override = {}) => ({ sharedBotId, expectedRevision: 0, name: 'Travel helper', description: 'Answers travel questions',
  usePolicy: { mode: 'all' }, deployment: { ...host, sharedBotId, revision: 1, owner: { uid: publisher.uid, generation: 1 },
    instanceId: 'instance_01', definitionDigest: 'a'.repeat(64), capabilitySnapshotDigest: 'b'.repeat(64), executionVersion: 2,
    capabilities: { durableWait: false, writeOperations: false, delegation: false }, enabled: true },
  inputs: [{ kind: 'persona', resourceId: 'persona_01', revision: 1, digest: 'a'.repeat(64), sourceAudience: { mode: 'team' } }],
  quotas: { team: 100, member: 3, bot: 100 }, ...override });
const session = (actor, conversationId = `session_${actor.uid}`) => ({ conversationId, kind: 'bot_dm', title: 'Travel', participantUids: [actor.uid], sharedBotIds: [sharedBotId] });
const ask = (conversationId, id = ++serial) => ({ conversationId, messageId: `message_${id}`, changeId: `change_${id}`, text: 'What should we pack?', targets: [sharedBotId] });
/** A service that is published, online and served. */
async function online(override) {
  await service('createService', definition(override));
  await ledger('publishSharedBot', publication(), publisher);
  await ledger('heartbeatDeployment', { ...host, ready: true }, publisher);
  await service('setServiceOnline', { online: true });
}
async function enter(actor) {
  const entered = await service('enterService', { acknowledged: true }, actor);
  await ledger('createConversation', session(actor), actor, entered.generation);
  return entered.generation;
}
/** The publisher's host answers a task. */
async function answer(taskId, conversationId, text = 'Pack your passports.', document) {
  const lastChangeSeq = (await db.doc(`services/${serviceId}/conversations/${conversationId}`).get()).data().lastChangeSeq;
  const started = await ledger('startTask', { ...host, taskId, expectedLastChangeSeq: lastChangeSeq }, publisher);
  assert.equal(started.execute, true);
  return ledger('completeTask', { ...host, taskId, permitId: started.permitId, outcome: 'completed', text, finishedAt: now,
    inputGrantIds: started.inputs.map(grant => grant.grantId), outputAudience: { mode: 'published_inputs' }, usage: { status: 'missing' },
    ...(document ? { document } : {}) }, publisher);
}
before(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) return;
  assert.match(process.env.FIRESTORE_EMULATOR_HOST, /^(127\.0\.0\.1|localhost):\d+$/u);
  app = initializeApp({ projectId }, 'hosted-bot-service-tests'); db = getFirestore(app);
});
beforeEach(async () => {
  if (!db) return;
  for (const name of ['services', 'serviceUsers', 'serviceReports', 'teams', 'users']) await db.recursiveDelete(db.collection(name));
  now = Date.UTC(2026, 10, 13); services = new HostedBotServices(db, () => now); messages = new TeamMessagesStore(db, () => now);
});
after(async () => { await db?.terminate(); if (app) await deleteApp(app); });

test('service: a new service is off; a caller is told why it cannot answer, and never anything of the publisher beyond a name', options, async () => {
  const created = await service('createService', definition());
  assert.equal(created.online, false);
  assert.equal(created.cost, 'publisher');
  assert.deepEqual(await service('createService', definition()), created);
  await assert.rejects(service('createService', definition(), alice), { code: 'SERVICE_ID_CONFLICT' });

  const before = await service('getService', {}, alice);
  assert.equal(before.availability, 'disabled');
  assert.equal(before.entered, false);
  await service('setServiceOnline', { online: true });
  assert.equal((await service('getService', {}, alice)).availability, 'not_ready');
  await ledger('publishSharedBot', publication(), publisher);
  assert.equal((await service('getService', {}, alice)).availability, 'host_offline');
  await ledger('heartbeatDeployment', { ...host, ready: true }, publisher);
  const view = await service('getService', {}, alice);
  assert.deepEqual(view, { serviceId, name: 'Travel helper', description: 'Answers travel questions', publisherName: 'Pat Publisher', sharedBotId,
    availability: 'available', entered: false, cost: 'publisher', visibility: 'requester_and_publisher', retention: 'Sessions are kept for 30 days.',
    limits: { userConcurrent: 2, userDaily: 3, userDailyLeft: 3 } });
  // The host's heartbeat runs out: the service says so instead of taking a request it cannot answer.
  now += 91000;
  assert.equal((await service('getService', {}, alice)).availability, 'host_offline');
  const generation = await enter(alice);
  await assert.rejects(ledger('submit', ask('session_alice'), alice, generation), { code: 'HOST_UNAVAILABLE' });
});

test('service admission shares session and message reads while preserving the session cap and replay checks', options, async t => {
  await online();
  await service('enterService', { acknowledged: true }, alice);
  const sessions = db.collection(`services/${serviceId}/conversations`);
  const batch = db.batch();
  for (let i = 0; i < 48; i++) batch.create(sessions.doc('old_' + i), { memberUids: [alice.uid], title: 'Existing' });
  await batch.commit();
  const reads = traceReads(t, db);
  const create = id => ledger('createConversation', session(alice, id), alice);
  const id = 'session_49', target = sessions.doc(id);
  await create(id);
  assert.equal(reads.at(-1).filter(path => path === target.path).length, 1);
  await create('session_50');
  await assert.rejects(create('session_51'), { code: 'SERVICE_SESSION_LIMIT' });
  await create(id);
  assert.equal(reads.at(-1).filter(path => path === target.path).length, 1);
  const payload = ask(id), send = () => ledger('submit', payload, alice);
  const receipt = await send();
  const message = target.collection('messages').doc(payload.messageId);
  assert.equal(reads.at(-1).filter(path => path === message.path).length, 1);
  assert.deepEqual(await send(), receipt);
  assert.equal(reads.at(-1).filter(path => path === message.path).length, 1);
  await assert.rejects(ledger('submit', { ...payload, text: 'Changed' }, alice), { code: 'MESSAGE_ID_CONFLICT' });
  assert.deepEqual((await db.doc(`services/${serviceId}/active/alice`).get()).get('taskIds'), receipt.tasks.map(task => task.taskId));
});

test('getService reads the deployment and applicable quotas in one transaction round trip', options, async () => {
  await online();
  await enter(alice);
  const reads = [];
  const measured = new HostedBotServices({
    doc: path => db.doc(path),
    runTransaction: callback => db.runTransaction(tx => callback({
      get: ref => { reads.push([ref.parent.id]); return tx.get(ref); },
      getAll: (...refs) => { reads.push(refs.map(ref => ref.parent.id)); return tx.getAll(...refs); },
    })),
  }, () => now);
  for (const [actor, expected] of [
    [alice, [['deployments', 'requestQuotas', 'requestQuotas']]],
    [bob, [['deployments', 'requestQuotas']]],
    [publisher, []],
  ]) {
    reads.length = 0;
    await measured.execute(actor, { action: 'getService', serviceId });
    assert.deepEqual(reads.filter(batch => batch.includes('deployments') || batch.includes('requestQuotas')), expected);
  }
});

test('retired entries do not hide an active Hosted Bot past the first 200 entries', options, async () => {
  await online();
  await enter(alice);
  const batch = db.batch();
  for (let i = 0; i < 205; i++) {
    const old = 's_retired_' + String(i).padStart(3, '0');
    batch.set(db.doc(`serviceUsers/${alice.uid}/entered/${old}`), { enteredAt: now });
    batch.set(db.doc(`services/${old}`), { state: 'withdrawn', publisher: publisher.uid });
  }
  await batch.commit();
  const result = await service('listServices', {}, alice);
  assert.deepEqual(result.entered.map(entry => entry.serviceId), [serviceId]);
});

test('leaving a Hosted Bot service releases its occupied concurrency slot', options, async () => {
  await online({ limits: { userConcurrent: 1, serviceConcurrent: 1 } });
  await enter(alice);
  await enter(bob);
  const inFlight = (await ledger('submit', ask('session_alice'), alice)).tasks[0].taskId;
  const started = await ledger('startTask', { ...host, taskId: inFlight, expectedLastChangeSeq: 1 }, publisher);
  assert.equal(started.execute, true);
  await assert.rejects(ledger('submit', ask('session_bob'), bob), { code: 'SERVICE_BUSY' });
  await service('leaveService', {}, alice);
  await assert.rejects(ledger('checkTask', { ...host, taskId: inFlight, permitId: started.permitId }, publisher), { code: 'TASK_REVOKED' });
  const admitted = (await ledger('submit', ask('session_bob'), bob)).tasks[0].taskId;
  const totals = await db.doc(`services/${serviceId}/active/_service`).get();
  assert.deepEqual(totals.get('taskIds'), [admitted]);
});

test('grant recovery: a service grant nonce uses the service scope and never replays a permit or authorizes a Team-domain candidate', options, async () => {
  await online(); await enter(alice);
  const receipt = await ledger('submit', ask('session_alice'), alice), taskId = receipt.tasks[0].taskId, permitNonce = '71'.repeat(32);
  const payload = { ...host, taskId, expectedLastChangeSeq: receipt.changeSeq, permitNonce }, commandId = 'service_nonce_grant_01';
  await ledger('startTask', payload, publisher, 1, commandId);
  assert.deepEqual(await ledger('startTask', payload, publisher, 1, commandId), { execute: false, taskId });
  const permitId = deriveGrantPermit('service', serviceId, host.deploymentId, taskId, 1, permitNonce);
  const context = await ledger('validateTask', { ...host, taskId, permitId, expectedLastChangeSeq: receipt.changeSeq }, publisher);
  assert.equal(context.task.epoch, 1); assert.equal(context.physicalDispatchesSpent, 0); assert.equal(context.permitId, undefined);
  await assert.rejects(ledger('validateTask', { ...host, taskId, expectedLastChangeSeq: receipt.changeSeq,
    permitId: deriveGrantPermit('team', serviceId, host.deploymentId, taskId, 1, permitNonce) }, publisher), { code: 'EXECUTION_PERMIT_REQUIRED' });
  await assert.rejects(ledger('validateTask', { ...host, taskId, permitId, expectedLastChangeSeq: receipt.changeSeq }, bob), { code: 'SERVICE_ENTRY_REQUIRED' });
});

test('service: a caller enters by agreeing, asks in a session of their own, and gets the answer; nobody else but the publisher reads it', options, async () => {
  await online();
  // Nothing in the scope is usable before entering, and entering needs the caller's agreement to the disclosure.
  await assert.rejects(ledger('createConversation', session(alice), alice), { code: 'SERVICE_ENTRY_REQUIRED' });
  await assert.rejects(services.execute(alice, { action: 'enterService', serviceId }), { name: 'ZodError' });
  const generation = await enter(alice);
  assert.equal(generation, 1);
  await enter(bob);
  assert.equal((await service('enterService', { acknowledged: true }, alice)).generation, 1);

  const receipt = await ledger('submit', ask('session_alice'), alice);
  assert.equal(receipt.tasks.length, 1);
  const task = (await db.doc(`services/${serviceId}/tasks/${receipt.tasks[0].taskId}`).get()).data();
  // The scope is the service: the requester is the caller with their entitlement, and no Team is named anywhere.
  assert.deepEqual(task.requester, { uid: 'alice', generation: 1 });
  assert.equal((await db.collection('teams').get()).size, 0);
  await answer(receipt.tasks[0].taskId, 'session_alice');

  const synced = await read('sync', { conversationId: 'session_alice', after: 0 }, alice);
  const poll = { conversationId: 'session_alice', after: 0, limit: 50 };
  const combined = await read('syncServiceSession', poll, alice);
  assert.deepEqual(combined.sync, synced);
  assert.deepEqual(combined.tasks, (await ledger('listTasks', { conversationId: poll.conversationId }, alice)).tasks);
  assert.deepEqual(combined.service, await service('getService', {}, alice));
  assert.equal((await read('syncServiceSession', { ...poll, after: synced.conversation.lastChangeSeq }, alice)).sync.changes.length, 0);
  assert.equal((await read('syncServiceSession', { ...poll, limit: 1 }, alice)).sync.hasMore, true);
  await assert.rejects(read('syncServiceSession', poll, bob), { code: 'CONVERSATION_REQUIRED' });
  await assert.rejects(read('syncServiceSession', poll, alice, generation + 1), { code: 'STALE_MEMBERSHIP' });
  await assert.rejects(read('syncServiceSession', { ...poll, teamId: serviceId }, alice), { code: 'INVALID_INPUT' });
  assert.deepEqual(synced.messages.map(message => [message.author.kind, message.text]), [['user', 'What should we pack?'], ['shared_bot', 'Pack your passports.']]);
  assert.deepEqual((await read('list', {}, alice)).conversations.map(c => c.id), ['session_alice']);
  // Another caller of the same Bot sees their own session only.
  assert.deepEqual((await read('list', {}, bob)).conversations.map(c => c.id), ['session_bob']);
  await assert.rejects(read('sync', { conversationId: 'session_alice', after: 0 }, bob), { code: 'CONVERSATION_REQUIRED' });
  await assert.rejects(ledger('submit', ask('session_alice'), bob), { code: 'CONVERSATION_REQUIRED' });
  await assert.rejects(ledger('getTask', { taskId: receipt.tasks[0].taskId }, bob), { code: 'TASK_REQUIRED' });
  // The publisher maintains the Bot and reads its sessions, as each caller was told; it cannot write in them.
  assert.equal((await read('list', {}, publisher)).conversations.length, 2);
  assert.equal((await read('sync', { conversationId: 'session_alice', after: 0 }, publisher)).messages.length, 2);
  await assert.rejects(ledger('submit', ask('session_alice'), publisher), { code: 'SERVICE_SCOPE_UNSUPPORTED' });
  // Someone who never entered reads nothing.
  await assert.rejects(read('list', {}, eve), { code: 'SERVICE_ENTRY_REQUIRED' });
  assert.deepEqual((await service('listServices', {}, alice)).entered.map(s => s.serviceId), [serviceId]);
  assert.deepEqual((await service('listServices', {}, publisher)).published.map(s => s.serviceId), [serviceId]);
});

test('service: a service Bot reaches nothing of its publisher\'s Desktop: an empty scope is the same as none, anything else is refused', options, async () => {
  await online();
  const row = { dataset: 'dataset_01', write: false, reportReview: false };
  const again = (scope, revision = 1) => ledger('publishSharedBot', publication({ expectedRevision: revision, scope, deployment: { ...publication().deployment, revision: revision + 1 } }), publisher);
  await assert.rejects(again({ localApps: [{ id: 'calendar', name: 'Calendar' }], datasets: [] }), { code: 'SCOPE_UNSUPPORTED' });
  await assert.rejects(again({ localApps: [], datasets: [row] }), { code: 'SCOPE_UNSUPPORTED' });
  assert.equal((await db.doc(`services/${serviceId}/sharedBots/${sharedBotId}`).get()).data().identity.revision, 1, 'a refused publication changes nothing');
  await again({ localApps: [], datasets: [] });
  const stored = (await db.doc(`services/${serviceId}/sharedBots/${sharedBotId}`).get()).data();
  assert.equal(stored.identity.revision, 2); assert.deepEqual(stored.scope, { localApps: [], datasets: [] });
});

test('service: the scope takes only what it lists; nothing made for a Team reaches it and the two are never mistaken for each other', options, async () => {
  await online();
  const generation = await enter(alice);
  // A caller cannot publish into the scope, see a directory, share a list, hand a Bot over, attach a file or open a group.
  const refused = [];
  for (const [action, payload] of [['publishSharedBot', publication({ sharedBotId: 'sharedbot_evil', deployment: { ...publication().deployment, sharedBotId: 'sharedbot_evil', owner: { uid: 'alice', generation: 1 } } })],
    ['listSharedBots', {}], ['readList', { sharedBotId }], ['heartbeatDeployment', { ...host, ready: true }], ['listHostTasks', { ...host }],
    ['getTransfer', { transferId: 'transfer_01' }], ['setConversationPolicy', { conversationId: 'session_alice', expectedRevision: 1, targets: [] }],
    ['setConversationBotScope', { conversationId: 'session_alice', sharedBotId, expectedRevision: 0, scope: null }],
    ['acceptTransfer', { transferId: 'transfer_01' }]]) {
    refused.push([action, await ledger(action, payload, alice, generation).then(() => 'accepted', error => error.code ?? error.name)]);
  }
  assert.deepEqual(refused.filter(([, code]) => code !== 'SERVICE_SCOPE_UNSUPPORTED'), []);
  await assert.rejects(ledger('createConversation', { ...session(alice, 'session_group'), kind: 'group', participantUids: ['alice', 'bob'] }, alice), { code: 'INVALID_SERVICE_SESSION' });
  await assert.rejects(read('mutate', { conversationId: 'session_alice', messageId: 'message_x1', changeId: 'change_x1', operation: 'create', text: 'hi' }, alice), { code: 'SERVICE_SCOPE_UNSUPPORTED' });
  // The publisher's own Team-only commands are not offered either, and its publication must be the service's Bot for everyone in it.
  await assert.rejects(ledger('readList', { sharedBotId }, publisher), { code: 'SERVICE_SCOPE_UNSUPPORTED' });
  await assert.rejects(ledger('setConversationBotScope', { conversationId: 'session_alice', sharedBotId, expectedRevision: 0, scope: null }, publisher), { code: 'SERVICE_SCOPE_UNSUPPORTED' });
  await assert.rejects(ledger('publishSharedBot', publication({ expectedRevision: 1, usePolicy: { mode: 'listed', members: [{ uid: 'publisher', generation: 1 }] } }), publisher), { code: 'INVALID_SERVICE_PUBLICATION' });
  await assert.rejects(ledger('publishSharedBot', publication({ sharedBotId: 'sharedbot_02', deployment: { ...publication().deployment, sharedBotId: 'sharedbot_02' } }), publisher), { code: 'INVALID_SERVICE_PUBLICATION' });

  // A service id is not a Team id and a Team id is not a service id, whoever asks.
  await assert.rejects(messages.execute(alice, { schemaVersion: 1, commandId: 'command_team01', teamId: serviceId, generation: 1, action: 'listSharedBots', payload: {} }), { code: 'MEMBERSHIP_REQUIRED' });
  await assert.rejects(messages.execute(alice, { action: 'list', teamId: serviceId, generation: 1 }), { code: 'MEMBERSHIP_REQUIRED' });
  const teams = new TeamsStore(db, () => now);
  await teams.execute(alice, { action: 'create', teamId: 'team_of_alice', name: 'Alice team' });
  await assert.rejects(messages.execute(alice, { schemaVersion: 1, commandId: 'command_svc001', serviceId: 'team_of_alice', generation: 1, action: 'listTasks', payload: {} }), { code: 'NOT_FOUND' });
  await assert.rejects(messages.execute(alice, { action: 'list', serviceId: 'team_of_alice', generation: 1 }), { code: 'NOT_FOUND' });
  // The two id spaces do not meet: a service's id starts with `s_`, and no Team can be given such an id.
  await assert.rejects(services.execute(alice, { action: 'getService', serviceId: 'team_of_alice' }), { name: 'ZodError' });
  await assert.rejects(services.execute(alice, { action: 'createService', ...definition(), serviceId: 'team_of_alice' }), { name: 'ZodError' });
  await assert.rejects(teams.execute(alice, { action: 'create', teamId: 's_team_of_alice', name: 'Alice team' }), { code: 'RESERVED_TEAM_ID' });
  // The publisher's host sees the one Bot it serves here; a caller has no directory.
  assert.deepEqual((await ledger('listSharedBots', {}, publisher)).bots.map(bot => [bot.sharedBotId, bot.state, bot.maintainer.uid]), [[sharedBotId, 'published', 'publisher']]);
  // A command naming both scopes is not a command.
  await assert.rejects(messages.execute(alice, { schemaVersion: 1, commandId: 'command_both01', serviceId, teamId: 'team_of_alice', generation: 1, action: 'listTasks', payload: {} }), { name: 'ZodError' });
});

test('service: the off switch, the daily quota and the concurrency limits each stop a request with their own reason', options, async () => {
  await online({ limits: { userConcurrent: 1, serviceConcurrent: 2 } });
  const generation = await enter(alice);
  await ledger('createConversation', session(alice, 'session_alice_2'), alice, generation);
  await enter(bob); await enter(eve);

  // One request of a caller at a time, across their sessions. Sending the same message again is not a second request.
  const first = ask('session_alice'), receipt = await ledger('submit', first, alice);
  assert.deepEqual(await ledger('submit', first, alice), receipt);
  await assert.rejects(ledger('submit', ask('session_alice_2'), alice), { code: 'SERVICE_USER_BUSY' });
  // Two requests in the whole service at a time.
  const second = await ledger('submit', ask('session_bob'), bob);
  await assert.rejects(ledger('submit', ask('session_eve'), eve), { code: 'SERVICE_BUSY' });
  // A refused request left nothing behind: no message, no task, no quota used.
  assert.equal((await db.collection(`services/${serviceId}/conversations/session_eve/messages`).get()).size, 0);
  assert.equal((await db.collection(`services/${serviceId}/tasks`).get()).size, 2);
  // An answered request frees its place.
  await answer(receipt.tasks[0].taskId, 'session_alice');
  await ledger('submit', ask('session_eve'), eve);
  await assert.rejects(ledger('submit', ask('session_alice_2'), alice), { code: 'SERVICE_BUSY' });
  await answer(second.tasks[0].taskId, 'session_bob');

  // The switch: no new request, and the host is given no further work. Reading stays.
  await service('setServiceOnline', { online: false });
  await assert.rejects(ledger('submit', ask('session_bob'), bob), { code: 'SERVICE_DISABLED' });
  const waiting = (await db.collection(`services/${serviceId}/tasks`).where('state', '==', 'queued').get()).docs[0].id;
  await assert.rejects(ledger('startTask', { ...host, taskId: waiting, expectedLastChangeSeq: 1 }, publisher), { code: 'SERVICE_DISABLED' });
  assert.equal((await service('getService', {}, bob)).availability, 'disabled');
  assert.equal((await read('sync', { conversationId: 'session_bob', after: 0 }, bob)).messages.length, 2);
  await service('setServiceOnline', { online: true });

  // The per-person daily quota is the ledger's, counted for this scope alone.
  now += 600000;
  await ledger('heartbeatDeployment', { ...host, ready: true }, publisher);
  for (let i = 0; i < 2; i++) {
    const next = await ledger('submit', ask('session_bob'), bob);
    await answer(next.tasks[0].taskId, 'session_bob');
  }
  await assert.rejects(ledger('submit', ask('session_bob'), bob), { code: 'REQUEST_QUOTA_EXCEEDED' });
  const view = await service('getService', {}, bob);
  assert.equal(view.availability, 'user_quota_exhausted');
  assert.equal(view.limits.userDailyLeft, 0);
  assert.equal((await service('getService', {}, alice)).availability, 'available');
  await service('leaveService', {}, bob);
  const reentered = await service('enterService', { acknowledged: true }, bob);
  assert.equal(reentered.generation, 2);
  assert.equal(reentered.service.limits.userDailyLeft, 0);
  await assert.rejects(ledger('submit', ask('session_bob'), bob, reentered.generation), { code: 'REQUEST_QUOTA_EXCEEDED' });
});

test('withdrawn services cannot hide active publications or reduce their count', options, async () => {
  const collection = db.collection('services'), records = db.batch();
  for (let i = 0; i < 45; i++) records.set(collection.doc(`s_archive_${i.toString().padStart(2, '0')}`),
    { publisher: publisher.uid, state: 'withdrawn' });
  for (let i = 0; i < 20; i++) {
    const serviceId = `s_published_${i.toString().padStart(2, '0')}`;
    records.set(collection.doc(serviceId), { serviceId, publisher: publisher.uid, state: 'active' });
  }
  await records.commit();
  assert.equal((await service('listServices')).published.length, 20);
  await assert.rejects(service('createService', definition()), { code: 'SERVICE_LIMIT' });
  await collection.doc('s_published_00').update({ state: 'withdrawn' });
  assert.equal((await service('createService', definition())).state, 'active');
  assert.equal((await service('listServices')).published.length, 20);
});

test('a Hosted result document is readable with the reply by its current caller and publisher', options, async () => {
  await online();
  const generation = await enter(alice);
  await enter(bob);
  const submitted = await ledger('submit', ask('session_alice'), alice, generation);
  const document = { title: 'Travel guide', body: 'Check passport validity before booking.\n'.repeat(500).trim() };
  const delivered = await answer(submitted.tasks[0].taskId, 'session_alice', 'The full guide is attached.', document);
  const transcript = await read('sync', { conversationId: 'session_alice', after: 0 }, alice, generation);
  assert.equal(transcript.messages.find(message => message.id === delivered.replyId)?.artifactId, delivered.artifactId);
  for (const actor of [alice, publisher]) {
    assert.deepEqual((await ledger('readArtifact', { artifactId: delivered.artifactId }, actor)).document, document);
  }
  await assert.rejects(ledger('readArtifact', { artifactId: delivered.artifactId }, bob), { code: 'ARTIFACT_READ_REQUIRED' });
  await service('leaveService', {}, alice);
  await assert.rejects(ledger('readArtifact', { artifactId: delivered.artifactId }, alice, generation), { code: 'SERVICE_ENTRY_REQUIRED' });
  const again = await enter(alice);
  await assert.rejects(ledger('readArtifact', { artifactId: delivered.artifactId }, alice, again), { code: 'ARTIFACT_READ_REQUIRED' });
});

test('an interrupted Hosted audience cleanup resumes and the revoked reservation releases capacity immediately', options, async () => {
  await online({ limits: { userConcurrent: 1, serviceConcurrent: 1 } });
  await enter(alice);
  await enter(bob);
  const waiting = await ledger('submit', ask('session_alice'), alice);
  const root = db.doc(`services/${serviceId}`), job = root.collection('maintenance').doc('audience');
  const otherMembers = db.batch();
  for (let index = 0; index < 100; index++) {
    const uid = `abandoned_${String(index).padStart(3, '0')}`;
    otherMembers.set(root.collection('members').doc(uid), { role: 'member', generation: 1, enteredAt: now });
  }
  await otherMembers.commit();
  const sweep = services.sweepPage.bind(services);
  services.sweepPage = async () => { throw new Error('interrupted'); };
  const { revision } = await service('getService');
  const narrowed = await service('updateService', { expectedRevision: revision, audience: { mode: 'users', uids: ['bob'] } });
  services.sweepPage = sweep;
  const page = { revision: narrowed.revision, page: 0 };
  assert.deepEqual((await job.get()).data(), page);
  assert.ok((await root.collection('members').doc(alice.uid).get()).exists);
  await assert.rejects(ledger('startTask', { ...host, taskId: waiting.tasks[0].taskId, expectedLastChangeSeq: waiting.changeSeq }, publisher), { code: 'TASK_REVOKED' });
  const accepted = await ledger('submit', ask('session_bob'), bob);
  assert.equal(accepted.tasks.length, 1);
  assert.equal(await sweep(root, page), true);
  const nextPage = { ...page, page: 1 };
  assert.equal(await sweep(root, page), false, 'a replay from the first page cannot advance the job');
  assert.deepEqual((await job.get()).data(), nextPage);
  assert.ok((await root.collection('members').doc(alice.uid).get()).exists);
  assert.equal(await sweep(root, nextPage), false);
  assert.equal((await job.get()).exists, false);
  assert.equal((await root.collection('members').doc(alice.uid).get()).exists, false);
  assert.equal((await root.collection('members').doc(bob.uid).get()).exists, true);
  await answer(accepted.tasks[0].taskId, 'session_bob');
});

test('service: narrowing the audience ends access and what was waiting; coming back is a new entitlement', options, async () => {
  await online({ audience: { mode: 'users', uids: ['alice', 'bob'] } });
  // To anyone the audience does not name, the service does not exist.
  await assert.rejects(service('getService', {}, eve), { code: 'NOT_FOUND' });
  await assert.rejects(service('enterService', { acknowledged: true }, eve), { code: 'NOT_FOUND' });
  await assert.rejects(read('list', {}, eve), { code: 'NOT_FOUND' });
  await enter(alice); await enter(bob);
  const waiting = await ledger('submit', ask('session_alice'), alice);

  const current = await service('getService');
  await assert.rejects(service('updateService', { expectedRevision: current.revision + 5, audience: { mode: 'users', uids: ['bob'] } }), { code: 'SERVICE_REVISION_CONFLICT' });
  await assert.rejects(service('updateService', { expectedRevision: current.revision, audience: { mode: 'users', uids: ['bob'] } }, alice), { code: 'PUBLISHER_REQUIRED' });
  const narrowed = await service('updateService', { expectedRevision: current.revision, audience: { mode: 'users', uids: ['bob'] } });
  assert.equal(narrowed.sweep, undefined);
  // Alice's old page and old generation get nothing: no reading, no asking, no entering.
  await assert.rejects(read('sync', { conversationId: 'session_alice', after: 0 }, alice), { code: 'NOT_FOUND' });
  await assert.rejects(ledger('submit', ask('session_alice'), alice), { code: 'NOT_FOUND' });
  await assert.rejects(service('getService', {}, alice), { code: 'NOT_FOUND' });
  assert.deepEqual((await service('listServices', {}, alice)).entered, []);
  // What she had waiting is not started for her.
  await assert.rejects(ledger('startTask', { ...host, taskId: waiting.tasks[0].taskId, expectedLastChangeSeq: waiting.changeSeq }, publisher), { code: 'TASK_REVOKED' });
  // Bob is untouched.
  const kept = await ledger('submit', ask('session_bob'), bob);
  await answer(kept.tasks[0].taskId, 'session_bob');

  // Named again, she enters anew: a new generation, and the old one is stale.
  const reopened = await service('updateService', { expectedRevision: narrowed.revision, audience: { mode: 'public' } });
  assert.equal(reopened.audience.mode, 'public');
  await assert.rejects(ledger('submit', ask('session_alice'), alice), { code: 'SERVICE_ENTRY_REQUIRED' });
  const again = await service('enterService', { acknowledged: true }, alice);
  assert.equal(again.generation, 2);
  await assert.rejects(ledger('submit', ask('session_alice'), alice, 1), { code: 'STALE_MEMBERSHIP' });
  await ledger('submit', ask('session_alice'), alice, 2);

  // Leaving is the caller's own way out; public to named people removes everyone not named.
  assert.deepEqual(await service('leaveService', {}, bob), { left: true });
  await assert.rejects(read('list', {}, bob), { code: 'SERVICE_ENTRY_REQUIRED' });
  await enter(eve);
  await service('updateService', { expectedRevision: reopened.revision, audience: { mode: 'users', uids: ['eve'] } });
  assert.deepEqual((await db.collection(`services/${serviceId}/members`).get()).docs.map(doc => doc.id).sort(), ['eve', 'publisher']);
});

test('service: a committed audience restriction immediately fences old permits and survives an interrupted sweep', options, async () => {
  await online();
  await enter(alice);
  await enter(bob);
  const { tasks: [task], changeSeq } = await ledger('submit', ask('session_alice'), alice);
  const started = await ledger('startTask', { ...host, taskId: task.taskId, expectedLastChangeSeq: changeSeq }, publisher);
  const proof = { ...host, taskId: task.taskId, permitId: started.permitId };
  assert.deepEqual(await ledger('checkTask', proof, publisher), { active: true });
  const original = services.sweepPage.bind(services);
  services.sweepPage = async () => { throw new Error('interrupted audience cleanup'); };
  const prior = await service('getService');
  const restricted = await service('updateService', { expectedRevision: prior.revision, audience: { mode: 'users', uids: [bob.uid] } });
  assert.equal(restricted.revision, prior.revision + 1);
  assert.equal((await db.doc(`services/${serviceId}/members/${alice.uid}`).get()).exists, true);
  await assert.rejects(ledger('checkTask', proof, publisher), { code: 'TASK_REVOKED' });
  await assert.rejects(ledger('validateTask', { ...proof, expectedLastChangeSeq: changeSeq }, publisher), { code: 'TASK_REVOKED' });
  await assert.rejects(ledger('completeTask', { ...proof, outcome: 'completed', text: 'Fixture reply', finishedAt: now,
    inputGrantIds: started.inputs.map(grant => grant.grantId), outputAudience: { mode: 'published_inputs' }, usage: { status: 'missing' } },
    publisher), { code: 'TASK_REVOKED' });
  await assert.rejects(service('updateService', { expectedRevision: prior.revision + 1, audience: { mode: 'public' } }), /interrupted audience cleanup/);
  assert.deepEqual((await service('getService')).audience, { mode: 'users', uids: [bob.uid] });
  services.sweepPage = original;
  await service('updateService', { expectedRevision: prior.revision + 1, audience: { mode: 'public' } });
  assert.equal((await service('enterService', { acknowledged: true }, alice)).generation, 2);
  assert.equal((await service('enterService', { acknowledged: true }, bob)).generation, 1);
  await assert.rejects(ledger('checkTask', proof, publisher), { code: 'TASK_REVOKED' });
});

test('service: withdrawing ends it for everyone; a report goes to the platform and not to the publisher', options, async () => {
  await online();
  await enter(alice);
  const receipt = await ledger('submit', ask('session_alice'), alice);
  await answer(receipt.tasks[0].taskId, 'session_alice');

  const report = { reportId: 'report_0001', reason: 'deceptive', text: 'It claimed to be a travel agency.', sessionId: 'session_alice' };
  assert.deepEqual(await service('reportService', report, alice), { reported: true });
  assert.deepEqual(await service('reportService', report, alice), { reported: true });
  await assert.rejects(service('reportService', { ...report, text: 'Something else' }, alice), { code: 'REPORT_ID_CONFLICT' });
  // A session can be named only by the person whose session it is.
  await assert.rejects(service('reportService', { ...report, reportId: 'report_bob01' }, bob), { code: 'CONVERSATION_REQUIRED' });
  const stored = (await db.collection('serviceReports').get()).docs.map(doc => doc.data());
  assert.equal(stored.length, 1);
  assert.equal(stored[0].reporter, 'alice');
  assert.equal(stored[0].publisher, 'publisher');
  // Nothing the publisher can ask for carries a report or who made it.
  assert.equal(JSON.stringify([await service('getService'), await service('listServices')]).includes('report'), false);
  for (let i = 2; i <= 5; i++) await service('reportService', { reportId: `report_000${i}`, reason: 'spam', text: '' }, alice);
  await assert.rejects(service('reportService', { reportId: 'report_0006', reason: 'spam', text: '' }, alice), { code: 'REPORT_LIMIT' });

  await assert.rejects(service('withdrawService', {}, alice), { code: 'PUBLISHER_REQUIRED' });
  assert.equal((await service('withdrawService')).state, 'withdrawn');
  await assert.rejects(ledger('submit', ask('session_alice'), alice), { code: 'SERVICE_WITHDRAWN' });
  await assert.rejects(read('sync', { conversationId: 'session_alice', after: 0 }, alice), { code: 'SERVICE_WITHDRAWN' });
  await assert.rejects(ledger('heartbeatDeployment', { ...host, ready: true }, publisher), { code: 'SERVICE_WITHDRAWN' });
  await assert.rejects(service('setServiceOnline', { online: true }), { code: 'SERVICE_WITHDRAWN' });
  await assert.rejects(service('enterService', { acknowledged: true }, bob), { code: 'SERVICE_WITHDRAWN' });
  assert.equal((await service('getService', {}, alice)).availability, 'withdrawn');
  assert.deepEqual((await service('listServices', {}, alice)).entered, []);
  // A report can still be made about a service that is gone.
  assert.deepEqual(await service('reportService', { reportId: 'report_late1', reason: 'other', text: 'Withdrawn after complaints.' }, bob), { reported: true });
});

test('service: the HTTP API takes service commands at /v1/services and answers with the service\'s own codes', options, async () => {
  await online();
  const handler = createTeamsHandler({ store: new TeamsStore(db, () => now), verifyToken: async token => ({ uid: token, name: token }),
    createCustomToken: async () => 'unused', origins: [] });
  const post = async (path, token, body) => {
    const response = await handler(new Request(`https://teams.internal${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
    return { status: response.status, body: await response.json() };
  };
  assert.equal((await post('/v1/services', 'alice', { action: 'getService', serviceId })).body.availability, 'available');
  assert.deepEqual(await post('/v1/services', 'alice', { action: 'getService', serviceId: 's_missing_0001' }), { status: 404, body: { error: { code: 'NOT_FOUND' } } });
  assert.deepEqual(await post('/v1/services', 'alice', { action: 'setServiceOnline', serviceId, online: false }), { status: 403, body: { error: { code: 'PUBLISHER_REQUIRED' } } });
  assert.equal((await post('/v1/services', 'alice', { action: 'enterService', serviceId, acknowledged: true })).body.generation, 1);
  assert.deepEqual(await post('/v1/teams/messages', 'alice', { schemaVersion: 1, commandId: 'command_http01', serviceId, generation: 1, action: 'listSharedBots', payload: {} }),
    { status: 403, body: { error: { code: 'SERVICE_SCOPE_UNSUPPORTED' } } });
  assert.equal((await post('/v1/teams/messages', 'alice', { action: 'list', serviceId, generation: 1 })).status, 200);
  assert.equal((await post('/v1/services', 'alice', { action: 'enterService', serviceId })).status, 400);
});

test('noticeMessage uses service membership, session readers and the current generation', options, async () => {
  await online();
  const generation = await enter(alice);
  await enter(bob);
  const input = ask('session_alice');
  await ledger('submit', input, alice, generation);
  const target = { conversationId: input.conversationId, messageId: input.messageId, seq: 1 };
  assert.deepEqual((await read('noticeMessage', target, alice, generation)).messages.map(m => m.text), [input.text]);
  assert.deepEqual((await read('noticeMessage', { ...target, seq: 2 }, alice, generation)).messages, []);
  await assert.rejects(read('noticeMessage', target, bob), { code: 'CONVERSATION_REQUIRED' });
  await assert.rejects(read('noticeMessage', target, alice, generation + 1), { code: 'STALE_MEMBERSHIP' });
  await service('withdrawService');
  await assert.rejects(read('noticeMessage', target, alice, generation), { code: 'SERVICE_WITHDRAWN' });
});
