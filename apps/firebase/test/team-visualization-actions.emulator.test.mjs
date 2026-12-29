import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, test } from 'node:test';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { createTeamVisualizations } from '../src/team-visualizations.mjs';
import { createVisualizationActions } from '../src/team-visualization-actions.mjs';
import { key } from '../src/team-visualization-contract.mjs';
import { SharedBotsStore } from '../src/shared-bots.mjs';

const emulator = process.env.FIRESTORE_EMULATOR_HOST;
let app, db;
before(() => {
  if (!emulator) return;
  assert.match(emulator, /^(localhost|127\.0\.0\.1):\d+$/u);
  app = initializeApp({ projectId: 'demo-lingxi-teams-t0' }, 'visualization-actions');
  db = getFirestore(app);
});
after(async () => { if (app) await deleteApp(app); });

async function fixture(t, otherTool) {
  const teamId = 't' + randomUUID().replaceAll('-', '');
  const conversationId = 'orders', owner = { uid: 'owner' }, member = { uid: 'editor' }, reader = { uid: 'viewer' };
  const dataset = 'd' + teamId, grant = 'approved', alias = 'orderDatabase', version = '2'.repeat(64);
  const message = 'viz_' + teamId;
  const team = db.doc('teams/' + teamId);
  const conversation = team.collection('conversations').doc(conversationId);
  const data = db.doc('datasetV2/' + dataset);
  const approval = data.collection('grants').doc(grant);
  const publication = db.doc(`teamVisualizations/${message}/versions/${version}`);
  const location = { teamId, conversationId, generation: 1, version, message, alias };
  const destination = { team: teamId, conversation: conversationId };
  const policy = { teamId, conversationId, owner: owner.uid, appId: 'approvedApp', releaseDigest: '3'.repeat(64),
    dataset, grant, alias, tool: 'app_' + '4'.repeat(64), revisionField: 'review_revision', fields: ['review_status', 'review_note'] };
  const reference = { kind: 'dataset', dataset };
  const author = { kind: 'user', uid: owner.uid };
  const audience = { [owner.uid]: 1, [member.uid]: 1, [reader.uid]: 1 };
  const dbRef = data.collection('grants').doc(grant);
  const scope = { teamId, conversationId, appId: policy.appId, releaseDigest: policy.releaseDigest };
  let now = 1_800_000_000_000;
  let reads = 0;
  const worker = { ...scope, action: 'claimAppAction' };
  const service = createTeamVisualizations({ db, bucket: {}, enableAppActions: true, appActionPolicies: JSON.stringify(
    otherTool ? [policy, { ...policy, alias: 'otherOrders', tool: otherTool }] : [policy]
  ), clock: () => now,
    async core(token, command) {
      assert.equal(command.command.request.action, 'read');
      reads++;
      const request = command.command.request;
      return { access: token === reader.uid ? 'live' : 'edit', schemaVersion: 1,
        data: { records: [{ reference: { record: request.record, revision: 2 }, partition: 'east', archived: false,
          value: { review_status: 'open', review_note: '', review_revision: 7 } }] } };
    } });
  t.after(async () => {
    await Promise.all([db.recursiveDelete(team), db.recursiveDelete(data), db.recursiveDelete(publication.parent.parent)]);
  });
  const source = 'source';
  await Promise.all([
    team.set({ state: 'active', kind: 'team' }),
    ...[owner, member, reader].map(person => team.collection('members').doc(person.uid).set({ generation: 1, role: person === owner ? 'owner' : 'member' })),
    conversation.set({ kind: 'channel', memberUids: Object.keys(audience), channelMemberGenerations: { 'user:owner': 1, 'user:editor': 1, 'user:viewer': 1 }, participants: ['user:owner', 'user:editor', 'user:viewer'] }),
    conversation.collection('messages').doc(source).set({ author, resourceRef: reference, resourceGrant: grant }),
    conversation.collection('messages').doc(message).set({ author, kind: 'visualization',
      visualization: { reference: { kind: 'pageVersion', page: message, version }, title: 'Review orders',
        bindings: [{ alias, reference, mode: 'edit', grant }] } }),
    data.set({ deleted: false, owner: { kind: 'user', id: owner.uid } }),
    dbRef.set({ status: 'active', issuer: owner.uid, mode: 'edit', destination, audience, message: source, reference,
      projection: { fields: ['review_revision', 'review_status', 'review_note'], partitions: ['east'] } }),
    publication.set({ uid: owner.uid, destination, message, version, status: 'active', audience,
      channelReaders: { [owner.uid]: 1, [member.uid]: 1, [reader.uid]: 1 },
      channelAuthorUid: owner.uid, channelGeneration: 1, channelMode: 'chat', title: 'Review orders',
      appActions: { [alias]: key(policy) } }),
  ]);
  const execute = (user, body) => service.execute(user, user.uid, body);
  const patch = (user = member, fields = {}, operation = 'review1') => execute(user, {
    action: 'data', ...location, operation, request: { action: 'patch', record: 'order_7', expectedRevision: 2,
      schemaVersion: 1, partition: 'east', changes: { review_status: 'accepted', review_note: 'checked' }, ...fields },
  });
  const finish = (job, lease, result) => execute(owner, { ...scope, action: 'finishAppAction', job, lease, result });
  const claim = (user = owner, args = {}) => execute(user, { ...worker, ...args });
  const queue = conversation.collection('visualizationActions');
  async function queued() {
    for (let i = 0; i < 30; i++) {
      const docs = (await queue.limit(1).get()).docs;
      if (docs.length) return docs[0];
      await sleep(30);
    }
    throw new Error('The visualization did not enqueue an action');
  }
  return { owner, member, reader, claim, patch, finish, queued, approval, queue, conversation, publication, execute, location, worker, policy,
    get now() { return now; }, reads: () => reads, advance: ms => { now += ms; } };
}

