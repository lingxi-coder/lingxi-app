import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';

import { deleteApp, initializeApp } from 'firebase/app';
import { getAuth, signInWithEmailAndPassword } from 'firebase/auth';
import * as firestore from 'firebase/firestore';

import { TeamsApiError } from '../../../packages/teams/index.js';
import { createChatSourceReader } from '../../../packages/teams/chat-source.js';
import { openVisualization } from '../../../packages/teams/visualization-transfer.js';
import { TeamConnector, type TeamHostApi } from '../src/main/teams/connector.js';
import { TeamPrivateStore } from '../src/main/teams/privateStore.js';
import { completeBotVisualization } from '../src/main/teams/service.js';
import { botFixture } from './bot-helpers.js';
import { checkVisualizeSample } from './fixtures/team-visualize-model-check.mjs';

type Scope = { teamId: string; conversationId: string };
type Card = Scope & { message: string; version: string };
type Role = 'owner' | 'editor';
type Binding = { alias: string; messageId: string; sourceAlias: string };
type Artifact = { title: string; html: string; bindings: Binding[] };
type Fixture = {
  run: string;
  botId: string;
  scopes: Record<'channel' | 'bot' | 'peer', Scope>;
  datasets: Record<'shared' | 'private', string>;
  sources?: Record<'channel' | 'bot' | 'readOnly', Card>;
};

const projectId = 'lxi-data-https-stg-261119-e3d7';
const origin = 'https://lx-release-qa-47a8573.web.app';
assert.equal(process.env.LINGXI_VISUALIZE_STAGE, projectId);
assert.ok(!process.env.FIRESTORE_EMULATOR_HOST && !process.env.FIREBASE_AUTH_EMULATOR_HOST);
const [accountsPath, fixturePath, evidenceDir, runtime] = process.argv.slice(2);
assert.ok(accountsPath && fixturePath && evidenceDir && runtime);
assert.equal(statSync(accountsPath).mode & 0o077, 0);
const roster = JSON.parse(readFileSync(accountsPath, 'utf8'));
assert.equal(roster.project, projectId);
const state: Fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
assert.match(state.run, /^[a-f0-9]{8,12}$/u);
assert.equal(state.scopes.channel.teamId, 'team_release_visualize_' + state.run);
const bins = { host: process.env.TEAM_V3_HOST_BIN!, worker: process.env.TEAM_V3_WORKER_BIN! };
for (const binary of Object.values(bins)) assert.ok(statSync(binary).isFile());
const skillPaths = [
  join(runtime, 'crates/visualization/assets/skill/SKILL.md'),
  join(runtime, 'crates/skill/src/builtin/lingxi-api/SKILL.md'),
  join(runtime, 'crates/skill/src/builtin/lingxi-api/references/datasets.md'),
];
const rules = skillPaths.map(path => readFileSync(path, 'utf8'));
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const id = () => randomUUID().replaceAll('-', '');
const log = (event: string, value: Record<string, unknown> = {}) => console.log(JSON.stringify({ event, ...value }));
const releaseWeb = await fetch(origin + '/__/firebase/init.json', { redirect: 'error' }).then(r => r.json());
assert.equal(releaseWeb.projectId, projectId);

const disposals: Array<() => void> = [];
const fixture = botFixture({ after: fn => disposals.push(fn) });
const datasetSkill = join(fixture.folder('dataset'), 'SKILL.md');
writeFileSync(datasetSkill, rules[2]!, { mode: 0o600 });
const apps = Object.fromEntries((['owner', 'editor'] as const).map(role => [role, initializeApp(releaseWeb, 'viz-qa-' + role)])) as
  Record<Role, ReturnType<typeof initializeApp>>;
const db = firestore.getFirestore(apps.owner);
let connector: TeamConnector | undefined;
const users = Object.fromEntries(await Promise.all((['owner', 'editor'] as const).map(async role => {
  const account = roster.accounts[role];
  assert.ok(account.email.endsWith('@example.test') && account.uid.startsWith('release_qa_'));
  const { user } = await signInWithEmailAndPassword(getAuth(apps[role]), account.email, account.password);
  assert.equal(user.uid, account.uid);
  return [role, user] as const;
}))) as Record<Role, Awaited<ReturnType<typeof signInWithEmailAndPassword>>['user']>;

