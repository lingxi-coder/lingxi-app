import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore as adminFirestore } from 'firebase-admin/firestore';
import { collection, collectionGroup, deleteDoc, deleteField, doc, getDoc, getDocs, orderBy, query,
  runTransaction, serverTimestamp, setDoc, updateDoc, where, writeBatch } from 'firebase/firestore';
import { createTeamConversation, prepareSharedConversation } from '../src/team-conversations.mjs';
import { TeamMessagesStore } from '../src/team-messages.mjs';
import { messagePreview } from '../src/team-message-preview.mjs';

const projectId = 'demo-lingxi-teams-t0';
const emulator = process.env.FIRESTORE_EMULATOR_HOST;
const options = { skip: !emulator, timeout: 30_000 };
const sharedBotId = 'shared_bot01', principal = `shared_bot:${sharedBotId}`;
const bot = { name: 'Fixture Bot', identity: { schemaVersion: 1, sharedBotId, teamId: 'team-test',
  maintainer: { uid: 'owner', generation: 1 }, activeDeploymentId: 'deployment01', revision: 1, state: 'published',
  usePolicy: { mode: 'listed', members: [{ uid: 'alice', generation: 1 }] } } };
let environment, adminApp, admin;
const user = uid => environment.authenticatedContext(uid).firestore();
const ref = (db, suffix) => doc(db, `teams/team-test/${suffix}`);
const groupId = 'ordinary';
const conversation = (id = groupId) => ({ teamId: 'team-test', conversationId: id, callerUid: 'alice', callerGeneration: 1, kind: 'group', title: 'Fixture', participants: ['user:alice', 'user:bob'] });
const create = (input = conversation()) => createTeamConversation(admin, input);
const createBotChat = (callerUid = 'alice', conversationId = 'bot-chat') => admin.runTransaction(async tx => {
  const value = await prepareSharedConversation(tx, admin.doc('teams/team-test'), { uid: callerUid, generation: 1 },
    { conversationId, kind: 'bot_dm', title: 'Bot', participantUids: [callerUid], sharedBotIds: [sharedBotId] });
  value.write(); return value.record;
});

before(async () => {
  if (!emulator) return;
  const [host, port] = emulator.split(':');
  assert.ok(['127.0.0.1', 'localhost'].includes(host), 'tests must use a local emulator');
  environment = await initializeTestEnvironment({ projectId, firestore: { host, port: Number(port),
    rules: readFileSync(new URL('../../../infra/firebase/firestore.default.rules', import.meta.url), 'utf8') } });
  adminApp = initializeApp({ projectId }, 'teams-rule-tests');
  admin = adminFirestore(adminApp);
});
beforeEach(async () => {
  if (!environment) return;
  await environment.clearFirestore();
  const batch = admin.batch();
  batch.set(admin.doc('teams/team-test'), { name: 'Synthetic team', state: 'active' });
  for (const uid of ['alice', 'bob', 'owner', 'hidden']) batch.set(admin.doc(`teams/team-test/members/${uid}`), { role: 'member', generation: 1 });
  batch.set(admin.doc(`teams/team-test/sharedBots/${sharedBotId}`), bot);
  await batch.commit();
});
after(async () => {
  await environment?.cleanup();
  await admin?.terminate();
  if (adminApp) await deleteApp(adminApp);
});

const defined = value => Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined));
// `last` overrides lastMessage fields on create (undefined drops a field). `pointer` overrides the dotted lastMessage
// updates of an edit/recall: by default the newest message gets the refreshed preview / the recall blanking; null writes none.
function mutation(writer, db, current, { operation = 'create', mid = 'message01', changeId = 'change001', text = 'Synthetic message', author = { kind: 'user', uid: 'alice' }, changeSeq = current.lastChangeSeq + 1, seq = current.lastSeq + 1, cid = groupId, generation = 1, textDigest = createHash('sha256').update(operation === 'recall' ? '' : text).digest('hex'),
  last = {}, pointer, replyTo } = {}, parts = ['conversation', 'message', 'change']) {
  const parent = `conversations/${cid}`;
  const newest = current.lastMessage?.id === mid;
  const kept = pointer !== undefined ? pointer ?? {} : !newest ? {} : operation === 'recall'
    ? { 'lastMessage.preview': '', 'lastMessage.recalled': true } : { 'lastMessage.preview': messagePreview(text) };
  if (parts.includes('conversation')) writer.update(ref(db, parent), { lastChangeSeq: changeSeq, lastChange: { id: changeId, seq: changeSeq },
    ...(operation === 'create' ? { lastSeq: seq, lastMessage: defined({ id: mid, seq, at: serverTimestamp(), author, preview: messagePreview(text), ...last }) } : kept) });
  if (parts.includes('message')) {
    const target = ref(db, `${parent}/messages/${mid}`);
    if (operation === 'create') writer.set(target, { seq, author, kind: 'text', text, ...(replyTo ? { replyTo } : {}), createdAt: serverTimestamp(), changeSeq, changeId });
    else writer.update(target, { text: operation === 'recall' ? '' : text, editedAt: serverTimestamp(), changeSeq, changeId, ...(operation === 'recall' ? { recalled: true } : {}) });
  }
  if (parts.includes('change')) writer.set(ref(db, `${parent}/changes/${changeId}`), { seq: changeSeq, messageId: mid, operation, actorUid: author.kind === 'shared_bot' ? 'owner' : author.uid, generation, ...(current.kind === 'channel' ? { channelGeneration: current.channelMemberGenerations?.[`user:${author.uid}`] ?? 1 } : {}), at: serverTimestamp(), textDigest });
}
async function send(db, args = {}, parts) {
  const current = (await getDoc(ref(db, `conversations/${args.cid ?? groupId}`))).data();
  const batch = writeBatch(db);
  mutation(batch, db, current, args, parts);
  return batch.commit();
}