test('a matching policy requires an internal opt-in, and never accepts inserts even when enabled', { skip: !emulator }, async t => {
  const f = await fixture(t);
  const api = createTeamVisualizations({ db, bucket: {}, appActionPolicies: JSON.stringify([f.policy]),
    core: async () => assert.fail('managed grants must not write directly') });
  const insert = { ...f.location, action: 'data', operation: 'add', request: {
    action: 'insert', value: { review_status: 'updated' }, schemaVersion: 1, partition: 'east',
  } };
  const call = body => api.execute(f.owner, f.owner.uid, body);
  await assert.rejects(call(f.worker), { code: 'DATA_ACCESS_REQUIRED' });
  await assert.rejects(call(insert), { code: 'DATA_ACCESS_REQUIRED' });
  await assert.rejects(f.execute(f.member, insert), { code: 'DATA_ACCESS_REQUIRED' });
  await f.publication.update({ appActions: FieldValue.delete() });
  await assert.rejects(call(insert), { code: 'DATA_ACCESS_REQUIRED' });
  assert.equal((await f.queue.count().get()).data().count, 0);
});

test('confirmed action uses the pinned Local App, the real actor and an idempotent operation', { skip: !emulator }, async t => {
  const f = await fixture(t);
  const awaiting = f.patch();
  const queued = await f.queued();
  await assert.rejects(f.claim(f.member), { code: 'DATA_ACCESS_REQUIRED' });
  await assert.rejects(f.claim(f.owner, { releaseDigest: '9'.repeat(64) }), { code: 'DATA_ACCESS_REQUIRED' });
  const { action } = await f.claim();
  assert.equal(action.job, queued.id);
  assert.equal(action.actor, f.member.uid);
  assert.equal(action.revision, 7);
  assert.deepEqual(action.changes, { review_status: 'accepted', review_note: 'checked' });
  assert.deepEqual(await f.claim(), { action: null });
  assert.deepEqual(await f.finish(action.job, action.lease, 'applied'), { status: 'applied' });
  const expected = { status: 'applied', operation: action.job };
  assert.deepEqual(await awaiting, expected);
  assert.deepEqual(await f.patch(), expected);
  assert.equal(f.reads(), 1);
  await assert.rejects(f.patch(f.member, { changes: { review_status: 'hold' } }), { code: 'DATA_CONFLICT' });
  assert.equal((await f.queue.count().get()).data().count, 1);
});