async function rpc<T>(role: Role, path: string, body: Record<string, unknown>): Promise<T> {
  const resp = await fetch(origin + '/v1/teams' + path, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
    headers: { Authorization: 'Bearer ' + await users[role].getIdToken(), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result = await resp.json();
  if (!resp.ok) throw new TeamsApiError(result?.error?.code ?? 'STAGE_API_FAILURE', resp.status);
  return result as T;
}

function command<T>(role: Role, scope: Scope, action: string, fields: Record<string, unknown>) {
  return rpc<T>(role, '/messages', { teamId: scope.teamId, generation: 1, schemaVersion: 1, commandId: id(),
    action, payload: { conversationId: scope.conversationId, ...fields } });
}

async function until<T>(label: string, read: () => Promise<T | undefined>, milliseconds = 180_000): Promise<T> {
  const end = Date.now() + milliseconds;
  while (Date.now() < end) {
    const value = await read();
    if (value !== undefined) return value;
    await setTimeout(750);
  }
  throw new Error('Timed out waiting for ' + label);
}

const prompts = new Map<string, { text: string; binding: Binding; shape: 'canvas' | 'review' }>();
const authored = new Map<string, Artifact>();
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.LINGXI_QA_PLAYWRIGHT_MODULE ?? 'playwright');
const browser = await chromium.launch({ headless: true, executablePath: process.env.LINGXI_QA_CHROME });
const productSurface = readFileSync(resolve('../../resources/team-visualization/assets/team-visualization.html'), 'utf8');
const modelId = process.env.LINGXI_VISUALIZE_MODEL ?? 'qwen2.5-coder:3b';
assert.ok(['qwen2.5-coder:3b', 'qwen3:4b'].includes(modelId));
const revision = Number(process.env.LINGXI_VISUALIZE_BOT_REVISION ?? 0);
assert.ok(Number.isSafeInteger(revision) && revision >= 0 && revision <= 20);
const providerId = 'openai';
const protocol = 'open_ai_chat';
function stream(res: ServerResponse, tool?: Artifact) {
  const meta = { id: 'chatcmpl-' + id(), model: modelId, object: 'chat.completion.chunk', created: 1 };
  const delta = tool ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call-' + id(), type: 'function',
    function: { name: 'TeamVisualization', arguments: JSON.stringify(tool) } }] }
    : { role: 'assistant', content: '数据卡片已准备。' };
  const response = [
    { ...meta, choices: [{ index: 0, delta, finish_reason: null }] },
    { ...meta, choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }] },
  ];
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.end(response.map(value => 'data: ' + JSON.stringify(value) + '\n\n').join('') + 'data: [DONE]\n\n');
}

