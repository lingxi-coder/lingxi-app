// Bot v3 B4a: what a shared Bot may use of its owner's Desktop in a Team: the scope it published, what a Chat narrows it to, and what Dataset v2 lets its host read.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { TeamsStore } from '../src/teams.mjs';
import { SharedBotsStore } from '../src/shared-bots.mjs';
import { TeamMessagesStore } from '../src/team-messages.mjs';
import { createBotReportData } from '../src/bot-report-data.mjs';
import { LingxiDataError } from '../src/data-error.mjs';
import { emptyScope } from '../src/bot-scope.mjs';

const options = { skip: !process.env.FIRESTORE_EMULATOR_HOST, timeout: 60000 };
const projectId = 'demo-lingxi-bot-scope', teamId = 'team_scope01', botId = 'sharedbot_01', receiverId = 'sharedbot_02';
const dm = 'chat_scope_dm1', group = 'chat_scope_grp';
const owner = { uid: 'owner', name: 'Owner' }, member = { uid: 'member', name: 'Member' }, other = { uid: 'other', name: 'Other' };
const host = { deploymentId: 'deployment_01', hostId: 'host_0001', accountEpoch: 1 };
const receiverHost = { deploymentId: 'deployment_02', hostId: 'host_0002', accountEpoch: 1 };
const sold = 'dataset_01', counted = 'dataset_02', unlisted = 'dataset_03';
const row = (dataset, more = {}) => ({ dataset, write: false, reportReview: false, ...more });
/** Two Local Apps, a dataset the Bot may write and open reviews in, one it may only read. */
const published = { localApps: [{ id: 'calendar', name: 'Calendar' }, { id: 'notes', name: 'Notes' }],
  datasets: [row(sold, { write: true, reportReview: true }), row(counted)] };
let app, db, teams, store, messages, now, serial = 0;
const command = (action, payload, commandId = `command_${++serial}`) => ({ schemaVersion: 1, commandId, teamId, generation: 1, action, payload });
const execute = (action, payload, actor = owner, commandId) => store.execute(actor, command(action, payload, commandId));
const publication = (sharedBotId, deploymentHost, revision, scope) => ({ sharedBotId, expectedRevision: revision - 1,
  name: sharedBotId === botId ? 'Travel assistant' : 'Receiving assistant', description: '', usePolicy: { mode: 'all' },
  deployment: { ...deploymentHost, sharedBotId, revision, owner: { uid: owner.uid, generation: 1 }, instanceId: `instance_${sharedBotId}`,
    definitionDigest: 'a'.repeat(64), capabilitySnapshotDigest: 'b'.repeat(64), executionVersion: 2,
    capabilities: { durableWait: false, writeOperations: true, delegation: false }, enabled: true },
  inputs: [{ kind: 'persona', resourceId: 'persona_01', revision: 1, digest: 'a'.repeat(64), sourceAudience: { mode: 'team' } }],
  quotas: { team: 100, member: 20, bot: 100 }, ...(scope ? { scope } : {}) });
const botData = async (id = botId) => (await db.doc(`teams/${teamId}/sharedBots/${id}`).get()).data();
const chatData = async (id = dm) => (await db.doc(`teams/${teamId}/conversations/${id}`).get()).data();
const card = async (id = botId, actor = member) => (await execute('listSharedBots', {}, actor)).bots.find(entry => entry.sharedBotId === id);
/** Publish the Bot again, with this scope or without one, and bring its host back online. */
async function publishScope(scope, id = botId, deploymentHost = host) {
  await execute('publishSharedBot', publication(id, deploymentHost, (await botData(id)).identity.revision + 1, scope));
  await execute('heartbeatDeployment', { ...deploymentHost, ready: true });
}
const narrow = (scope, expectedRevision, { conversationId = dm, sharedBotId = botId, actor = member, commandId } = {}) =>
  execute('setConversationBotScope', { conversationId, sharedBotId, expectedRevision, scope }, actor, commandId);