test('only the current Bot maintainer can read the clock feed', options, async () => {
  const path = `teams/team-test/sharedBots/${sharedBotId}/chatScheduleFeed`;
  await admin.doc(path + '/schedule_01').set({ ownerUid: 'owner', ownerGeneration: 1, ownerSince: 0, id: 'schedule_01', nextRunAt: 2000 });
  const plans = (db, uid, generation, since = 0) => query(collection(db, path), where('ownerUid', '==', uid),
    where('ownerGeneration', '==', generation), where('ownerSince', '==', since));
  assert.equal((await assertSucceeds(getDocs(plans(user('owner'), 'owner', 1)))).size, 1);
  await assertFails(getDocs(collection(user('owner'), path)));
  await assertFails(getDocs(plans(user('alice'), 'owner', 1)));
  await assertFails(setDoc(doc(user('owner'), path + '/schedule_02'), { ownerUid: 'owner', ownerGeneration: 1 }));
  const bot = admin.doc(`teams/team-test/sharedBots/${sharedBotId}`);
  await bot.update({ 'identity.maintainer': { uid: 'alice', generation: 1 }, lastHandoverRevision: 2 });
  await assertFails(getDocs(plans(user('owner'), 'owner', 1)));
  await bot.update({ 'identity.maintainer': { uid: 'owner', generation: 1 }, lastHandoverRevision: 3 });
  await assertFails(getDocs(plans(user('owner'), 'owner', 1)));
  assert.equal((await assertSucceeds(getDocs(plans(user('owner'), 'owner', 1, 3)))).size, 0);
});

