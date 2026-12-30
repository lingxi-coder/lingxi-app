import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { initializeTestEnvironment, assertFails } from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc } from 'firebase/firestore';
import { TeamsStore, createTeamsHandler } from '../src/teams.mjs';
import { teamDirectId } from '../src/team-conversations.mjs';
import { TeamMessagesStore } from '../src/team-messages.mjs';
import { createTeamVisualizations } from '../src/team-visualizations.mjs';
import { reservationMs } from '../src/team-visualization-storage.mjs';
import { maxPackageBytes } from '../src/team-visualization-contract.mjs';
import { markupPackage, putFixtureParts } from './visualization-fixture.mjs';
import { InboxStore } from '../src/inbox-store.mjs';
import { createDatasetPages } from '../src/dataset-pages.mjs';
import { deliverDatasetTaskOutput } from '../src/dataset-task-delivery.mjs';
import { createDatasetGateway } from '../src/dataset-product.mjs';
import { DATA_CONTRACT_SHA256, DATA_PROTOCOL_VERSION } from '../src/dataset-resource.mjs';

const options = { skip: !process.env.FIRESTORE_EMULATOR_HOST, timeout: 60000 };
const projectId = 'demo-lingxi-teams-t0', teamId = 'messages-team', conversationId = 'messages-chat';
const owner = { uid: 'owner', name: 'Owner' }, alice = { uid: 'alice', name: 'Alice' }, hidden = { uid: 'hidden', name: 'Hidden' };
let app, db, environment, teams, messages, now;
const scope = { teamId, generation: 1, conversationId };
const command = (change = {}) => ({ action: 'mutate', ...scope, messageId: 'message01', changeId: 'change001', operation: 'create', text: 'Synthetic message', ...change });
const execute = (value, actor = owner) => messages.execute(actor, value);
const sync = (after = 0, actor = alice, override = {}) => execute({ action: 'sync', ...scope, after, ...override }, actor);
const conversationRef = () => db.doc(`teams/${teamId}/conversations/${conversationId}`);
const pointer = async () => (await conversationRef().get()).data().lastMessage;
const stored = async id => (await conversationRef().collection('messages').doc(id).get()).data();
const points = value => Array.from(value).length;
before(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) return;
  const [host, port] = process.env.FIRESTORE_EMULATOR_HOST.split(':'); assert.ok(['127.0.0.1', 'localhost'].includes(host));
  environment = await initializeTestEnvironment({ projectId, firestore: { host, port: Number(port), rules: readFileSync(new URL('../../../infra/firebase/firestore.default.rules', import.meta.url), 'utf8') } });
  app = initializeApp({ projectId }, 'teams-message-tests'); db = getFirestore(app);
});
beforeEach(async () => {
  if (!environment) return;
  await environment.clearFirestore(); now = Date.now(); teams = new TeamsStore(db, () => now); messages = new TeamMessagesStore(db, () => now);
  await teams.execute(owner, { action: 'create', teamId, name: 'Synthetic message team' });
  const { code } = await teams.execute(owner, { action: 'invite', name: 'Fixture invitation', teamId, requestId: 'invite001', role: 'member', maxUses: 10, ttlSeconds: 3600 });
  for (const user of [alice, hidden]) await teams.execute(user, { action: 'join', code, requestId: `join-${user.uid}` });
  await execute({ action: 'create', ...scope, kind: 'group', title: 'Owner and Alice', participantUids: ['owner', 'alice'] });
});
after(async () => { await environment?.cleanup(); await db?.terminate(); if (app) await deleteApp(app); });

test('moderation stops disallowed edits without changing the last message and never blocks a recall', options, async () => {
  await execute(command());
  const edit = command({ operation: 'edit', text: 'generate a nude deepfake', changeId: 'edit00001' });
  await assert.rejects(execute(edit), { code: 'CONTENT_BLOCKED' });
  assert.equal((await stored('message01')).text, 'Synthetic message');
  await execute(command({ operation: 'recall', text: '', changeId: 'recall001' }));
  assert.equal((await stored('message01')).recalled, true);
});

test('channel creation retry requires current channel membership', options, async () => {
  const create = { action: 'create', ...scope, conversationId: 'channel-retry', kind: 'channel',
    title: 'Retry', participantUids: [owner.uid, alice.uid] };
  const first = await execute(create);
  assert.deepEqual(await execute(create), first);
  await db.doc(`teams/${teamId}/conversations/${create.conversationId}`).update({
    memberUids: [alice.uid], participants: ['user:alice'], lastSeq: 42,
  });
  await assert.rejects(execute(create), { status: 403, code: 'CONVERSATION_REQUIRED' });
});

test('neither participant can create a private chat in an ordinary team', options, async () => {
  const open = (actor, peer, proposed) => execute({ action: 'create', ...scope, kind: 'dm',
    conversationId: proposed, title: peer.name, participantUids: [actor.uid, peer.uid] }, actor);
  await Promise.all([
    assert.rejects(open(alice, hidden, 'proposed-left'), { status: 403, code: 'FRIEND_REQUIRED' }),
    assert.rejects(open(hidden, alice, 'proposed-right'), { status: 403, code: 'FRIEND_REQUIRED' }),
  ]);
  const rooms = db.collection(`teams/${teamId}/conversations`);
  assert.equal((await rooms.where('kind', '==', 'dm').get()).size, 0);
  const id = teamDirectId(teamId, alice.uid, hidden.uid);
  const reserved = { action: 'create', ...scope, conversationId: id, kind: 'channel', title: 'Other room', participantUids: [alice.uid, hidden.uid] };
  await assert.rejects(execute(reserved, alice), { status: 400 });
});

test('directory readStates batches only current member conversations and falls back to this generation’s read mark', options, async () => {
  const key = 'team:' + teamId + ':' + conversationId;
  const inbox = db.doc('users/alice/inbox/' + key);
  const projection = { ref: { kind: 'team', sourceId: teamId, conversationId, generation: 1 }, unreadCount: 4,
    sourceCursor: 12, readThrough: 7, sourceRevision: 13, stateRevision: 3, manualUnread: true, manualUnreadRevision: 1 };
  await inbox.set(projection);
  const request = { action: 'readStates', teamId, generation: 1, conversationIds: [conversationId, 'missing-chat', conversationId] };
  const { states } = await execute(request, alice);
  assert.equal(states.length, 1);
  assert.match(states[0].shard, /^(?:[0-9]|1[0-5])$/u);
  assert.deepEqual(states[0], { id: conversationId, shard: states[0].shard, lastReadSeq: 7, unreadCount: 4,
    manualUnread: true, manualUnreadRevision: 1, unreadSourceCursor: 12, unreadSourceRevision: 13, unreadStateRevision: 3 });
  await inbox.update({ 'ref.sourceId':'different-team' });
  assert.equal((await execute(request, alice)).states[0].personalMissing, true);
  await inbox.set(projection);
  await db.doc('users/hidden/inbox/' + key).set(projection);
  assert.deepEqual(await execute(request, hidden), { states: [] });
  await assert.rejects(execute({ ...request, generation: 2 }, alice), /STALE_MEMBERSHIP/);
  await assert.rejects(execute(request, { uid: 'nonmember' }), /MEMBERSHIP_REQUIRED/);
  await assert.rejects(execute({ ...request, conversationIds: Array(52).fill(conversationId) }, alice));
  await inbox.update({ 'ref.generation': 2 });
  await conversationRef().collection('reads').doc('alice').set({ generation: 1, lastReadSeq: 5 });
  assert.deepEqual((await execute(request, alice)).states, [{ id: conversationId, shard: states[0].shard, personalMissing: true, lastReadSeq: 5 }]);
  await conversationRef().collection('reads').doc('alice').update({ generation: 2 });
  assert.deepEqual((await execute(request, alice)).states, [{ id: conversationId, shard: states[0].shard, personalMissing: true, lastReadSeq: 0, unreadCount: 0 }]);
});