async function ask(conversationId, actor, id = ++serial) {
  const receipt = await execute('submit', { conversationId, messageId: `message_${id}`, changeId: `change_${id}`, text: 'Check my orders', targets: [botId] }, actor);
  return { taskId: receipt.tasks[0].taskId, expectedLastChangeSeq: receipt.changeSeq };
}

before(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) return;
  assert.match(process.env.FIRESTORE_EMULATOR_HOST, /^(127\.0\.0\.1|localhost):\d+$/u);
  app = initializeApp({ projectId }, 'bot-scope-tests'); db = getFirestore(app);
});
beforeEach(async () => {
  if (!db) return;
  for (const name of ['teams', 'users', 'datasetV2']) await db.recursiveDelete(db.collection(name));
  now = Date.UTC(2026, 10, 24); teams = new TeamsStore(db, () => now); store = new SharedBotsStore(db, () => now); messages = new TeamMessagesStore(db, () => now);
  await teams.execute(owner, { action: 'create', teamId, name: 'Scope test' });
  const { code } = await teams.execute(owner, { action: 'invite', name: 'Fixture invitation', teamId, requestId: 'invite_01', role: 'member', maxUses: 10, ttlSeconds: 3600 });
  for (const actor of [member, other]) await teams.execute(actor, { action: 'join', code, requestId: `join_${actor.uid}` });
  await execute('publishSharedBot', publication(botId, host, 1));
  await execute('heartbeatDeployment', { ...host, ready: true });
  await execute('createConversation', { conversationId: dm, kind: 'bot_dm', title: 'Orders', participantUids: [member.uid], sharedBotIds: [botId] }, member);
});
after(async () => { await db?.terminate(); if (app) await deleteApp(app); });

test('publishing: the scope is stored as ids, names and flags, is none unless given, and each publication replaces the last', options, async () => {
  assert.deepEqual((await botData()).scope, emptyScope, 'a Bot published without a scope shares nothing');
  assert.equal((await card()).scope, undefined, 'and its entry in the directory says nothing of one');

  await publishScope({ localApps: [{ id: 'calendar', name: '  Calendar ' }], datasets: [row(sold, { write: true })] });
  const stored = { localApps: [{ id: 'calendar', name: 'Calendar' }], datasets: [row(sold, { write: true })] };
  assert.deepEqual((await botData()).scope, stored);
  assert.deepEqual((await card()).scope, stored);
  assert.equal((await botData()).identity.revision, 2, 'the scope is part of the publication: it moves the revision like the inputs do');

  await publishScope(published);
  assert.deepEqual((await botData()).scope, published);
  await publishScope(undefined);
  assert.deepEqual((await botData()).scope, emptyScope, 'what an earlier publication shared is not kept by a later one that leaves it out');
  assert.equal((await card()).scope, undefined);
});

test('publishing: a scope that is not ids, names and flags, or is repeated or too long, is refused and nothing changes', options, async () => {
  const bad = [
    { localApps: [{ id: 'calendar', name: 'Calendar', path: '/Users/owner/Apps/calendar' }], datasets: [] },
    { localApps: [], datasets: [{ ...row(sold), token: 'secret' }] },
    { localApps: [{ id: 'calendar', name: 'Calendar' }, { id: 'calendar', name: 'Again' }], datasets: [] },
    { localApps: [], datasets: [row(sold), row(sold, { write: true })] },
    { localApps: Array.from({ length: 65 }, (_, i) => ({ id: `app${i}`, name: 'App' })), datasets: [] },
    { localApps: [], datasets: [{ dataset: sold, write: 'yes', reportReview: false }] },
    { localApps: [{ id: 'calendar', name: '' }], datasets: [] },
    { localApps: [] },
  ];
  for (const scope of bad) await assert.rejects(execute('publishSharedBot', publication(botId, host, 2, scope)), { name: 'ZodError' }, JSON.stringify(scope).slice(0, 80));
  assert.equal((await botData()).identity.revision, 1);
  assert.deepEqual((await botData()).scope, emptyScope);
});