test('teams: only default opts into Team rules', () => {
  const config = JSON.parse(readFileSync(new URL('../../../firebase.json', import.meta.url), 'utf8'));
  assert.equal(config.firestore.find(db => db.database === '(default)').rules, 'infra/firebase/firestore.default.rules');
  assert.equal(config.firestore.find(db => db.database === '(default)').indexes, 'infra/firebase/firestore.teams.indexes.json');
  assert.equal(config.firestore.find(db => db.database === 'model-catalog').indexes, 'infra/firebase/firestore.indexes.json');
  const indexes = JSON.parse(readFileSync(new URL('../../../infra/firebase/firestore.teams.indexes.json', import.meta.url), 'utf8'));
  assert.ok(indexes.indexes.some(index => index.collectionGroup === 'tasks' && index.queryScope === 'COLLECTION'
    && index.fields.some(field => field.fieldPath === 'deploymentId')));
  assert.ok(!indexes.indexes.some(index => index.collectionGroup === 'triggers'));
  for (const database of ['model-catalog', 'push-notifications']) assert.equal(config.firestore.find(db => db.database === database).rules, 'infra/firebase/firestore.rules');
});
test('teams: clients cannot create a conversation or inject a hidden reader', options, async () => {
  const alice = user('alice');
  for (const data of [
    { kind: 'dm', participants: ['user:alice', 'user:bob'], memberUids: ['alice', 'bob', 'hidden'] },
    { kind: 'bot_dm', participants: ['user:alice', principal], memberUids: ['alice'] },
  ]) await assertFails(setDoc(ref(alice, 'conversations/injected'), { ...data, title: '', lastSeq: 0, lastMessage: null, lastChangeSeq: 0, lastChange: null }));
  await create();
  await assertFails(updateDoc(ref(alice, `conversations/${groupId}`), { memberUids: ['alice', 'bob', 'hidden'] }));
  await assertFails(getDoc(ref(user('hidden'), `conversations/${groupId}`)));
});
test('teams: trusted creation derives exact ACL, includes Bot owner and checks allowlist', options, async () => {
  const dm = await create();
  assert.deepEqual(dm.record.memberUids, ['alice', 'bob']);
  const botDm = await createBotChat();
  assert.deepEqual(botDm.memberUids, ['alice', 'owner']);
  assert.equal(botDm.sharedBotId, sharedBotId);
  await assertSucceeds(getDoc(ref(user('owner'), 'conversations/bot-chat')));
  await assert.rejects(createBotChat('bob', 'bad-chat'), { status: 403 });
  await assert.rejects(create({ ...conversation(), memberUids: ['hidden'] }), { status: 400 });
  await assert.rejects(create({ ...conversation('invalid1'), participants: ['user:alice', 'user:alice'] }), { status: 400 });
  await assert.rejects(create({ ...conversation('invalid2'), participants: ['user:alice', 'user:missing'] }), { status: 403 });
});
test('teams: trusted creation retries are idempotent, identity changes conflict', options, async () => {
  const [a, b] = await Promise.all([create(), create()]);
  assert.deepEqual(a, b);
  await assert.rejects(create({ ...conversation(), title: 'Different request' }), { status: 409 });
  await admin.doc('teams/team-test/members/alice').delete();
  await assert.rejects(create(), { status: 403 });
});
test('teams: unauthenticated, nonmember, removed member and deleted team cannot access history', options, async () => {
  await create();
  const alice = user('alice');
  await send(alice);
  for (const db of [environment.unauthenticatedContext().firestore(), user('outsider')]) await assertFails(getDoc(ref(db, `conversations/${groupId}/messages/message01`)));
  await admin.doc('teams/team-test/members/alice').delete();
  await assertFails(getDoc(ref(alice, `conversations/${groupId}/messages/message01`)));
  await assertFails(send(user('bob'), { author: { kind: 'user', uid: 'alice' }, mid: 'message02', changeId: 'change002' }));
  await admin.doc('teams/team-test').delete();
  await assertFails(getDoc(ref(user('bob'), `conversations/${groupId}/messages/message01`)));
});
test('teams: one real client transaction commits all three documents', options, async () => {
  await create();
  const alice = user('alice');
  await assertSucceeds(runTransaction(alice, async transaction => {
    const current = await transaction.get(ref(alice, `conversations/${groupId}`));
    mutation(transaction, alice, current.data());
  }));
  assert.equal((await getDoc(ref(alice, `conversations/${groupId}`))).data().lastSeq, 1);
  assert.equal((await getDoc(ref(alice, `conversations/${groupId}/changes/change001`))).data().seq, 1);
});
test('teams: no orphan cursor, message or change receipt, skipped seq or duplicate ID', options, async () => {
  await create();
  const alice = user('alice');
  for (const parts of [['conversation'], ['message'], ['change'], ['conversation', 'message'], ['conversation', 'change'], ['message', 'change']]) await assertFails(send(alice, {}, parts));
  await assertFails(send(alice, { seq: 2 }));
  await assertFails(send(alice, { changeSeq: 2 }));
  await assertFails(send(alice, { textDigest: '0'.repeat(64) }));
  await send(alice);
  await assertFails(send(alice, { mid: 'message01', changeId: 'change002' }));
  await assertFails(send(alice, { mid: 'message02', changeId: 'change001' }));
  assert.equal((await getDoc(ref(alice, `conversations/${groupId}`))).data().lastSeq, 1);
});
test('teams: Bot authorship cannot be forged or used outside the conversation', options, async () => {
  await create();
  await assertFails(send(user('alice'), { author: { kind: 'shared_bot', sharedBotId, displayName: 'Forged' } }));
  await createBotChat();
  await assertFails(send(user('owner'), { cid: 'bot-chat', author: { kind: 'shared_bot', sharedBotId, displayName: 'Forged' } }));
});
test('teams: Bot DM execution and policy writes require the authenticated transaction endpoint', options, async () => {
  await createBotChat();
  const alice = user('alice');
  await assertFails(send(alice, { cid: 'bot-chat' }));
  await assertFails(updateDoc(ref(user('owner'), `sharedBots/${sharedBotId}`), { 'identity.usePolicy': { mode: 'all' } }));
  await assertFails(send(alice, { cid: 'bot-chat', mid: 'message02', changeId: 'change002' }));
  await assertFails(send(user('owner'), { cid: 'bot-chat', mid: 'message02', changeId: 'change002', author: { kind: 'user', uid: 'owner' } }));
});
test('teams: offline catch-up includes edits and permanent recalls without adding unread', options, async () => {
  await create();
  const alice = user('alice'), bob = user('bob');
  await send(alice);
  await send(alice, { operation: 'edit', text: 'Edited', changeId: 'change002' });
  await send(alice, { operation: 'recall', changeId: 'change003' });
  const changes = await getDocs(query(collection(bob, `teams/team-test/conversations/${groupId}/changes`), where('seq', '>', 1), orderBy('seq')));
  assert.deepEqual(changes.docs.map(change => [change.data().seq, change.data().operation]), [[2, 'edit'], [3, 'recall']]);
  const message = (await getDoc(ref(bob, `conversations/${groupId}/messages/message01`))).data();
  assert.equal(message.text, ''); assert.equal(message.recalled, true); assert.equal(message.changeSeq, 3);
  const current = (await getDoc(ref(bob, `conversations/${groupId}`))).data();
  assert.equal(current.lastSeq, 1); assert.equal(current.lastChangeSeq, 3);
  await assertFails(send(alice, { operation: 'edit', text: 'Revived', changeId: 'change004' }));
  await assertFails(updateDoc(ref(alice, `conversations/${groupId}/messages/message01`), { recalled: false }));
});
test('teams: direct recall of an attachment message requires the command endpoint', options, async () => {
  await create();
  const alice = user('alice');
  await send(alice);
  await environment.withSecurityRulesDisabled(async context => {
    await updateDoc(ref(context.firestore(), `conversations/${groupId}/messages/message01`), {
      attachments: [{ attachmentId: 'upload_001', name: 'voice.wav', mime: 'audio/wav', byteLength: 46, sha256: 'a'.repeat(64) }],
    });
  });
  await assertFails(send(alice, { operation: 'recall', changeId: 'change002' }));
  assert.equal((await getDoc(ref(alice, `conversations/${groupId}/messages/message01`))).data().attachments.length, 1);
});

