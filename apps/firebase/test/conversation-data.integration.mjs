// Run scripts/test-conversation-data.py with the sibling Data checkout. Only object storage
// and the model response are simulated. Task permits, HTTP handlers, auth, Firestore,
// grants, data reads and writes, and the visualization publication path are the real ones.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { createConversationData } from '../src/conversation-data.mjs';
import { LingxiDataError } from '../src/data-error.mjs';
import { createDatasetGateway } from '../src/dataset-product.mjs';
import { createTeamVisualizations } from '../src/team-visualizations.mjs';
import { SharedBotsStore } from '../src/shared-bots.mjs';
import { TeamsStore, createTeamsHandler } from '../src/teams.mjs';

const { GCLOUD_PROJECT, FIRESTORE_EMULATOR_HOST, FIREBASE_AUTH_EMULATOR_HOST, LINGXI_DATASET_ORIGIN } = process.env;
assert.equal(GCLOUD_PROJECT, 'demo-lingxi-data');
for (const address of [FIRESTORE_EMULATOR_HOST, FIREBASE_AUTH_EMULATOR_HOST]) assert.match(address, /^127\.0\.0\.1:\d+$/u);
assert.match(LINGXI_DATASET_ORIGIN, /^https:\/\/127\.0\.0\.1:\d+$/u);
const app = initializeApp({ projectId: GCLOUD_PROJECT }), db = getFirestore(app);
const teams = new TeamsStore(db), bots = new SharedBotsStore(db);
const core = createDatasetGateway(LINGXI_DATASET_ORIGIN);
const objects = new Map();
let interrupt = false, failRevoke = false;
const bucket = { file: path => ({
  async save(bytes) {
    if (interrupt) { interrupt = false; throw new LingxiDataError(503, 'DATA_UNAVAILABLE'); }
    if (objects.has(path)) throw Object.assign(new Error(), { code: 412 });
    objects.set(path, Buffer.from(bytes));
  },
  async download() { return [objects.get(path)]; },
}) };
// The fixture terminates Firestore immediately after the last browser disconnect.
const visualizations = createTeamVisualizations({ db, bucket, core: core.command, channels: '*', keepSubscribedMs: 0 });
const commands = [];
const conversationData = createConversationData({ db, core: (token, body) => {
  commands.push(body.command.action);
  if (failRevoke && body.command.action === 'revokeShare') {
    failRevoke = false;
    throw new LingxiDataError(503, 'DATA_UNAVAILABLE');
  }
  return core.command(token, body);
}, visualizations });
const handle = createTeamsHandler({ store: teams, datasets: core.datasets, datasetCommand: core.command, visualizations,
  conversationData, verifyToken: token => getAuth(app).verifyIdToken(token) });
const teamId = 'team_finance', sharedBotId = 'sharedbot_billing', dm = 'chat_billing1', channel = 'channel_budget';
const host = { deploymentId: 'deployment_01', hostId: 'host_0001', accountEpoch: 1 };
const create = { action: 'create', title: '开销', fields: [{ id: 'name', label: '项目', type: 'string' },
  { id: 'amount', label: '金额', type: 'number' }], value: { name: '午餐', amount: 32 } };
let serial = 0;
const who = async name => {
  const token = await readFile(join(process.argv[2], name + '.token'), 'utf8');
  return { uid: (await getAuth(app).verifyIdToken(token)).uid, token, name };
};
const [owner, member, other] = await Promise.all(['owner', 'reader', 'agent_a'].map(who));