test('narrowing: a member taking part narrows what one Bot of the Chat may use, within what it published, as a whole value that can be lifted', options, async () => {
  await publishScope(published);
  assert.equal((await chatData()).botScopes, undefined, 'a Chat starts with no narrowing');
  assert.deepEqual(await narrow({ localApps: ['notes'], datasets: [{ dataset: counted }] }, 0), { revision: 1 });
  assert.deepEqual((await chatData()).botScopes, { [botId]: { revision: 1, localApps: ['notes'], datasets: [{ dataset: counted }] } });

  // Whoever wrote last wins only if they saw the last value.
  await assert.rejects(narrow({}, 0), { code: 'BOT_SCOPE_REVISION_CONFLICT' });
  // The Chat asks for no more than the Bot published,.
  await assert.rejects(narrow({ localApps: ['mail'] }, 1), { code: 'SCOPE_NOT_PUBLISHED' });
  await assert.rejects(narrow({ datasets: [{ dataset: unlisted }] }, 1), { code: 'SCOPE_NOT_PUBLISHED' });
  assert.equal((await chatData()).botScopes[botId].revision, 1, 'a refused narrowing changes nothing');
  // A kind that is left out does not narrow, a list that is empty allows none of it.
  assert.deepEqual(await narrow({ localApps: [] }, 1), { revision: 2 });
  assert.deepEqual((await chatData()).botScopes[botId], { revision: 2, localApps: [] });
  assert.deepEqual(await narrow({ localApps: [], datasets: [] }, 2), { revision: 3 });

  // Lifting is its own revision, so a caller that saw the narrowing cannot write it back over a later value.
  assert.deepEqual(await narrow(null, 3), { revision: 4 });
  assert.deepEqual((await chatData()).botScopes, { [botId]: { revision: 4 } });
  await assert.rejects(narrow({ localApps: ['notes'] }, 3), { code: 'BOT_SCOPE_REVISION_CONFLICT' });
  assert.deepEqual(await narrow({ localApps: ['calendar'] }, 4), { revision: 5 });
  assert.deepEqual((await chatData()).botScopes[botId], { revision: 5, localApps: ['calendar'] }, 'a later narrowing does not carry the lists of an earlier one');
});

test('narrowing: only a Bot of the Chat, only by a member taking part, and a command that was already carried out is answered, not applied twice', options, async () => {
  await publishScope(published);
  await execute('publishSharedBot', publication(receiverId, receiverHost, 1, published));
  await execute('heartbeatDeployment', { ...receiverHost, ready: true });
  // The second Bot is published but not in this Chat.
  await assert.rejects(narrow(null, 0, { sharedBotId: receiverId }), { code: 'BOT_PARTICIPANT_REQUIRED' });
  await assert.rejects(narrow(null, 0, { sharedBotId: 'sharedbot_99' }), { code: 'BOT_PARTICIPANT_REQUIRED' });
  // A member of the Team who is not in the Chat, and the Bot's maintainer, who reads the Chat but does not take part in it, may not.
  await assert.rejects(narrow(null, 0, { actor: other }), { code: 'CONVERSATION_REQUIRED' });
  await assert.rejects(narrow(null, 0, { actor: owner }), { code: 'CONVERSATION_REQUIRED' });
  assert.equal((await chatData()).botScopes, undefined);

  const same = 'command_replay_01', first = await narrow({ localApps: ['notes'] }, 0, { commandId: same });
  assert.deepEqual(first, { revision: 1 });
  assert.deepEqual(await narrow({ localApps: ['notes'] }, 0, { commandId: same }), first, 'the lost answer is answered again');
  assert.equal((await chatData()).botScopes[botId].revision, 1);
  await assert.rejects(narrow({ localApps: ['calendar'] }, 0, { commandId: same }), { code: 'COMMAND_ID_CONFLICT' });
  // The scope of one Bot leaves the others of the Chat alone.
  await execute('createConversation', { conversationId: group, kind: 'group', title: 'Both', participantUids: [owner.uid, member.uid], sharedBotIds: [botId, receiverId] }, owner);
  assert.deepEqual(await narrow({ localApps: [] }, 0, { conversationId: group, sharedBotId: receiverId, actor: owner }), { revision: 1 });
  assert.deepEqual((await chatData(group)).botScopes, { [receiverId]: { revision: 1, localApps: [] } });
  assert.deepEqual(await narrow(null, 0, { conversationId: group, actor: owner }), { revision: 1 });
  assert.deepEqual((await chatData(group)).botScopes, { [receiverId]: { revision: 1, localApps: [] }, [botId]: { revision: 1 } });
});