test('channel visualization publishes once with all grants, isolates viewer state and revokes on recall', options, async () => {
  const channel = { ...scope, conversationId: 'visualization-chat' };
  const destination = { team: teamId, conversation: channel.conversationId };
  await execute({ action: 'create', ...channel, kind: 'channel', title: 'Orders', participantUids: [owner.uid, alice.uid] });
  const path = `teams/${teamId}/conversations/${channel.conversationId}`;
  const blobs = new Map();
  let blockUpload = false;
  let onUpload;
  const bucket = { file(key) { return {
    async save(bytes, args) {
      assert.equal(args.preconditionOpts.ifGenerationMatch, 0);
      if (blockUpload) throw new Error('Temporary storage outage');
      if (blobs.has(key)) throw Object.assign(new Error('Exists'), { code: 412 });
      blobs.set(key, Buffer.from(bytes));
      await onUpload?.();
    },
    async download() { return [blobs.get(key)]; },
    async delete() { blobs.delete(key); },
  }; } };
  const orders = db.doc('datasetV2/orders');
  await orders.set({ owner: { kind: 'user', id: owner.uid }, deleted: false });
  let missing = true;
  let preparations = 0;
  const core = async (_token, data) => {
    const { command, dataset } = data;
    if (command.action === 'visualization') return { alias: command.alias, operation: data.operation };
    assert.equal(command.action, 'prepareShare');
    preparations++;
    const { share } = command;
    const grant = `grant_${share.visualization.binding}`;
    const reference = share.reference ?? { kind: 'dataset', dataset };
    if (!missing || share.mode !== 'pinned') {
      await db.doc(`datasetV2/${dataset}/grants/${grant}`).set({
        status: 'pending', destination, audience: { alice: 1, owner: 1 }, issuer: owner.uid,
        mode: share.mode, reference, message: share.visualization.message,
        visualization: share.visualization, textDigest: share.textDigest, parent: data.via ?? null,
      });
    }
    return { grant, reference, messageId: share.visualization.message };
  };
  const service = createTeamVisualizations({ db, bucket, core, channels: `${teamId}/${channel.conversationId}`, clock: () => now });
  const usage = async () => (await db.doc(`teams/${teamId}/privateSettings/visualizations`).get()).data().bytes;
  const call = (value, actor = owner) => service.execute(actor, 'test-token', { ...channel, ...value });
  const sample = markupPackage('Sales chart', '<p>Orders</p>');
  const publish = async input => {
    const plan = await call({ ...input, stage: 'prepare' });
    if (plan.status !== 'uploading') return plan;
    await putFixtureParts(plan, sample.chunks, call);
    return call({ ...input, stage: 'commit' });
  };
  await assert.rejects(call({ action: 'audience' }, hidden), { code: 'DATA_ACCESS_REQUIRED' });
  const { audienceDigest } = await call({ action: 'audience' });
  const publication = { action: 'publish', operation: 'share_orders', audienceDigest,
    package: sample.package,
    bindings: [
      { kind: 'share', dataset: 'orders', alias: 'live', mode: 'edit' },
      { kind: 'share', dataset: 'orders', alias: 'pinned', mode: 'pinned',
        reference: { kind: 'snapshot', dataset: 'orders', snapshot: 'month-end' } },
    ],
  };
  await assert.rejects(publish(publication), { code: 'DATA_SHARE_CHANGED' });
  assert.equal((await db.collection(path + '/messages').get()).size, 0);
  assert.equal(blobs.size, 0);
  missing = false;
  const datasetTeam = db.collection('teams').doc('visualization-data-owner');
  const datasetMember = datasetTeam.collection('members').doc(owner.uid);
  await datasetTeam.set({ state: 'active', kind: 'ordinary' });
  await orders.update({ owner: { kind: 'team', id: datasetTeam.id } });
  await datasetMember.set({ role: 'admin', generation: 1, duties: ['manageInvites'] });
  await assert.rejects(publish(publication), { code: 'DATA_SHARE_CHANGED' });
  await datasetMember.update({ role: 'owner' });
  const before = preparations;
  const reserved = await call({ ...publication, stage: 'prepare' });
  assert.deepEqual(await call({ ...publication, stage: 'prepare' }), reserved);
  await assert.rejects(call({ ...publication, stage: 'commit' }), { code: 'VISUALIZATION_UPLOAD_INCOMPLETE' });
  await assert.rejects(call({ ...publication, stage: 'prepare', bindings: [] }), { code: 'MESSAGE_ID_CONFLICT' });
  assert.equal(preparations - before, 2);
  const [delivered, duplicate] = await Promise.all([publish(publication), publish(publication)]);
  assert.equal(preparations - before, 2);
  assert.deepEqual(duplicate, delivered);
  assert.deepEqual(await publish(publication), delivered);
  assert.equal((await db.collection(path + '/messages').get()).size, 1);
  assert.ok(await usage() > 0);
  assert.equal(blobs.size, 1);
  const { messageId: message, reference: { version } } = delivered;
  const stored = (await db.doc(`${path}/messages/${message}`).get()).data();
  assert.equal(stored.kind, 'visualization');
  assert.equal(stored.visualization.bindings.length, 2);
  const inbox = new InboxStore(db, () => now);
  const inboxRef = { kind: 'team', sourceId: teamId, conversationId: channel.conversationId };
  const inboxRow = async actor => {
    await inbox.fold(actor.uid, inboxRef);
    return (await inbox.execute(actor.uid, { action: 'get', key: `team:${teamId}:${channel.conversationId}` })).item;
  };
  assert.equal((await inboxRow(alice)).unreadCount, 1);
  assert.equal((await inboxRow(owner)).unreadCount, 0);
  assert.equal((await db.collection('users/alice/inboxNotices').get()).size, 0, 'a regular channel message uses the channel notification preference');
  const activeCard = (await db.doc(`teamVisualizations/${message}/versions/${version}`).get()).data();
  assert.equal(activeCard.status, 'active');
  assert.deepEqual(activeCard.channelReaders, { owner: 1, alice: 1 });
  const locator = { message, version };
  const verify = cards => call({ action: 'checkBatch', cards }, alice);
  assert.deepEqual(await verify([locator, { ...locator, message: 'viz_missing' }, locator]), { active: [true, false, true] });
  const opened = await call({ ...locator, action: 'open' }, alice);
  assert.deepEqual(opened.package, sample.package);
  assert.deepEqual(Buffer.from((await call({ ...locator, action: 'readPart', index: 0 }, alice)).data, 'base64'), sample.chunks[0]);
  const state = { modelContent: { scale: 2 }, privateContent: [[1, 2], [3, 4]] };
  await call({ ...locator, action: 'state', expected: 0, state }, alice);
  assert.deepEqual((await call({ ...locator, action: 'open' }, alice)).state, { version: 1, ...state });
  assert.equal((await call({ ...locator, action: 'open' })).state.version, 0);
  await assert.rejects(call({ ...locator, action: 'state', expected: 0, state }, alice), { code: 'DATA_CONFLICT' });
  await assert.rejects(call({ ...locator, action: 'open' }, hidden), { code: 'DATA_ACCESS_REQUIRED' });
  await orders.update({ deleted: true });
  await assert.rejects(publish({ ...publication, operation: 'deleted-data', bindings: [
    { kind: 'reuse', ...stored.visualization.bindings[0] },
  ] }), { code: 'DATA_SHARE_CHANGED' });
  await orders.update({ deleted: false });
  await db.doc(path).update({ memberUids: [owner.uid, alice.uid, hidden.uid] });
  assert.notEqual((await call({ action: 'audience' })).audienceDigest, audienceDigest);
  assert.deepEqual(await publish(publication), delivered);
  assert.equal((await db.collection(path + '/messages').get()).size, 1);
  await execute(command({ ...channel, channelGeneration: 1, messageId: message, changeId: 'recall-orders', operation: 'recall', text: '' }));
  assert.equal((await inboxRow(alice)).unreadCount, 0);
  await assert.rejects(call({ ...locator, action: 'open' }, alice), { code: 'DATA_ACCESS_REQUIRED' });
  await assert.rejects(call({ ...locator, action: 'readPart', index: 0 }, alice), { code: 'DATA_ACCESS_REQUIRED' });
  await assert.rejects(call({ ...locator, action: 'data', alias: 'live', request: { action: 'read' } }, alice), { code: 'DATA_ACCESS_REQUIRED' });
  assert.deepEqual(await verify([locator]), { active: [false] });
  await service.sweep();
  await service.sweep();
  assert.equal((await db.doc(`teamVisualizations/${message}/versions/${version}`).collection('viewerState').get()).size, 0);
  assert.equal(blobs.size, 0);
  assert.equal(await usage(), 0);
  assert.deepEqual(await publish(publication), delivered);

  await teams.execute(hidden, { action: 'leave', teamId, generation: 1 });
  assert.deepEqual((await call({ action: 'audience' })).audience, { alice: 1, owner: 1 });
  const pending = { ...publication, bindings: [], operation: 'abandoned-upload',
    audienceDigest: (await call({ action: 'audience' })).audienceDigest };
  blockUpload = true;
  await assert.rejects(publish(pending), /Temporary storage outage/);
  assert.ok(await usage() > 0);
  now += reservationMs;
  await service.sweep();
  assert.equal(await usage(), 0);
  blockUpload = false;
  await assert.rejects(publish(pending), { code: 'DATA_SHARE_CHANGED' });

  const sharedOrders = db.doc('datasetV2/shared-orders');
  const parent = sharedOrders.collection('grants').doc('parent-orders');
  const parentReference = { kind: 'dataset', dataset: sharedOrders.id };
  await sharedOrders.set({ owner: { kind: 'user', id: alice.uid }, deleted: false });
  await parent.set({ status: 'active', audience: { alice: 1, owner: 1 }, issuer: alice.uid,
    mode: 'live', reference: parentReference, destination, reshare: true, message: 'received-orders' });
  await db.doc(path + '/messages/received-orders').set({ author: { kind: 'user', uid: alice.uid },
    resourceGrant: parent.id, resourceRef: parentReference });
  onUpload = () => parent.update({ status: 'revoked' });
  await assert.rejects(publish({ ...pending, operation: 'ancestor-revoked', bindings: [
    { kind: 'share', dataset: sharedOrders.id, via: parent.id, mode: 'live', alias: 'orders' },
  ] }), { code: 'DATA_SHARE_CHANGED' });
  onUpload = undefined;
  assert.equal(blobs.size, 1, 'authorization changed after the reservation and object upload');
  assert.equal((await db.collection(path + '/messages').get()).docs.filter(doc => doc.data().visualization).length, 0);
  now += reservationMs;
  await service.sweep();
  assert.equal(blobs.size, 0);

  const final = await publish({ ...pending, operation: 'fresh-upload' });
  assert.equal(final.status, 'published');
  const finalCard = { message: final.messageId, version: final.reference.version };
  await call({ ...finalCard, action: 'state', expected: 0, state }, alice);
  await teams.execute(owner, { action: 'delete', teamId });
  await service.sweep();
  await service.sweep();
  assert.equal(blobs.size, 0);
  assert.equal((await db.doc(`teamVisualizations/${finalCard.message}/versions/${finalCard.version}`).collection('viewerState').get()).size, 0);
});

test('channel visualization settings default to 1 MiB and permit a complete 50 MiB package only in the configured channel', options, async () => {
  const channel = { ...scope, conversationId: 'large-visualization' };
  const other = { ...scope, conversationId: 'small-visualization' };
  for (const target of [channel, other]) await execute({ ...target, action: 'create', kind: 'channel',
    title: target.conversationId, participantUids: [owner.uid, alice.uid] });
  const files = new Map();
  const bucket = { file(key) { return {
    async save(bytes) { files.set(key, bytes); },
    async download() { return [files.get(key)]; },
    async delete() { files.delete(key); },
  }; } };
  const visualizations = createTeamVisualizations({ db, bucket, channels: '*', clock: () => now });
  const handler = createTeamsHandler({ store: teams, visualizations, verifyToken: async token => token === alice.uid ? alice : owner });
  const http = (body, actor = owner, target = channel) => handler(new Request('https://fixture.test/v1/teams/visualizations', {
    method: 'POST', headers: { authorization: 'Bearer ' + actor.uid }, body: JSON.stringify({ ...target, ...body }),
  }));
  async function call(body, actor, target) {
    const response = await http(body, actor, target);
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  }
  assert.deepEqual(await call({ action: 'settings' }), { limitMiB: 1, revision: 0, canEdit: true });
  assert.deepEqual(await call({ action: 'settings' }, alice), { limitMiB: 1, revision: 0, canEdit: false });
  assert.equal((await http({ action: 'setLimit', limitMiB: 50, expectedRevision: 0 }, alice)).status, 403);
  assert.equal((await http({ action: 'setLimit', limitMiB: 51, expectedRevision: 0 })).status, 400);
  const markup = Buffer.alloc(maxPackageBytes, 0x20);
  markup.write('<p>Orders at the limit</p>');
  const content = markupPackage('Large visualization', markup);
  const { audienceDigest } = await call({ action: 'audience' });
  const send = { action: 'publish', stage: 'prepare', operation: 'fifty-mib', audienceDigest, package: content.package };
  assert.equal((await http(send)).status, 413);
  assert.deepEqual(await call({ action: 'setLimit', limitMiB: 50, expectedRevision: 0 }), { limitMiB: 50, revision: 1, canEdit: true });
  assert.deepEqual(await call({ action: 'settings' }, owner, other), { limitMiB: 1, revision: 0, canEdit: true });
  assert.equal((await http({ ...send, package: { ...content.package, htmlBytes: maxPackageBytes + 1 } })).status, 400);
  const plan = await call(send);
  assert.equal(plan.missing.length, 25);
  assert.equal((await http({ ...send, stage: 'commit' })).status, 409);
  await putFixtureParts({ ...plan, missing: [0] }, content.chunks, call);
  const resumed = await call(send);
  assert.deepEqual(resumed.missing, plan.missing.slice(1));
  await putFixtureParts(resumed, content.chunks, call);
  assert.deepEqual((await call(send)).missing, []);
  const published = await call({ ...send, stage: 'commit' });
  const card = { message: published.messageId, version: published.reference.version };
  assert.deepEqual((await call({ action: 'open', ...card }, alice)).package, content.package);
  for (const index of plan.missing) {
    const part = await call({ action: 'readPart', ...card, index }, alice);
    assert.deepEqual(Buffer.from(part.data, 'base64'), content.chunks[index]);
  }
  assert.equal(files.size, 25);
  assert.equal((await http({ action: 'setLimit', limitMiB: 5, expectedRevision: 0 })).status, 409);
  const pending = { ...send, operation: 'pending-before-limit-change' };
  await call(pending);
  await call({ action: 'setLimit', limitMiB: 1, expectedRevision: 1 });
  assert.equal((await http({ ...pending, stage: 'commit' })).status, 413);
  assert.equal((await call({ action: 'open', ...card }, alice)).package.htmlBytes, maxPackageBytes);
});

test('T2: concurrent duplicate sends have one identity, seq and immutable receipt', options, async () => {
  const values = await Promise.all(Array.from({ length: 8 }, () => execute(command())));
  assert.ok(values.every(value => value.changeSeq === 1));
  const page = await sync(); assert.equal(page.conversation.lastSeq, 1); assert.equal(page.conversation.lastChangeSeq, 1); assert.equal(page.messages.length, 1); assert.equal(page.changes.length, 1);
  assert.equal(page.changes[0].generation, 1);
  await assert.rejects(execute(command({ text: 'Different payload' })), { code: 'MESSAGE_ID_CONFLICT' });
  await assert.rejects(execute(command({ changeId: 'other-change' })), { code: 'MESSAGE_ID_CONFLICT' });
});
test('inline formatting is validated, retried, edited and recalled with its message', options, async () => {
  const text = '👋 hello', formats = [{ offset: 0, length: 2, style: 1 }, { offset: 3, length: 5, style: 6 }];
  const send = command({ text, formats });
  await assert.rejects(execute({ ...send, formats: [{ offset: 1, length: 1, style: 1 }] }));
  await assert.rejects(execute({ ...send, formats: [{ offset: 0, length: 2, style: 16 }] }));
  await assert.rejects(execute({ ...send, formats: [...formats, { offset: 4, length: 1, style: 4 }] }));
  assert.deepEqual(await execute(send), await execute(send));
  await assert.rejects(execute({ ...send, formats: [] }), { code: 'MESSAGE_ID_CONFLICT' });
  const received = (await sync()).messages[0];
  assert.equal(received.text, text);
  assert.deepEqual(received.formats, formats);
  assert.equal((await pointer()).preview, text);

  const edit = (changeId, value) => execute(command({ operation: 'edit', changeId, text, ...value }));
  await edit('change002', { formats: [] });
  assert.deepEqual((await stored(send.messageId)).formats, []);
  await edit('change003', { formats });
  await edit('change004', { text: 'Plain client edit' });
  assert.deepEqual((await stored(send.messageId)).formats, []);
  await edit('change005', { formats });
  await execute(command({ operation: 'recall', changeId: 'change006', text: '' }));
  assert.deepEqual((await stored(send.messageId)).formats, []);
  assert.equal((await execute(send)).changeSeq, 1);
});