test('teams: the author cannot edit a protected answer through the direct message writer', options, async () => {
  await create();
  const alice = user('alice'), messagePath = `conversations/${groupId}/messages/message01`;
  await send(alice, { text: 'Open the document to read the answer.' });
  await environment.withSecurityRulesDisabled(context => updateDoc(ref(context.firestore(), messagePath),
    { restrictedReply: true, artifactId: 'protected_answer', waitId: 'wait_private' }));
  await assertFails(send(alice, { operation: 'edit', text: 'Changed text', changeId: 'change002' }));
  assert.equal((await getDoc(ref(alice, messagePath))).data().text, 'Open the document to read the answer.');
});

test('teams: another author cannot edit/recall and change receipts are immutable', options, async () => {
  await create();
  const alice = user('alice'), bob = user('bob');
  await send(alice);
  await assertFails(send(bob, { operation: 'edit', author: { kind: 'user', uid: 'bob' }, changeId: 'change002' }));
  await assertFails(send(bob, { operation: 'recall', author: { kind: 'user', uid: 'bob' }, changeId: 'change002' }));
  await assertFails(updateDoc(ref(alice, `conversations/${groupId}/changes/change001`), { operation: 'recall' }));
  await assertFails(deleteDoc(ref(alice, `conversations/${groupId}/changes/change001`)));
});
test('teams: self-only server-time heartbeat cannot change membership or generation', options, async () => {
  const alice = user('alice');
  await assertSucceeds(updateDoc(ref(alice, 'members/alice'), { lastActiveAt: serverTimestamp() }));
  await assertFails(updateDoc(ref(user('bob'), 'members/alice'), { lastActiveAt: serverTimestamp() }));
  await assertFails(updateDoc(ref(alice, 'members/alice'), { role: 'owner', lastActiveAt: serverTimestamp() }));
  await assertFails(updateDoc(ref(alice, 'members/alice'), { generation: 2, lastActiveAt: serverTimestamp() }));
  await assertFails(updateDoc(ref(alice, 'members/alice'), { lastActiveAt: new Date(0) }));
});
test('teams: text limit is UTF-8 bytes and read watermarks never move backwards', options, async () => {
  await create();
  const alice = user('alice');
  await assertFails(send(alice, { text: '中'.repeat(2731) }));
  await assertSucceeds(send(alice, { text: '中'.repeat(2730) }));
  await assertSucceeds(setDoc(ref(alice, `conversations/${groupId}/reads/alice`), { lastReadSeq: 1, generation: 1 }));
  await assertFails(updateDoc(ref(alice, `conversations/${groupId}/reads/alice`), { lastReadSeq: 0 }));
  await assertFails(updateDoc(ref(alice, `conversations/${groupId}/reads/alice`), { lastReadSeq: 2 }));
  await assertFails(setDoc(ref(user('bob'), `conversations/${groupId}/reads/alice`), { lastReadSeq: 1, generation: 1 }));
});
test('teams: unimplemented App, task, invite and epoch writes remain denied', options, async () => {
  const alice = user('alice');
  for (const path of ['appGrants/example_alice', 'appOpens/example01', 'tasks/example01', 'invites/example01', 'membershipEpochs/alice',
    'sharedBots/example01', 'deployments/example01', 'executionReceipts/example01', 'requestQuotas/example01', 'chatExecutionLocks/example01', 'artifacts/example01', 'waits/example01', 'operations/example01', 'lists/example01', 'lists/example01/operations/task_example01',
    'transfers/example01', 'sharedBots/example01/transferParts/example01', 'uploads/example01', 'uploads/example01/parts/0', 'heldReplies/example01', 'replyRounds/example01', 'delegations/example01']) {
    await assertFails(setDoc(ref(alice, path), { uid: 'alice' }));
    await assertFails(getDoc(ref(alice, path)));
  }
});
test('data: providers, their live-dataset index and receipts, and live sessions are server-only, even for their owner and requester', options, async () => {
  const documents = {
    'dataProviders/orders_db': { owner: 'alice', kind: 'postgres', name: 'Orders', hostKey: 'k', device: 'Mac', version: 1, enabled: true },
    'dataProviders/orders_db/liveDatasets/orders': { dataset: 'orders' },
    'dataProviders/orders_db/datasetV2Operations/receipt01': { digest: 'd' },
    'dataProviders/orders_db/dataProviderAudit/audit01': { at: 1, actor: 'alice', action: 'register', expiresAt: new Date(Date.now() + 86400000) },
    'dataProviderSecrets/orders_db': { owner: 'alice', kid: 'k1', dek: 'd', data: 'c', hint: 'db.example.com', updatedAt: 1 },
    'datasetV2LiveSessions/session_01': { dataset: 'orders', provider: 'orders_db', requester: 'bob', status: 'waiting', expires: Date.now() + 300000 },
    'datasetV2/orders': { owner: { kind: 'user', id: 'alice' }, mode: 'live' },
  };
  for (const [path, value] of Object.entries(documents)) await admin.doc(path).set(value);
  const open = environment.unauthenticatedContext().firestore();
  for (const db of [user('alice'), user('bob'), user('owner'), open]) {
    for (const path of Object.keys(documents)) {
      await assertFails(getDoc(doc(db, path)), path);
      await assertFails(setDoc(doc(db, path.replace(/[^/]+$/u, 'injected01')), { owner: 'alice' }), path);
      await assertFails(updateDoc(doc(db, path), { enabled: false }), path);
      await assertFails(deleteDoc(doc(db, path)), path);
    }
    await assertFails(getDocs(query(collection(db, 'dataProviders'), where('owner', '==', 'alice'))));
    await assertFails(getDocs(query(collection(db, 'datasetV2LiveSessions'), where('requester', '==', 'bob'))));
    await assertFails(getDocs(query(collection(db, 'dataProviders/orders_db/liveDatasets'))));
    await assertFails(getDocs(query(collection(db, 'dataProviders/orders_db/dataProviderAudit'))));
    await assertFails(getDocs(collectionGroup(db, 'dataProviderAudit')));
    await assertFails(getDocs(collection(db, 'dataProviderSecrets')));
    await assertFails(getDocs(query(collection(db, 'dataProviderSecrets'), where('owner', '==', 'alice'))));
  }
  assert.equal((await admin.doc('dataProviders/orders_db').get()).data().enabled, true);
  assert.equal((await admin.doc('datasetV2LiveSessions/session_01').get()).data().status, 'waiting');
  assert.equal((await admin.doc('dataProviderSecrets/orders_db').get()).data().kid, 'k1');
  assert.equal((await admin.doc('dataProviders/orders_db/dataProviderAudit/audit01').get()).data().action, 'register');
});
test('teams: durable wait records are server-only, even for the recipient and the Bot maintainer', options, async () => {
  const wait = { schemaVersion: 1, waitId: 'wait_0001', taskId: 'task_0001', conversationId: 'bot-chat', sharedBotId, kind: 'human_input',
    recipient: { uid: 'alice', generation: 1 }, state: 'pending', expiresAt: Date.now() + 60000 };
  await admin.doc('teams/team-test/waits/wait_0001').set(wait);
  for (const uid of ['alice', 'bob', 'owner']) {
    const db = user(uid);
    await assertFails(getDoc(ref(db, 'waits/wait_0001')));
    await assertFails(getDocs(collection(db, 'teams/team-test/waits')));
    await assertFails(getDocs(query(collection(db, 'teams/team-test/waits'), where('recipient.uid', '==', uid))));
    await assertFails(setDoc(ref(db, 'waits/wait_0002'), wait));
    await assertFails(updateDoc(ref(db, 'waits/wait_0001'), { state: 'resolved' }));
    await assertFails(deleteDoc(ref(db, 'waits/wait_0001')));
  }
  assert.equal((await admin.doc('teams/team-test/waits/wait_0001').get()).data().state, 'pending');
  assert.equal((await admin.doc('teams/team-test/waits/wait_0002').get()).exists, false);
});
test('teams: a reply held for approval is server-only, even for the Bot maintainer and the member who asked', options, async () => {
  const held = { schemaVersion: 1, taskId: 'task_0001', sharedBotId, conversationId: 'bot-chat', maintainer: { uid: 'owner', generation: 1 }, requester: { uid: 'alice', generation: 1 },
    unasked: false, heldAt: Date.now(), expiresAt: Date.now() + 600000, result: { outcome: 'completed', text: 'A reply nobody has read yet.' } };
  await admin.doc('teams/team-test/heldReplies/task_0001').set(held);
  for (const uid of ['alice', 'bob', 'owner']) {
    const db = user(uid);
    await assertFails(getDoc(ref(db, 'heldReplies/task_0001')));
    await assertFails(getDocs(collection(db, 'teams/team-test/heldReplies')));
    await assertFails(getDocs(query(collection(db, 'teams/team-test/heldReplies'), where('maintainer.uid', '==', uid))));
    await assertFails(getDocs(query(collection(db, 'teams/team-test/heldReplies'), where('requester.uid', '==', uid))));
    await assertFails(setDoc(ref(db, 'heldReplies/task_0002'), held));
    await assertFails(updateDoc(ref(db, 'heldReplies/task_0001'), { 'result.text': 'Edited by a client.' }));
    await assertFails(deleteDoc(ref(db, 'heldReplies/task_0001')));
  }
  assert.equal((await admin.doc('teams/team-test/heldReplies/task_0001').get()).data().result.text, 'A reply nobody has read yet.');
  assert.equal((await admin.doc('teams/team-test/heldReplies/task_0002').get()).exists, false);
});
test('teams: a reply round and the bids in it are server-only, even for the maintainers whose Bots bid', options, async () => {
  const round = { schemaVersion: 1, roundId: 'message_0001', conversationId: 'bot-chat', state: 'open', createdAt: Date.now(), deadlineAt: Date.now() + 6000, maxReplies: 1,
    candidates: [{ taskId: 'task_0001', sharedBotId }], bids: { task_0001: { tier: 'run', score: 0.9, source: 'decision', at: Date.now() } } };
  await admin.doc('teams/team-test/replyRounds/message_0001').set(round);
  for (const uid of ['alice', 'bob', 'owner']) {
    const db = user(uid);
    await assertFails(getDoc(ref(db, 'replyRounds/message_0001')));
    await assertFails(getDocs(collection(db, 'teams/team-test/replyRounds')));
    await assertFails(getDocs(query(collection(db, 'teams/team-test/replyRounds'), where('conversationId', '==', 'bot-chat'))));
    await assertFails(setDoc(ref(db, 'replyRounds/message_0002'), round));
    await assertFails(updateDoc(ref(db, 'replyRounds/message_0001'), { 'bids.task_0001.tier': 'addressed' }));
    await assertFails(deleteDoc(ref(db, 'replyRounds/message_0001')));
  }
  assert.equal((await admin.doc('teams/team-test/replyRounds/message_0001').get()).data().bids.task_0001.tier, 'run');
  assert.equal((await admin.doc('teams/team-test/replyRounds/message_0002').get()).exists, false);
});
test('teams: both configured non-Team rule files compile and deny client access', options, async () => {
  const config = JSON.parse(readFileSync(new URL('../../../firebase.json', import.meta.url), 'utf8'));
  const [host, port] = emulator.split(':');
  for (const name of ['model-catalog', 'push-notifications']) {
    const rules = config.firestore.find(database => database.database === name).rules;
    // Emulator named DBs default to open and cannot be configured by firebase-tools.
    // Exercise each mapped rule file in a separate default test database instead.
    const isolated = await initializeTestEnvironment({ projectId: `demo-teams-deny-${name}`, firestore: { host, port: Number(port),
      rules: readFileSync(new URL(`../../../${rules}`, import.meta.url), 'utf8') } });
    try {
      const db = isolated.authenticatedContext('alice').firestore();
      await assertFails(setDoc(doc(db, 'teams/team-test'), { name: 'Not permitted' }));
      await assertFails(getDoc(doc(db, 'teams/team-test')));
    } finally { await isolated.cleanup(); }
  }
});