test('narrowing: the Chat listing members read carries each Bot narrowing, and only members of the Chat read it', options, async () => {
  await publishScope(published);
  assert.equal((await messages.execute(member, { action: 'list', teamId, generation: 1 })).conversations[0].botScopes, undefined);
  await narrow({ localApps: ['calendar'], datasets: [] }, 0);
  const listed = (await messages.execute(member, { action: 'list', teamId, generation: 1 })).conversations;
  assert.deepEqual(listed.map(chat => [chat.id, chat.botScopes]), [[dm, { [botId]: { revision: 1, localApps: ['calendar'], datasets: [] } }]]);
  assert.deepEqual((await messages.execute(other, { action: 'list', teamId, generation: 1 })).conversations, []);
});

test('a run is given the scope its Bot published cut down by the Chat, and follows a narrowing made while it runs; a republication ends it', options, async () => {
  await publishScope(published);
  const { taskId, expectedLastChangeSeq } = await ask(dm, member);
  assert.deepEqual((await execute('prepareTask', { ...host, taskId })).scope, published);
  const started = await execute('startTask', { ...host, taskId, expectedLastChangeSeq });
  const validate = () => execute('validateTask', { ...host, taskId, permitId: started.permitId, expectedLastChangeSeq });
  assert.deepEqual((await validate()).scope, published);

  await narrow({ localApps: ['notes'], datasets: [{ dataset: counted }] }, 0);
  assert.deepEqual((await validate()).scope, { localApps: [{ id: 'notes', name: 'Notes' }], datasets: [row(counted)] }, 'the flags are the published ones');
  await narrow({ localApps: [], datasets: [] }, 1);
  assert.deepEqual((await validate()).scope, emptyScope);
  await narrow(null, 2);
  assert.deepEqual((await validate()).scope, published);

  // A run belongs to the publication it began with, so its scope is never swapped under it; the next run takes the new one.
  // A narrowing that named what the new publication no longer has leaves just what is still published.
  await narrow({ localApps: ['calendar', 'notes'] }, 3);
  const smaller = { localApps: [{ id: 'calendar', name: 'Calendar' }], datasets: [] };
  await publishScope(smaller);
  await assert.rejects(validate(), { code: 'TASK_REVOKED' });
  await execute('completeTask', { ...host, taskId, permitId: started.permitId, outcome: 'completed', text: 'Orders checked.', finishedAt: now,
    inputGrantIds: started.inputs.map(grant => grant.grantId), outputAudience: { mode: 'published_inputs' }, usage: { status: 'missing' } });
  const next = await ask(dm, member), nextStarted = await execute('startTask', { ...host, taskId: next.taskId, expectedLastChangeSeq: next.expectedLastChangeSeq });
  assert.ok(nextStarted.execute);
  assert.deepEqual((await execute('validateTask', { ...host, taskId: next.taskId, permitId: nextStarted.permitId, expectedLastChangeSeq: next.expectedLastChangeSeq })).scope,
    smaller, 'a narrowing never adds: what is no longer published is just gone');
});