async function http(user, body, expected = 200, path = 'datasets', signal) {
  const response = await handle(new Request('https://fixture.invalid/v1/teams/' + path, { method: 'POST', signal,
    headers: { Authorization: 'Bearer ' + user.token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
  const result = await response.json();
  assert.ok([expected].flat().includes(response.status), JSON.stringify({ action: body.action, request: body.request?.action,
    status: response.status, expected, result }));
  return result;
}
function human(user, conversationId, request, expected) {
  return http(user, { action: 'conversationData', teamId, generation: 1, conversationId, request }, expected);
}
function bot(action, payload, actor = owner) {
  return bots.execute({ uid: actor.uid, name: actor.name }, { schemaVersion: 1, action, payload, teamId, generation: 1, commandId: 'cmd_cloud_' + (++serial) });
}

async function start(conversationId, actor = member) {
  await bot('heartbeatDeployment', { ...host, ready: true });
  const sent = await bot('submit', { conversationId, messageId: 'message_' + (++serial), changeId: 'change_' + serial,
    text: '记账并更新图表', targets: [sharedBotId], ...(conversationId === channel ? { channelGeneration: 1 } : {}) }, actor);
  const taskId = sent.tasks[0].taskId, expectedLastChangeSeq = sent.changeSeq;
  const prepared = await bot('prepareTask', { ...host, taskId });
  assert.equal(prepared.teamDataset, true);
  const run = await bot('startTask', { ...host, taskId, expectedLastChangeSeq });
  const proof = { ...host, taskId, teamId, generation: 1, permitId: run.permitId, expectedLastChangeSeq };
  return {
    perform(operation, expected, suffix = 1) {
      return http(owner, { action: 'botDataset', ...proof, operation,
        ...(['list', 'describe', 'query'].includes(operation.action) ? {} : { logicalStepId: taskId + '/t1/c' + suffix }) }, expected);
    },
    finish: () => bot('completeTask', { ...host, taskId, permitId: run.permitId, outcome: 'completed', text: 'Please review the proposed data.',
      finishedAt: Date.now(), inputGrantIds: run.inputs.map(g => g.grantId), outputAudience: { mode: 'published_inputs' }, usage: { status: 'missing' } }),
  };
}

const list = { action: 'list' };
async function propose(room, operation, actor) {
  const job = await start(room, actor);
  const result = await job.perform(operation);
  assert.equal(result.status, 'pending');
  assert.equal((await job.perform(operation)).id, result.id);
  await job.perform({ ...operation, ...(operation.action === 'create' ? { title: 'Other' } :
    operation.action === 'patch' ? { changes: { amount: 99 } } : { value: { name: '其他', amount: 99 } }) }, 409);
  await job.finish();
  await job.perform(list, 403);
  return result.id;
}

async function setup() {
  await teams.execute(owner, { action: 'create', teamId, name: 'Finance' });
  const invitation = await teams.execute(owner, { action: 'invite', teamId, name: 'Test', requestId: 'invite_01', role: 'member', maxUses: 5, ttlSeconds: 3600 });
  for (const actor of [member, other]) await teams.execute(actor, { action: 'join', code: invitation.code, requestId: 'join_' + actor.name });
  await bot('publishSharedBot', { sharedBotId, expectedRevision: 0, name: '记账助手', description: '', usePolicy: { mode: 'all' },
    inputs: [{ kind: 'persona', resourceId: 'persona_01', revision: 1, digest: 'a'.repeat(64), sourceAudience: { mode: 'team' } }],
    deployment: { ...host, sharedBotId, revision: 1, owner: { uid: owner.uid, generation: 1 }, instanceId: 'instance_cloud',
      definitionDigest: 'a'.repeat(64), capabilitySnapshotDigest: 'b'.repeat(64), executionVersion: 2,
      capabilities: { durableWait: false, writeOperations: true, delegation: false }, enabled: true },
    quotas: { team: 100, member: 100, bot: 100 } });
  await bot('heartbeatDeployment', { ...host, ready: true });
  await bot('createConversation', { conversationId: dm, kind: 'bot_dm', title: '私聊', participantUids: [member.uid], sharedBotIds: [sharedBotId] }, member);
  await bot('createConversation', { conversationId: channel, kind: 'channel', title: '共享账本',
    participantUids: [member.uid, owner.uid, other.uid], sharedBotIds: [sharedBotId] }, member);
}

function card(user, room, row, request, operation, expected) {
  return http(user, { action: 'data', teamId, conversationId: room, generation: 1, message: row.messageId,
    version: row.version, alias: 'records', request, ...(operation ? { operation } : {}) }, expected, 'visualizations');
}
const binding = async (room, dataset) => (await db.doc('teams/' + teamId + '/conversations/' + room + '/datasetBotBindings/' + dataset).get()).data();
const decide = (id, mode, decision = 'approve') => ({ action: 'decide', id, decision, ...(mode ? { mode } : {}) });
const insert = { action: 'insert', value: { name: '咖啡', amount: 18 }, schemaVersion: 1, partition: 'default' };
const browser = process.argv.includes('--browser');

async function browserSave(row, edit) {
  const { saveInBrowser } = await import('../../web/test/conversation-data.browser.mjs');
  const source = await db.doc('teams/' + teamId + '/conversations/' + dm + '/messages/' + row.messageId).get();
  return saveInBrowser({ edit, visualization: source.data().visualization, scope: { teamId, conversationId: dm, generation: 1 },
    perform: (request, signal) => http(member, request, 200, request.request?.wait ? 'visualization-watch' : 'visualizations', signal) });
}

async function personal() {
  const id = await propose(dm, create);
  const before = await human(member, dm, { ...list, pendingOnly: true });
  assert.equal(before.proposals[0].id, id);
  assert.equal(before.proposals[0].teamOwned, false);
  assert.equal((await db.collection('datasetV2').get()).size, 0);
  await human(owner, dm, decide(id), 403);
  await human(other, dm, list, 403);
  interrupt = true;
  await human(member, dm, decide(id, 'edit'), 503);
  const retry = await human(member, dm, { ...list, pendingOnly: true });
  assert.equal(retry.proposals[0].saving, true);
  assert.equal(retry.proposals[0].savingMode, 'edit');
  await human(member, dm, decide(id, 'edit'));
  await human(member, dm, decide(id, 'edit'));
  assert.deepEqual(commands.filter(action => action === 'create' || action === 'put'), ['create', 'put']);
  const { grants, proposals } = await human(member, dm, list);
  assert.equal(grants.length, 1);
  assert.equal(proposals.length, 0);
  const { dataset } = grants[0];
  assert.deepEqual((await db.doc('datasetV2/' + dataset).get()).data().owner, { kind: 'user', id: member.uid });
  const row = await binding(dm, dataset);
  await card(owner, dm, row, { action: 'read' }, undefined, 403);
  if (browser) {
    const sent = await browserSave(row, false);
    await http(member, sent, 200, 'visualizations');
  } else {
    await card(member, dm, row, insert, 'coffee_one');
    await card(member, dm, row, insert, 'coffee_one');
  }
  const query = { action: 'query', dataset, query: {} };
  const read = await start(dm);
  await http(owner, { command: { action: 'botRead', ticket: 'unissued' } }, 403);
  await http(member, { command: { action: 'visualization' } }, 403);
  process.env.LINGXI_CONVERSATION_DATA = '0';
  try { await read.perform(query, 403); }
  finally { process.env.LINGXI_CONVERSATION_DATA = '1'; }
  const offered = await read.perform(list);
  assert.equal(offered.datasets[0].dataset, dataset);
  assert.equal(offered.datasets[0].fields, undefined);
  assert.deepEqual((await read.perform({ action: 'describe', dataset })).fields, create.fields);
  const page = await read.perform(query);
  assert.equal(page.data.rows.length, 2);
  assert.equal(page.data.rows.reduce((sum, r) => sum + r.amount, 0), 50);
  await read.finish();
  const meal = page.data.rows.find(r => r.name === '午餐');
  const edit = await propose(dm, { action: 'patch', dataset, record: meal._record, changes: { amount: 35 } });
  assert.equal((await human(member, dm, list)).proposals[0].previous.amount, 32);
  await human(member, dm, decide(edit));
  const cardPage = await card(member, dm, row, { action: 'read' });
  assert.deepEqual(cardPage.formFields, [...create.fields].sort((a, b) => a.id.localeCompare(b.id)));
  const coffee = cardPage.data.records.find(r => r.value.name === '咖啡');
  const stale = await propose(dm, { action: 'patch', dataset, record: coffee.reference.record, changes: { amount: 25 } });
  assert.equal((await human(member, dm, list)).proposals[0].previous.amount, 18);
  if (browser) await browserSave(row, true);
  else await card(member, dm, row, { action: 'patch', record: coffee.reference.record, schemaVersion: 1,
    partition: coffee.partition, expectedRevision: coffee.reference.revision, changes: { amount: 20 } }, 'coffee_update');
  await human(member, dm, decide(stale), 409);
  assert.equal((await human(member, dm, list)).proposals.length, 0);
  const verify = await start(dm);
  assert.equal((await verify.perform(query)).data.rows.reduce((sum, r) => sum + r.amount, 0), 55);
  await verify.finish();
  assert.equal((await db.collection('datasetV2').get()).size, 1);
  console.log('PASS DM new account → interrupted upload → retry → one insert → confirmed Bot patch → card patch → two records totaling 55');
  return dataset;
}

async function shared(personalId) {
  const ask = await start(channel);
  await ask.perform({ action: 'query', dataset: personalId, query: {} }, 403);
  await ask.perform({ action: 'describe', dataset: personalId }, 403);
  await ask.finish();
  const no = await propose(channel, create);
  await human(member, channel, decide(no), 403);
  await human(owner, channel, decide(no, undefined, 'deny'));
  await human(owner, channel, decide(no), 409);
  const id = await propose(channel, create);
  assert.equal((await human(owner, channel, list)).proposals[0].teamOwned, true);
  assert.equal((await human(member, channel, list)).proposals.length, 0);
  await human(owner, channel, decide(id));
  const { grants: [grant] } = await human(owner, channel, list);
  assert.equal(grant.mode, 'live');
  assert.equal(grant.canManage, true);
  const { dataset } = grant;
  assert.deepEqual((await db.doc('datasetV2/' + dataset).get()).data().owner, { kind: 'team', id: teamId });
  const row = await binding(channel, dataset);
  assert.equal((await card(member, channel, row, { action: 'read' })).formFields, undefined);
  const change = { action: 'access', dataset, grant: grant.grant, operation: 'change_01', mode: 'edit' };
  await human(member, channel, change, 403);
  await card(member, channel, row, insert, 'bad_insert', 403);
  const readonly = await start(channel);
  await readonly.perform({ action: 'insert', dataset, value: insert.value }, 403);
  await readonly.finish();
  interrupt = true;
  await human(owner, channel, change, 503);
  assert.deepEqual((await human(member, channel, list)).pendingAccess, []);
  const interrupted = await human(owner, channel, { ...list, messageId: row.messageId, alias: 'records' });
  assert.deepEqual(interrupted.pendingAccess, [{ dataset, grant: row.grant, title: create.title, operation: 'change_01', mode: 'edit' }]);
  await human(owner, channel, { ...change, mode: 'revoke' }, 409);
  await human(owner, channel, change);
  await human(owner, channel, change);
  const edited = await binding(channel, dataset);
  const filtered = await human(owner, channel, { action: 'list', messageId: edited.messageId, alias: 'records' });
  assert.deepEqual(filtered.pendingAccess, []);
  assert.equal(filtered.grants[0].mode, 'edit');
  await card(member, channel, edited, insert, 'shared_coffee');
  const add = await propose(channel, { action: 'insert', dataset, value: { name: '茶', amount: 7 } });
  await human(member, channel, decide(add));
  assert.equal((await card(member, channel, edited, { action: 'read' })).data.records.length, 3);
  const lunch = (await card(other, channel, edited, { action: 'read' })).data.records.find(r => r.value.name === '午餐');
  const update = await propose(channel, { action: 'patch', dataset, record: lunch.reference.record, changes: { amount: 35 } }, other);
  assert.equal((await human(other, channel, list)).proposals[0].previous.amount, 32);
  await human(owner, channel, decide(update), 403);
  await human(other, channel, decide(update));
  const extra = await propose(channel, { ...create, title: '备用表' });
  await human(owner, channel, decide(extra, 'edit'));
  const spare = await binding(channel, 'bot_' + extra);
  const reader = await start(channel);
  const first = await reader.perform({ ...list, limit: 1 });
  assert.equal(first.datasets.length, 1);
  assert.equal(first.cursor, first.datasets[0].dataset);
  const second = await reader.perform({ ...list, limit: 1, after: first.cursor });
  assert.equal(second.cursor, undefined);
  assert.deepEqual([first.datasets[0].dataset, second.datasets[0].dataset], [dataset, spare.dataset].sort());
  await reader.finish();
  const interruptedDowngrade = { action: 'access', dataset: spare.dataset, grant: spare.grant,
    mode: 'live', operation: 'before_revoke' };
  failRevoke = true;
  await human(owner, channel, interruptedDowngrade, 503);
  const pending = await propose(channel, { action: 'insert', dataset, value: { name: '变更前', amount: 40 } }, other);
  await teams.execute(owner, { action: 'remove', teamId, uid: member.uid, generation: 1 });
  await human(other, channel, decide(pending), 409);
  await human(owner, channel, interruptedDowngrade, 409);
  const lost = await human(owner, channel, { ...list, messageId: spare.messageId, alias: 'records' });
  assert.equal(lost.pendingAccess.length, 0);
  assert.equal(lost.grants.length, 1);
  assert.ok(lost.grants[0].renewal);
  await human(owner, channel, { ...interruptedDowngrade, operation: 'no_consent' }, 409);
  await human(other, channel, { ...interruptedDowngrade, operation: 'other_stop', mode: 'revoke' }, 403);
  const stop = { ...interruptedDowngrade, operation: 'stop_before_revoke', mode: 'revoke' };
  await human(owner, channel, stop);
  await human(owner, channel, stop);
  await human(owner, channel, interruptedDowngrade, 409);
  await card(other, channel, spare, { action: 'read' }, undefined, [403, 409]);
  await card(member, channel, edited, { action: 'read' }, undefined, [403, 409]);
  const staying = await start(channel, other);
  assert.equal((await staying.perform({ action: 'query', dataset, query: {} })).data.rows.length, 3);
  await staying.finish();
  const previousOwnerRequest = await propose(channel, create, other);
  const oldChange = { ...change, grant: edited.grant, operation: 'lost_upload', mode: 'live' };
  interrupt = true;
  await human(owner, channel, oldChange, 503);
  assert.equal((await human(owner, channel, list)).pendingAccess[0].operation, oldChange.operation);
  await teams.execute(owner, { action: 'handOver', requestId: 'transfer_01', expectedDutyRevision: 0, teamId, uid: other.uid, generation: 1 });
  await human(owner, channel, decide(previousOwnerRequest), 403);
  await human(other, channel, decide(previousOwnerRequest), 403);
  const renew = { ...change, grant: edited.grant, operation: 'renew_01' };
  await human(owner, channel, renew, 403);
  await human(owner, channel, oldChange, 403);
  assert.deepEqual((await human(owner, channel, list)).pendingAccess, []);
  await human(other, channel, renew, 409);
  const waiting = (await human(other, channel, list)).grants.find(g => g.grant === edited.grant);
  assert.match(waiting.renewal, /^[a-zA-Z0-9_-]{43}$/u);
  await human(other, channel, { ...renew, renewal: 'stale' }, 409);
  await human(other, channel, { ...renew, renewal: waiting.renewal });
  await human(other, channel, { ...renew, renewal: waiting.renewal });
  assert.equal((await human(other, channel, list)).pendingAccess.length, 0);
  const renewed = await binding(channel, dataset);
  const updated = (await card(owner, channel, renewed, { action: 'read' })).data.records;
  assert.equal(updated.find(r => r.value.name === '午餐').value.amount, 35);
  assert.equal(updated.length, 3);
  const oldConsent = await propose(channel, { action: 'insert', dataset, value: { name: '过期待办', amount: 21 } }, other);
  const downgrade = { ...change, grant: renewed.grant, operation: 'downgrade_01', mode: 'live' };
  await human(other, channel, downgrade);
  await human(other, channel, decide(oldConsent), 409);
  assert.equal((await human(other, channel, list)).proposals.length, 0);
  await card(owner, channel, renewed, insert, 'denied', [403, 409]);
  const readonlyAgain = await binding(channel, dataset);
  await card(owner, channel, readonlyAgain, insert, 'denied_again', [403, 409]);
  const revoked = { ...change, grant: readonlyAgain.grant, mode: 'revoke', operation: 'revoke_01' };
  await human(other, channel, revoked);
  await card(owner, channel, readonlyAgain, { action: 'read' }, undefined, [403, 409]);
  assert.equal((await db.doc('datasetV2/' + dataset).get()).data().deleted, false);
  assert.equal((await db.collection('datasetV2').get()).size, 3);
  const last = await start(channel, other);
  assert.deepEqual((await last.perform(list)).datasets, []);
  await last.perform({ action: 'query', dataset, query: {} }, 403);
  await last.finish();
  console.log('PASS channel approval, two permission surfaces, interrupted change, shared edit, initiator departure, ownership handover, explicit renewal, downgrade, revocation, room isolation');
}

try {
  await setup();
  const privateDataset = await personal();
  await shared(privateDataset);
} finally {
  await db.terminate();
  await deleteApp(app);
}