test('tool-scoped leases never block a second tool on the same app release', { skip: !emulator }, async t => {
  const other = 'app_' + 'a'.repeat(64), f = await fixture(t, other);
  const waiting = f.patch(), job = await f.queued();
  await assert.rejects(f.claim(), { code: 'INVALID_DATA_REQUEST' });
  await assert.rejects(f.claim(f.owner, { tool: 'unknown' }), { code: 'DATA_ACCESS_REQUIRED' });
  assert.deepEqual(await f.claim(f.owner, { tool: other }), { action: null });
  assert.equal((await job.ref.get()).get('lease'), undefined);
  const { action } = await f.claim(f.owner, { tool: f.policy.tool });
  assert.equal(action.tool, f.policy.tool);
  assert.equal(action.job, job.id);
  await f.finish(action.job, action.lease, 'applied');
  assert.deepEqual(await waiting, { status: 'applied', operation: job.id });
});

test('read-only and unbound writes never enter the action queue', { skip: !emulator }, async t => {
  const f = await fixture(t);
  await assert.rejects(f.patch(f.reader), { code: 'DATA_ACCESS_REQUIRED' });
  await assert.rejects(f.patch({ uid: 'outside' }), { code: 'DATA_ACCESS_REQUIRED' });
  await assert.rejects(f.patch(f.member, { changes: { total: '4.99' } }), { code: 'DATA_ACCESS_REQUIRED' });
  await assert.rejects(f.patch(f.member, { partition: 'west' }), { code: 'DATA_ACCESS_REQUIRED' });
  await assert.rejects(f.patch(f.member, { expectedRevision: 1 }), { code: 'DATA_CONFLICT' });
  assert.equal((await f.queue.count().get()).data().count, 0);
});

test('revocation fences queued operations before the Local App receives data', { skip: !emulator }, async t => {
  const f = await fixture(t);
  const denied = assert.rejects(f.patch(), { code: 'DATA_ACCESS_REQUIRED' });
  const item = await f.queued();
  await f.approval.update({ status: 'revoked' });
  assert.deepEqual(await f.claim(), { action: null });
  await denied;
  assert.equal((await item.ref.get()).data().result, 'rejected');
});

test('a lost tool response retries with the same operation and a fresh claim', { skip: !emulator }, async t => {
  const f = await fixture(t);
  const waiting = assert.rejects(f.patch(), { code: 'DATA_CONFLICT' });
  await f.queued();
  const first = (await f.claim()).action;
  f.advance(26_000);
  const second = (await f.claim()).action;
  assert.equal(first.job, second.job);
  assert.notEqual(first.lease, second.lease);
  await assert.rejects(f.finish(first.job, first.lease, 'applied'), { code: 'DATA_CONFLICT' });
  assert.deepEqual(await f.finish(second.job, second.lease, 'conflict'), { status: 'conflict', code: 'DATA_CONFLICT' });
  await waiting;
});

test('a scheduled card needs the approved scope and every current member generation', async t => {
  const env = 'TEAM_BOT_VISUALIZATION_EDIT_CHANNELS';
  const prior = process.env[env];
  t.after(() => { if (prior === undefined) delete process.env[env]; else process.env[env] = prior; });
  const owner = { uid: 'owner', generation: 1 }, member = { uid: 'member', generation: 1 };
  const people = [owner, member];
  const team = { id: 'report_team', collection: name => ({
    doc: id => ({ id, path: `teams/report_team/${name}/${id}` })
  }) };
  const chat = { kind: 'channel', memberUids: people.map(person => person.uid),
    channelMemberGenerations: { 'user:owner': 1, 'user:member': 1 }, participants: ['user:owner', 'user:member', 'shared_bot:report_bot'] };
  const task = { conversationId: 'report_chat', requester: owner, sharedBotId: 'report_bot', botRevision: 1,
    inputGrantIds: [], scheduledOccurrence: {}, channelInputAudience: { readers: people, channelReaders: people } };
  const bot = { identity: { schemaVersion: 1, teamId: team.id, sharedBotId: task.sharedBotId, activeDeploymentId: 'report_deployment',
    maintainer: owner, revision: 1, state: 'published', usePolicy: { mode: 'all' } }, grants: [] };
  const current = new Map(people.map(person => [person.uid, person]));
  const tx = { getAll: async (...refs) => refs.map(ref => ({
    ref, id: ref.id, exists: current.has(ref.id), data: () => current.get(ref.id)
  })) };
  const store = new SharedBotsStore();
  store.validateTask = async () => ({ data: () => chat });
  store.sourceWatermarkCurrent = async () => true;
  const check = () => store.outputGate(tx, team, task, bot, { inputGrantIds: task.inputGrantIds, outputAudience: { mode: 'published_inputs' } });
  process.env[env] = '*';
  assert.equal((await check()).visualization, false);
  process.env[env] = 'report_team/report_chat';
  const approved = await check();
  assert.equal(approved.visualization, true);
  assert.equal(approved.restricted, true);
  current.set(member.uid, { ...member, generation: 2 });
  assert.equal((await check()).visualization, false);
  current.set(member.uid, member);
  chat.channelMemberGenerations['user:member'] = 2;
  assert.equal((await check()).visualization, false);
  chat.channelMemberGenerations['user:member'] = 1;
  current.delete(member.uid);
  assert.equal((await check()).visualization, false);
  current.set(member.uid, member);
  const later = { uid: 'later', generation: 1 };
  current.set(later.uid, later);
  chat.memberUids.push(later.uid);
  chat.participants.push('user:later');
  assert.equal((await check()).visualization, false);
});