test('a Bot published without a scope has none in any Chat, whatever the Chat once narrowed it to', options, async () => {
  await publishScope(published);
  await narrow({ localApps: ['notes'] }, 0);
  await publishScope(undefined);
  const { taskId, expectedLastChangeSeq } = await ask(dm, member);
  const started = await execute('startTask', { ...host, taskId, expectedLastChangeSeq });
  assert.deepEqual((await execute('validateTask', { ...host, taskId, permitId: started.permitId, expectedLastChangeSeq })).scope, emptyScope);
  await assert.rejects(narrow({ localApps: ['notes'] }, 1), { code: 'SCOPE_NOT_PUBLISHED' }, 'nor can a Chat ask for what was never published');
});

// ---- Dataset v2: a Bot reads reports shared into its Chat and opens review cases; the host's own Core access is necessary and not enough ----
const reviewless = 'dataset_04', plain = 'dataset_05', narrowed = 'dataset_06', release = 'a'.repeat(64), newer = 'b'.repeat(64);
/** `published` plus a dataset the Bot may write but not open reviews in, one that holds no report share and one shared to each reader differently. */
const dataScope = { ...published, datasets: [...published.datasets, row(reviewless, { write: true }), row(plain, { write: true, reportReview: true }),
  row(narrowed, { write: true, reportReview: true })] };
const reportOf = (dataset, id = release) => ({ reference: { kind: 'reportRelease', dataset, release: id }, via: `grant_${dataset}_${id.slice(0, 4)}`,
  access: 'pinned', canShare: false });
/**
 * A group Chat of the owner (the Bot's host) and a member with the Bot, and one running task. Core is a stand-in that answers `discover` with the
 * report shares it was given and `openReport` with one page of groups; the share grants and their messages are real documents.
 * Only the Bot's scope and the shares decide which dataset it may use.
 */
async function dataFixture({ withoutScope = false, shares = [reportOf(sold), reportOf(counted), reportOf(unlisted), reportOf(reviewless), reportOf(narrowed)] } = {}) {
  await publishScope(withoutScope ? undefined : dataScope);
  await execute('createConversation', { conversationId: group, kind: 'group', title: 'Orders', participantUids: [owner.uid, member.uid], sharedBotIds: [botId] }, owner);
  const calls = [];
  let denyCore = false;
  async function core(token, body) {
    calls.push({ token, body });
    if (denyCore) throw new LingxiDataError(403, 'DATA_ACCESS_REQUIRED');
    const { command } = body;
    if (command.action === 'discover') return { resources: shares, cursor: null };
    assert.equal(command.action, 'openReport');
    const share = shares.find(entry => entry.via === body.via && entry.reference.dataset === body.dataset && entry.reference.release === command.release);
    if (!share) throw new LingxiDataError(403, 'DATA_ACCESS_REQUIRED');
    return { reference: share.reference, title: 'Orders', metric: { kind: 'count' }, cursor: null, groups: [{ group: 'x', units: '3' }, { group: 'y', units: '1' }] };
  }
  async function share(entry, seq, readers = {}) {
    const { dataset, release: id } = entry.reference;
    await db.doc(`datasetV2/${dataset}/grants/${entry.via}`).set({ message: `message_${entry.via}`, readers, status: 'active' });
    await db.doc(`teams/${teamId}/conversations/${group}/messages/message_${entry.via}`).set({ seq, text: `${dataset} ${id}` });
  }
  for (const [index, entry] of shares.entries()) await share(entry, index + 1, entry.reference.dataset === narrowed ? { [member.uid]: { fields: ['a'] } } : {});
  const reports = createBotReportData({ db, core, clock: () => now });
  const { taskId, expectedLastChangeSeq } = await ask(group, owner);
  const started = await execute('startTask', { ...host, taskId, expectedLastChangeSeq });
  const proof = { ...host, teamId, generation: 1, taskId, permitId: started.permitId, expectedLastChangeSeq };
  const offers = () => reports.offers(owner.uid, 'host-token', { action: 'botDataOffers', ...proof });
  const operate = (operation, stepId) => reports.operate(owner.uid, 'host-token', { action: 'botDataOperation', ...proof, accessVersion: 1, operation, ...(stepId ? { stepId } : {}) });
  return { reports, proof, offers, operate, calls, share, deny: () => { denyCore = true; } };
}
const denied = { code: 'DATA_ACCESS_REQUIRED', status: 403 }, invalid = { code: 'INVALID_DATA_REQUEST', status: 400 };
const narrowGroup = (scope, expectedRevision, sharedBotId = botId) => narrow(scope, expectedRevision, { conversationId: group, sharedBotId, actor: owner });
const totals = (dataset, id = release) => ({ action: 'getReport', dataset, release: id });
const reviewOf = (dataset, more = {}) => ({ action: 'openReportReview', dataset, release, group: 'x', ...more });

