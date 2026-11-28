import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import test from 'node:test';

import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';

import { createFirebaseBotTokens } from '../src/lingxi-data-bot-tokens.mjs';
import { sourceBotPrincipal } from '../src/lingxi-data-sources.mjs';
import { SharedBotsStore } from '../src/shared-bots.mjs';

const exec = promisify(execFile);

test('product Bot permits gate MySQL WebRTC private previews and personal source signaling', {
  skip: !process.env.LINGXI_DATA_PREVIEW_KEY, timeout: 310_000,
}, async t => {
  const fixture = JSON.parse(await readFile(process.env.LINGXI_DATA_FIXTURE, 'utf8'));
  const { source, bot, config, ca, ice, cli, folder, publicKey } = fixture.private;
  const [owner, ownerFile] = fixture.owner, [reader, readerFile] = fixture.reader;
  const [ownerToken, readerToken] = await Promise.all([ownerFile, readerFile].map(path => readFile(path, 'utf8')));
  const app = initializeApp({ projectId: process.env.GCLOUD_PROJECT }, 'private-preview-test');
  const db = getFirestore(app);
  t.after(async () => { await db.terminate(); await deleteApp(app); });
  const team = db.collection('teams').doc(fixture.team);
  const effectiveBot = sourceBotPrincipal(fixture.team, source, bot);
  const mint = createFirebaseBotTokens({ auth: getAuth(app), projectId: process.env.GCLOUD_PROJECT, apiKey: 'demo',
    emulator: process.env.FIREBASE_AUTH_EMULATOR_HOST, fetchRequest: async (url, options) => {
      const response = await fetch(url, options);
      const body = await response.clone().json();
      assert.equal(response.status, 200, body.error?.message);
      assert.equal(typeof body.idToken, 'string');
      assert.ok(Number(body.expiresIn) >= 60, 'missing Firebase Auth ID token expiry');
      return response;
    } });
  assert.equal((await getAuth(app).verifyIdToken(await mint(effectiveBot))).uid, effectiveBot);

  const conversationId = 'private-chat';
  const room = team.collection('conversations').doc(conversationId);
  const commands = new SharedBotsStore(db);
  let commandId = 1;
  const run = (uid, action, payload) => commands.execute({ uid }, {
    schemaVersion: 1, teamId: fixture.team, generation: 1, commandId: 'preview-command-' + commandId++, action, payload,
  });
  const host = { deploymentId: 'private-deployment', hostId: 'private-host', accountEpoch: 1 };
  const requester = { uid: reader, generation: 1 };
  await db.batch().set(team, { state: 'active' })
    .set(team.collection('members').doc(owner), { role: 'owner', generation: 1, displayName: 'Maintainer' })
    .set(team.collection('members').doc(reader), { role: 'member', generation: 1, displayName: 'Requester' }).commit();

  const publishBot = (sharedBotId, deployment, name, revision = 1, scope) => run(owner, 'publishSharedBot', {
    sharedBotId, expectedRevision: revision - 1, name, description: 'Data fixture Bot',
    usePolicy: { mode: 'all' }, deployment: { ...deployment, sharedBotId, revision, owner: { uid: owner, generation: 1 },
      instanceId: 'private-instance', definitionDigest: 'a'.repeat(64), capabilitySnapshotDigest: 'b'.repeat(64), executionVersion: 2,
      capabilities: { durableWait: false, writeOperations: true, delegation: false }, enabled: true },
    inputs: [{ kind: 'persona', resourceId: 'private-persona', revision: 1, digest: 'a'.repeat(64), sourceAudience: { mode: 'team' } }],
    quotas: { team: 100, member: 20, bot: 100 }, ...(scope ? { scope } : {}) });
  await publishBot(bot, host, 'Source Bot');
  await run(owner, 'heartbeatDeployment', { ...host, ready: true });
  await run(owner, 'createConversation', { conversationId, kind: 'group', title: 'Private preview',
    participantUids: [owner, reader], sharedBotIds: [bot] });

  const children = new Set();
  t.after(async () => { await Promise.all([...children].map(stop)); });
  function child(program, args) {
    const subprocess = spawn(program, args, { stdio: 'ignore' });
    children.add(subprocess);
    subprocess.once('exit', () => children.delete(subprocess));
    return subprocess;
  }
  async function stop(process) {
    if (process.exitCode !== null || process.signalCode !== null) return;
    const exit = once(process, 'exit');
    process.kill();
    await exit;
  }
  const post = (path, token, body, taskToken) => fetch(fixture.endpoint + path, {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
      ...(taskToken ? { 'X-Lingxi-Task-Token': taskToken } : {}) }, body: JSON.stringify(body),
  });
  async function startAdapter() {
    const process = child(processCommand(), ['scripts/serve-lingxi-data.mjs']);
    for (let i = 0; i < 100; i++) {
      if (process.exitCode !== null) assert.fail('product adapter exited');
      try { await post('/v1/product-data', 'invalid', {}); return process; }
      catch { await wait(100); }
    }
    assert.fail('product adapter did not start');
  }
  function processCommand() { return process.execPath; }
  let adapter = await startAdapter();
  const personalSource = 'personal-orders';
  const personalConfig = join(folder, 'personal-source.json');
  await writeFile(personalConfig, JSON.stringify({ ...JSON.parse(await readFile(config, 'utf8')), source: personalSource }), { mode: 0o600 });
  const personalRegistration = { action: 'configureDataSource', source: personalSource, name: 'Personal orders', kind: 'mysql', key: publicKey,
    fields: ['id', 'title'], scope: { kind: 'personal' }, expectedVersion: 0, enabled: true, requesters: [], grants: [] };
  const personal = await post('/v1/product-data', ownerToken, personalRegistration);
  assert.equal(personal.status, 200, await personal.clone().text());
  const personalHost = child(cli, ['host', '--endpoint', fixture.endpoint, '--auth-file', ownerFile, '--ca', ca, '--config', personalConfig]);
  let onlinePersonal = false;
  for (let spin = 0; spin < 60 && !onlinePersonal; spin++) {
    const response = await post('/v1/data/signaling', ownerToken, { action: 'directory' });
    assert.equal(response.status, 200);
    onlinePersonal = (await response.json())[personalSource]?.online === true;
    if (!onlinePersonal) await wait(150);
  }
  assert.ok(onlinePersonal);
  assert.deepEqual(await (await post('/v1/data/signaling', readerToken, { action: 'directory' })).json(), {});
  const personalPage = await exec(cli, ['preview', '--endpoint', fixture.endpoint, '--auth-file', ownerFile, '--ca', ca,
    '--source', personalSource, '--ice', ice], { timeout: 30_000 });
  assert.deepEqual(JSON.parse(personalPage.stdout).rows[0], { id: 'a', title: 'Original title' });
  await stop(personalHost);
  const sourceConfig = { action: 'configureDataSource', source, name: 'Private test orders', kind: 'mysql', key: publicKey,
    scope: { kind: 'team', teamId: team.id, conversationId, generation: 1 }, expectedVersion: 0, enabled: true,
    requesters: [requester.uid], grants: [{ sharedBotId: bot, fields: ['id', 'title'], preset: 'main' }] };
  const configuredSource = await post('/v1/product-data', ownerToken, sourceConfig);
  assert.equal(configuredSource.status, 200, await configuredSource.clone().text());
  assert.ok((await configuredSource.json()).enabled);
  const discoverSources = { scope: sourceConfig.scope, command: { action: 'privateSourceOffers' } };
  assert.deepEqual(await (await post('/v1/product-data', readerToken, discoverSources)).json(), {
    sources: [{ source, name: sourceConfig.name, sharedBotId: bot, botName: 'Source Bot' }],
  });
  assert.deepEqual(await (await post('/v1/product-data', ownerToken, discoverSources)).json(), { sources: [] });
  const request = { conversationId, messageId: 'private-message', changeId: 'private-change', text: 'REQUESTER_PRIVATE_TEST_TEXT',
    targets: [bot], privateDataSource: source };
  const receipt = await run(reader, 'submit', request);
  const { taskId } = receipt.tasks[0];
  const start = { ...host, taskId, expectedLastChangeSeq: 1 };
  await assert.rejects(run(owner, 'startTask', start), { code: 'DATA_PRIVATE_TASK' });
  const { permitId, inputs } = await run(owner, 'startTask', { ...start, privateData: true });
  const proof = { ...start, permitId, source, teamId: team.id, generation: 1, action: 'privatePreviewPermit' };
  assert.equal((await room.collection('messages').doc(request.messageId).get()).data().text, 'Private data preview requested.');
  const getPermit = (token = ownerToken, request = proof) => post('/v1/product-data', token, request);
  const directory = token => post('/v1/data/signaling', ownerToken, { action: 'directory' }, token);
  const sourceProcess = child(cli, ['host', '--endpoint', fixture.endpoint, '--auth-file', ownerFile, '--ca', ca, '--config', config]);
  assert.equal((await getPermit(readerToken)).status, 403);
  assert.equal((await getPermit(ownerToken, { ...proof, permitId: 'wrong-permit' })).status, 403);
  const accepted = await getPermit();
  assert.equal(accepted.status, 200, await accepted.clone().text());
  const lease = await accepted.json();
  assert.equal((await post('/v1/data/signaling', readerToken, { action: 'directory' }, lease.token)).status, 403);
  const permitFile = join(folder, 'product-task-token');
  await writeFile(permitFile, lease.token, { mode: 0o600 });
  async function online() {
    for (let i = 0; i < 60; i++) {
      if (sourceProcess.exitCode !== null) assert.fail('source host exited');
      const reply = await directory(lease.token);
      assert.equal(reply.status, 200, await reply.clone().text());
      if ((await reply.json())[source]?.online) return;
      await wait(200);
    }
    assert.fail('source host did not become reachable');
  }
  const readPage = () => exec(cli, ['preview', '--endpoint', fixture.endpoint, '--auth-file', ownerFile,
    '--task-token-file', permitFile, '--ca', ca, '--source', source, '--ice', ice], { timeout: 30_000 });
  async function preview() {
    await online();
    return JSON.parse((await readPage()).stdout);
  }
  const page = await preview();
  assert.deepEqual(page.rows[0], { id: 'a', title: 'Original title' });
  assert.ok(!JSON.stringify(page).includes('private_note'));
  await stop(adapter);
  adapter = await startAdapter();
  assert.deepEqual(await (await getPermit()).json(), lease);
  assert.deepEqual((await preview()).rows, page.rows);
  const result = { ...host, taskId, permitId, outcome: 'completed', finishedAt: Date.now(), privateData: true, text: '',
    inputGrantIds: inputs.map(grant => grant.grantId), outputAudience: { mode: 'published_inputs' }, usage: { status: 'missing' } };
  await assert.rejects(run(owner, 'completeTask', { ...result, privateData: undefined, text: 'Original title' }), { code: 'DATA_PRIVATE_TASK' });
  await assert.rejects(run(owner, 'readTaskList', { ...host, taskId, permitId }), { code: 'DATA_PRIVATE_TASK' });
  const sessions = db.collection('lingxiDataPreviewSessions');
  const prior = new Set((await sessions.get()).docs.map(doc => doc.id));
  await online();
  sourceProcess.kill('SIGSTOP');
  const disable = () => post('/v1/product-data', ownerToken, { ...sourceConfig, expectedVersion: 1, enabled: false });
  let disabled;
  try {
    const inflight = readPage().then(value => ({ value }), error => ({ error }));
    let offer;
    for (let spin = 0; spin < 60 && !offer; spin++) {
      offer = (await sessions.get()).docs.find(doc => !prior.has(doc.id));
      if (!offer) await wait(100);
    }
    assert.ok(offer, 'WebRTC offer must exist before authority changes');
    disabled = disable();
    const binding = db.collection('lingxiDataSourceBindings').doc(source);
    for (let spin = 0; spin < 80 && (await binding.get()).data()?.enabled; spin++) await wait(100);
    assert.equal((await binding.get()).data()?.enabled, false);
    const status = await post('/v1/data/signaling', ownerToken, { action: 'status', id: offer.id }, lease.token);
    assert.equal(status.status, 403, 'revocation must deny status for the pending offer');
    const revoked = await inflight;
    assert.ok('error' in revoked && revoked.error.stdout === '', 'revoked handshake must return no source rows');
  } finally { sourceProcess.kill('SIGCONT'); }
  let stopped = await disabled;
  if (stopped.status === 503) stopped = await disable();
  assert.equal(stopped.status, 200, await stopped.clone().text());
  assert.equal((await directory(lease.token)).status, 403);
  assert.equal((await getPermit()).status, 403);
  const restored = await post('/v1/product-data', ownerToken, { ...sourceConfig, expectedVersion: 2 });
  assert.equal(restored.status, 200, await restored.clone().text());
  assert.equal((await getPermit()).status, 403, 'restoring access must not revive an older task');
  await run(owner, 'completeTask', { ...result, outcome: 'failed' });
  const messages = (await room.collection('messages').get()).docs.map(row => row.data());
  assert.equal(messages.length, 1);
  assert.ok(!JSON.stringify(messages).includes('Original title'));
});
