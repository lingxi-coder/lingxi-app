// Local acceptance. Supply the packaged Host and Worker and a loopback Firestore emulator.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import * as sdk from 'firebase/firestore';
import { botFixture } from '../../electron/test/bot-helpers';
import { TeamConnector, type TeamHostApi } from '../../electron/src/main/teams/connector';
import { digest, TeamPrivateStore } from '../../electron/src/main/teams/privateStore';
import { cleanScheduledWork, runTeamHost, supportsChatSchedules } from '../../electron/src/main/teams/process';
import { watchSharedBotScheduleFeed } from '../../electron/src/main/teams/service';
import { createChatSourceReader } from '../../../packages/teams/chat-source';
import { TeamsApiError } from '../../../packages/teams';
import { LingxiDataError } from '../src/data-error.mjs';
import { SharedBotsStore } from '../src/shared-bots.mjs';
import { TeamMessagesStore } from '../src/team-messages.mjs';
import { TeamsStore } from '../src/teams.mjs';

assert.equal(process.platform, 'darwin');
const emulator = /^(127\.0\.0\.1|localhost):(\d+)$/u.exec(process.env.FIRESTORE_EMULATOR_HOST ?? '');
assert.ok(emulator, 'a local Firestore emulator is required');
const id = (prefix: string) => prefix + '_' + randomUUID().replaceAll('-', '');
const projectId = 'demo-lingxi-sched-' + randomUUID().slice(0, 8);
const bins = { host: realpathSync(process.env.TEAM_V3_HOST_BIN!), worker: realpathSync(process.env.TEAM_V3_WORKER_BIN!) };
const nativePrecheck = process.argv.includes('--native-precheck');
if (!nativePrecheck) for (const bin of Object.values(bins)) assert.match(bin, /\.app\/Contents\/Resources\//u);
const probeDeadline = Date.now() + 20_000;
let capability = await supportsChatSchedules(bins);
// A cold signed Worker can time out once while macOS checks it. Retry through the production probe.
while (capability === 'unknown' && Date.now() < probeDeadline) {
  await delay(1_100);
  capability = await supportsChatSchedules(bins);
}
assert.equal(capability, true);

const owner = { uid: 'schedule_owner', name: 'Schedule owner' }, member = { uid: 'schedule_member', name: 'Member' };
const returning = { uid: 'schedule_returning', name: 'Returning channel member' };
const teamId = 'schedule_team', botId = 'schedule_bot', dm = 'schedule_dm', channel = 'schedule_channel', postId = id('root');
const marker = 'FRESH_CONTEXT_' + randomUUID();
const scheduledPrompt = 'SAVED_OCCURRENCE_PROMPT';
const modelId = 'claude-sonnet-4-20250514';
const cleanup: Array<() => void> = [];
const fixture = botFixture({ after: callback => cleanup.push(callback) });
const privateStore = new TeamPrivateStore(fixture.userData, occurrence => cleanScheduledWork(bins.host, occurrence));
const bot = fixture.store.create({ name: 'Schedule fixture', model: 'anthropic/' + modelId });
const threadTitle = 'Scheduled report thread', unrelated = 'An unrelated later channel post';
const modelTrace: Array<{ due: boolean; fresh: boolean; canManage: boolean; filesCompleted: number; thread: boolean }> = [];
let cron = '', modelError: unknown;
const model = createServer(async (req, res) => {
  try {
    assert.equal(req.headers['x-api-key'], 'synthetic-schedule-key');
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
    const last = JSON.stringify(body.messages.at(-1)), all = JSON.stringify(body.messages);
    const names = new Set(body.tools?.map((tool: { name: string }) => tool.name));
    const canManage = names.has('TeamChatSchedule');
    const due = !canManage && all.includes(scheduledPrompt), fresh = all.includes(marker);
    assert.equal(names.has('TeamScheduleFile'), due);
    assert.ok(!['Bash', 'Write', 'Edit'].some(name => names.has(name)));
    const filesCompleted = due ? body.messages.flatMap((message: { content: unknown }) => message.content)
      .filter((block: { type?: string }) => block.type === 'tool_result').length : 0;
    if (due && filesCompleted > 0) {
      assert.ok(!last.includes('"is_error":true'), last);
      if (filesCompleted === 2) assert.ok(last.includes('temporary ' + marker), last);
    }
    if (due) assert.ok(!all.includes(unrelated), 'scheduled input must exclude other channel posts');
    modelTrace.push({ due, fresh, canManage, filesCompleted, thread: all.includes(threadTitle) });
    const fileCommands = [
      { action: 'write', folder: 'work', name: 'intermediate.txt', text: 'temporary ' + marker },
      { action: 'read', folder: 'work', name: 'intermediate.txt' },
      { action: 'write', folder: 'outputs', name: 'fixture.txt', text: 'deliverable ' + marker },
    ];
    // Providers may coalesce adjacent user messages after a fresh session
    // bootstrap. A context update has no schedule request of its own.
    const manage = canManage && !fresh && last.includes('create a daily schedule') && !last.includes('"tool_result"');
    const command = manage ? { action: 'create', title: 'Daily fixture', prompt: scheduledPrompt, cron, timeZone: 'UTC' }
      : due ? fileCommands[filesCompleted] : undefined;
    const content = command ? { type: 'tool_use', id: id('tool'), name: manage ? 'TeamChatSchedule' : 'TeamScheduleFile', input: {} }
      : { type: 'text', text: '' };
    const delta = command ? { type: 'input_json_delta', partial_json: JSON.stringify(command) }
      : { type: 'text_delta', text: due ? 'Scheduled result: ' + (fresh ? marker : 'missing current history') : 'Acknowledged.' };
    const event = (type: string, fields = {}) => 'event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n';
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end([
      event('message_start', { message: { id: id('msg'), role: 'assistant', type: 'message', model: modelId, content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 0 } } }),
      event('content_block_start', { index: 0, content_block: content }),
      event('content_block_delta', { index: 0, delta }),
      event('content_block_stop', { index: 0 }),
      event('message_delta', { delta: { stop_reason: command ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 12 } }),
      event('message_stop'),
    ].join(''));
  } catch (error) {
    modelError = error;
    res.writeHead(500).end();
  }
});
model.listen(0, '127.0.0.1');
await once(model, 'listening');