test('T2: retry evidence survives later editing and recall without retaining recalled text', options, async () => {
  await execute(command());
  await execute(command({ operation: 'edit', changeId: 'change002', text: 'Edited synthetic body' }));
  assert.equal((await execute(command())).changeSeq, 1);
  await execute(command({ operation: 'recall', changeId: 'change003', text: '' }));
  assert.equal((await execute(command())).changeSeq, 1);
  const page = await sync(); assert.equal(page.messages[0].text, ''); assert.equal(page.messages[0].recalled, true); assert.equal(page.conversation.lastSeq, 1); assert.equal(page.conversation.lastChangeSeq, 3);
  assert.ok(page.changes.every(change => !('text' in change)));
  await assert.rejects(execute(command({ operation: 'edit', changeId: 'change004', text: 'Revival' })), { code: 'MESSAGE_RECALLED' });
  await assert.rejects(execute(command({ operation: 'recall', changeId: 'change003', text: 'Not blank' }))); // Strict recall schema.
});
test('group mentions preserve a spaced name, route attention by ID and keep send receipts stable', options, async () => {
  const groupId = 'mentions-chat', key = `team:${teamId}:${groupId}`;
  const group = { ...scope, conversationId: groupId };
  const prefixed = { uid: 'user:alice', name: 'Other Alice' };
  const { code } = await teams.execute(owner, { action: 'invite', name: 'Fixture invitation', teamId, requestId: 'mention-invite', role: 'member', maxUses: 1, ttlSeconds: 3600 });
  await teams.execute(prefixed, { action: 'join', code, requestId: 'mention-join' });
  await execute({ action: 'create', ...group, kind: 'group', title: 'Mentions', participantUids: ['owner', 'alice', prefixed.uid] });
  const mention = { userId: 'alice', offset: 3, length: '@Mary Jane'.length };
  const send = command({ ...group, text: '👋 @Mary Jane, could you review?', mentionEntities: [mention] });
  await assert.rejects(execute({ ...send, mentionEntities: [{ ...mention, offset: 2 }] }));
  await assert.rejects(execute({ ...send, mentionEntities: [{ ...mention, userId: 'hidden' }] }), { code: 'MENTION_TARGET_REQUIRED' });
  const first = await execute(send);
  assert.deepEqual(await execute(send), first);
  await assert.rejects(execute({ ...send, mentionEntities: [] }), { code: 'MESSAGE_ID_CONFLICT' });
  const read = async () => (await sync(0, alice, { conversationId: groupId })).messages[0];
  assert.deepEqual((await read()).mentionEntities, [mention]);
  assert.deepEqual((await read()).mentions, ['user:alice']);
  assert.deepEqual((await read()).mentionRecipientUids, ['alice']);
  const inbox = new InboxStore(db, () => now);
  await inbox.fold(alice.uid, { kind: 'team', sourceId: teamId, conversationId: groupId });
  await inbox.fold(prefixed.uid, { kind: 'team', sourceId: teamId, conversationId: groupId });
  assert.equal((await inbox.execute(alice.uid, { action: 'get', key })).item.mentionCount, 1);
  assert.equal((await inbox.execute(prefixed.uid, { action: 'get', key })).item.mentionCount, 0);
  assert.deepEqual((await db.collection('users/alice/inboxNotices').get()).docs.map(doc => doc.data().kind), ['mention']);
  assert.equal((await db.collection(`users/${prefixed.uid}/inboxNotices`).get()).size, 0);
  const countEvent = db.doc(`teams/${teamId}/conversations/${groupId}/inboxCountEvents/${send.messageId}`);
  assert.deepEqual((await countEvent.get()).data().mentions, ['alice']);

  await execute({ ...send, operation: 'edit', changeId: 'edit-mention', mentionEntities: [] });
  assert.deepEqual((await read()).mentionEntities, []);
  assert.deepEqual((await read()).mentionRecipientUids, ['alice']);

  await teams.execute(owner, { action: 'remove', teamId, uid: alice.uid, generation: 1 });
  await assert.rejects(execute({ ...send, messageId: 'message02', changeId: 'change002' }), { code: 'MENTION_TARGET_REQUIRED' });
  assert.deepEqual(await execute(send), first, 'receipt stays idempotent after removal');
  await execute(command({ ...group, messageId: 'message03', changeId: 'change003' }));
});

test('legacy and current edits preserve historical mentions, but cannot add departed targets', options, async () => {
  const group = { ...scope, conversationId: 'history-mentions' };
  await execute({ action: 'create', ...group, kind: 'group', title: 'Mention history', participantUids: [owner.uid, alice.uid, hidden.uid] });
  const mention = { userId: alice.uid, offset: 0, length: 10 };
  const send = command({ ...group, text: '@Mary Jane, old wording', mentionEntities: [mention] });
  await execute(send);
  const get = async () => (await sync(0, owner, group)).messages[0];
  const legacyEdit = { ...command(group), operation: 'edit', text: '👋 ' + send.text, changeId: 'edit-legacy' };
  await execute(legacyEdit);
  const shifted = { ...mention, offset: 3 };
  assert.deepEqual((await get()).mentionEntities, [shifted]);
  await teams.execute(owner, { action: 'remove', teamId, uid: alice.uid, generation: 1 });
  await teams.execute(owner, { action: 'remove', teamId, uid: hidden.uid, generation: 1 });
  await execute({ ...legacyEdit, text: '👋 @Mary Jane, revised wording', changeId: 'edit-current', mentionEntities: [shifted] });
  assert.deepEqual((await get()).mentionEntities, [shifted]);
  await assert.rejects(execute({ ...legacyEdit, changeId: 'edit-new-target', mentionEntities: [{ ...shifted, userId: hidden.uid }] }), { code: 'MENTION_TARGET_REQUIRED' });
  await execute({ ...legacyEdit, changeId: 'edit-clear', mentionEntities: [] });
  assert.deepEqual((await get()).mentionEntities, []);
  assert.deepEqual((await get()).mentionRecipientUids, [alice.uid]);
  await assert.rejects(execute({ ...legacyEdit, changeId: 'edit-reintroduce', mentionEntities: [shifted] }), { code: 'MENTION_TARGET_REQUIRED' });
});