async function generate(prompt: { text: string; binding: Binding; shape: 'canvas' | 'review' }, attempt: number, feedback: string) {
  const datasetSection = rules[0]!.split('## Dataset-backed widgets')[1]!.split('## The sandbox')[0]!;
  const instructions = 'Return only the inner HTML fragment. Start with <div id="widget">. Include an inline script. ' +
    'Omit doctype and the html, head, and body tags. The surrounding document already exists. ' +
    'The sandbox can use inline script and canvas, ' +
    'lingxi.data.watch, lingxi.data.patch, and basic DOM. Show messages in an element with textContent. There is no alert, ' +
    'confirm, prompt, fetch, or window storage. Watch receives an object with records. Patch sends a flat changes object. ' +
    'Keep the code short, and satisfy every interaction specification.\n' + datasetSection;
  const response = await fetch('http://127.0.0.1:11437/api/chat', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(150_000),
    body: JSON.stringify({ model: modelId, stream: false, ...(modelId === 'qwen3:4b' ? { think: false } : {}),
      messages: [{ role: 'system', content: instructions },
        { role: 'user', content: prompt.text.replace(/^VIZQA_[a-f0-9]+\n/u, '') + (feedback ? '\nFix this actual test failure in the next sample: ' + feedback : '') }],
      options: { temperature: 0.15 + attempt * 0.1, seed: 32 + attempt + (feedback ? 10 : 0), num_ctx: 8192, num_predict: 2600 } }),
  });
  assert.ok(response.ok, 'Local model rejected the request');
  const result = await response.json();
  const body: string = result.message.content;
  const fragment = [...body.matchAll(/\x60{3}html\s*([\s\S]*?)\x60{3}/giu)].at(-1)?.[1] ?? body;
  const html = fragment.trim();
  assert.ok(html.startsWith('<') && html.includes('<script'), 'Return one complete HTML fragment with its script');
  assert.doesNotMatch(html, /<(?:!doctype|html|head|body)(?:\s|\/?>)/iu,
    'Output only the inner markup and script. Remove every document wrapper including doctype, html, head, and body');
  assert.doesNotMatch(html, /\b(?:fetch|WebSocket|EventSource|sendBeacon|importScripts)\s*\(|\b(?:localStorage|sessionStorage|indexedDB|document\.cookie)\b/u,
    'Use the offline Dataset bridge and inline status rendering only');
  const artifact: Artifact = { title: prompt.shape === 'canvas' ? 'Shared Sketch' : 'Review Notes', html, bindings: [prompt.binding] };
  assert.ok(artifact.html.includes('lingxi.data.watch'), 'The script must call lingxi.data.watch when mounted');
  assert.ok(artifact.html.includes('lingxi.data.patch'), 'The Save click must call lingxi.data.patch');
  assert.match(artifact.html, /\brecords\b/u);
  assert.doesNotMatch(artifact.html, /\b(?:alert|confirm|prompt)\s*\(/u, 'Use a status element with textContent for every message; do not call alert, confirm, or prompt');
  assert.doesNotMatch(artifact.html, /\.payload\.records/u, 'Use records directly on the watch callback argument');
  assert.doesNotMatch(artifact.html, /changes\s*:\s*\{\s*value\b/u, 'Put changed fields directly inside changes, without a value wrapper');
  if (prompt.shape === 'canvas') {
    assert.match(artifact.html, /<canvas[\s>]/iu);
    for (const name of ['pointerdown', 'pointermove', 'pointerup', 'JSON.parse', 'lineTo']) {
      assert.ok(artifact.html.includes(name), 'Generated canvas is missing ' + name);
    }
  }
  else assert.ok(/<(?:input|textarea)[\s>]/iu.test(artifact.html));
  return artifact;
}

const server = createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const request = JSON.parse(Buffer.concat(chunks).toString());
    const text = JSON.stringify(request.messages ?? []);
    const current = [...prompts.keys()].find(key => text.includes(key));
    const available = (request.tools ?? []).some((tool: { function?: { name: string } }) => tool.function?.name === 'TeamVisualization');
    if (!current || !available) { stream(res); return; }
    const last = request.messages.at(-1);
    let feedback = '';
    if (last.role === 'tool') {
      const reply = JSON.parse(last.content);
      if (reply.prepared === true) {
        log('runtime_tool_prepared', { request: current });
        stream(res);
        return;
      }
      assert.equal(typeof reply.error, 'string');
      feedback = 'The actual runtime rejected the markup. Remove document wrappers and all network or storage APIs. ' + reply.error;
      log('runtime_tool_refused', { request: current, message: reply.error });
    }
    for (const rule of rules) assert.ok(text.includes(JSON.stringify(rule.slice(0, 120)).slice(1, -1)), 'Updated skill missing from Bot context');
    let result: Artifact | undefined;
    const prompt = prompts.get(current)!;
    for (let attempt = 0; attempt < 4 && !result; attempt++) {
      try {
        const sample = await generate(prompt, attempt, feedback);
        await checkVisualizeSample(browser, productSurface, sample.html, prompt.shape);
        result = sample;
      } catch (error) {
        feedback = error instanceof Error ? error.message.replace(/\x1b\[[0-9;]*m/gu, '').slice(0, 350) : 'invalid widget';
        log('model_sample_rejected', { request: current, attempt, constraint: feedback });
      }
    }
    assert.ok(result, 'Model did not produce a widget meeting the requested contract');
    authored.set(current, result);
    log('model_authored', { model: modelId, request: current, sha256: digest(result.html), bytes: Buffer.byteLength(result.html) });
    stream(res, result);
  } catch (error) {
    log('model_error', { message: error instanceof Error ? error.message : 'Generation failed' });
    res.writeHead(500).end();
  }
});