const environment = await initializeTestEnvironment({
  projectId, firestore: { host: emulator[1], port: Number(emulator[2]),
    rules: readFileSync(new URL('../../../infra/firebase/firestore.default.rules', import.meta.url), 'utf8') },
});
const admin = initializeApp({ projectId }, projectId), db = getFirestore(admin);
const store = new SharedBotsStore(db), messages = new TeamMessagesStore(db), teams = new TeamsStore(db);
const client = environment.authenticatedContext(owner.uid).firestore();
const context = { uid: owner.uid, epoch: 1 };
const reader = createChatSourceReader(sdk, client, owner.uid, () => true);
const claimAttempts: Array<{ commandId: unknown; scheduledFor: unknown; conversationId: unknown; scheduleId: unknown; taskId?: string; error?: string }> = [];
const taskCommands = new Map<string, Record<string, unknown>>();
const workspaceRuns = new Map<string, string>();
const wait = async <T>(name: string, probe: () => Promise<T | undefined>, timeout = 25_000): Promise<T> => {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (modelError) throw modelError;
    const value = await probe();
    if (value !== undefined) return value;
    await delay(150);
  }
  throw new Error('Timed out waiting for ' + name);
};
let connector: TeamConnector | undefined;
try {
  const address = model.address();
  assert.ok(address && typeof address !== 'string');
  const endpoint = 'http://127.0.0.1:' + address.port;
  const accountId = randomUUID(), storeScope = 'fixture_schedule';
  const account = { accountId, providerId: 'anthropic', displayName: 'Fixture model', executionBindingId: 'anthropic',
    authKind: 'api_key' as const, credentialRef: { storeScope, secretRef: 'acct.' + accountId },
    enabled: true, userPriority: 0, configRevision: 1, identityGeneration: 1 };
  const providerAccounts = { storeScope, configRevision: 1, accounts: [account], health: [] };
  const configHome = join(fixture.root, 'model-config'), versionDir = join(configHome, 'provider-accounts', 'versions', storeScope);
  mkdirSync(versionDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(configHome, 'provider-accounts', storeScope + '.json'), JSON.stringify(providerAccounts), { mode: 0o600 });
  writeFileSync(join(versionDir, accountId + '.json'), JSON.stringify({ accountId, identityGeneration: 1, credentialRevision: 1 }), { mode: 0o600 });
  const profile = { provider_id: 'anthropic', profile_name: 'anthropic', base_url: endpoint,
    protocol: 'anthropic_messages', auth: 'api_key', credential: { source: 'host_managed', key: 'team-selected-model' },
    models: [{ display_model: modelId, request_model: modelId, billing_model: modelId,
      capability_support: { streaming: 'supported', tools: 'supported' } }], extra: {} };
  await teams.execute(owner, { action: 'create', teamId, name: 'Schedule acceptance' });
  const { code } = await teams.execute(owner, { action: 'invite', name: 'Fixture invite', teamId,
    requestId: id('invite'), role: 'member', maxUses: 2, ttlSeconds: 3600 });
  await teams.execute(member, { action: 'join', code, requestId: id('join') });
  await teams.execute(returning, { action: 'join', code, requestId: id('join') });
  const memberCall = (action: string, payload: Record<string, unknown>) =>
    store.execute(member, { schemaVersion: 1, commandId: id('command'), generation: 1, teamId, action, payload });
  const service: TeamHostApi = {
    hostContext: () => context,
    assertHostContext: current => assert.deepEqual(current, context),
    async hostMessages<T>(current, command, _open, signal) {
      this.assertHostContext(current);
      signal?.throwIfAborted();
      let claim: typeof claimAttempts[number] | undefined;
      if (command.action === 'claimChatSchedule') {
        const payload = command.payload as Record<string, unknown>;
        claim = { commandId: command.commandId, scheduledFor: payload.scheduledFor, conversationId: payload.conversationId, scheduleId: payload.scheduleId };
        claimAttempts.push(claim);
      }
      try {
        const result = await store.execute(owner, command);
        if (claim && typeof result.taskId === 'string') claim.taskId = result.taskId;
        if (command.action === 'completeTask' || command.action === 'startTask' && result.execute === true)
          taskCommands.set(`${command.action}:${(command.payload as Record<string, unknown>).taskId}`, command);
        signal?.throwIfAborted();
        return result as T;
      } catch (error) {
        if (claim && error instanceof Error) claim.error = error.message;
        if (error instanceof LingxiDataError) throw new TeamsApiError(error.code, error.status);
        throw error;
      }
    },
    hostReadChat: (_current, request) => reader.read(request),
    watchHostChatSchedules: async (_current, scope, next, failed) =>
      watchSharedBotScheduleFeed(sdk, client, owner.uid, scope, next, failed, () => true),
    list: uid => teams.list(uid),
    onChanged: () => () => undefined,
    onMessagesChanged: callback => sdk.onSnapshot(sdk.collection(client, 'teams', teamId, 'signals'), snapshot => {
      if (!snapshot.metadata.fromCache) callback();
    }),
  };
  connector = new TeamConnector({ service, store: fixture.store, privateStore, binaries: () => bins,
    chooseFiles: async () => [], defaultModel: () => undefined,
    modelRoute: async () => ({ route: { model_provider: 'anthropic', model_protocol: 'anthropic_messages',
      model_id: modelId, model_endpoint: endpoint, model_profile: profile, credential_id: 'anthropic' },
      profiles: [profile], assertCurrent: async () => {} }),
    modelAccounts: async () => ({ providerAccountHome: configHome, providerAccounts, providerAccountCredentials: {
      [accountId]: { identity_generation: 1, credential_revision: 1, kind: { kind: 'api_key', key: 'synthetic-schedule-key' } },
    } }),
    diagnostics: (event, details) => console.log(JSON.stringify({ event, ...details })),
    async run(options) {
      const boot = options.bootstrap;
      if (boot.type !== 'run' || !boot.scheduledOccurrence) return runTeamHost(options);
      const workspace = readFileSync(join(boot.storageRoot, 'scheduled-workspace'), 'utf8');
      const { scheduleId } = boot.scheduledOccurrence;
      assert.ok(workspace.startsWith(join(fixture.store.workspaceDir(bot.bot_id), 'cron', digest(scheduleId), 'runs') + '/'));
      assert.ok(workspace.endsWith('-' + boot.taskId));
      assert.ok(existsSync(join(workspace, 'work')));
      assert.ok(existsSync(join(workspace, 'outputs')));
      workspaceRuns.set(boot.taskId!, workspace);
      const result = await runTeamHost(options);
      assert.equal(result.status, 'completed');
      assert.equal(readFileSync(join(workspace, 'work', 'intermediate.txt'), 'utf8'), 'temporary ' + marker);
      assert.equal(readFileSync(join(workspace, 'outputs', 'fixture.txt'), 'utf8'), 'deliverable ' + marker);
      return result;
    },
  });

  const publication = { teamId, generation: 1, sharedBotId: botId, instanceId: bot.bot_id,
    publicationId: id('publication'), expectedRevision: 0, usePolicy: { mode: 'all' },
    role: 'Follow explicit Chat scheduling requests. Summarize current Chat context in each occurrence.',
    fileTokens: [], quotas: { team: 20, bot: 20, member: 10 } } as const;
  const readyDeployment = async (revision: number) => {
    const team = db.doc('teams/' + teamId);
    const publication = (await team.collection('sharedBots').doc(botId).get()).data();
    if (publication?.identity.revision !== revision) return undefined;
    const deployment = (await team.collection('deployments').doc(publication.identity.activeDeploymentId).get()).data();
    return deployment?.ready && deployment.chatSchedules === true && deployment.onlineUntil > Date.now() ? deployment : undefined;
  };
  await connector.publishLocalBot(owner.uid, { ...publication, fileTokens: [] });
  await wait('Host readiness', () => readyDeployment(1));
  await memberCall('createConversation', { conversationId: dm, kind: 'bot_dm', title: 'Fixture DM', participantUids: [member.uid], sharedBotIds: [botId] });
  await memberCall('createConversation', { conversationId: channel, kind: 'channel', title: 'Fixture Channel',
    participantUids: [member.uid, owner.uid, returning.uid], sharedBotIds: [botId] });
  const channelSettings = (actor: typeof owner, request: Record<string, unknown>) =>
    messages.execute(actor, { action: 'channelSettings', teamId, generation: 1, request: { conversationId: channel, ...request } });
  await channelSettings(owner, { op: 'access', actorChannelGeneration: 1, visibility: 'directory', admission: 'direct' });
  await messages.execute(owner, { action: 'channelSettings', teamId, generation: 1, request: { op: 'posting', conversationId: channel,
    actorChannelGeneration: 1, posting: { mode: 'posts', senders: 'all', replies: 'all', selected: [] } } });
  const scope = (conversationId: string) => ({ conversationId, ...(conversationId === channel ? { channelGeneration: 1 } : {}) });
  const mutate = (chat: string, text: string, messageId = id('message'), replyTo?: string) =>
    messages.execute(member, { action: 'mutate', operation: 'create', teamId, generation: 1, ...scope(chat), text, messageId, changeId: id('change'),
      ...(chat === channel ? { channelMode: 'posts' } : {}), ...(replyTo ? { replyTo } : {}) });
  await mutate(channel, threadTitle, postId);

  const nextTick = Math.ceil((Date.now() + 40_000) / 60_000) * 60_000;
  const tick = new Date(nextTick);
  cron = tick.getUTCMinutes() + ' ' + tick.getUTCHours() + ' * * *';
  const list = (chat: string) => memberCall('listChatSchedules', scope(chat)).then(result => result.schedules);
  const chats = [dm, channel];
  for (const chat of chats) {
    await memberCall('submit', { ...scope(chat), messageId: id('human'), changeId: id('change'), timeZone: 'UTC',
      text: (chat === channel ? '@Schedule fixture ' : '') + '/schedule Please create a daily schedule to summarize this Chat.', targets: [botId],
      ...(chat === channel ? { channelMode: 'posts', replyTo: postId } : {}) });
  }
  await Promise.all(chats.map(async chat => {
    const schedule = await wait('schedule creation for ' + chat, async () => (await list(chat))[0]);
    assert.equal(schedule.nextRunAt, nextTick);
    const messages = db.doc('teams/' + teamId + '/conversations/' + chat).collection('messages');
    await wait('schedule creation reply for ' + chat, async () =>
      (await messages.where('chatScheduleId', '==', schedule.id).limit(1).get()).docs[0]);
  }));
  const updated = await connector.publishLocalBot(owner.uid, { ...publication, fileTokens: [],
    publicationId: id('republish'), expectedRevision: 1, quotas: { ...publication.quotas, bot: 21 } });
  assert.equal(updated.revision, 2);
  await wait('republished Host readiness', () => readyDeployment(2));
  await channelSettings(returning, { op: 'leave', channelGeneration: 1 });
  const rejoined = await channelSettings(returning, { op: 'join', channelGeneration: 2, requestId: id('rejoin') });
  assert.equal(rejoined.channelGeneration, 3);
  await Promise.all(chats.map(async chat => {
    const [schedule] = await list(chat);
    assert.deepEqual([schedule.status, schedule.prompt, schedule.nextRunAt], ['active', scheduledPrompt, nextTick]);
    if (chat === channel) await mutate(chat, marker, undefined, postId);
    else await memberCall('submit', { ...scope(chat), messageId: id('fresh'), changeId: id('change'),
      text: marker + ' with these instructions: create a daily schedule', targets: [botId] });
  }));
  await mutate(channel, unrelated);
  assert.deepEqual(claimAttempts, [], 'no claim before the Mac reaches the due minute');
  const completed = await Promise.all(chats.map(chat => wait('local occurrence in ' + chat, async () => {
    const schedules = await list(chat);
    assert.equal(schedules.length, 1, 'the fresh context message must not create another schedule');
    const [schedule] = schedules;
    if (schedule?.lastRun?.state !== 'completed') return undefined;
    return { chat, schedule };
  }, Math.max(0, nextTick - Date.now()) + 40_000)));
  const claims = new Map<string, typeof claimAttempts[number]>();
  for (const claim of claimAttempts) if (claim.taskId) claims.set(claim.taskId, claim);
  assert.equal(claims.size, 2, JSON.stringify(claimAttempts));
  assert.deepEqual([...claims.values()].map(claim => claim.scheduledFor), [nextTick, nextTick]);
  assert.equal(new Set([...claims.values()].map(claim => claim.conversationId)).size, 2);
  assert.equal(workspaceRuns.size, 2);
  assert.equal(new Set(workspaceRuns.values()).size, 2);
  const scheduledTurns = modelTrace.filter(turn => turn.due);
  assert.ok(scheduledTurns.every(turn => turn.fresh && !turn.canManage));
  assert.equal(scheduledTurns.filter(turn => turn.thread).length, 4);
  assert.ok(modelTrace.some(turn => !turn.due && turn.fresh && !turn.canManage));
  assert.deepEqual(scheduledTurns.map(turn => turn.filesCompleted).sort((a, b) => a - b), [0, 0, 1, 1, 2, 2, 3, 3]);
  for (const { chat, schedule } of completed) {
    const taskId = schedule.lastRun.taskId;
    if (chat === dm) assert.ok(schedule.lastRun.resultText.includes(marker));
    else assert.equal(schedule.lastRun.resultText, undefined);
    assert.equal(claims.get(taskId)?.conversationId, chat);
    assert.equal(claims.get(taskId)?.scheduleId, schedule.id);
    const chatRef = db.doc('teams/' + teamId + '/conversations/' + chat);
    for (const action of ['startTask', 'completeTask']) {
      const command = taskCommands.get(`${action}:${taskId}`)!;
      assert.ok(command);
      const receipt = db.doc(`teams/${teamId}/executionReceipts/${digest(JSON.stringify([owner.uid, 1, command.commandId]))}`);
      const saved = await receipt.get();
      assert.equal(saved.get('expiresAt')?.toMillis() - saved.get('at'), 2 * 24 * 60 * 60_000);
      // The emulator does not run TTL collection. Remove the expired receipt
      // and check the task and its result still enforce replay safety.
      await receipt.delete();
      const retried = await store.execute(owner, command);
      if (action === 'startTask') assert.equal(retried.execute, false);
      else assert.equal(retried.state, 'completed');
    }
    const replies = await chatRef.collection('messages').where('taskId', '==', taskId).get();
    assert.equal(replies.size, 1);
    assert.equal(replies.docs[0].get('postId'), chat === channel ? postId : undefined);
    assert.equal(replies.docs[0].get('replyTo'), chat === channel ? postId : undefined);
    if (chat === channel) {
      assert.ok(!replies.docs[0].get('text').includes(marker));
      const payload = { artifactId: replies.docs[0].get('artifactId') };
      assert.ok((await memberCall('readArtifact', payload)).document.body.includes(marker));
      await assert.rejects(store.execute(returning, { schemaVersion: 1, commandId: id('read'), teamId, generation: 1,
        action: 'readArtifact', payload }), { code: 'ARTIFACT_READ_REQUIRED' });
    }
    const workspace = workspaceRuns.get(taskId)!;
    await wait('settled workspace cleanup', async () => !existsSync(join(workspace, 'work')) || undefined);
    assert.equal(readFileSync(join(workspace, 'outputs', 'fixture.txt'), 'utf8'), 'deliverable ' + marker);
  }
  const cleanupTask = id('cleanup'), { runtime } = await privateStore.owner(owner.uid, cleanupTask);
  await privateStore.bindScheduledWorkspace(runtime, fixture.store.workspaceDir(bot.bot_id), cleanupTask,
    { scheduleId: 'cleanup_proof', scheduledFor: nextTick, title: 'Cleanup check', prompt: 'Fixture', timeZone: 'UTC' });
  const cleanupWorkspace = readFileSync(join(runtime, 'scheduled-workspace'), 'utf8');
  const proofPath = join(runtime, 'scheduled-directory-identities');
  const admittedIdentity = readFileSync(proofPath, 'utf8');
  const workFile = join(cleanupWorkspace, 'work', 'fixture.txt');
  writeFileSync(workFile, 'admitted work');
  writeFileSync(proofPath, '0:0\n' + admittedIdentity.split('\n')[1]);
  await cleanScheduledWork(bins.host, runtime);
  assert.equal(readFileSync(workFile, 'utf8'), 'admitted work');
  writeFileSync(proofPath, admittedIdentity);
  await privateStore.discardUntrackedOccurrence(owner.uid, cleanupTask);
  assert.equal(existsSync(workFile), false);
  console.log(JSON.stringify({ binaries: nativePrecheck ? 'native precheck' : 'packaged',
    verified: ['Bot DM', 'Channel original post thread', 'Channel rejoin output permissions', 'Worker file writes and readback', 'Quota-only republication',
      'Cleanup requires the admitted work directory identity', 'Scheduled receipts expire without reopening grants or publishing duplicate replies'],
    claims: claims.size, claimAttempts: claimAttempts.length,
    workspaces: workspaceRuns.size, scheduledTurns: scheduledTurns.length, nextTick }));
} finally {
  connector?.close();
  await connector?.idle();
  model.closeAllConnections();
  await new Promise<void>(resolve => model.close(() => resolve()));
  await environment.clearFirestore();
  await environment.cleanup();
  await db.terminate();
  await deleteApp(admin);
  for (const dispose of cleanup.toReversed()) dispose();
}