test('T2: mutation catch-up pages edits/recalls older than the reconnect cursor in order', options, async () => {
  for (let i = 1; i <= 105; i++) await execute(command({ messageId: `message-${String(i).padStart(3, '0')}`, changeId: `create-${String(i).padStart(3, '0')}`, text: `Synthetic ${i}` }));
  const before = await sync(); assert.equal(before.changes.length, 100); assert.equal(before.hasMore, true);
  now += 600000; // Ten-minute logical offline period, distinct from wall-clock browser acceptance.
  await execute(command({ messageId: 'message-001', changeId: 'edit-old-001', operation: 'edit', text: 'Edited during offline' }));
  await execute(command({ messageId: 'message-002', changeId: 'recall-old-002', operation: 'recall', text: '' }));
  const after = await sync(100);
  assert.deepEqual(after.changes.map(value => value.seq), [101, 102, 103, 104, 105, 106, 107]);
  assert.equal(after.messages.find(value => value.id === 'message-001').text, 'Edited during offline');
  assert.equal(after.messages.find(value => value.id === 'message-002').text, '');
  assert.equal(after.conversation.lastSeq, 105); assert.equal(after.hasMore, false);
  assert.equal((await sync(107)).changes.length, 0);
});
test('T2: read watermarks are monotonic and mutation replay never increases unread', options, async () => {
  for (let i = 1; i <= 3; i++) await execute(command({ messageId: `message0${i}`, changeId: `change00${i}` }));
  await execute({ action: 'read', ...scope, lastReadSeq: 2 }, alice);
  await execute({ action: 'read', ...scope, lastReadSeq: 1 }, alice);
  await execute(command({ messageId: 'message01', changeId: 'edit-old-001', operation: 'edit', text: 'new' }));
  await execute(command({ messageId: 'message02', changeId: 'recall-old-002', operation: 'recall', text: '' }));
  const [c] = (await execute({ action: 'list', teamId, generation: 1 }, alice)).conversations;
  assert.equal(c.lastSeq - c.lastReadSeq, 1);
  await assert.rejects(execute({ action: 'read', ...scope, lastReadSeq: 4 }, alice), { code: 'INVALID_READ_CURSOR' });
});
test('T2: every operation is denied after removal and old generation cannot replay after rejoin', options, async () => {
  const oldSend = command({ messageId: 'alice-msg', changeId: 'alice-change' }); await execute(oldSend, alice);
  await execute({ action: 'read', ...scope, lastReadSeq: 1 }, alice);
  await teams.execute(owner, { action: 'remove', teamId, uid: alice.uid, generation: 1 });
  await assert.rejects(sync(), { code: 'MEMBERSHIP_REQUIRED' });
  const { code } = await teams.execute(owner, { action: 'invite', name: 'Fixture invitation', teamId, requestId: 'invite002', role: 'member', maxUses: 1, ttlSeconds: 3600 });
  await teams.execute(alice, { action: 'join', code, requestId: 'alice-join2' });
  for (const value of [oldSend, { action: 'read', ...scope, lastReadSeq: 1 }, { action: 'sync', ...scope, after: 1 }, { action: 'list', teamId, generation: 1 }]) await assert.rejects(execute(value, alice), { code: 'STALE_MEMBERSHIP' });
  await assert.rejects(execute({ action: 'create', ...scope, conversationId: 'old-create01', kind: 'dm', title: 'Stale', participantUids: ['owner', 'alice'] }, alice), { status: 409 });
  const fresh = await sync(0, alice, { generation: 2 }); assert.equal(fresh.conversation.lastReadSeq, 0);
  await assert.rejects(execute({ ...oldSend, generation: 2 }, alice), { code: 'MESSAGE_ID_CONFLICT' });
});
test('T2: ACLs, author identity, reply target and payload boundaries are enforced', options, async () => {
  assert.equal((await execute({ action: 'list', teamId, generation: 1 }, hidden)).conversations.length, 0);
  await assert.rejects(sync(0, hidden), { code: 'CONVERSATION_REQUIRED' });
  await assert.rejects(execute(command(), hidden), { code: 'CONVERSATION_REQUIRED' });
  await execute(command());
  await assert.rejects(execute(command({ operation: 'edit', changeId: 'alice-change', text: 'Impersonated' }), alice), { code: 'MESSAGE_AUTHOR_REQUIRED' });
  await assert.rejects(execute(command({ messageId: 'message02', changeId: 'change002', replyTo: 'missing-reply' })), { code: 'REPLY_REQUIRED' });
  await execute(command({ messageId: 'message02', changeId: 'change002', text: '中'.repeat(2730), replyTo: 'message01' }));
  await assert.rejects(execute(command({ messageId: 'message03', changeId: 'change003', text: '中'.repeat(2731) })));
  await assert.rejects(sync(999), { code: 'INVALID_CHANGE_CURSOR' });
  const client = environment.authenticatedContext(alice.uid).firestore();
  await assertFails(setDoc(doc(client, `teams/${teamId}/conversations/${conversationId}/reads/alice`), { generation: 99, lastReadSeq: 1 }));
});
test('T2: HTTP messages route authenticates, rejects old constructor and ignores caller ACL injection', options, async () => {
  const handler = createTeamsHandler({ store: teams, verifyToken: async token => { if (token !== 'synthetic-owner') throw new Error(); return owner; }, createCustomToken: async () => '' });
  const request = (path, body, token = 'synthetic-owner') => handler(new Request(`https://fixture.local${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
  assert.equal((await request('/v1/teams/messages', command(), 'wrong')).status, 401);
  assert.equal((await request('/v1/teams/messages', command({ memberUids: ['hidden'] }))).status, 400);
  assert.equal((await request('/v1/teams', { action: 'conversation', teamId, conversationId, kind: 'dm', title: 'legacy', participants: ['user:owner', 'user:alice'] })).status, 400);
  assert.equal((await request('/v1/teams/messages', command())).status, 200);
});
test('lastMessage: creation records the message identity, its author and a one-line preview', options, async () => {
  assert.equal(await pointer(), null); // a new conversation has no message yet
  const list = async () => (await execute({ action: 'list', teamId, generation: 1 }, alice)).conversations[0];
  assert.equal((await list()).lastMessage, undefined);
  await execute(command({ text: '  First line\n\n\tsecond\u00a0line \u3000 end  ' }));
  const last = await pointer(), message = await stored('message01');
  assert.deepEqual(Object.keys(last).sort(), ['at', 'author', 'id', 'preview', 'seq']);
  assert.equal(last.id, 'message01'); assert.equal(last.seq, 1); assert.equal(last.preview, 'First line second line end');
  assert.deepEqual(last.author, { kind: 'user', uid: owner.uid }); assert.deepEqual(last.author, message.author);
  assert.equal(last.at.toMillis(), now); assert.equal(last.at.toMillis(), message.createdAt.toMillis());
  const wire = { ...last, at: new Date(now).toISOString() };
  assert.deepEqual((await list()).lastMessage, wire);
  assert.deepEqual((await sync(1)).conversation.lastMessage, wire, 'a current client recovers the preview without fetching its message');
  assert.equal(message.text, '  First line\n\n\tsecond\u00a0line \u3000 end  '); // the message keeps its original text
  await execute(command({ messageId: 'message02', changeId: 'change002', text: ' \n\t ' }), alice); // whitespace only
  const blank = await pointer();
  assert.equal(blank.preview, ''); assert.equal(blank.id, 'message02'); assert.deepEqual(blank.author, { kind: 'user', uid: alice.uid }); assert.ok(!('recalled' in blank));
  assert.equal((await sync()).conversation.lastSeq, 2);
});
test('lastMessage: long, multi-line and emoji text is cut at 120 code points without splitting a pair', options, async () => {
  await execute(command({ text: `Heading\n\n${'详细说明 '.repeat(100)}` }));
  assert.equal((await pointer()).preview, `Heading ${'详细说明 '.repeat(100)}`.slice(0, 120).trimEnd());
  await execute(command({ messageId: 'message02', changeId: 'change002', text: `${'😀'.repeat(60)}\n${'🙂'.repeat(80)}` }));
  const emoji = (await pointer()).preview;
  assert.equal(emoji, `${'😀'.repeat(60)} ${'🙂'.repeat(59)}`); assert.equal(points(emoji), 120); assert.ok(emoji.isWellFormed());
  await execute(command({ messageId: 'message03', changeId: 'change003', text: `${'😀'.repeat(119)}\n🙂🙂 tail` })); // the cut would end on a space
  assert.equal((await pointer()).preview, '😀'.repeat(119));
  await execute(command({ messageId: 'message04', changeId: 'change004', text: '中'.repeat(2730) })); // 8190 bytes, the largest accepted body
  assert.equal((await pointer()).preview, '中'.repeat(120));
  assert.equal((await stored('message04')).text.length, 2730);
});
test('lastMessage: editing or recalling the newest message refreshes its preview, older messages leave it alone', options, async () => {
  await execute(command()); await execute(command({ messageId: 'message02', changeId: 'change002', text: 'Newest body' }));
  const before = await pointer(); assert.equal(before.id, 'message02');
  await execute(command({ operation: 'edit', changeId: 'change003', text: 'Edited older body' })); // message01
  assert.deepEqual(await pointer(), before);
  await execute(command({ operation: 'recall', changeId: 'change004', text: '' })); // message01
  assert.deepEqual(await pointer(), before);
  await execute(command({ messageId: 'message02', operation: 'edit', changeId: 'change005', text: 'Edited\nnewest   body' }));
  const edited = await pointer();
  assert.deepEqual({ ...edited, preview: before.preview }, before); // only the preview moved
  assert.equal(edited.preview, 'Edited newest body'); assert.ok(!('recalled' in edited));
  assert.equal((await execute(command({ messageId: 'message02', changeId: 'change002', text: 'Newest body' }))).changeSeq, 2); // a retried create does not undo the edit
  assert.deepEqual(await pointer(), edited);
  await execute(command({ messageId: 'message02', operation: 'recall', changeId: 'change006', text: '' }));
  const recalled = await pointer();
  assert.deepEqual({ ...recalled, preview: edited.preview, recalled: undefined }, { ...edited, recalled: undefined });
  assert.equal(recalled.preview, ''); assert.equal(recalled.recalled, true);
  assert.ok(!JSON.stringify(await conversationRef().get().then(snapshot => snapshot.data())).includes('Edited newest'));
  const page = await sync(); assert.equal(page.conversation.lastSeq, 2); assert.equal(page.conversation.lastChangeSeq, 6);
  assert.deepEqual(page.conversation.lastMessage, { ...recalled, at: recalled.at.toDate().toISOString() });
  await execute(command({ messageId: 'message03', changeId: 'change007', text: 'After the recall' })); // a later message replaces the recalled pointer
  const next = await pointer();
  assert.equal(next.id, 'message03'); assert.equal(next.seq, 3); assert.equal(next.preview, 'After the recall'); assert.ok(!('recalled' in next));
});
test('lastMessage: edits of the newest message keep the sender and are truncated like a new message', options, async () => {
  await execute(command({ messageId: 'message02', changeId: 'change002', text: 'Alice speaks' }), alice);
  await execute(command({ messageId: 'message02', operation: 'edit', changeId: 'change003', text: `${'x'.repeat(200)} y` }), alice);
  const last = await pointer();
  assert.equal(last.preview, 'x'.repeat(120)); assert.deepEqual(last.author, { kind: 'user', uid: alice.uid }); assert.equal(last.id, 'message02');
  await assert.rejects(execute(command({ messageId: 'message02', operation: 'edit', changeId: 'change004', text: 'Hijacked' })), { code: 'MESSAGE_AUTHOR_REQUIRED' });
  assert.equal((await pointer()).preview, 'x'.repeat(120)); // a rejected edit leaves the pointer alone
});

test('channel duties delegate only held business duties with no team-wide access', options, async () => {
  const room = { ...scope, conversationId: 'morning-room' };
  const call = (op, args = {}, actor = owner) => execute({ action: 'channelSettings', teamId, generation: 1,
    request: { op, conversationId: room.conversationId, ...args } }, actor);
  const handler = createTeamsHandler({ store: teams, verifyToken: async token => {
    const user = [owner, alice].find(candidate => candidate.uid === token);
    if (!user) throw new Error('Invalid fixture token');
    return user;
  } });
  const post = (actor, request) => handler(new Request('https://fixture.local/v1/teams/messages', {
    method: 'POST', headers: { Authorization: `Bearer ${actor.uid}` },
    body: JSON.stringify({ action: 'channelSettings', teamId, generation: 1, request }),
  }));
  await execute({ action: 'create', ...room, kind: 'channel', title: 'Morning', participantUids: [alice.uid, hidden.uid] }, alice);
  await assert.rejects(execute({ action: 'history', ...room }), { code: 'CONVERSATION_REQUIRED' });
  const response = await post(owner, { op: 'list' });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).channels.map(row => row.id), [room.conversationId]);
  assert.equal((await post(alice, { op: 'list' })).status, 403);
  const allow = (member, duties, delegate = false, actorChannelGeneration = 0, expectedDutyRevision = 0) => ({
    uid: member.uid, memberGeneration: 1, channelGeneration: 1, actorChannelGeneration, expectedDutyRevision, duties, delegate,
  });
  await call('duties', allow(alice, ['editProfile', 'manageInvites'], true));
  const roster = await post(owner, { op: 'get', conversationId: room.conversationId });
  const record = await roster.json();
  assert.equal(roster.status, 200);
  assert.deepEqual(record.members, [alice.uid, hidden.uid]);
  assert.equal(record.assign, true);
  assert.deepEqual(record.duties, []);
  assert.equal(Object.hasOwn(record.channel, 'posting'), false);
  await assert.rejects(call('duties', allow(hidden, ['approveMembers'], false, 1), alice), { code: 'CHANNEL_ADMIN_REQUIRED' });
  await assert.rejects(call('duties', allow(hidden, ['manageInvites'], true, 1), alice), { code: 'CHANNEL_ADMIN_REQUIRED' });
  await call('duties', allow(hidden, ['manageInvites'], false, 1), alice);
  await call('profile', { actorChannelGeneration: 1, title: 'Morning Meeting', description: 'Agenda and notes' }, alice);
  await call('createInvite', { actorChannelGeneration: 1, name: 'Weekly', ttlSeconds: 3600, maxUses: 2, requestId: 'first-link' }, hidden);
  await assert.rejects(call('profile', { actorChannelGeneration: 1, title: 'Hidden update', description: '' }, hidden), { code: 'CHANNEL_ADMIN_REQUIRED' });
  await call('duties', allow(alice, ['editProfile', 'manageInvites'], false, 0, 1));
  await assert.rejects(call('duties', allow(hidden, ['manageInvites', 'editProfile'], false, 1, 1), alice), { code: 'CHANNEL_ADMIN_REQUIRED' });
  await assert.rejects(execute({ action: 'history', ...room }), { code: 'CONVERSATION_REQUIRED' });
});

async function observeChannelRead(actor, request, generation = 1) {
  const queries = [], documents = [], batches = [];
  const observed = new TeamMessagesStore({
    doc: path => db.doc(path),
    runTransaction: (read, settings) => {
      assert.equal(settings?.readOnly, true);
      return db.runTransaction(tx => read({
        get: async target => {
          const snapshot = await tx.get(target);
          if (snapshot.docs) queries.push(snapshot.docs.map(doc => doc.ref.path));
          else documents.push(snapshot.ref.path);
          return snapshot;
        },
        getAll: (...args) => {
          batches.push(args.filter(arg => arg.path).map(arg => arg.path));
          return tx.getAll(...args);
        },
      }), settings);
    },
  }, () => now);
  const response = await observed.execute(actor, { action: 'channelSettings', teamId, generation, request });
  return { response, queries, documents, batches };
}

test('channel invite history reads 50 links and checks cursor scope and current invite duty on the next page', options, async () => {
  const room = { ...scope, conversationId: 'invite-history-room' };
  const call = (actor, op, fields) => execute({ action: 'channelSettings', teamId, generation: 1,
    request: { op, conversationId: room.conversationId, ...fields } }, actor);
  await execute({ action: 'create', ...room, kind: 'channel', title: 'Invite history', participantUids: [owner.uid, alice.uid] });
  const duties = (values, expectedDutyRevision) => call(owner, 'duties', { uid: alice.uid, memberGeneration: 1,
    channelGeneration: 1, actorChannelGeneration: 1, expectedDutyRevision, duties: values, delegate: false });
  await duties(['manageInvites'], 0);

  const ids = Array.from({ length: 53 }, (_, row) => (53 - row).toString(16).padStart(64, '0'));
  const foreignId = 'f'.repeat(64);
  const channel = db.doc(`teams/${teamId}/conversations/${room.conversationId}`), invites = channel.collection('invites');
  const link = { name: 'Seeded invite', code: 'a'.repeat(32), createdAt: new Date(now), expiresAt: new Date(now + 3_600_000),
    maxUses: 10, uses: 0, revoked: false };
  const fixture = db.batch();
  for (const id of ids) fixture.set(invites.doc(id), link);
  fixture.set(channel.parent.doc('other-invite-room').collection('invites').doc(foreignId), link);
  await fixture.commit();

  const { response: first, queries } = await observeChannelRead(alice, { op: 'get', conversationId: room.conversationId });
  assert.deepEqual(queries.map(page => page.length), [51]);
  assert.deepEqual(first.invites.map(invite => invite.id), ids.slice(0, 50));
  assert.equal(first.nextInviteId, ids[49]);
  await assert.rejects(call(alice, 'listInvites', { afterInviteId: foreignId }), { status: 404, code: 'CHANNEL_INVITE_INVALID' });

  await call(alice, 'revokeInvite', { actorChannelGeneration: 1, inviteId: first.nextInviteId });
  const next = { op: 'listInvites', conversationId: room.conversationId, afterInviteId: first.nextInviteId };
  const { response: last, documents, queries: lastQueries } = await observeChannelRead(alice, next);
  assert.deepEqual(documents, [channel.path, invites.doc(first.nextInviteId).path]);
  assert.deepEqual(lastQueries.map(page => page.length), [3]);
  assert.deepEqual(last.invites.map(invite => invite.id), ids.slice(50));
  assert.equal(Object.hasOwn(last, 'nextInviteId'), false);

  await duties([], 1);
  await assert.rejects(call(alice, 'listInvites', { afterInviteId: first.nextInviteId }), { status: 403, code: 'CHANNEL_ADMIN_REQUIRED' });
});

test('channel directory reads only discoverable channels and keeps the administrator list complete', options, async () => {
  const path = `teams/${teamId}/conversations`;
  for (const conversationId of ['directory-room', 'private-room']) {
    await execute({ action: 'create', ...scope, conversationId, kind: 'channel', title: conversationId, participantUids: [owner.uid, alice.uid] });
  }
  await execute({ action: 'channelSettings', teamId, generation: 1,
    request: { op: 'access', actorChannelGeneration: 1, conversationId: 'directory-room', visibility: 'directory', admission: 'direct' } });
  const directory = await observeChannelRead(alice, { op: 'directory' });
  assert.deepEqual(directory.queries, [[`${path}/directory-room`]]);
  assert.deepEqual(directory.response.channels, [{ id: 'directory-room', title: 'directory-room', description: '',
    visibility: 'directory', admission: 'direct', joined: true, channelGeneration: 1, applicationRevision: 1 }]);
  assert.deepEqual(directory.documents, []);
  assert.deepEqual(directory.batches.map(batch => batch.length), [2]);

  const list = await observeChannelRead(owner, { op: 'list' });
  assert.deepEqual(list.queries, [[`${path}/directory-room`, `${path}/private-room`]]);
  assert.deepEqual(list.response.channels.map(channel => channel.id), ['directory-room', 'private-room']);
  assert.ok(list.response.channels.every(channel => !Object.hasOwn(channel, 'posting')));
});

test('channel directory joins and archives operate on stable pages and leave history access unchanged', options, async () => {
  const refs = db.doc(`teams/${teamId}`).collection('conversations');
  const batch = db.batch();
  const ids = Array.from({ length: 52 }, (_, index) => `paging-room-${String(index).padStart(3, '0')}`);
  for (const id of ids) batch.set(refs.doc(id), { kind: 'channel', visibility: 'directory', title: id,
    participants: ['user:owner', 'user:alice'], memberUids: ['alice', 'owner'] });
  await batch.commit();
  const call = (actor, request) => execute({ action: 'channelSettings', teamId, generation: 1, request }, actor);
  const first = await call(hidden, { op: 'directory' });
  assert.deepEqual(first.channels.map(channel => channel.id), ids.slice(0, 50));
  assert.equal(first.nextChannelId, ids[49]);
  const second = await call(hidden, { op: 'directory', afterChannelId: first.nextChannelId });
  assert.deepEqual(second.channels.map(channel => channel.id), ids.slice(50));
  assert.equal(second.nextChannelId, undefined);

  const room = { conversationId: 'orphan-room' };
  await execute({ action: 'create', ...scope, ...room, kind: 'channel', title: 'Private room', participantUids: [alice.uid, hidden.uid] }, alice);
  await execute(command({ ...room, channelGeneration: 1 }), alice);
  await assert.rejects(call(owner, { op: 'archive', actorChannelGeneration: 0, ...room }), { code: 'CHANNEL_ARCHIVE_REQUIRES_ORPHAN' });
  await call(alice, { op: 'leave', ...room, channelGeneration: 1 });
  await call(hidden, { op: 'leave', ...room, channelGeneration: 1 });
  assert.equal((await call(owner, { op: 'get', ...room })).canArchive, true);
  await assert.rejects(call(alice, { op: 'archive', actorChannelGeneration: 0, ...room }), { code: 'CHANNEL_ADMIN_REQUIRED' });
  await call(owner, { op: 'archive', actorChannelGeneration: 0, ...room });
  await assert.rejects(call(owner, { op: 'get', ...room }), { code: 'CHANNEL_UNAVAILABLE' });
  await assert.rejects(execute({ action: 'history', ...scope, ...room }), { code: 'CONVERSATION_REQUIRED' });
  assert.equal((await refs.doc(room.conversationId).collection('messages').get()).size, 1);
});

test('channel generations separate intentional rejoining from prior admissions and duty drafts', options, async () => {
  const room = { conversationId: 'admission-generation' };
  await execute({ action: 'create', ...scope, ...room, kind: 'channel', title: 'Review', participantUids: [owner.uid, alice.uid] });
  const call = (actor, op, fields = {}) => execute({ action: 'channelSettings', teamId, generation: 1,
    request: { op, ...room, ...fields } }, actor);
  const { code } = await call(owner, 'createInvite', { actorChannelGeneration: 1, requestId: 'channel-link', name: 'Review', maxUses: 2, ttlSeconds: 3600 });
  assert.equal((await call(owner, 'get')).inviteRevision, 1);
  const join = (requestId, channelGeneration) => call(hidden, 'join', { code, requestId, channelGeneration });
  const first = await join('initial-join', 0);
  assert.equal(first.channelGeneration, 1);
  assert.deepEqual(await join('initial-join', 0), first);

  const duties = (channelGeneration, expectedDutyRevision, duties) => call(owner, 'duties', {
    uid: hidden.uid, memberGeneration: 1, actorChannelGeneration: 1, channelGeneration, expectedDutyRevision, duties, delegate: false,
  });
  await duties(1, 0, ['managePosting']);
  await duties(1, 1, []);
  await assert.rejects(duties(1, 1, ['managePosting', 'editProfile']), { code: 'DUTIES_CHANGED' });
  assert.deepEqual((await call(owner, 'get')).grants[hidden.uid], { generation: 1, duties: [], delegate: false, revision: 2 });
  await call(owner, 'remove', { uid: hidden.uid, channelGeneration: first.channelGeneration, actorChannelGeneration: 1 });
  await assert.rejects(join('initial-join', 0), { code: 'STALE_CHANNEL_MEMBERSHIP' });
  const preview = await call(hidden, 'preview', { code });
  assert.equal(preview.channel.channelGeneration, 2);
  const second = await join('subsequent-join', preview.channel.channelGeneration);
  assert.equal(second.channelGeneration, 3);
  await assert.rejects(call(hidden, 'leave', { channelGeneration: first.channelGeneration }), { code: 'STALE_CHANNEL_MEMBERSHIP' });
  await assert.rejects(duties(1, 2, ['editProfile']), { code: 'STALE_CHANNEL_MEMBERSHIP' });
  const current = await call(owner, 'get');
  assert.equal(current.channelMemberGenerations['user:hidden'], second.channelGeneration);
  assert.equal(current.invites[0].uses, 2);
  assert.equal(current.inviteRevision, 3);
  await call(owner, 'revokeInvite', { actorChannelGeneration: 1, inviteId: current.invites[0].id });
  assert.equal((await call(owner, 'get')).inviteRevision, 4);
});

test('own channel application pages bound dependency reads and stay within current membership', options, async () => {
  const team = db.doc(`teams/${teamId}`), applications = team.collection('channelApplications');
  const fixture = db.batch();
  fixture.update(team.collection('members').doc(hidden.uid), { generation: 2 });
  for (let index = 0; index <= 100; index++) {
    const id = `pending-${index}`, conversationId = `application-room-${index}`;
    const channel = team.collection('conversations').doc(conversationId);
    if (index !== 100) fixture.set(channel, { kind: 'channel', visibility: 'directory', admission: 'approval' });
    if (index === 0) fixture.set(channel.collection('invites').doc('pending-link'), {
      expiresAt: new Date(now + 60_000), maxUses: 1, uses: 0, revoked: false,
    });
    fixture.set(applications.doc(id), { id, conversationId, title: id, uid: hidden.uid, generation: 2,
      status: 'pending', inviteId: index === 0 ? 'pending-link' : null });
  }
  for (const [id, status, uid, generation] of [
    ['joined-app', 'joined', hidden.uid, 2], ['rejected-app', 'rejected', hidden.uid, 2],
    ['earlier-generation', 'pending', hidden.uid, 1], ['other-applicant', 'pending', alice.uid, 2],
  ]) {
    fixture.set(applications.doc(id), { id, conversationId: id, title: id, uid, generation, status, inviteId: 'unused-link' });
  }
  await fixture.commit();

  const first = await observeChannelRead(hidden, { op: 'myApplications' }, 2);
  assert.deepEqual(first.queries.map(page => page.length), [51]);
  assert.deepEqual(first.documents, []);
  assert.deepEqual(first.batches.map(batch => batch.length), [2, 50]);
  assert.equal(first.response.applications.length, 50);
  assert.equal(first.response.nextRefreshAt, now + 60_000);
  await assert.rejects(observeChannelRead(alice, { op: 'myApplications', cursor: first.response.nextCursor }), { code: 'INVALID_INPUT' });
  const second = await observeChannelRead(hidden, { op: 'myApplications', cursor: first.response.nextCursor }, 2);
  const third = await observeChannelRead(hidden, { op: 'myApplications', cursor: second.response.nextCursor }, 2);
  assert.deepEqual(second.queries.map(page => page.length), [51]);
  assert.deepEqual(third.queries.map(page => page.length), [3]);
  assert.equal(third.response.nextCursor, undefined);
  const rows = [...first.response.applications, ...second.response.applications, ...third.response.applications];
  const statuses = new Map(rows.map(row => [row.id, row.status]));
  assert.equal(rows.length, 103);
  assert.equal(statuses.size, 103);
  assert.equal(statuses.get('pending-0'), 'pending');
  assert.equal(statuses.get('pending-100'), 'invalid');
  assert.equal(statuses.get('joined-app'), 'joined');
  assert.equal(statuses.get('rejected-app'), 'rejected');
  assert.equal(statuses.has('earlier-generation'), false);
  assert.equal(statuses.has('other-applicant'), false);
});

for (const visibility of ['directory', 'invite']) for (const admission of ['direct', 'approval']) {
  test(`channel admission ${visibility} + ${admission}`, options, async () => {
    const room = { ...scope, conversationId: 'admission-room' };
    const call = (actor, op, fields = {}) => execute({ action: 'channelSettings', teamId, generation: 1,
      request: { op, ...(['directory', 'myApplications'].includes(op) ? {} : { conversationId: room.conversationId }), ...fields } }, actor);
    await execute({ action: 'create', ...room, kind: 'channel', title: 'Review', participantUids: [owner.uid, alice.uid] });
    await execute(command({ ...room, channelGeneration: 1, channelMode: 'chat' }), owner);
    await call(owner, 'access', { actorChannelGeneration: 1, visibility, admission });
    assert.deepEqual((await call(hidden, 'directory')).channels.map(row => row.id), visibility === 'directory' ? [room.conversationId] : []);
    await assert.rejects(execute({ action: 'history', ...room }, hidden), { code: 'CONVERSATION_REQUIRED' });
    const client = environment.authenticatedContext(hidden.uid).firestore();
    const messageRef = doc(client, `teams/${teamId}/conversations/${room.conversationId}/messages/message01`);
    await assertFails(getDoc(messageRef));
    const requestId = 'join-request';
    if (visibility === 'invite') await assert.rejects(call(hidden, 'join', { requestId, channelGeneration: 0 }), { code: 'CHANNEL_UNAVAILABLE' });
    const link = visibility === 'invite' ? await call(owner, 'createInvite', { actorChannelGeneration: 1, name: 'Review', requestId: 'create-link', maxUses: 5, ttlSeconds: 3600 }) : null;
    if (link) await assert.rejects(call({ uid: 'outsider' }, 'join', { requestId, code: link.code, channelGeneration: 0 }), { code: 'CHANNEL_TEAM_REQUIRED' });
    const result = await call(hidden, 'join', { requestId, channelGeneration: 0, ...link });
    assert.equal(result.status, admission === 'direct' ? 'joined' : 'pending');
    if (admission === 'approval') {
      await assertFails(getDoc(messageRef));
      const [row] = (await call(owner, 'applications')).applications;
      assert.equal(row.uid, hidden.uid);
      const decision = { uid: hidden.uid, applicationId: row.id, approve: true, actorChannelGeneration: 1 };
      await assert.rejects(call(owner, 'decide', { ...decision, actorChannelGeneration: 2 }), { code: 'STALE_CHANNEL_MEMBERSHIP' });
      await call(owner, 'decide', decision);
    }
    assert.equal((await getDoc(messageRef)).exists(), true);
    const links = (await call(owner, 'get')).invites;
    if (link) assert.equal(links[0].uses, 1);
  });
}

test('independent edits preserve the other fields changed by another channel manager', options, async () => {
  const room = { ...scope, conversationId: 'partial-edits' };
  const call = (actor, op, fields = {}) => execute({ action: 'channelSettings', teamId, generation: 1,
    request: { op, conversationId: room.conversationId, ...fields } }, actor);
  await execute({ action: 'create', ...room, kind: 'channel', title: 'Original title', participantUids: [owner.uid, alice.uid] });
  await call(owner, 'duties', { uid: alice.uid, memberGeneration: 1, channelGeneration: 1, actorChannelGeneration: 1, expectedDutyRevision: 0,
    duties: ['editProfile', 'manageAccess', 'managePosting'], delegate: false });

  await Promise.all([call(owner, 'access', { actorChannelGeneration: 1, admission: 'approval' }), call(alice, 'access', { actorChannelGeneration: 1, visibility: 'directory' })]);
  await Promise.all([call(owner, 'profile', { actorChannelGeneration: 1, title: 'New title' }), call(alice, 'profile', { actorChannelGeneration: 1, description: 'Independently edited' })]);
  await Promise.all([call(owner, 'posting', { actorChannelGeneration: 1, posting: { mode: 'posts' } }), call(alice, 'posting', { actorChannelGeneration: 1, posting: { replies: 'none' } })]);

  const { channel } = await call(owner, 'get');
  assert.equal(channel.admission, 'approval');
  assert.equal(channel.visibility, 'directory');
  assert.equal(channel.title, 'New title');
  assert.equal(channel.description, 'Independently edited');
  assert.deepEqual(channel.posting, { mode: 'posts', senders: 'all', selected: [], replies: 'none' });
});

test('hiding a channel permanently retires only its directory applications', options, async () => {
  const room = 'directory-epoch-room', byLink = { uid: 'link-applicant', name: 'Link applicant' };
  const admin = { actorChannelGeneration: 1 };
  const call = (actor, op, fields = {}) => execute({ action: 'channelSettings', teamId, generation: 1,
    request: { op, ...(op === 'myApplications' ? {} : { conversationId: room }), ...fields } }, actor);
  const teamLink = await teams.execute(owner, { action: 'invite', teamId, name: 'Team fixture',
    requestId: 'extra-team-member', role: 'member', maxUses: 1, ttlSeconds: 3600 });
  await teams.execute(byLink, { action: 'join', code: teamLink.code, requestId: 'extra-member-join' });
  await execute({ action: 'create', ...scope, conversationId: room, kind: 'channel',
    title: 'Review', participantUids: [owner.uid, alice.uid] });
  await call(owner, 'access', { ...admin, visibility: 'directory', admission: 'approval' });
  const { code } = await call(owner, 'createInvite', { ...admin, name: 'Link', requestId: 'epoch-invite', maxUses: 2, ttlSeconds: 3600 });
  const request = { channelGeneration: 0, requestId: 'directory-request' };
  await call(hidden, 'join', request);
  await call(byLink, 'join', { ...request, code });
  const applications = (await call(owner, 'applications')).applications;
  const decide = row => call(owner, 'decide', { ...admin, uid: row.uid, applicationId: row.id, approve: true });
  for (const visibility of ['invite', 'directory']) {
    await call(owner, 'access', { ...admin, visibility });
    assert.equal((await call(hidden, 'myApplications')).applications[0].status, 'invalid');
    assert.deepEqual((await call(owner, 'applications')).applications.map(row => row.uid), [byLink.uid]);
  }
  await assert.rejects(decide(applications.find(row => row.uid === hidden.uid)), { code: 'CHANNEL_APPLICATION_INVALID' });
  assert.equal((await call(hidden, 'join', request)).status, 'invalid');
  await decide(applications.find(row => row.uid === byLink.uid));
  assert.equal((await call(hidden, 'join', { ...request, requestId: 'fresh-directory-request' })).status, 'pending');
});

test('manager writes reject a previous channel admission after the same duties are reassigned', options, async () => {
  const room = 'channel-manager-epoch';
  const call = (actor, op, fields = {}) => execute({ action: 'channelSettings', teamId, generation: 1,
    request: { op, conversationId: room, ...fields } }, actor);
  await execute({ action: 'create', ...scope, conversationId: room, kind: 'channel',
    title: 'Original', participantUids: [owner.uid, alice.uid] });
  const grant = channelGeneration => call(owner, 'duties', { uid: alice.uid, memberGeneration: 1, channelGeneration,
    actorChannelGeneration: 1, expectedDutyRevision: 0, duties: ['editProfile', 'manageAccess', 'managePosting', 'manageInvites', 'manageBots'], delegate: false });
  await grant(1);
  const linkOptions = { name: 'Link', requestId: 'manager-invite', maxUses: 2, ttlSeconds: 3600 };
  await call(owner, 'access', { visibility: 'directory', actorChannelGeneration: 1 });
  await call(alice, 'createInvite', { ...linkOptions, actorChannelGeneration: 1 });
  const inviteId = (await call(alice, 'get')).invites[0].id;
  await assert.rejects(call(alice, 'profile', { title: 'Missing admission' }), { name: 'ZodError' });
  await call(alice, 'leave', { channelGeneration: 1 });
  const joined = await call(alice, 'join', { requestId: 'manager-new-entry', channelGeneration: 2 });
  await grant(joined.channelGeneration);
  for (const [op, fields] of [
    ['profile', { title: 'Stale title' }], ['posting', { posting: { mode: 'posts' } }],
    ['access', { visibility: 'invite' }], ['createInvite', linkOptions], ['revokeInvite', { inviteId }],
    ['detachBot', { botId: 'absent-bot' }],
  ]) {
    await assert.rejects(call(alice, op, { ...fields, actorChannelGeneration: 1 }), { code: 'STALE_CHANNEL_MEMBERSHIP' });
  }
  assert.equal((await call(alice, 'get')).channel.title, 'Original');
  assert.equal((await call(alice, 'get')).invites[0].revoked, false);
  await call(alice, 'profile', { title: 'Fresh title', actorChannelGeneration: joined.channelGeneration });
  assert.equal((await call(alice, 'get')).channel.title, 'Fresh title');
});

test('switching to direct admission retires prior approval state without consuming its link', options, async () => {
  const room = { conversationId: 'admission-transition' };
  await execute({ action: 'create', ...scope, ...room, kind: 'channel', title: 'Review', participantUids: [owner.uid, alice.uid] });
  const call = (actor, op, fields = {}) => execute({ action: 'channelSettings', teamId, generation: 1,
    request: { op, ...(op === 'myApplications' ? {} : room), ...fields } }, actor);
  const configure = admission => call(owner, 'access', { actorChannelGeneration: 1, admission, visibility: 'directory' });
  await configure('approval');
  const { code } = await call(owner, 'createInvite', { actorChannelGeneration: 1, requestId: 'link-review', name: 'Review', maxUses: 3, ttlSeconds: 3600 });
  const join = requestId => call(hidden, 'join', { code, channelGeneration: 0, requestId });
  const before = (await call(owner, 'get')).applicationRevision;
  assert.equal((await join('first-application')).status, 'pending');
  const after = await call(owner, 'applications');
  assert.equal(after.nextRefreshAt, now + 3600_000);
  const pendingRevision = (await call(owner, 'get')).applicationRevision;
  assert.ok(pendingRevision > before);
  assert.equal((await call(hidden, 'preview', { code })).nextRefreshAt, after.nextRefreshAt);

  await configure('direct');
  assert.equal((await call(hidden, 'preview', { code })).status, 'invalid');
  const applicationProjection = (await call(hidden, 'myApplications')).applications[0];
  assert.equal(applicationProjection.status, 'invalid');
  assert.equal(applicationProjection.directoryAdmission, 'direct');
  assert.ok(applicationProjection.channelApplicationRevision > pendingRevision);
  assert.equal((await join('first-application')).status, 'invalid');
  const decision = { uid: hidden.uid, applicationId: after.applications[0].id, approve: true, actorChannelGeneration: 1 };
  await assert.rejects(call(owner, 'decide', decision), { code: 'CHANNEL_APPLICATION_INVALID' });
  assert.deepEqual((await call(owner, 'applications')).applications, []);
  assert.equal((await call(owner, 'get')).invites[0].uses, 0);

  await configure('approval');
  assert.equal((await join('first-application')).status, 'invalid');
  await configure('direct');
  assert.equal((await join('confirmed-direct-entry')).status, 'joined');
  assert.equal((await call(owner, 'get')).invites[0].uses, 1);
  const receipts = db.doc(`teams/${teamId}/conversations/${room.conversationId}`).collection('joinRequests');
  assert.equal((await receipts.get()).size, 2);
});

for (const invalidation of ['revoke', 'expire']) {
  test(`${invalidation} invalidates pending application before any approval or usage`, options, async () => {
    const room = { ...scope, conversationId: 'approval-room' };
    const call = (actor, op, fields = {}) => execute({ action: 'channelSettings', teamId, generation: 1,
      request: { op, ...(op === 'myApplications' ? {} : { conversationId: room.conversationId }), ...fields } }, actor);
    await execute({ action: 'create', ...room, kind: 'channel', title: 'Budget', participantUids: [owner.uid, alice.uid] });
    await call(owner, 'access', { actorChannelGeneration: 1, visibility: 'invite', admission: 'approval' });
    const [a, b] = await Promise.all([
      call(owner, 'createInvite', { actorChannelGeneration: 1, requestId: 'link-aaa', name: 'One', maxUses: 1, ttlSeconds: 3600 }),
      call(owner, 'createInvite', { actorChannelGeneration: 1, requestId: 'link-bbb', name: 'Two', maxUses: 1, ttlSeconds: 86400 }),
    ]);
    assert.notEqual(a.code, b.code);
    const requestId = 'same-id-on-retry';
    await call(hidden, 'join', { code: a.code, requestId, channelGeneration: 0 });
    const [original] = (await call(owner, 'applications')).applications;
    if (invalidation === 'revoke') {
      const link = (await call(owner, 'get')).invites.find(row => row.code === a.code);
      await call(owner, 'revokeInvite', { actorChannelGeneration: 1, inviteId: link.id });
    } else now += 3600000;
    await assert.rejects(call(hidden, 'preview', { code: a.code }), {
      code: invalidation === 'revoke' ? 'CHANNEL_INVITE_REVOKED' : 'CHANNEL_INVITE_EXPIRED',
    });
    assert.equal((await call(hidden, 'myApplications')).applications[0].status, 'invalid');
    await assert.rejects(call(owner, 'decide', { uid: hidden.uid, applicationId: original.id, approve: true, actorChannelGeneration: 1 }), { code: 'CHANNEL_APPLICATION_INVALID' });
    await assert.rejects(execute({ action: 'history', ...room }, hidden), { code: 'CONVERSATION_REQUIRED' });
    assert.equal((await call(owner, 'applications')).applications.length, 0);
    await call(hidden, 'join', { code: b.code, requestId, channelGeneration: 0 });
    const [replacement] = (await call(owner, 'applications')).applications;
    assert.notEqual(replacement.id, original.id);
    await assert.rejects(call(owner, 'decide', { uid: hidden.uid, applicationId: original.id, approve: true, actorChannelGeneration: 1 }), { code: 'CHANNEL_APPLICATION_INVALID' });
    const approve = () => call(owner, 'decide', { uid: hidden.uid, applicationId: replacement.id, approve: true, actorChannelGeneration: 1 });
    await Promise.all([approve(), approve()]);
    const links = (await call(owner, 'get')).invites;
    assert.equal(links.find(row => row.code === a.code).uses, 0);
    assert.equal(links.find(row => row.code === b.code).uses, 1);
    assert.deepEqual((await execute({ action: 'history', ...room }, hidden)).messages, []);
  });
}

test('two different approvals compete for the last spot on a named link', options, async () => {
  const other = { uid: 'fourth-member' }, room = { ...scope, conversationId: 'last-spot-room' };
  const { code: teamCode } = await teams.execute(owner, { action: 'invite', name: 'Team admission', teamId,
    requestId: 'team-extra-member', role: 'member', maxUses: 1, ttlSeconds: 3600 });
  await teams.execute(other, { action: 'join', code: teamCode, requestId: 'join-extra-member' });
  await execute({ action: 'create', ...room, kind: 'channel', title: 'Review', participantUids: [owner.uid, alice.uid] });
  const call = (actor, op, fields = {}) => execute({ action: 'channelSettings', teamId, generation: 1,
    request: { op, conversationId: room.conversationId, ...fields } }, actor);
  await call(owner, 'access', { actorChannelGeneration: 1, visibility: 'invite', admission: 'approval' });
  const { code } = await call(owner, 'createInvite', { actorChannelGeneration: 1, requestId: 'last-room-spot', name: 'Last spot', maxUses: 1, ttlSeconds: 3600 });
  await Promise.all([call(hidden, 'join', { code, requestId: 'hidden-request', channelGeneration: 0 }),
    call(other, 'join', { code, requestId: 'other-request', channelGeneration: 0 })]);
  const details = await observeChannelRead(owner, { op: 'get', conversationId: room.conversationId });
  assert.deepEqual(details.batches.map(batch => batch.length), [2, 2]);
  assert.deepEqual(details.response.channel.posting, { mode: 'chat', senders: 'all', selected: [], replies: 'all' });
  const { response, queries, documents, batches } = await observeChannelRead(owner, { op: 'applications', conversationId: room.conversationId });
  const requests = response.applications;
  assert.deepEqual(queries.map(page => page.length), [2]);
  assert.deepEqual(documents, [`teams/${teamId}/conversations/${room.conversationId}`]);
  assert.deepEqual(batches.map(batch => batch.length), [2, 3]);
  assert.equal(batches[1].filter(path => path.includes('/invites/')).length, 1);
  assert.deepEqual(requests.map(row => row.inviteName), ['Last spot', 'Last spot']);
  const outcomes = await Promise.allSettled(requests.map(row => call(owner, 'decide', { uid: row.uid, applicationId: row.id, approve: true, actorChannelGeneration: 1 })));
  assert.equal(outcomes.filter(outcome => outcome.status === 'fulfilled').length, 1);
  assert.equal(outcomes.find(outcome => outcome.status === 'rejected').reason.code, 'CHANNEL_APPLICATION_INVALID');
  assert.equal((await call(owner, 'get')).invites[0].uses, 1);
  await assert.rejects(call(hidden, 'preview', { code }), { code: 'CHANNEL_INVITE_EXHAUSTED' });
});

test('Channel sends and retries retain the admission recorded by the committed receipt', options, async () => {
  const room = { ...scope, conversationId: 'channel-admission-send' };
  const settings = (request, actor = owner) => execute({ action: 'channelSettings', teamId, generation: 1,
    request: { ...request, conversationId: room.conversationId } }, actor);
  await execute({ action: 'create', ...room, kind: 'channel', title: 'Channel', participantUids: [owner.uid, alice.uid] });
  await settings({ op: 'access', actorChannelGeneration: 1, visibility: 'directory', admission: 'direct' });
  const first = command({ ...room, channelGeneration: 1, channelMode: 'chat' });
  const committed = await execute(first, alice);
  await settings({ op: 'leave', channelGeneration: 1 }, alice);
  const ref = db.doc(`teams/${teamId}/conversations/${room.conversationId}`);
  const directory = await execute({ action: 'channelSettings', teamId, generation: 1, request: { op: 'directory' } }, alice);
  const left = directory.channels.find(row => row.id === room.conversationId).channelGeneration;
  await settings({ op: 'join', requestId: 'channel-rejoin-send', channelGeneration: left }, alice);
  const rejoined = (await ref.get()).data().channelMemberGenerations['user:alice'];
  assert.ok(rejoined > 1);
  assert.deepEqual(await execute(first, alice), committed);
  const next = command({ ...room, channelGeneration: rejoined, channelMode: 'chat', messageId: 'message02', changeId: 'change002' });
  assert.equal((await execute(next, alice)).changeSeq, committed.changeSeq + 1);
  assert.equal((await ref.collection('changes').doc(first.changeId).get()).data().channelGeneration, 1);
  assert.equal((await ref.collection('changes').doc(next.changeId).get()).data().channelGeneration, rejoined);
});

test('posts keep history and enforce separate sender and reply rules at commit', options, async () => {
  const room = { ...scope, conversationId: 'posting-room' };
  await execute({ action: 'create', ...room, kind: 'channel', title: 'Channel', participantUids: [owner.uid, alice.uid] });
  const config = (mode, senders, replies) => execute({ action: 'channelSettings', teamId, generation: 1, request: {
    op: 'posting', actorChannelGeneration: 1, conversationId: room.conversationId, posting: { mode, senders, selected: senders === 'selected' ? ['user:owner'] : [], replies }
  } });
  const send = (id, actor, channelMode, replyTo, formats) => execute(command({ ...room, messageId: `message-${id}`, changeId: `change-${id}`, channelGeneration: 1, channelMode, replyTo, formats }), actor);
  await send('old', alice, 'chat');
  await send('quote', owner, 'chat', 'message-old');
  await config('posts', 'selected', 'all');
  await assert.rejects(send('stale', owner, 'chat'), { code: 'CHANNEL_MODE_CHANGED' });
  await assert.rejects(send('denied', alice, 'posts'), { code: 'CHANNEL_POSTING_DENIED' });
  const formats = [{ offset: 0, length: 9, style: 1 }];
  await send('post', owner, 'posts', undefined, formats);
  await send('reply', alice, 'posts', 'message-post', formats);
  await send('nested', alice, 'posts', 'message-reply');
  await config('posts', 'selected', 'authors');
  await assert.rejects(send('restricted', alice, 'posts', 'message-post'), { code: 'CHANNEL_POSTING_DENIED' });
  await config('posts', 'all', 'none');
  await assert.rejects(send('closed', owner, 'posts', 'message-post'), { code: 'CHANNEL_POSTING_DENIED' });
  await config('chat', 'all', 'all');
  await assert.rejects(send('archived', owner, 'chat', 'message-post'), { code: 'CHANNEL_MODE_CHANGED' });
  await send('new', alice, 'chat');
  const { messages: history } = await execute({ action: 'history', ...room });
  const post = await execute({ action: 'postHistory', ...room, postId: 'message-post' }, alice);
  assert.equal(post.root.id, 'message-post');
  assert.deepEqual(post.root.formats, formats);
  assert.deepEqual(post.replies[0].formats, formats);
  assert.deepEqual(post.replies.map(item => item.id), ['message-reply', 'message-nested']);
  assert.equal(post.next, null);
  await assert.rejects(execute({ action: 'postHistory', ...room, postId: 'message-post' }, hidden), { code: 'CONVERSATION_REQUIRED' });
  assert.deepEqual(history.map(m => [m.id, m.channelPost ?? false, m.postId ?? null, m.replyTo ?? null]), [
    ['message-old', false, null, null], ['message-quote', false, null, 'message-old'], ['message-post', true, null, null],
    ['message-reply', false, 'message-post', 'message-post'], ['message-nested', false, 'message-post', 'message-reply'], ['message-new', false, null, null],
  ]);
});

test('bot dependency blocks removal until resolved and Bot identities use the same posting policy', options, async () => {
  const room = { ...scope, conversationId: 'bot-guard-room' };
  await execute({ action: 'create', ...room, kind: 'channel', title: 'Channel', participantUids: [owner.uid, alice.uid] });
  const botId = 'minutes-bot', principal = `shared_bot:${botId}`;
  const ref = db.doc(`teams/${teamId}/conversations/${room.conversationId}`);
  await ref.update({ participants: ['user:alice', 'user:owner', principal] });
  await db.doc(`teams/${teamId}/sharedBots/${botId}`).set({ name: 'Minutes Bot', identity: { maintainer: { uid: alice.uid, generation: 1 } } });
  const call = (request, actor = owner) => execute({ action: 'channelSettings', teamId, generation: 1, request: { ...request, conversationId: room.conversationId } }, actor);
  const { mayPost } = await import('../src/channel-settings.mjs');
  await call({ op: 'posting', actorChannelGeneration: 1, posting: { mode: 'posts', senders: 'selected', selected: [principal], replies: 'none' } });
  const c = (await ref.get()).data();
  assert.equal(mayPost(c, principal), true);
  assert.equal(mayPost(c, principal, true), false);
  assert.equal(mayPost(c, 'user:alice'), false);
  const remove = { op: 'remove', uid: alice.uid, channelGeneration: 1, actorChannelGeneration: 1 };
  assert.deepEqual(await call(remove), { blockedBy: [{ id: botId, name: 'Minutes Bot' }] });
  assert.ok((await ref.get()).data().memberUids.includes(alice.uid));
  await call({ op: 'detachBot', actorChannelGeneration: 1, botId }, alice);
  await call(remove);
  assert.ok(!(await ref.get()).data().memberUids.includes(alice.uid));
});

test('post likes are reversible and views unique across retries, members and older posts', options, async () => {
  const room = { ...scope, conversationId: 'post-metrics' }, postId = 'original-post';
  await execute({ action: 'create', ...room, kind: 'channel', title: 'Updates', participantUids: [owner.uid, alice.uid] });
  await execute({ action: 'channelSettings', teamId, generation: room.generation, request: { op: 'posting', actorChannelGeneration: 1,
    conversationId: room.conversationId, posting: { mode: 'posts', senders: 'selected', selected: ['user:owner'], replies: 'all' } } });
  const post = fields => command({ ...room, channelGeneration: 1, channelMode: 'posts', ...fields });
  await execute(post({ messageId: postId, changeId: 'publish-post' }));
  const interact = (actor, liked) => execute({ action: 'postInteraction', ...room, postId, ...(liked !== undefined ? { liked } : {}) }, actor);
  await Promise.all([interact(alice, true), interact(alice, true), interact(owner)]);
  assert.deepEqual(await interact(alice), { liked: true, stats: { replies: 0, likes: 1, views: 2, revision: 2 } });
  assert.deepEqual(await interact(alice, false), { liked: false, stats: { replies: 0, likes: 0, views: 2, revision: 3 } });
  await assert.rejects(interact(hidden, true), { code: 'CONVERSATION_REQUIRED' });
  const client = environment.authenticatedContext(alice.uid).firestore();
  const path = `teams/${teamId}/conversations/${room.conversationId}/messages/${postId}`;
  assert.equal((await getDoc(doc(client, path + '/postViewers/' + alice.uid))).data().liked, false);
  await assertFails(getDoc(doc(client, path + '/postViewers/' + owner.uid)));
  await assertFails(setDoc(doc(client, path + '/postViewers/' + alice.uid), { liked: true }));
  await assertFails(setDoc(doc(client, path), { postStats: { likes: 99 } }, { merge: true }));
  await execute(post({ messageId: 'reply-one', changeId: 'reply-one-change', replyTo: postId }), alice);
  await execute(post({ messageId: 'reply-two', changeId: 'reply-two-change', replyTo: 'reply-one' }), alice);
  await execute(post({ messageId: 'reply-one', changeId: 'recall-reply', operation: 'recall', text: '' }), alice);
  assert.equal((await interact(owner)).stats.replies, 1);
  const root = db.doc(`teams/${teamId}/conversations/${room.conversationId}/messages/${postId}`);
  const { postStats } = (await root.get()).data();
  assert.deepEqual((await interact(alice)).stats, postStats);
  assert.equal(postStats.views, 2);
  assert.equal(postStats.replies, 1);
  await execute(post({ messageId: postId, changeId: 'recall-post', operation: 'recall', text: '' }));
  await assert.rejects(interact(alice, true), { code: 'CHANNEL_POST_REQUIRED' });
  const afterRecall = (await root.parent.parent.get()).data();
  await assert.rejects(execute(post({ messageId: 'late-direct', changeId: 'late-direct-change', replyTo: postId }), alice),
    { code: 'CHANNEL_POST_REQUIRED' });
  await assert.rejects(execute(post({ messageId: 'late-nested', changeId: 'late-nested-change', replyTo: 'reply-two' }), alice),
    { code: 'CHANNEL_POST_REQUIRED' });
  assert.deepEqual((await root.parent.parent.get()).data(), afterRecall);
  assert.equal((await root.get()).data().postStats.replies, 1);
});

test('ordinary Dataset share freezes Channel admission and mode across builds and delivery', options, async () => {
  const cid = 'dataset-channel', destination = { team: teamId, conversation: cid };
  const thread = db.doc(`teams/${teamId}/conversations/${cid}`);
  await execute({ action: 'create', ...scope, conversationId: cid, kind: 'channel', title: 'Reports', participantUids: [owner.uid, alice.uid] });
  const dataset = 'test-orders', reference = { kind: 'snapshot', dataset, snapshot: 'fixed' };
  let ready = false, changeDuringPrepare = false;
  const setMode = mode => thread.update({ posting: { mode, senders: 'all', selected: [], replies: 'all' } });
  const gateway = createDatasetGateway('https://core.test', async (url, init) => {
    if (url.pathname === '/v2/contract') return Response.json({ protocol: DATA_PROTOCOL_VERSION, contractSha256: DATA_CONTRACT_SHA256 });
    const { command, operation } = JSON.parse(init.body);
    if (['startSnapshot', 'advanceSnapshot'].includes(command.action)) return Response.json({ reference, ready });
    if (command.action === 'prepareShare') {
      const grant = 'grant_' + operation, messageId = 'share_' + grant;
      await db.doc(`datasetV2/${dataset}/grants/${grant}`).set({ status: 'pending', issuer: owner.uid, destination,
        textDigest: command.share.textDigest, message: messageId, audience: { [owner.uid]: 1, [alice.uid]: 1 } });
      if (changeDuringPrepare) await setMode('chat');
      return Response.json({ reference, grant, messageId });
    }
    assert.equal(command.action, 'activateShare');
    return Response.json({ grant: command.grant });
  });
  const send = (fields = {}) => gateway.datasets(db, owner, 'fixture-token', { action: 'share', dataset, destination, generation: 1,
    channelMode: 'chat', channelGeneration: 1, operation: 'original', audienceDigest: 'audience', text: 'Report', ...fields });
  await assert.rejects(send({ channelMode: undefined, channelGeneration: undefined }), { code: 'STALE_CHANNEL_MEMBERSHIP' });
  assert.equal((await send()).status, 'building');
  await setMode('posts');
  await assert.rejects(send(), { code: 'CHANNEL_MODE_CHANGED' });
  await assert.rejects(send({ channelMode: 'posts' }), { code: 'DATA_SHARE_CHANGED' });
  await thread.update({ channelMemberGenerations: { ['user:' + owner.uid]: 3, ['user:' + alice.uid]: 1 } });
  await assert.rejects(send(), { code: 'STALE_CHANNEL_MEMBERSHIP' });
  await assert.rejects(send({ channelGeneration: 3, channelMode: 'posts' }), { code: 'DATA_SHARE_CHANGED' });

  const fresh = { operation: 'confirmed', channelMode: 'posts', channelGeneration: 3 };
  ready = true;
  assert.equal((await send(fresh)).status, 'published');
  assert.equal((await send(fresh)).status, 'published');
  assert.equal((await thread.collection('messages').doc('share_grant_confirmed').get()).get('channelPost'), true);
  changeDuringPrepare = true;
  await assert.rejects(send(fresh), { code: 'CHANNEL_MODE_CHANGED' });
  await setMode('posts');
  await assert.rejects(send({ ...fresh, operation: 'racing' }), { code: 'CHANNEL_MODE_CHANGED' });
  assert.equal((await thread.get()).get('lastSeq'), 1);
});

test('scheduled Dataset delivery preserves its captured channel mode and publishes canonical post metadata', options, async () => {
  const room = { ...scope, conversationId: 'scheduled-posts' };
  await execute({ action: 'create', ...room, kind: 'channel', title: 'Scheduled reports', participantUids: [owner.uid, alice.uid] });
  const destination = { team: teamId, conversation: room.conversationId };
  const thread = db.doc(`teams/${teamId}/conversations/${room.conversationId}`);
  const dataset = 'weekly-reports', reference = { kind: 'snapshot', dataset, snapshot: 'latest' };
  const task = { permit: 'weekly-permit', taskKey: 'weekly-task', task: 'weekly-summary', logicalRun: 'monday' };
  const text = 'Scheduled weekly report', planDigest = 'approved-plan';
  const seedDelivery = async (id, channelMode, channelGeneration = 1) => {
    const messageId = 'scheduled-' + id;
    const batch = db.batch();
    batch.set(db.doc(`datasetV2/${dataset}`), { owner: { kind: 'user', id: owner.uid }, deleted: false });
    batch.set(db.doc(`datasetV2/${dataset}/grants/${id}`), {
      status: 'pending', issuer: owner.uid, task, message: messageId, reference, destination,
      audience: { [owner.uid]: 1, [alice.uid]: 1 },
      textDigest: createHash('sha256').update(text).digest('base64url'),
    });
    batch.set(db.doc(`datasetV2Permits/${task.permit}`), {
      uid: owner.uid, dataset, digest: planDigest, revoked: false, plan: { expires: Math.floor(now / 1000) + 60 },
    });
    batch.set(db.doc(`datasetV2Tasks/${task.taskKey}`), { permit: task.permit, deleted: false });
    batch.set(db.doc(`datasetV2Deliveries/${id}`), {
      state: 'pending', dataset, task, destination, reference, messageId, issuer: owner.uid, text, planDigest,
      ...(channelMode ? { channelMode, channelGeneration } : {}),
    });
    await batch.commit();
    return thread.collection('messages').doc(messageId);
  };
  const stale = await seedDelivery('chat-intent', 'chat');
  await execute({ action: 'channelSettings', teamId, generation: 1, request: {
    op: 'posting', actorChannelGeneration: 1, conversationId: room.conversationId,
    posting: { mode: 'posts', senders: 'selected', selected: ['user:owner'], replies: 'all' },
  } });
  assert.equal(await deliverDatasetTaskOutput(db, 'chat-intent', () => now), 'approvalChanged');
  assert.equal(await deliverDatasetTaskOutput(db, 'chat-intent', () => now), 'approvalChanged');
  assert.equal((await stale.get()).exists, false);
  const legacy = await seedDelivery('missing-channel-intent');
  const previousAdmission = await seedDelivery('stale-channel-admission', 'posts', 2);
  assert.equal(await deliverDatasetTaskOutput(db, 'missing-channel-intent', () => now), 'approvalChanged');
  assert.equal(await deliverDatasetTaskOutput(db, 'stale-channel-admission', () => now), 'approvalChanged');
  assert.equal((await legacy.get()).exists, false);
  assert.equal((await previousAdmission.get()).exists, false);

  const dataTeam = db.collection('teams').doc('scheduled-data-owner');
  await dataTeam.set({ state: 'active', kind: 'ordinary' });
  await dataTeam.collection('members').doc(owner.uid).set({ role: 'admin', generation: 1, duties: ['manageInvites'] });
  const unauthorized = await seedDelivery('dataset-owner-changed', 'posts');
  await db.doc(`datasetV2/${dataset}`).update({ owner: { kind: 'team', id: dataTeam.id } });
  assert.equal(await deliverDatasetTaskOutput(db, 'dataset-owner-changed', () => now), 'approvalChanged');
  assert.equal((await unauthorized.get()).exists, false);

  const post = await seedDelivery('posts-intent', 'posts');
  assert.equal(await deliverDatasetTaskOutput(db, 'posts-intent', () => now), 'delivered');
  assert.equal(await deliverDatasetTaskOutput(db, 'posts-intent', () => now), 'delivered');
  const stored = (await post.get()).data();
  assert.equal(stored.author.kind, 'task');
  assert.equal(stored.channelPost, true);
  assert.deepEqual(stored.postStats, { replies: 0, likes: 0, views: 0, revision: 0 });
  assert.equal(stored.resourceGrant, 'posts-intent');
  assert.equal((await thread.get()).data().lastSeq, 1);
});

test('staged Visualization and Dataset Page publications keep the Channel mode observed at reservation', options, async () => {
  const room = { ...scope, conversationId: 'upload-intent' };
  const destination = { team: teamId, conversation: room.conversationId };
  await execute({ action: 'create', ...room, kind: 'channel', title: 'Publications', participantUids: [owner.uid, alice.uid] });
  const thread = db.doc(`teams/${teamId}/conversations/${room.conversationId}`);
  const posting = mode => execute({ action: 'channelSettings', teamId, generation: 1, request: {
    op: 'posting', actorChannelGeneration: 1, conversationId: room.conversationId, posting: { mode, senders: 'all', selected: [], replies: 'all' },
  } });
  const dataset = 'orders', via = 'share-orders', source = 'original-share';
  const reference = { kind: 'dataset', dataset };
  await db.doc(`datasetV2/${dataset}/grants/${via}`).set({
    destination, audience: { alice: 1, owner: 1 }, issuer: owner.uid, message: source, mode: 'live', reference, status: 'active',
  });
  await thread.collection('messages').doc(source).set({ resourceRef: reference, resourceGrant: via });
  let onPageUpload;
  const bytesByKey = new Map();
  const bucket = { file(key) { return {
    async save(bytes) {
      if (bytesByKey.has(key)) throw Object.assign(new Error('Already exists'), { code: 412 });
      bytesByKey.set(key, Buffer.from(bytes));
      if (key.startsWith('dataset-pages/')) await onPageUpload?.();
    },
    async download() { return [bytesByKey.get(key)]; },
  }; } };
  const visualizations = createTeamVisualizations({ db, bucket, channels: '*', clock: () => now });
  const viz = request => visualizations.execute(owner, 'token', { ...room, ...request });
  const { audienceDigest } = await viz({ action: 'audience' });
  const sample = markupPackage('Quarterly chart', '<p>Chart</p>');
  const visual = { action: 'publish', operation: 'publish-chart', audienceDigest, package: sample.package };
  const upload = await viz({ ...visual, stage: 'prepare' });
  await putFixtureParts(upload, sample.chunks, viz);
  await posting('posts');
  await assert.rejects(viz({ ...visual, stage: 'commit' }), { code: 'CHANNEL_MODE_CHANGED' });
  assert.equal((await thread.collection('messages').doc(upload.message).get()).exists, false);

  const pages = createDatasetPages({ db, bucket, datasets: async () => ({}) });
  const { audienceDigest: pageDigest } = await pages.execute(owner, 'token', { action: 'prepare', dataset, via, destination });
  const page = { action: 'publish', page: 'quarterly-page', operation: 'publish-page', audienceDigest: pageDigest,
    generation: 1, dataset, via, destination, bundle: { title: 'Quarterly update', html: '<p>Report</p>', assets: {}, actions: {} } };
  onPageUpload = () => posting('chat');
  await assert.rejects(pages.execute(owner, 'token', page), { code: 'CHANNEL_MODE_CHANGED' });
  onPageUpload = undefined;
  await assert.rejects(pages.execute(owner, 'token', page), { code: 'CHANNEL_MODE_CHANGED' });
  const quota = db.doc(`datasetPageQuotas/${teamId}`), allocated = (await quota.get()).get('bytes');
  const confirmed = { ...page, operation: 'confirm-page' };
  const result = await pages.execute(owner, 'token', confirmed);
  assert.equal((await quota.get()).get('bytes'), allocated);
  assert.equal((await thread.collection('messages').doc(result.messageId).get()).get('channelPost'), undefined);
  assert.equal((await db.doc(`datasetPages/${page.page}/versions/${result.reference.version}`).get()).get('status'), 'active');
  await posting('posts');
  assert.deepEqual(await pages.execute(owner, 'token', confirmed), result);
  assert.equal((await thread.get()).get('lastSeq'), 1);
});

test('a v1 dataRef is not a message field any more: it is refused on create, edit and recall, and nothing is written', options, async () => {
  const reference = { dataset: 'orders', record: 'order-1', revision: 1, schemaVersion: 1 };
  await assert.rejects(execute(command({ dataRef: reference })), { name: 'ZodError' });
  assert.equal(await stored('message01'), undefined);
  await execute(command());
  for (const change of [{ operation: 'edit', changeId: 'change002', text: 'Edited' }, { operation: 'recall', changeId: 'change003', text: '' }]) {
    await assert.rejects(execute(command({ ...change, dataRef: reference })), { name: 'ZodError' });
  }
  assert.equal((await stored('message01')).text, 'Synthetic message');
  assert.equal((await conversationRef().get()).data().lastChangeSeq, 1);
  // The message handler refuses it the same way over HTTP.
  const handler = createTeamsHandler({ store: teams, verifyToken: async () => ({ uid: owner.uid }) });
  const answer = await handler(new Request('https://teams.test/v1/teams/messages', { method: 'POST', headers: { Authorization: 'Bearer fixture' },
    body: JSON.stringify(command({ messageId: 'message02', changeId: 'change004', dataRef: reference })) }));
  assert.equal(answer.status, 400);
  assert.deepEqual(await answer.json(), { error: { code: 'INVALID_INPUT' } });
});

test('noticeMessage returns only the authorized target outside the history window and does not mark it read', options, async () => {
  const thread = conversationRef(), records = thread.collection('messages'), batch = db.batch();
  for (let seq = 1; seq <= 100; seq++) batch.set(records.doc('message_' + seq), { seq, text: 'text ' + seq,
    ...(seq === 2 ? { taskIds: ['old_task'] } : {}), ...(seq === 3 ? { recalled: true, text: '' } : {}) });
  batch.update(thread, { lastSeq: 100, lastChangeSeq: 100 });
  await batch.commit();
  const read = thread.collection('reads').doc(alice.uid), before = (await read.get()).data();
  const notice = { action: 'noticeMessage', ...scope, seq: 2 };
  const preview = async (fields = {}, actor = alice) => (await execute({ ...notice, ...fields }, actor)).messages;
  const page = await execute({ ...scope, action: 'history' }, alice);
  assert.equal(page.messages.length, 50);
  assert.equal(page.messages[0].seq, 51);
  assert.deepEqual((await preview()).map(m => m.id), ['message_2']);
  assert.deepEqual((await preview({ messageId: 'message_2' })).map(m => m.text), ['text 2']);
  assert.deepEqual(await preview({ messageId: 'message_1' }), []);
  assert.deepEqual(await preview({ messageId: 'message_missing' }), []);
  assert.deepEqual(await preview({ seq: 200 }), []);
  assert.equal((await preview({ seq: 3 }))[0].recalled, true);
  assert.deepEqual(await preview({ taskId: 'other_task', messageId: 'message_2' }), []);
  assert.deepEqual((await preview({ seq: 88, taskId: 'old_task', messageId: 'message_2' })).map(m => m.id), ['message_2']);
  assert.deepEqual(await preview({ seq: 1, taskId: 'old_task', messageId: 'message_2' }), []);
  await assert.rejects(preview({ generation: 2 }), { code: 'STALE_MEMBERSHIP' });
  await assert.rejects(preview({}, hidden), { code: 'CONVERSATION_REQUIRED' });
  await assert.rejects(preview({ messageId: 'bad/path' }));
  assert.deepEqual((await read.get()).data(), before);
});