try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const endpoint = 'http://127.0.0.1:' + address.port;
  const configHome = join(fixture.root, 'model');
  const accountId = randomUUID(), storeScope = 'visualize_stage_qa';
  const providerAccounts = { storeScope, configRevision: 1, health: [], accounts: [{ accountId, providerId,
    displayName: 'Stage QA model', executionBindingId: providerId, authKind: 'api_key' as const,
    credentialRef: { storeScope, secretRef: 'acct.' + accountId }, enabled: true,
    userPriority: 0, configRevision: 1, identityGeneration: 1 }] };
  const accountDirectory = join(configHome, 'provider-accounts');
  const versions = join(accountDirectory, 'versions', storeScope);
  mkdirSync(versions, { recursive: true, mode: 0o700 });
  writeFileSync(join(accountDirectory, storeScope + '.json'), JSON.stringify(providerAccounts), { mode: 0o600 });
  writeFileSync(join(versions, accountId + '.json'), JSON.stringify({ accountId, identityGeneration: 1, credentialRevision: 1 }), { mode: 0o600 });
  const profile = { provider_id: providerId, profile_name: providerId, base_url: endpoint, protocol,
    auth: 'api_key', credential: { source: 'host_managed', key: 'team-selected-model' },
    models: [{ display_model: modelId, request_model: modelId, billing_model: modelId,
      capability_support: { streaming: 'supported', tools: 'supported' } }], extra: {} };
  const context = { uid: users.owner.uid, epoch: 1 };
  const teamId = state.scopes.channel.teamId;
  const reader = createChatSourceReader(firestore, db, users.owner.uid, () => true);
  const service: TeamHostApi = {
    hostContext: () => context, assertHostContext: value => assert.deepEqual(value, context),
    hostMessages: async <T>(value: typeof context, body: Record<string, unknown>, open?: Parameters<TeamHostApi['hostMessages']>[2]) => {
      assert.deepEqual(value, context);
      assert.equal(body.teamId, teamId);
      if (body.action === 'completeTask' && open) return completeBotVisualization<T>(body, open,
        <V>(path: string, payload: Record<string, unknown>) => rpc<V>('owner', path, payload));
      return rpc<T>('owner', '/messages', body);
    },
    hostReadChat: (value, query) => {
      assert.deepEqual(value, context);
      assert.equal(query.teamId, teamId);
      return reader.read(query);
    },
    list: async () => ({ teams: [{ id: teamId, name: '协作空间', memberCount: 4, generation: 1, role: 'owner' }] }),
    onChanged: () => () => {}, onMessagesChanged: () => () => {},
  };
  const store = new TeamPrivateStore(fixture.userData);
  const local = fixture.store.create({ name: '协作助理', model: providerId + '/' + modelId });
  connector = new TeamConnector({ service, store: fixture.store, privateStore: store, binaries: () => bins,
    chooseFiles: async () => [skillPaths[0]!, skillPaths[1]!, datasetSkill], defaultModel: () => undefined,
    modelRoute: async () => ({ route: { model_provider: providerId, model_protocol: protocol,
      model_id: modelId, model_endpoint: endpoint, model_profile: profile, credential_id: providerId },
      profiles: [profile], assertCurrent: async () => {} }),
    modelAccounts: async () => ({ providerAccountHome: configHome, providerAccounts,
      providerAccountCredentials: { [accountId]: { identity_generation: 1, credential_revision: 1,
        kind: { kind: 'api_key', key: 'isolated-fixture' } } } }),
    diagnostics: (event, details) => log(event, { details }), retryMs: 1250 });
  const files = await connector.selectSharedFiles(users.owner.uid, local.bot_id);
  assert.deepEqual(files.map(file => file.sha256), rules.map(digest));
  await connector.publishLocalBot(users.owner.uid, { teamId, generation: 1, instanceId: local.bot_id, sharedBotId: state.botId,
    publicationId: id(), expectedRevision: revision, usePolicy: { mode: 'all' }, quotas: { team: 120, bot: 100, member: 60 },
    role: 'Use TeamVisualization to build the requested interactive widget with the approved Dataset in the current conversation.',
    fileTokens: files.map(file => file.token) });
  await until('release Bot host', async () => (await connector!.status(users.owner.uid)).bots.some(bot => bot.state === 'ready') || undefined);
  log('release_bot_ready', { model: modelId, skills: files.map(file => file.sha256) });

  if (!state.sources) {
    await command('editor', state.scopes.bot, 'createConversation', { kind: 'bot_dm', title: '私密审核',
      participantUids: [users.editor.uid], sharedBotIds: [state.botId] });
    await command('owner', state.scopes.channel, 'createConversation', { kind: 'channel', title: '协作画布',
      participantUids: [users.owner.uid, users.editor.uid, roster.accounts.reader.uid], sharedBotIds: [state.botId] });
  }
  if (!state.sources) {
    const script = resolve('../../scripts/tests/release-workflow/dataset_visualize_stage.py');
    execFileSync('python3', [script, 'sources', '--accounts', accountsPath!, '--state', fixturePath!, '--run', state.run],
      { stdio: 'inherit', timeout: 240_000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
    state.sources = (JSON.parse(readFileSync(fixturePath!, 'utf8')) as Fixture).sources;
  }
  assert.ok(state.sources);

  async function produce(slot: 'channel' | 'bot', role: Role, shape: 'canvas' | 'review') {
    const scope = state.scopes[slot], marker = 'VIZQA_' + id();
    const source = state.sources![slot]!;
    const binding = { alias: 'activity', sourceAlias: 'activity', messageId: source.message };
    const text = marker + '\nReturn a complete working HTML fragment, with script. ' +
      'The Dataset alias is "activity". Start calling lingxi.data.watch("activity", callback). ' +
      'The callback receives an OBJECT. Access payload.records (an array), not payload itself. Each row is shaped ' +
      '{reference:{record:"line_a"},value:{stroke:"",note:""}}. Use the three fixed test IDs line_a, line_b and line_c as select option values. ' +
      'Use an actual click listener on the Save button, calling and awaiting lingxi.data.patch("activity",{record:select.value,expectedRevision:row.reference.revision,changes:{...}}) for the selected row. ' +
      'Show errors and leave the preview available when a save is cancelled. No forms, network, or local storage. ' +
      (shape === 'canvas'
        ? 'Use a 420x180 canvas with CSS width:100%;height:auto;touch-action:none. Title it Shared Sketch, label the button Save drawing. ' +
          'Each row.value.stroke is a JSON string containing an array of [x,y] pairs. Empty string means no stroke. ' +
          'On every watch callback, parse each nonempty row.value.stroke with JSON.parse; keep the resulting list of saved curves. ' +
          'Use a boolean active flag. Pointerdown sets active=true and starts pending points. Pointermove only adds points when active is true. ' +
          'On pointermove when drawing, append a point from e.offsetX * 420 / e.targetWidth and e.offsetY * 180 / e.targetHeight; ' +
          'draw the pending path over saved curves. Use the constants 420 and 180 for clearRect and recorded coordinates directly for moveTo and lineTo. Pointerup only sets active=false. The Save drawing button is the only event allowed to call the patch. ' +
          'Save the pending points with JSON.stringify(pending) into changes.stroke. After a successful save clear pending, and redraw all saved curves. ' +
          'One independent record per writer. Display the count of nonempty persisted rows as Saved strokes.'
        : 'Title it Review Notes. Provide a labeled input and a button labeled Save note. ' +
          'Use one flat patch field: changes.note is the input text, with no value wrapper. Watch and render all previous row.value.note strings using textContent. ' +
          'The watch and patch calls are both required on this simple form.');
    prompts.set(marker, { text, binding, shape });
    const submitted = await command<{ messageId: string }>(role, scope, 'submit', { text, messageId: id(), changeId: id(),
      targets: [state.botId], ...(slot === 'channel' ? { channelGeneration: 1, channelMode: 'chat' } : {}) });
    const messages = firestore.collection(db, 'teams', scope.teamId, 'conversations', scope.conversationId, 'messages');
    const message = await until('Bot visualization in ' + slot, async () => {
      const page = await firestore.getDocsFromServer(firestore.query(messages, firestore.orderBy('seq', 'desc'), firestore.limit(15)));
      const sourceMessage = page.docs.find(doc => doc.id === submitted.messageId);
      return sourceMessage && page.docs.find(doc => doc.get('seq') > sourceMessage.get('seq') &&
        doc.get('visualization') && doc.get('author.sharedBotId') === state.botId);
    }, 230_000);
    const reference = message.get('visualization.reference');
    const card: Card = { ...scope, message: reference.page, version: reference.version };
    const artifact = authored.get(marker);
    assert.ok(artifact);
    const opened = await openVisualization(body => rpc(role, '/visualizations', { ...card, generation: 1, ...body }));
    assert.equal(opened.bundle.html, artifact.html);
    writeFileSync(join(evidenceDir!, slot + '-validated-model.html'), artifact.html, { mode: 0o600 });
    writeFileSync(join(evidenceDir!, slot + '-validated-publication.json'), JSON.stringify({
      card, sha256: digest(artifact.html), title: artifact.title,
    }, null, 2), { mode: 0o600 });
    log('published_and_verified', { scope: slot, ...card, sha256: digest(artifact.html) });
    return { card, sha256: digest(artifact.html), html: artifact.html, title: artifact.title };
  }

  const bot = await produce('bot', 'editor', 'review');
  const channel = await produce('channel', 'owner', 'canvas');
  const bytes = Buffer.from(channel.html);
  assert.ok(bytes.length <= 128 * 1024);
  const destination = state.scopes.peer;
  const approved = await rpc<{ audienceDigest: string }>('owner', '/visualizations', { ...destination, generation: 1, action: 'audience' });
  const spec = { ...destination, generation: 1, action: 'publish', operation: id(), audienceDigest: approved.audienceDigest,
    package: { title: channel.title, htmlBytes: bytes.length, assets: [], parts: [digest(bytes)] },
    bindings: [{ alias: 'activity', kind: 'share', mode: 'edit', dataset: state.datasets.shared,
      projection: { fields: ['stroke', 'note'], partitions: ['shared'] } }] };
  const transfer = await rpc<{ status: string; message: string; version: string }>('owner', '/visualizations', { ...spec, stage: 'prepare' });
  assert.equal(transfer.status, 'uploading');
  const card = { ...destination, message: transfer.message, version: transfer.version };
  await rpc('owner', '/visualizations', { ...card, generation: 1, action: 'putPart', index: 0, data: bytes.toString('base64') });
  await rpc('owner', '/visualizations', { ...spec, stage: 'commit' });
  const peer = await openVisualization(body => rpc('editor', '/visualizations', { ...card, generation: 1, ...body }));
  assert.equal(peer.bundle.html, channel.html);
  writeFileSync(join(evidenceDir, 'validated-publications.json'), JSON.stringify({
    channel: { card: channel.card, sha256: channel.sha256, title: channel.title },
    bot: { card: bot.card, sha256: bot.sha256, title: bot.title },
    peer: { card, sha256: channel.sha256, title: channel.title },
  }, null, 2), { mode: 0o600 });
} finally {
  connector?.close();
  await browser.close();
  await firestore.terminate(db);
  await Promise.all(Object.values(apps).map(app => deleteApp(app)));
  server.closeAllConnections();
  if (server.listening) await new Promise<void>(done => server.close(() => done()));
  for (const dispose of disposals) dispose();
}