test('leaving and rejoining a channel invalidates the original visualization generation', { skip: !emulator }, async t => {
  const f = await fixture(t);
  await f.conversation.update({ 'channelMemberGenerations.user:editor': 2 });
  await assert.rejects(f.patch(), { code: 'DATA_ACCESS_REQUIRED' });
  assert.equal(f.reads(), 0);
  assert.equal((await f.queue.count().get()).data().count, 0);
});

test('a legacy channel author cannot queue a write without an explicit reader generation', { skip: !emulator }, async t => {
  const f = await fixture(t);
  await f.publication.update({ channelReaders: FieldValue.delete() });
  await assert.rejects(f.patch(f.owner), { code: 'DATA_ACCESS_REQUIRED' });
  assert.equal(f.reads(), 0);
  assert.equal((await f.queue.count().get()).data().count, 0);
});

test('claim scopes old policy-only jobs before limiting and rechecks competing leases', { skip: !emulator }, async t => {
  const f = await fixture(t);
  const offline = { ...f.policy, alias: 'offlineOrders', owner: 'away', appId: 'other' };
  const alternatives = Array.from({ length: 31 }, (_, i) => ({ ...f.policy, alias: 'extra' + i }));
  const policies = JSON.stringify([offline, ...alternatives, f.policy]);
  const job = { deadline: f.now + 5000, actor: f.member.uid, changes: { review_note: 'ok' }, location: {
    teamId: f.policy.teamId, conversationId: f.policy.conversationId, alias: f.policy.alias },
    record: 'row', partition: 'east', revision: 1, availableAt: f.now - 10 };
  const batch = db.batch();
  for (let i = 0; i < 32; i++) batch.set(f.queue.doc('away_' + i), { ...job, policy: key(offline) });
  batch.set(f.queue.doc('old'), { ...job, policy: key(f.policy), availableAt: f.now });
  batch.set(f.queue.doc('expired'), { ...job, policy: key(f.policy), deadline: f.now });
  batch.set(f.queue.doc('removed'), { ...job, policy: 'removed-policy' });
  await batch.commit();
  const reads = [];
  const tracked = { doc: path => db.doc(path), collectionGroup: name => db.collectionGroup(name),
    runTransaction: fn => db.runTransaction(tx => fn({
      get: ref => { reads.push(ref.id); return tx.get(ref); },
      update: (...args) => tx.update(...args),
    })) };
  const service = createVisualizationActions({ db: tracked, policies, clock: () => f.now });
  const claim = () => service.claim(f.worker, f.owner, async () => ({
    row: { appActions: { [f.policy.alias]: key(f.policy) } },
    descriptor: { bindings: [{ mode: 'edit', alias: f.policy.alias, grant: f.policy.grant,
      reference: { kind: 'dataset', dataset: f.policy.dataset } }] },
  }));
  const won = (await Promise.all([claim(), claim()])).filter(result => result.action);
  assert.equal(won.length, 1);
  assert.equal(won[0].action.job, 'old');
  assert.ok(reads.every(id => ['old', 'expired'].includes(id)));
  assert.equal((await f.queue.doc('expired').get()).data().result, 'rejected');
  await service.sweep();
  assert.equal((await f.queue.doc('removed').get()).data().result, 'rejected');
  assert.equal((await f.queue.doc('away_0').get()).data().result, undefined);
  assert.equal((await f.queue.doc('old').get()).data().lease, won[0].action.lease);
});