test('offers and reviews omit message lookups and reads request only the relevant sequence numbers', options, async t => {
  const shares = [reportOf(sold), reportOf(counted), reportOf(sold, newer), reportOf(narrowed)];
  const { offers, operate, share } = await dataFixture({ shares });
  const getAll = t.mock.method(db, 'getAll');
  const messages = () => getAll.mock.calls.map(call => call.arguments)
    .filter(args => args[0].path.includes('/messages/'));
  await offers();
  await operate(reviewOf(sold), 'step_review');
  assert.deepEqual(messages(), []);
  assert.equal((await operate(totals(sold, null))).release, newer);
  const [first] = messages();
  assert.deepEqual(first.slice(0, -1).map(ref => ref.id), [shares[0], shares[2]].map(row => 'message_' + row.via));
  assert.deepEqual(first.at(-1), { fieldMask: ['seq'] });
  await share(shares[0], 3);
  assert.equal((await operate(totals(sold, null))).release, release, 'equal sequences keep discovery order');
  await db.doc(`teams/${teamId}/conversations/${group}/messages/message_${shares[0].via}`).delete();
  assert.equal((await operate(totals(sold, null))).release, newer);
  await assert.rejects(operate(totals(narrowed)), { code: 'DATA_NOT_FOUND' });
  assert.equal(messages().length, 3);
});

test('data offers: a dataset is offered only if the Bot published it, the Chat leaves it and a report was shared to every reader alike, with the published flags', options, async () => {
  const { offers, calls } = await dataFixture();
  // Six datasets hold a report share. The Bot published five: with both flags, read-only, without review, and two more with both. One of those is narrowed per reader, one has no share.
  assert.deepEqual(await offers(), { datasets: [{ dataset: sold, version: 1, write: true, reportReview: true }, { dataset: counted, version: 1, write: false },
    { dataset: reviewless, version: 1, write: false }] });
  assert.equal(calls[0].token, 'host-token', 'Core is asked as the host user');
  assert.deepEqual(calls[0].body.command.scope, { kind: 'conversation', destination: { team: teamId, conversation: group } });

  await narrowGroup({ datasets: [{ dataset: counted }, { dataset: reviewless }, { dataset: plain }] }, 0);
  assert.deepEqual(await offers(), { datasets: [{ dataset: counted, version: 1, write: false }, { dataset: reviewless, version: 1, write: false }] }, 'narrowing reaches the run that is going');
  await narrowGroup({ datasets: [] }, 1);
  assert.deepEqual(await offers(), { datasets: [] });
  await narrowGroup(null, 2);
  assert.equal((await offers()).datasets.length, 3);
});

test('data offers: a Bot published without a scope is offered nothing, share or not, and a host Core does not admit is offered nothing', options, async () => {
  const none = await dataFixture({ withoutScope: true });
  assert.deepEqual(await none.offers(), { datasets: [] });
  await assert.rejects(none.operate(totals(sold)), denied);
  await assert.rejects(none.operate(reviewOf(sold), 'step_0001'), denied);
});