test('teams: SDK message receipts and reads must match the current membership generation', options, async () => {
  await create(); const alice = user('alice');
  await admin.doc('teams/team-test/members/alice').update({ generation: 2 });
  await assertFails(send(alice));
  await assertSucceeds(send(alice, { generation: 2 }));
  await assertFails(setDoc(ref(alice, `conversations/${groupId}/reads/alice`), { lastReadSeq: 1, generation: 1 }));
  await assertSucceeds(setDoc(ref(alice, `conversations/${groupId}/reads/alice`), { lastReadSeq: 1, generation: 2 }));
});

const lastOf = async (db, cid = groupId) => (await getDoc(ref(db, `conversations/${cid}`))).data().lastMessage;
test('teams: lastMessage mirrors the created message with its author and a bounded preview', options, async () => {
  await create();
  const alice = user('alice');
  for (const last of [
    { preview: undefined }, { author: undefined }, { preview: 'x'.repeat(121) }, { preview: 7 }, { preview: null },
    { author: { kind: 'user', uid: 'bob' } }, { author: { kind: 'shared_bot', sharedBotId, displayName: 'Bot' } }, { author: { kind: 'user', uid: 'alice', sharedBotId } },
    { author: 'alice' }, { recalled: true }, { unexpected: 'field' },
  ]) await assertFails(send(alice, { last }));
  await assertSucceeds(send(alice, { text: 'Line one\n\n   line two' }));
  const stored = await lastOf(alice);
  assert.equal(stored.preview, 'Line one line two'); assert.deepEqual(stored.author, { kind: 'user', uid: 'alice' }); assert.ok(!('recalled' in stored));
});
test('teams: a client cannot publish Bot text through the newest-message pointer', options, async () => {
  await createBotChat();
  const owner = user('owner'), author = { kind: 'shared_bot', sharedBotId, displayName: 'Bot' };
  for (const claimed of [author, { kind: 'user', uid: 'owner' }, { ...author, sharedBotId: 'different_bot' }]) {
    await assertFails(send(owner, { cid: 'bot-chat', author, last: { author: claimed } }));
  }
  assert.equal(await lastOf(owner, 'bot-chat'), null);
});
test('teams: the preview limit is 120 code points, matching the backend cut', options, async () => {
  await create();
  const alice = user('alice');
  // string.size() counts UTF-16 units, so the rule uses an RE2 repetition: a preview of 120 emoji is valid, 121 is not.
  for (const preview of ['中'.repeat(121), '😀'.repeat(121), `${'a'.repeat(120)}😀`, 'a'.repeat(300), `${'a'.repeat(60)}\n${'😀'.repeat(61)}`]) await assertFails(send(alice, { last: { preview } }));
  await assertSucceeds(send(alice, { text: '中'.repeat(120) })); // 360 UTF-8 bytes
  await assertSucceeds(send(alice, { mid: 'message02', changeId: 'change002', text: '😀'.repeat(130) })); // 120 code points, 240 UTF-16 units
  assert.equal(Array.from((await lastOf(alice)).preview).length, 120);
  await assertSucceeds(send(alice, { mid: 'message03', changeId: 'change003', text: `${'a'.repeat(119)}😀😀` })); // 120 code points, 121 units
  await assertSucceeds(send(alice, { mid: 'message04', changeId: 'change004', text: ' \n\t ' })); // whitespace-only text previews as ''
  assert.equal((await lastOf(alice)).preview, '');
});
test('teams: editing the newest message may only refresh its preview and older messages never move the pointer', options, async () => {
  await create();
  const alice = user('alice');
  await send(alice); await send(alice, { mid: 'message02', changeId: 'change002', text: 'Newest body' });
  await assertFails(send(alice, { operation: 'edit', mid: 'message01', changeId: 'change003', text: 'Edit old', pointer: { 'lastMessage.preview': 'Edit old' } }));
  await assertFails(send(alice, { operation: 'edit', mid: 'message01', changeId: 'change003', text: 'Edit old', pointer: { 'lastMessage.preview': '' } }));
  await assertSucceeds(send(alice, { operation: 'edit', mid: 'message01', changeId: 'change003', text: 'Edit old' })); // the pointer stays on message02
  assert.equal((await lastOf(alice)).id, 'message02'); assert.equal((await lastOf(alice)).preview, 'Newest body');
  const edit = (pointer, changeId = 'change004') => send(alice, { operation: 'edit', mid: 'message02', changeId, text: 'Edited newest', pointer });
  for (const pointer of [
    { 'lastMessage.preview': 'x'.repeat(121) }, { 'lastMessage.preview': 5 }, { 'lastMessage.preview': deleteField() },
    { 'lastMessage.preview': 'ok', 'lastMessage.seq': 9 }, { 'lastMessage.preview': 'ok', 'lastMessage.id': 'message01' },
    { 'lastMessage.preview': 'ok', 'lastMessage.at': new Date(0) }, { 'lastMessage.preview': 'ok', 'lastMessage.recalled': true },
    { 'lastMessage.preview': 'ok', 'lastMessage.author': { kind: 'user', uid: 'bob' } }, { 'lastMessage.preview': 'ok', 'lastMessage.extra': 1 },
  ]) await assertFails(edit(pointer));
  await assertSucceeds(edit(undefined, 'change004'));
  assert.equal((await lastOf(alice)).preview, 'Edited newest');
  await assertSucceeds(edit(null, 'change005')); // a stale excerpt cannot be proven wrong, so leaving it is accepted
  assert.equal((await lastOf(alice)).preview, 'Edited newest');
  await assertSucceeds(edit({ 'lastMessage.preview': 'x'.repeat(120) }, 'change006'));
});
test('teams: recalling the newest message must blank its preview and mark the pointer recalled', options, async () => {
  await create();
  const alice = user('alice');
  await send(alice); await send(alice, { mid: 'message02', changeId: 'change002', text: 'Secret detail' });
  await assertFails(send(alice, { operation: 'recall', mid: 'message01', changeId: 'change003', pointer: { 'lastMessage.preview': '', 'lastMessage.recalled': true } }));
  await assertSucceeds(send(alice, { operation: 'recall', mid: 'message01', changeId: 'change003' })); // older: pointer untouched
  assert.equal((await lastOf(alice)).preview, 'Secret detail');
  const recall = pointer => send(alice, { operation: 'recall', mid: 'message02', changeId: 'change004', pointer });
  for (const pointer of [
    null, { 'lastMessage.recalled': true }, { 'lastMessage.preview': '' }, { 'lastMessage.preview': 'Secret detail', 'lastMessage.recalled': true },
    { 'lastMessage.preview': '', 'lastMessage.recalled': false }, { 'lastMessage.preview': '', 'lastMessage.recalled': 'yes' },
    { 'lastMessage.preview': '', 'lastMessage.recalled': true, 'lastMessage.seq': 1 }, { 'lastMessage.preview': '', 'lastMessage.recalled': true, 'lastMessage.extra': 1 },
  ]) await assertFails(recall(pointer));
  await assertSucceeds(recall(undefined));
  const last = await lastOf(alice);
  assert.equal(last.preview, ''); assert.equal(last.recalled, true); assert.equal(last.id, 'message02'); assert.equal(last.seq, 2);
  assert.deepEqual(last.author, { kind: 'user', uid: 'alice' });
  await assertFails(send(alice, { mid: 'message03', changeId: 'change005', last: { recalled: true } })); // the marker never rides on a new message
  await assertSucceeds(send(alice, { mid: 'message03', changeId: 'change005', text: 'Fresh' }));
  const next = await lastOf(alice);
  assert.equal(next.preview, 'Fresh'); assert.ok(!('recalled' in next));
});
test('teams: a pointer that is not whole is never completed or recalled by a client write; the next message replaces it', options, async () => {
  const partial = async (cid, pointer) => {
    await create({ ...conversation(cid), kind: 'group' });
    const parent = `teams/team-test/conversations/${cid}`;
    await admin.doc(`${parent}/messages/message01`).set({ seq: 1, author: { kind: 'user', uid: 'alice' }, kind: 'text', text: 'Partial', createdAt: new Date(), changeSeq: 1, changeId: 'change001' });
    await admin.doc(`${parent}/changes/change001`).set({ seq: 1, messageId: 'message01', operation: 'create', actorUid: 'alice', generation: 1, at: new Date(), textDigest: createHash('sha256').update('Partial').digest('hex') });
    await admin.doc(parent).update({ lastSeq: 1, lastChangeSeq: 1, lastChange: { id: 'change001', seq: 1 }, lastMessage: pointer });
  };
  const alice = user('alice'), at = new Date();
  await partial('no-author', { id: 'message01', seq: 1, at, preview: 'Partial' });
  await partial('no-preview', { id: 'message01', seq: 1, at, author: { kind: 'user', uid: 'alice' } });
  await partial('no-extras', { id: 'message01', seq: 1, at });
  for (const cid of ['no-author', 'no-preview', 'no-extras']) {
    await assertFails(send(alice, { cid, operation: 'edit', mid: 'message01', changeId: 'change002', text: 'Edited' })); // would refresh the preview of a partial pointer
    await assertFails(send(alice, { cid, operation: 'recall', mid: 'message01', changeId: 'change002', pointer: null })); // a recall must blank the preview, so it cannot leave one out
    await assertFails(send(alice, { cid, operation: 'recall', mid: 'message01', changeId: 'change002' }));
    await assertFails(send(alice, { cid, operation: 'edit', mid: 'message01', changeId: 'change002', text: 'Edited', pointer: { 'lastMessage.author': { kind: 'user', uid: 'alice' }, 'lastMessage.preview': 'Edited' } })); // nor completed
    await assertSucceeds(send(alice, { cid, mid: 'message02', changeId: 'change003' })); // a new message writes the whole pointer
    assert.deepEqual(Object.keys(await lastOf(alice, cid)).sort(), ['at', 'author', 'id', 'preview', 'seq']);
  }
});
test('teams: the trusted HTTP route and the rules-checked SDK write the same lastMessage shape and continue each other', options, async () => {
  await create();
  const alice = user('alice'), store = new TeamMessagesStore(admin);
  const http = (operation, messageId, changeId, text) => store.execute({ uid: 'alice' }, { action: 'mutate', teamId: 'team-test', generation: 1, conversationId: groupId, messageId, changeId, operation, text });
  const keys = async () => Object.keys(await lastOf(alice)).sort();
  await http('create', 'message01', 'change001', 'First via HTTP');
  const shape = await keys();
  assert.deepEqual(shape, ['at', 'author', 'id', 'preview', 'seq']);
  await assertSucceeds(send(alice, { mid: 'message02', changeId: 'change002', text: 'Second via SDK' })); // the SDK follows an HTTP-written pointer
  assert.deepEqual(await keys(), shape); assert.deepEqual((await lastOf(alice)).author, { kind: 'user', uid: 'alice' });
  await http('edit', 'message02', 'change003', 'Second, edited\nover HTTP'); // HTTP follows an SDK-written pointer
  assert.equal((await lastOf(alice)).preview, 'Second, edited over HTTP'); assert.deepEqual(await keys(), shape);
  await http('create', 'message03', 'change004', 'Third via HTTP');
  await assertSucceeds(send(alice, { operation: 'edit', mid: 'message03', changeId: 'change005', text: 'Third, edited by SDK' })); // rules accept edits of an HTTP-written pointer
  assert.equal((await lastOf(alice)).preview, 'Third, edited by SDK');
  await assertSucceeds(send(alice, { operation: 'recall', mid: 'message03', changeId: 'change006' }));
  const recalled = await lastOf(alice);
  assert.equal(recalled.preview, ''); assert.equal(recalled.recalled, true); assert.deepEqual(Object.keys(recalled).sort(), [...shape, 'recalled'].sort());
  await http('create', 'message04', 'change007', 'Fourth via HTTP'); // the next message replaces the recalled pointer
  assert.deepEqual(await keys(), shape);
});