test('data offers: a host that is no reader of the Chat is offered nothing', options, async () => {
  const { offers, deny } = await dataFixture();
  deny();
  assert.deepEqual(await offers(), { datasets: [] });
});

test('data operations: only a report is read or reviewed, inside the published and narrowed datasets and the published flags', options, async () => {
  const { operate, calls } = await dataFixture();
  const read = await operate(totals(sold));
  assert.deepEqual(read.groups, [{ group: 'x', units: '3' }, { group: 'y', units: '1' }]);
  assert.equal(read.release, release);
  assert.equal(calls.at(-1).body.via, `grant_${sold}_${release.slice(0, 4)}`, 'through the share, as the host user');
  assert.equal((await operate(totals(counted))).groups.length, 2);
  // The operations on plain records are gone: they are refused like any unknown one.
  for (const operation of [{ action: 'describe', dataset: sold }, { action: 'list', dataset: sold, limit: 5 },
    { action: 'get', reference: { dataset: sold, record: 'record_0001', revision: 1, schemaVersion: 1 } },
    { action: 'put', dataset: sold, record: 'record_0001', expectedRevision: 0, schemaVersion: 1, value: { title: 'Order' } }]) {
    await assert.rejects(operate(operation, operation.action === 'put' ? 'step_0001' : undefined), invalid, operation.action);
  }
  // A dataset with no share into this Chat, or one shared to each reader differently, has nothing the Bot may read.
  await assert.rejects(operate(totals(plain)), { code: 'DATA_NOT_FOUND' });
  await assert.rejects(operate(totals(narrowed)), { code: 'DATA_NOT_FOUND' });
  await assert.rejects(operate(totals(sold, 'c'.repeat(64))), { code: 'DATA_NOT_FOUND' });
  // A dataset the Bot never published is not used, shared or not.
  await assert.rejects(operate(totals(unlisted)), denied);
  // A report review needs its own published flag.
  await assert.rejects(operate(reviewOf(reviewless), 'step_0002'), denied, 'published with write but without review');
  await assert.rejects(operate(reviewOf(counted), 'step_0003'), denied);
  await assert.rejects(operate(reviewOf(unlisted), 'step_0004'), denied);
  const opened = await operate(reviewOf(sold), 'step_0005');
  assert.equal(opened.state, 'open');
  assert.deepEqual(await operate(reviewOf(sold), 'step_0005'), opened, 'the same step answers the same case');
  await assert.rejects(operate(reviewOf(sold, { group: 'y' }), 'step_0005'), { code: 'DATA_CONFLICT' });
  await assert.rejects(operate(reviewOf(sold, { group: 'z' }), 'step_0006'), denied, 'a group the report does not hold');
  // A review is a step with an id; a read is not.
  await assert.rejects(operate(reviewOf(sold)), invalid);
  await assert.rejects(operate(totals(sold), 'step_0007'), invalid);

  // And the Chat can take a dataset back while the run goes on.
  await narrowGroup({ datasets: [{ dataset: counted }] }, 0);
  await assert.rejects(operate(totals(sold)), denied);
  await assert.rejects(operate(reviewOf(sold), 'step_0008'), denied);
  assert.equal((await operate(totals(counted))).groups.length, 2);
});

test('data operations: no release means the newest report shared into the Chat, by the sequence of its message', options, async () => {
  const { operate } = await dataFixture({ shares: [reportOf(sold), reportOf(sold, newer)] });
  assert.equal((await operate(totals(sold, null))).release, newer);
  assert.equal((await operate(totals(sold, release))).release, release);
});

test('the Bot data path has offers and operations only: no access, rule, settings or handoff', options, async () => {
  const { reports } = await dataFixture();
  assert.deepEqual(Object.keys(reports).sort(), ['offers', 'operate']);
});