test('legacy SDK writes group replies to existing local messages', options, async () => {
  await create();
  const alice = user('alice');
  await assertSucceeds(send(alice));
  await assertSucceeds(send(alice, { mid: 'message02', changeId: 'change002', replyTo: 'message01', text: 'Following up' }));
  const reply = await getDoc(ref(alice, `conversations/${groupId}/messages/message02`));
  assert.equal(reply.data().replyTo, 'message01');
});

test('legacy channel writes are confined to unrestricted chat', options, async () => {
  const cid = 'channel01';
  await create({ ...conversation(cid), kind: 'channel' });
  const alice = user('alice'), channel = admin.doc(`teams/team-test/conversations/${cid}`);
  await assertSucceeds(send(alice, { cid }));
  await channel.update({ posting: { mode: 'chat', senders: 'selected', selected: ['user:bob'], replies: 'all' } });
  await assertFails(send(alice, { cid, mid: 'message02', changeId: 'change002' }));
  await channel.update({ posting: { mode: 'posts', senders: 'all', selected: [], replies: 'all' } });
  await assertFails(send(alice, { cid, mid: 'message03', changeId: 'change003' }));
  await channel.update({ posting: { mode: 'chat', senders: 'all', selected: [], replies: 'none' } });
  await assertSucceeds(send(alice, { cid, mid: 'message04', changeId: 'change004' }));
});
