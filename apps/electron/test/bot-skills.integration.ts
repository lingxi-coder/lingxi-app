/** Run explicitly with LINGXI_BRIDGE_SERVER_BIN pointing at a freshly built bridge-server. */
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BotService } from '../src/main/bots/service.js';
import { BotTasks } from '../src/main/bots/taskService.js';
import { BotContent } from '../src/main/bots/content.js';
import { BotsUi } from '../src/main/bots/rendererIpc.js';
import { ProjectSessionCatalog } from '../src/main/session-catalog.js';
import { SessionRuntimeManager } from '../src/main/sessionRuntimeManager.js';
import { DiagnosticBuffer } from '../src/main/host-utils.js';
import type { BridgeLaunchConfig } from '../src/main/bridgeTypes.js';
import { BotSkillsController, customSkills, selectedSkills } from '../src/renderer/bridge/botSkills.js';
import { BotEditorController } from '../src/renderer/bridge/botEditor.js';
import { CH_BOTS_GET, CH_BOTS_PERSONA_GET, type BotUi } from '../src/shared/bots.js';
import { CH_BOTS_SKILL_CREATE, CH_BOTS_SKILL_DELETE, CH_BOTS_SKILL_IMPORT, CH_BOTS_UPDATE, type BotSkillProfile } from '../src/shared/bots.js';
import type { AccountSkill } from '../src/shared/accountSkills.js';
import { botFixture, noLoginItem, noTasks } from './bot-helpers.js';

const sandbox = { enabled: false, allowedDomains: [] };

function writeSkill(home: string, name: string, description: string, modes?: string) {
  const path = join(home, 'skills', name);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'SKILL.md'), '---\ndescription: ' + description + '\n'
    + (modes ? 'session-modes: ' + modes + '\n' : '') + '---\nPRIVATE-NOTES-MARKER\n');
}

async function until(condition: () => boolean | Promise<boolean>, why: string) {
  const deadline = Date.now() + 35_000;
  while (!await condition()) {
    if (Date.now() > deadline) assert.fail(why);
    await delay(80);
  }
}

function isolatedBots(t: TestContext) {
  const serverBin = process.env.LINGXI_BRIDGE_SERVER_BIN;
  assert.ok(serverBin, 'Set LINGXI_BRIDGE_SERVER_BIN to the test build');
  const cleanup: Array<() => void> = [];
  const f = botFixture({ after: fn => { cleanup.push(fn); } });
  const catalogs: ProjectSessionCatalog[] = [];
  const diagnostics = new DiagnosticBuffer();
  const changes = new Set<(botId: string) => void>();
  const launch: Partial<BridgeLaunchConfig> = {};
  const library: { scope: string; skills: AccountSkill[] } = { scope: 'owner-one', skills: [] };
  const desktopSessions = new Set<string>();
  symlinkSync(dirname(serverBin), join(f.root, 'bin'), 'dir');
  const manager: SessionRuntimeManager = new SessionRuntimeManager({
    isPackaged: true, resourcesPath: f.root, diagnostics, bridgeRoot: join(f.root, 'bridge'), lockfileTimeoutMs: 45_000,
    accessState: ref => ({ workspace: ref.projectPath, trusted: true }),
    accountSkills: (path, sessionId) => {
      const owner = service.botIdForSession({ projectPath: path, sessionId });
      return owner ? service.accountSkillPayload(owner) : undefined;
    },
    captureSessionSource: (ref, runtime) => service.captureSessionSource(ref, runtime),
    resolveSavedTranscript: ref => service.resolveSavedTranscript(ref),
    launchConfig: ref => ({ ...launch, workspace: ref.projectPath, trusted: true }),
    workspaceSettings: async (path, ref) => {
      const settings = await service.launchSettings(path, ref.sessionId);
      // Keep files and provider identical for the ordinary Desktop control.
      if (desktopSessions.has(ref.sessionId)) delete settings.botSkillProfile;
      return settings;
    },
  });
  const catalogFor = (configHome: string) => {
    const catalog = new ProjectSessionCatalog({ configHome, serverBin });
    catalogs.push(catalog);
    return catalog;
  };
  const service: BotService = new BotService({
    store: f.store, runtimes: manager, sandbox: () => ({ available: true }), retryMs: 120, catalogFor,
    warn: message => t.diagnostic(message),
    accountLibrary: () => library,
    skillsChanged: id => { for (const callback of changes) callback(id); },
  });
  const desktop = catalogFor(f.defaultConfigHome);
  const content = new BotContent(f.store, request => desktop.botSkillImports(request), (id, folders) => service.skillCatalog(id, folders));
  const handlers = new BotsUi({ service, content, tasks: noTasks, loginItem: noLoginItem }).handlers();
  const editor = (id: string) => new BotEditorController({
    get: owner => handlers[CH_BOTS_GET]!(owner) as Promise<BotUi>,
    update: (owner, revision, patch) => handlers[CH_BOTS_UPDATE]!(owner, revision, patch) as Promise<BotUi>,
    persona: { get: owner => handlers[CH_BOTS_PERSONA_GET]!(owner) as Promise<string>, set: async () => assert.fail('Unexpected persona write') },
  }, id, () => {});
  const panel = (botId: string) => {
    const controller = new BotSkillsController({
      catalog: (id, folders, accountOnly) => service.skillCatalog(id, folders, accountOnly), list: id => content.listSkills(id),
      listImportable: () => content.listImportableSkills(),
      inventory: () => content.importOptions(),
      create: (id, skill) => handlers[CH_BOTS_SKILL_CREATE]!(id, skill) as ReturnType<BotContent['createSkill']>,
      importFromUser: (id, name) => handlers[CH_BOTS_SKILL_IMPORT]!(id, name) as ReturnType<BotContent['importUserSkill']>,
      delete: async (id, name) => { await handlers[CH_BOTS_SKILL_DELETE]!(id, name); },
      onChanged: callback => { changes.add(callback); return () => changes.delete(callback); },
    }, botId);
    controller.watch();
    return controller;
  };
  const save = async (id: string, skillProfile: BotSkillProfile) => {
    await handlers[CH_BOTS_UPDATE]!(id, service.get(id).revision, { skillProfile });
  };
  t.after(async () => {
    changes.clear();
    await service.settled();
    await manager.dispose();
    await Promise.all(catalogs.map(catalog => catalog.dispose()));
    for (const remove of cleanup) remove();
  });
  return { ...f, manager, service, content, desktop, panel, editor, launch, catalogFor, save, desktopSessions, library };
}

test('real Bot settings follow the Desktop templates, live reloads and per-workspace selection', { timeout: 180_000 }, async t => {
  const f = isolatedBots(t);
  const { service, manager, save } = f;
  const projects = [f.folder('alpha'), f.folder('beta')];
  const bot = service.create({ name: 'Notes', workspaces: projects.map(path => ({ path, mode: 'read' })), sandbox });
  const other = service.create({ name: 'Other', sandbox });
  const id = bot.bot_id;
  const home = f.store.homeDir(id);
  writeSkill(home, 'notes', 'General notes');
  writeSkill(home, 'vendor:notes', 'Vendor notes');
  writeSkill(join(projects[0]!, '.lingxi'), 'report', 'Alpha report', 'chat');
  writeSkill(join(projects[1]!, '.lingxi'), 'report', 'Beta report', 'code');
  writeSkill(f.defaultConfigHome, 'owner-notes', 'Import only');
  const catalog = () => service.skillCatalog(id);
  const preview = await catalog();
  const reports = preview.entries.filter(row => row.name === 'report');
  assert.deepEqual(reports.map(row => row.workspace), ['alpha', 'beta']);
  assert.notEqual(reports[0]!.id, reports[1]!.id);
  assert.ok(preview.entries.every(row => !row.loaded && row.name !== 'owner-notes'));
  assert.equal(manager.size, 0);
  const first = await service.openSession(id, undefined, undefined, true, bot.workspaces[0]!.id);
  await service.openSession(id, undefined, undefined, true, bot.workspaces[1]!.id);
  const runtime = () => manager.get(first.sessionId)!;
  const code = await catalog();
  assert.equal(code.sessions, 2);
  assert.ok(code.entries.some(entry => entry.name === 'debug' && entry.manualOnly && !entry.loaded));
  assert.deepEqual(code.entries.filter(row => row.name === 'report').map(row => row.loaded), [1, 1]);
  assert.ok(code.entries.find(row => row.name === 'local-app')?.loaded);
  assert.ok(code.entries.every(row => row.chat === (row.name !== 'local-app') && row.code));
  const controller = f.panel(id);
  await controller.load();
  const snapshot = () => controller.getSnapshot();
  const reloaded = async (predicate: (entries: typeof code.entries) => boolean) => {
    await until(() => {
      const { catalog, loading } = snapshot();
      return !loading && !!catalog && !catalog.pending && !catalog.incomplete && catalog.sessions === 2 && predicate(catalog.entries);
    }, 'Settings did not refresh to the new live state');
    return snapshot().catalog!;
  };
  await save(id, { mode: 'chat' });
  const chat = await reloaded(rows => rows.find(r => r.name === 'local-app')?.loaded === 0);
  assert.equal(runtime().sessionMode, 'code');
  assert.deepEqual(chat.entries.filter(row => row.loaded).map(row => row.id),
    code.entries.filter(row => row.loaded && row.name !== 'local-app').map(row => row.id));
  if (process.env.LINGXI_BOT_SETTINGS_SHOTS) {
    writeFileSync(join(process.env.LINGXI_BOT_SETTINGS_SHOTS, 'skills-live.json'), JSON.stringify(chat));
  }
  const chosen = selectedSkills({ mode: 'chat' }, chat.entries);
  chosen.delete('user/vendor:notes');
  await save(id, customSkills(chosen, reports[0]!.id));
  const custom = await reloaded(rows => rows.find(row => row.id === reports[0]!.id)?.loaded === 0);
  assert.deepEqual(custom.entries.filter(row => row.name === 'report').map(row => row.loaded), [0, 1]);
  assert.equal(custom.entries.find(row => row.name === 'vendor:notes')?.loaded, 0);
  writeSkill(home, 'late:notes', 'New sibling');
  await runtime().dispatchCommand({ type: 'run_slash_command', raw: '/reload-skills', images: [] });
  await until(async () => JSON.parse(await runtime().botSkillCatalog()).botSkills.some((r: { name: string }) => r.name === 'late:notes'),
    'The live registry did not rediscover the new skill');
  const after = await catalog();
  assert.deepEqual(after.entries.filter(row => row.name.endsWith(':notes')).map(row => row.loaded), [0, 0]);
  assert.equal(after.entries.find(row => row.name === 'notes')?.loaded, 2);
  await save(id, { mode: 'code' });
  await reloaded(rows => rows.find(row => row.name === 'late:notes')?.loaded === 2);
  writeSkill(home, 'dynamic', 'New after boot');
  await runtime().dispatchCommand({ type: 'run_slash_command', raw: '/reload-skills', images: [] });
  await until(async () => (await catalog()).entries.some(row => row.name === 'dynamic' && row.loaded > 0),
    'Code template did not admit the new command on reload');
  await controller.openImport();
  await controller.importSkill('owner-notes');
  controller.closeImport();
  await reloaded(rows => rows.find(row => row.name === 'owner-notes')?.loaded === 2);
  controller.askDelete('owner-notes');
  await controller.confirmDelete();
  await reloaded(rows => rows.every(row => row.name !== 'owner-notes'));
  await save(id, { mode: 'custom', enabled: [] });
  await reloaded(rows => rows.every(row => row.loaded === 0));
  assert.equal(service.get(other.bot_id).skillProfile, undefined);
  assert.ok(!(await service.skillCatalog(other.bot_id)).entries.some(entry => entry.name === 'notes'));
  t.diagnostic('Two live workspaces, two Bots. Matched templates, isolated reports, reloaded late skills, imported, deleted and turned all off.');
});

test('Desktop choices are private until added and account selection is scoped and revocable', { timeout: 90_000 }, async t => {
  const f = isolatedBots(t);
  const home = f.defaultConfigHome;
  const folder = join(home, 'plugins', 'cache', 'lab', 'demo', '1.0.0');
  mkdirSync(join(folder, '.lingxi-plugin'), { recursive: true });
  writeFileSync(join(folder, '.lingxi-plugin/plugin.json'), JSON.stringify({ name: 'demo', version: '1.0.0', description: 'Test plugin' }));
  writeFileSync(join(home, 'plugins/installed_plugins.json'), JSON.stringify({ version: 2, plugins: {
    'demo@lab': [{ scope: 'user', installPath: folder, version: '1.0.0' }],
  } }));
  writeFileSync(join(home, 'settings.json'), JSON.stringify({ enabledPlugins: { 'demo@lab': true } }));
  mkdirSync(join(home, 'commands'), { recursive: true });
  writeFileSync(join(home, 'commands/brief.md'), '---\ndescription: Prepare brief\n---\nSummarize the file.');
  writeSkill(folder, 'weekly', 'Weekly brief');
  writeSkill(home, 'personal', 'Personal notes');
  f.library.skills = ['first', 'second'].map(name => ({ name, description: name, body: 'ACCOUNT-' + name, enabled: true }));
  const bot = f.service.create({ name: 'Catalog', sandbox });
  const other = f.service.create({ name: 'Other', sandbox });
  const id = bot.bot_id;
  const panel = f.panel(id);
  await panel.load();
  const { available, catalog } = panel.getSnapshot();
  assert.deepEqual(available?.map(row => row.originalName ?? row.name), ['brief', 'demo:weekly', 'personal']);
  assert.ok(!JSON.stringify(available).includes(home));
  assert.ok(!JSON.stringify(catalog).includes('ACCOUNT-'));
  assert.equal(available?.find(row => row.origin === 'plugin')?.description, 'Weekly brief');
  assert.deepEqual(JSON.parse(f.service.accountSkillPayload(id)), []);
  assert.ok(!catalog?.entries.some(row => row.name === 'personal'));
  for (const item of available!) await panel.importSkill(item.importKey ?? item.name);
  await panel.create({ name: 'written', description: 'Only this Bot', instructions: 'Use a short summary.' });
  await f.service.settled();
  const account = catalog!.entries.find(row => row.name === 'lingxi-skills:first')!;
  const settingsFile = join(f.store.homeDir(id), 'settings.json');
  writeFileSync(settingsFile, JSON.stringify({
    ...JSON.parse(readFileSync(settingsFile, 'utf8')),
    skillOverrides: { [account.name]: 'name-only' },
  }));
  const enabled = [account.id, 'user/demo-weekly', 'user/written', 'user/command-brief', 'user/personal'];
  await f.save(id, { mode: 'custom', enabled });
  assert.deepEqual(JSON.parse(f.service.accountSkillPayload(id)).map((s: AccountSkill) => s.name), ['first']);
  assert.deepEqual(JSON.parse(f.service.accountSkillPayload(other.bot_id)), []);
  await f.service.openSession(id);
  const loaded = async () => (await f.service.skillCatalog(id)).entries.filter(row => row.loaded).map(row => row.id).sort();
  await until(async () => (await loaded()).length === enabled.length, 'The real Bot did not load the selected Desktop skills');
  assert.deepEqual(await loaded(), [...enabled].sort());
  const liveAccount = (await f.service.skillCatalog(id)).entries.find(row => row.id === account.id);
  assert.deepEqual([liveAccount?.listed, liveAccount?.nameOnly], [1, 1]);
  f.library.scope = 'owner-two';
  f.manager.refreshAccountSkills();
  assert.equal(f.service.accountSkillPayload(id), '[]');
  await until(async () => (await loaded()).length === enabled.length - 1, 'Previous account skill was not revoked');
  assert.ok(!(await f.service.skillCatalog(other.bot_id)).entries.some(row => row.name === 'written'));
  t.diagnostic('Added local, command, plugin and new Bot files. A selected in-memory account skill was revoked on owner change.');
});

// The OpenAI-compatible endpoint is a local deterministic test double. The
// bridge, account directory, transcript, tool dispatcher and child agent are real.
const model = 'custom/model-a';
const name = 'notes-for-check';

async function localModel(t: TestContext, f: ReturnType<typeof isolatedBots>, home: string, tool?: 'Skill' | 'Agent', changeWhileBusy = false, target = name, discovery: boolean | 'after-skill' = false) {
  let sentToolCall = false;
  let summarizing = false;
  const requests: string[] = [];
  const firstRequest = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    const request = JSON.parse(body);
    const completion = { id: 'chatcmpl-local', created: Math.floor(Date.now() / 1000), model: 'model-a' };
    if (!request.stream) {
      // The permission classifier is a separate, non-streaming model call.
      const content = body.includes(target) || (discovery && body.includes('pwd')) ? '<block>no</block>' : '<block>yes</block>';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...completion, object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 } }));
      return;
    }
    requests.push(body);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'close' });
    const send = (delta: object, finish_reason: string | null = null) => res.write('data: ' + JSON.stringify({
      ...completion, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n');
    send({ role: 'assistant' });
    if (discovery && requests.length === (discovery === 'after-skill' ? 2 : 1)) {
      // Existing Runtime discovery runs after the first shell/edit tool.
      // A read-only pwd advances the turn without changing any workspace.
      send({ tool_calls: [{ index: 0, id: 'call_directory', type: 'function', function: {
        name: 'Bash', arguments: JSON.stringify({ command: 'pwd', description: 'Show the test directory' }),
      } }] });
      send({}, 'tool_calls');
    } else if (tool && !sentToolCall) {
      sentToolCall = true;
      firstRequest.resolve();
      if (changeWhileBusy) await reply.promise;
      const args = tool === 'Skill' ? { skill: target } : {
        subagent_type: 'notes-helper', description: 'Test preloading', prompt: 'Summarize notes-for-check as a child',
        run_in_background: false,
      };
      send({ tool_calls: [{ index: 0, id: 'call_notes', type: 'function', function: { name: tool, arguments: JSON.stringify(args) } }] });
      send({}, 'tool_calls');
    } else {
      // A real compact accepts the summary envelope. Use a neutral response
      // independent of the skill text so the next request tests restoration.
      send({ content: summarizing ? '<summary>The user asked for a greeting.</summary>' : 'Local turn complete' });
      send({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { reply.resolve(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = 'http://127.0.0.1:' + address.port + '/v1';
  const settingsPath = join(home, 'settings.json');
  const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
  writeFileSync(settingsPath, JSON.stringify({ ...settings, providers: {
    custom: { type: 'openai', baseUrl, enabled: true, models: [{ id: 'model-a' }] },
  } }));
  const host = f.catalogFor(home);
  const added = await host.providerAccountCommand({
    action: 'add', expectedRevision: 0, providerId: 'custom', displayName: 'Loopback', executionBindingId: 'custom', authKind: 'api_key',
  });
  const { accountId, identityGeneration } = added.accounts[0]!;
  await host.publishProviderAccountCredentialVersion({ accountId, identityGeneration, credentialRevision: 1 });
  f.launch.model = model;
  f.launch.providerAccounts = await host.providerAccountCommand({ action: 'list', expectedRevision: added.configRevision }, undefined, [accountId]);
  f.launch.providerAccountCredentials = { [accountId]: {
    identity_generation: identityGeneration, credential_revision: 1, kind: { kind: 'api_key', key: 'loopback-test-only' },
  } };
  return { firstRequest, reply, requests, setCompaction: (active: boolean) => { summarizing = active; } };
}

/** Extract the actual Skill reminder independently of the settings under test.
 * Filtering the two requests by the Bot catalog would hide missing entries. */
function modelSkills(request: string): string[] {
  const header = 'The following skills are available for use with the Skill tool:';
  const names: string[] = [];
  JSON.parse(request, (_key, value) => {
    if (typeof value === 'string' && value.includes(header)) {
      // Runtime keeps names without descriptions when the listing reaches its
      // character budget. Split only at colon-space, not the plugin namespace.
      const listing = value.split(header)[1]!.split('</system-reminder>')[0]!;
      for (const line of listing.split('\n')) if (line.startsWith('- ')) names.push(line.slice(2).split(': ')[0]!);
    }
    return value;
  });
  assert.ok(names.length, 'No Skill reminder in real request');
  return names.sort();
}

test('Bot Chat and Code match Desktop skill listings at the model boundary', { timeout: 120_000 }, async t => {
  const f = isolatedBots(t);
  const bot = f.service.create({ name: 'Templates', model, sandbox });
  const id = bot.bot_id;
  const home = f.store.homeDir(id);
  writeSkill(home, name, 'No modes declared');
  writeSkill(home, 'declared-chat', 'Chat in frontmatter', 'chat');
  const { requests } = await localModel(t, f, home);
  for (const mode of ['chat', 'code'] as const) {
    const lists: string[][] = [];
    for (const desktop of [true, false]) {
      if (!desktop) await f.save(id, { mode });
      const ref = desktop ? await f.manager.newSession(f.store.workspaceDir(id), model, {
        mode, projectId: null, draftKey: 'control-' + mode,
        onAllocated: async allocated => {
          f.desktopSessions.add(allocated.sessionId);
          f.service.claimSession(id, allocated.sessionId);
        },
      }) : await f.service.openSession(id);
      const runtime = f.manager.get(ref.sessionId)!;
      assert.equal(runtime.sessionMode, desktop ? mode : 'code');
      const start = requests.length;
      const response = await runtime.runHostTurn('Please briefly acknowledge.', { signal: AbortSignal.timeout(25_000) });
      assert.equal(response.status, 'completed', response.error);
      const request = requests[start]!;
      lists.push(modelSkills(request));
      await f.manager.closeSession({ projectPath: ref.projectPath, sessionId: ref.sessionId, mode: runtime.sessionMode });
    }
    assert.ok(lists[0]!.includes(name) && lists[0]!.includes('declared-chat'));
    assert.equal(lists[0]!.includes('local-app'), mode === 'code');
    for (const builtin of ['init', 'security-review', 'statusline']) {
      assert.ok(lists[0]!.includes(builtin), 'Missing built-in prompt ' + builtin);
    }
    assert.deepEqual(lists[1], lists[0]);
    t.diagnostic(mode + ' matched ' + lists[0]!.length + ' Desktop skill names in actual requests.');
  }
});

for (const tool of ['Skill', 'Agent'] as const) {
  for (const enabled of [true, false]) {
    test('Bot ' + tool + ' loads the skill body only when selected (enabled=' + enabled + ')', { timeout: 120_000 }, async t => {
      const f = isolatedBots(t);
      const bot = f.service.create({ name: 'Notes', model, sandbox });
      const id = bot.bot_id;
      const home = f.store.homeDir(id);
      await f.panel(id).create({ name, description: 'Summarize notes', instructions: 'PRIVATE-NOTES-MARKER' });
      mkdirSync(join(home, 'agents'), { recursive: true });
      writeFileSync(join(home, 'agents', 'notes-helper.md'),
        '---\nname: notes-helper\ndescription: Summarize notes\nskills: [notes-for-check]\n---\nPrepare a short summary.');
      const changeWhileBusy = enabled && tool === 'Skill';
      const { firstRequest, reply, requests } = await localModel(t, f, home, tool, changeWhileBusy);
      await f.save(id, { mode: 'custom', enabled: enabled ? ['user/' + name] : [] });
      const chat = await f.service.openSession(id);
      const runtime = f.manager.get(chat.sessionId)!;
      const accepts = async () => (await f.service.skillCatalog(id)).entries.find(row => row.name === name)?.loaded;
      assert.equal(await accepts(), Number(enabled));
      let result: { is_error?: boolean; result_json: string } | undefined;
      const stop = runtime.observeRemote(observation => {
        if (observation.type !== 'event') return;
        const event = observation.envelope.event;
        if (event.type === 'tool_use_result' && event.id === 'call_notes') result = event;
      });
      const turn = runtime.runHostTurn('Use notes-for-check to summarize.', { signal: AbortSignal.timeout(50_000) });
      if (changeWhileBusy) {
        try {
          await Promise.race([firstRequest.promise, turn.then(() => assert.fail('Turn ended before the first request'))]);
          await f.save(id, { mode: 'custom', enabled: [] });
          await f.service.settled();
          assert.equal((await f.service.skillCatalog(id)).pending, 'waiting');
          assert.equal(await accepts(), 1);
        } finally { reply.resolve(); }
      }
      const outcome = await turn;
      stop();
      assert.equal(outcome.status, 'completed', outcome.error);
      assert.ok(result, 'Missing real tool result');
      if (tool === 'Agent') {
        assert.equal(JSON.parse(result.result_json).status, 'completed', result.result_json);
      } else {
        assert.equal(result.is_error, !enabled, result.result_json);
        assert.match(result.result_json, enabled ? /PRIVATE-NOTES-MARKER/ : /Unknown skill/);
      }
      const receivedBody = requests.some(body => body.includes('PRIVATE-NOTES-MARKER'));
      assert.equal(receivedBody, enabled, 'Skill body in model requests');
      if (changeWhileBusy) {
        await until(async () => {
          const catalog = await f.service.skillCatalog(id);
          return !catalog.pending && !catalog.incomplete && catalog.sessions === 1 && catalog.entries.every(row => !row.loaded);
        }, 'A completed turn must pick up the latest saved profile');
      }
      t.diagnostic(tool + ' completed. Body reached model = ' + receivedBody + (changeWhileBusy ? '. Updated automatically after the busy turn.' : ''));
    });
  }
}

function fixtureFile(path: string, body: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

function installPlugin(home: string, plugin: string, files: Record<string, string>, zip = false) {
  const cache = join(home, 'plugins', 'cache', 'lab', plugin, '1.0.0');
  const root = zip ? join(home, 'plugin-source', plugin) : cache;
  fixtureFile(join(root, '.lingxi-plugin/plugin.json'), JSON.stringify({ name: plugin, version: '1.0.0', description: 'Test plugin' }));
  for (const [path, body] of Object.entries(files)) fixtureFile(join(root, path), body);
  const installPath = zip ? cache + '.zip' : cache;
  if (zip) {
    mkdirSync(dirname(cache), { recursive: true });
    execFileSync('zip', ['-q', '-r', installPath, '.'], { cwd: root });
  }
  const key = plugin + '@lab';
  fixtureFile(join(home, 'plugins/installed_plugins.json'), JSON.stringify({ version: 2, plugins: {
    [key]: [{ scope: 'user', installPath, version: '1.0.0' }],
  } }));
  const config = join(home, 'settings.json');
  writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, 'utf8')), enabledPlugins: { [key]: true } }));
}

test('real Chat and Code include every tested personal and archived plugin prompt, with stable Bot imports', { timeout: 120_000 }, async t => {
  const f = isolatedBots(t);
  const control = f.service.create({ name: 'Desktop control', model, sandbox }).bot_id;
  const id = f.service.create({ name: 'Empty Bot', sandbox }).bot_id;
  for (const home of [f.defaultConfigHome, f.store.homeDir(control)]) {
    installPlugin(home, 'demo', {
      'commands/summarize.md': '---\ndescription: Summarize notes\n---\nSummarize.',
      'skills/weekly/SKILL.md': '---\nname: weekly\ndescription: Weekly notes\n---\nTake notes.',
    }, true);
    for (const skill of ['daily-report', 'vendor:notes', '周报']) writeSkill(home, skill, 'Test notes');
  }
  const { requests } = await localModel(t, f, f.store.homeDir(control));
  const panel = f.panel(id);
  await panel.load();
  const available = panel.getSnapshot().available!;
  const original = available.map(skill => skill.originalName ?? skill.name).sort();
  const expected = ['daily-report', 'demo:summarize', 'demo:weekly', 'vendor:notes', '周报'].sort();
  assert.deepEqual(original, expected);
  await panel.load();
  assert.deepEqual(panel.getSnapshot().available, available, 'ZIP extraction changed an import identity');
  for (const mode of ['chat', 'code'] as const) {
    const ref = await f.manager.newSession(f.store.workspaceDir(control), model, {
      mode, projectId: null, draftKey: 'inventory-' + mode,
      onAllocated: async session => {
        f.desktopSessions.add(session.sessionId);
        f.service.claimSession(control, session.sessionId);
      },
    });
    const runtime = f.manager.get(ref.sessionId)!;
    const start = requests.length;
    const result = await runtime.runHostTurn('Briefly acknowledge.', { signal: AbortSignal.timeout(25_000) });
    assert.equal(result.status, 'completed', result.error);
    const actual = modelSkills(requests[start]!);
    assert.deepEqual(available.filter(skill => skill[mode]).map(s => s.originalName ?? s.name).sort(), expected);
    for (const skill of expected) assert.ok(actual.includes(skill), mode + ' missing ' + skill);
    await f.manager.closeSession({ projectPath: ref.projectPath, sessionId: ref.sessionId, mode });
    t.diagnostic(mode + ' matched all five independent Desktop probes including ZIP commands.');
  }
  const editor = f.editor(id);
  await editor.load();
  editor.setDraft({ skillProfile: { mode: 'custom', enabled: [] } });
  for (const skill of available) editor.addSkill(skill);
  await editor.save();
  assert.deepEqual(editor.getSnapshot().save, { kind: 'saved' });
  // An account snapshot belongs to the configuration that created it.
  // Do not launch another Bot with the Desktop control's local provider.
  delete f.launch.providerAccounts;
  delete f.launch.providerAccountCredentials;
  delete f.launch.model;
  await f.service.openSession(id);
  const loaded = (await f.service.skillCatalog(id)).entries.filter(row => row.loaded);
  assert.deepEqual(loaded.map(row => row.id).sort(), available.map(s => 'user/' + s.name).sort());
});

test('a real running Bot keeps a new custom draft private until save and survives plugin settings failure', { timeout: 90_000 }, async t => {
  const f = isolatedBots(t);
  const id = f.service.create({ name: 'Draft Bot', sandbox }).bot_id;
  const dir = join(f.store.homeDir(id), 'skills');
  writeSkill(f.defaultConfigHome, 'personal', 'Local notes');
  for (const [file, value] of [['manual', 'yes'], ['manual2', '"ON"'], ['manual3', '1']] as const) {
    fixtureFile(join(f.defaultConfigHome, 'skills', file, 'SKILL.md'), '---\ndescription: Manual\ndisable-model-invocation: ' + value + '\n---\nManual.');
  }
  fixtureFile(join(f.defaultConfigHome, 'commands/brief.md'), '---\ndisable-model-invocation: ON\n---\nBrief.');
  writeFileSync(join(f.defaultConfigHome, 'settings.json'), '{');
  const panel = f.panel(id);
  await f.service.openSession(id);
  await panel.load();
  const { available, pluginsUnavailable } = panel.getSnapshot();
  assert.equal(pluginsUnavailable, true);
  assert.equal(available?.length, 5);
  assert.equal(available!.filter(item => item.manualOnly).length, 4);
  const editor = f.editor(id);
  await editor.load();
  const edit = () => {
    editor.setDraft({ skillProfile: { mode: 'custom', enabled: [] } });
    for (const skill of available!) editor.addSkill(skill);
    editor.addSkill({ name: 'written', description: 'Test' }, 'Only after Save');
  };
  edit();
  assert.deepEqual(editor.getSnapshot().draft.skillProfile, { mode: 'custom', enabled: ['user/personal', 'user/written'] });
  assert.deepEqual(readdirSync(dir), []);
  assert.ok(!(await f.service.skillCatalog(id)).entries.some(row => ['written', 'personal'].includes(row.name)));
  editor.discardDraft();
  assert.equal(editor.getSnapshot().draft.pendingSkills, undefined);
  assert.deepEqual(readdirSync(dir), []);
  edit();
  await editor.save();
  assert.deepEqual(editor.getSnapshot().save, { kind: 'saved' });
  await f.service.settled();
  const result = await f.service.skillCatalog(id);
  assert.deepEqual(result.entries.filter(row => row.loaded).map(row => row.id).sort(), ['user/personal', 'user/written']);
  assert.equal(result.entries.filter(row => row.source === 'user' && row.manualOnly && !row.loaded).length, 4);
  assert.ok(!readFileSync(f.store.recordPath(id), 'utf8').includes('Only after Save'));
  t.diagnostic('No files before Save or after Discard. Local import, creation and four manual-only prompts survived broken settings.');
});

test('a root plugin exports only the chosen prompt and its referenced resource', { timeout: 60_000 }, async t => {
  const f = isolatedBots(t);
  const id = f.service.create({ name: 'Root', sandbox }).bot_id;
  installPlugin(f.defaultConfigHome, 'single', {
    'SKILL.md': '---\nname: root\ndescription: Only this one\n---\nRead [outline](templates/outline.md)',
    'templates/outline.md': 'Outline',
    'templates/unrelated.md': 'Unrelated',
    'hooks/hooks.json': '{}',
    'commands/unrelated.md': 'Other command.',
    'commands/dependent.md': 'Read ${LINGXI_PLUGIN_DATA}/state.json.',
  });
  const panel = f.panel(id);
  await panel.load();
  const options = panel.getSnapshot().available!;
  const unsupported = options.find(s => s.name === 'single-dependent')!;
  assert.ok(unsupported.requiresPlugin);
  assert.equal(await panel.importSkill(unsupported.importKey!), undefined);
  const editor = f.editor(id);
  await editor.load();
  editor.addSkill(options.find(s => s.name === 'single-root')!);
  await editor.save();
  assert.deepEqual(editor.getSnapshot().save, { kind: 'saved' });
  assert.equal(f.service.get(id).revision, 2);
  assert.deepEqual(readdirSync(join(f.store.homeDir(id), 'skills/single-root'), { recursive: true }).sort(),
    ['.bot-skill-source.json', 'SKILL.md', 'templates', join('templates', 'outline.md')].sort());
  await f.service.openSession(id);
  assert.equal((await f.service.skillCatalog(id)).entries.find(row => row.name === 'single-root')?.loaded, 1);
});

test('real Skill tool resolves a copied plugin template from the Bot after the source is gone', { timeout: 90_000 }, async t => {
  const f = isolatedBots(t);
  const id = f.service.create({ name: 'Resource Bot', model, sandbox }).bot_id;
  const home = f.store.homeDir(id);
  installPlugin(f.defaultConfigHome, 'notes', {
    'skills/for-check/SKILL.md': '---\nname: for-check\ndescription: Test resource\n---\nRead ${LINGXI_PLUGIN_ROOT}/templates/brief.md.',
    'templates/brief.md': 'Test outline',
    'templates/unused.md': 'Unrelated',
  }, true);
  const panel = f.panel(id);
  await panel.load();
  const editor = f.editor(id);
  await editor.load();
  editor.setDraft({ skillProfile: { mode: 'custom', enabled: [] } });
  editor.addSkill(panel.getSnapshot().available!.find(s => s.name === name)!);
  await editor.save();
  assert.deepEqual(editor.getSnapshot().save, { kind: 'saved' });
  const target = join(home, 'skills', name, 'plugin-assets/templates/brief.md');
  assert.equal(readFileSync(target, 'utf8'), 'Test outline');
  assert.equal(existsSync(join(dirname(target), 'unused.md')), false);
  writeFileSync(join(f.defaultConfigHome, 'settings.json'), '{}');
  const { requests } = await localModel(t, f, home, 'Skill');
  const chat = await f.service.openSession(id);
  const runtime = f.manager.get(chat.sessionId)!;
  const outcome = await runtime.runHostTurn('Use notes-for-check to summarize.', { signal: AbortSignal.timeout(45_000) });
  assert.equal(outcome.status, 'completed', outcome.error);
  assert.ok(requests.some(body => body.includes(target)), 'No Bot-local template path in Skill tool result');
  assert.ok(requests.every(body => !body.includes('${LINGXI_PLUGIN_ROOT}')));
  t.diagnostic('The real Skill result points to the Bot-owned template after the archive session ended.');
});

for (const scenario of ['disabled', 'revoked', 'allowed'] as const) {
  test('Side Chat inherits the live Bot selection: ' + scenario, { timeout: 90_000 }, async t => {
    const f = isolatedBots(t);
    const id = f.service.create({ name: 'Side selection', model, sandbox }).bot_id;
    const home = f.store.homeDir(id);
    const account = scenario === 'revoked';
    const selected = account ? 'account/owner-one/lingxi-skills:brief' : 'user/' + name;
    const target = account ? 'lingxi-skills:brief' : name;
    if (account) f.library.skills = [{ name: 'brief', description: 'Brief', body: 'PRIVATE-NOTES-MARKER', enabled: true }];
    else writeSkill(home, name, 'Fixture');
    const { requests } = await localModel(t, f, home, 'Skill', false, target);
    await f.save(id, { mode: 'custom', enabled: scenario === 'disabled' ? [] : [selected] });
    const ref = await f.service.openSession(id);
    const runtime = f.manager.get(ref.sessionId)!;
    const active = async () => (await f.service.skillCatalog(id)).entries.filter(row => row.loaded).map(row => row.id);
    await until(async () => (await active()).length === (scenario === 'disabled' ? 0 : 1), 'Unexpected parent selection');
    let sideId: string | undefined;
    const errors: string[] = [];
    const stop = runtime.observeRemote(observation => {
      if (observation.type !== 'event') return;
      const event = observation.envelope.event;
      if (event.type === 'side_chat_created') sideId = event.side_id;
      if (event.type === 'side_chat_error') errors.push(JSON.stringify(event));
    });
    t.after(stop);
    await runtime.dispatchCommand({ type: 'side_chat_create', request_id: 'probe-create' });
    await until(() => !!sideId || !!errors.length, 'Missing side session');
    assert.deepEqual(errors, []);
    if (account) {
      f.library.skills = [];
      f.manager.refreshAccountSkills();
      await until(async () => !JSON.parse(await runtime.botSkillCatalog()).botSkills.some((row: { name: string }) =>
        row.name === target), 'Parent still has the revoked skill');
    }
    await runtime.dispatchCommand({ type: 'side_chat_submit', request_id: 'probe-turn', side_id: sideId!,
      command_json: JSON.stringify({ type: 'send_prompt', text: 'Summarize these notes briefly.', images: [] }) });
    await until(() => requests.length >= 2 || !!errors.length, 'No response after the real child Skill call');
    assert.deepEqual(errors, []);
    assert.equal(requests[0]!.includes(target), scenario === 'allowed', 'Child skill reminder');
    assert.equal(requests.some(body => body.includes('PRIVATE-NOTES-MARKER')), scenario === 'allowed', 'Child tool body');
    if (scenario !== 'allowed') assert.match(requests[1]!, /Unknown skill/);
    t.diagnostic(scenario + ' child turn checked against both the reminder and the real Skill result.');
  });
}

test('a save during first Bot startup applies before reporting the new selection', { timeout: 90_000 }, async t => {
  const f = isolatedBots(t);
  const id = f.service.create({ name: 'Race', model, sandbox }).bot_id;
  const home = f.store.homeDir(id);
  writeSkill(home, name, 'Initial Code skill');
  const { requests } = await localModel(t, f, home);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const read = f.service.launchSettings.bind(f.service);
  const launches: Array<BotSkillProfile | undefined> = [];
  f.service.launchSettings = async (...args) => {
    const settings = await read(...args);
    launches.push(settings.botSkillProfile);
    if (launches.length === 1) { started.resolve(); await release.promise; }
    return settings;
  };
  const opening = f.service.openSession(id);
  try {
    await Promise.race([started.promise, opening.then(() => assert.fail('Startup did not pause'))]);
    await f.save(id, { mode: 'custom', enabled: [] });
  } finally { release.resolve(); }
  const ref = await opening;
  await f.service.settled();
  await until(async () => {
    const catalog = await f.service.skillCatalog(id);
    if (catalog.pending || catalog.sessions !== 1) return false;
    assert.equal(catalog.entries.filter(row => row.loaded).length, 0, 'Stale process reported as current');
    return true;
  }, 'Latest profile never applied');
  assert.deepEqual(launches[0], { mode: 'code' });
  assert.deepEqual(launches.at(-1), { mode: 'custom', enabled: [] });
  const result = await f.manager.get(ref.sessionId)!.runHostTurn('Acknowledge briefly.', { signal: AbortSignal.timeout(25_000) });
  assert.equal(result.status, 'completed', result.error);
  assert.ok(requests.length && !requests[0]!.includes(name));
  t.diagnostic('Process launches: ' + JSON.stringify(launches) + '. New turn had no stale skill.');
});

test('workflow preview, workspace labels, live startup, reload and close stay synchronized', { timeout: 120_000 }, async t => {
  const f = isolatedBots(t);
  const workspaces = ['alpha', 'beta'].map(label => ({ label, mode: 'read' as const, path: f.folder(label + '/repo') }));
  for (const { path, label } of workspaces) {
    writeSkill(join(path, '.lingxi'), 'notes', 'Notes for ' + label);
    fixtureFile(join(path, '.lingxi/workflows/release-report.js'),
      'export const meta = { name: "release-report", description: "' + label + '" };\nawait agent("report");\n');
  }
  const bot = f.service.create({ name: 'Workflows', sandbox, workspaces });
  const id = bot.bot_id;
  const panel = f.panel(id);
  await panel.load();
  const view = () => panel.getSnapshot().catalog!;
  for (const command of ['notes', 'release-report']) {
    const rows = view().entries.filter(row => row.name === command);
    assert.deepEqual(rows.map(row => row.workspace), ['alpha', 'beta']);
    assert.notEqual(rows[0]!.id, rows[1]!.id);
  }
  const workflows = view().entries.filter(row => row.name === 'release-report');
  const first = workflows[0]!.id;
  assert.equal(view().sessions, 0);
  const legacy = { mode: 'custom' as const, enabled: ['project/release-report'] };
  assert.deepEqual(selectedSkills(legacy, view().entries), new Set(workflows.map(row => row.id)));
  await f.save(id, legacy);
  const refs = [];
  for (const folder of bot.workspaces) refs.push(await f.service.openSession(id, undefined, undefined, true, folder.id));
  await until(() => view().sessions === 2 && view().entries.filter(row => row.name === 'release-report' && row.loaded).length === 2,
    'Open sessions did not notify the panel');
  await f.save(id, { mode: 'custom', enabled: [first] });
  await f.service.settled();
  const live = await f.service.skillCatalog(id);
  const reports = live.entries.filter(row => row.name === 'release-report');
  assert.deepEqual(reports.map(row => [row.workspace, row.loaded]), [['alpha', 1], ['beta', 0]]);
  writeSkill(f.store.homeDir(id), 'reloaded-notes', 'Reloaded');
  const ref = refs[0]!;
  await f.manager.get(ref.sessionId)!.dispatchCommand({ type: 'run_slash_command', raw: '/reload-skills', images: [] });
  await until(() => view().entries.some(row => row.name === 'reloaded-notes'), 'Reload did not notify the panel');
  await f.manager.closeSession({ projectPath: ref.projectPath, sessionId: ref.sessionId, mode: 'code' });
  await until(() => view().sessions === 1, 'Close did not notify the panel');
  t.diagnostic('Independent workspace workflows, subscribed panel went from 0 to 2 to 1 session.');
});


test('a disabled personal import cannot shadow its selected project namesake', { timeout: 90_000 }, async t => {
  const f = isolatedBots(t);
  const path = f.folder('project');
  writeSkill(join(path, '.lingxi'), 'daily', 'Project daily');
  writeSkill(f.defaultConfigHome, 'daily', 'Personal daily');
  const draft = f.service.create({ name: 'Simultaneous workspace addition', sandbox });
  await assert.rejects(f.content.prepareSkills(draft.bot_id, [{ name: 'daily', importKey: 'daily' }], [{ path, mode: 'read' }]),
    /name changed/, 'A folder added in the same save must not be shadowed');
  const editorBeforeBinding = f.editor(draft.bot_id);
  await editorBeforeBinding.load();
  const before = f.panel(draft.bot_id);
  await before.load();
  editorBeforeBinding.setDraft({ skillProfile: { mode: 'custom', enabled: [] } });
  editorBeforeBinding.addSkill(before.getSnapshot().available!.find(row => row.name === 'daily')!);
  editorBeforeBinding.setDraft({ workspaces: [{ path, mode: 'read' }] });
  before.setDraftFolders([{ path, mode: 'read' }]);
  await before.load();
  assert.ok(before.getSnapshot().available!.some(row => row.name === 'my-daily'));
  await editorBeforeBinding.save();
  assert.deepEqual(editorBeforeBinding.getSnapshot().save, { kind: 'saved' });
  assert.deepEqual(f.service.get(draft.bot_id).skillProfile, { mode: 'custom', enabled: ['user/my-daily'] });
  const bot = f.service.create({ name: 'Distinct names', model, sandbox, workspaces: [{ path, mode: 'read' }] });
  const id = bot.bot_id;
  const { requests } = await localModel(t, f, f.store.homeDir(id), 'Skill', false, 'daily');
  const panel = f.panel(id);
  await panel.load();
  const project = panel.getSnapshot().catalog!.entries.find(entry => entry.name === 'daily')!;
  const candidate = panel.getSnapshot().available!.find(entry => entry.originalName === 'daily')!;
  assert.equal(candidate.name, 'my-daily');
  assert.ok(panel.getSnapshot().reserved?.includes('release-notes'));
  await assert.rejects(f.content.createSkill(id, { name: 'release-notes', description: 'Reserved', instructions: 'Test' }), /already used/);
  await assert.rejects(f.content.prepareSkills(id, [{ name: 'daily', importKey: 'daily' }]), /name changed/);
  const editor = f.editor(id);
  await editor.load();
  editor.addSkill(candidate);
  editor.setDraft({ skillProfile: { mode: 'custom', enabled: [project.id] } });
  await editor.save();
  assert.equal(editor.getSnapshot().save.kind, 'saved');
  const ref = await f.service.openSession(id, undefined, undefined, true, bot.workspaces[0]!.id);
  const live = await f.service.skillCatalog(id);
  assert.equal(live.entries.find(entry => entry.id === project.id)?.loaded, 1);
  assert.equal(live.entries.find(entry => entry.id === 'user/my-daily')?.loaded, 0);
  const result = await f.manager.get(ref.sessionId)!.runHostTurn('Summarize daily notes.', { signal: AbortSignal.timeout(25_000) });
  assert.equal(result.status, 'completed', result.error);
  assert.deepEqual(modelSkills(requests[0]!), ['daily']);
  assert.ok(requests.some(body => body.includes('PRIVATE-NOTES-MARKER')),
    JSON.stringify(requests.map(body => JSON.parse(body).messages.at(-1))).slice(-800));
  t.diagnostic('The selected project daily remained callable with my-daily switched off.');
});

test('a Bot can move a conflicting copy after binding a project and keep its custom selection', { timeout: 90_000 }, async t => {
  const f = isolatedBots(t);
  const id = f.service.create({ name: 'Late binding', model, sandbox }).bot_id;
  const path = f.folder('bound-later');
  const home = f.store.homeDir(id);
  writeSkill(join(path, '.lingxi'), 'daily', 'Project daily');
  await f.content.createSkill(id, { name: 'daily', description: 'My daily', instructions: 'MY-DAILY-BODY' });
  writeFileSync(join(home, 'skills/daily/notes.txt'), 'Fixture asset');
  await f.save(id, { mode: 'custom', enabled: ['user/daily'] });
  await f.service.addWorkspace(id, { path, mode: 'read' });
  await f.service.settled();
  assert.ok((await f.service.skillCatalog(id)).entries.find(row => row.id === 'user/daily')?.shadowsProject);
  const editor = f.editor(id);
  await editor.load();
  const move = { name: 'my-daily', renameFrom: 'daily' };
  editor.addSkill(move);
  editor.removePendingSkill(move.name);
  assert.deepEqual(editor.getSnapshot().draft.skillProfile, { mode: 'custom', enabled: ['user/daily'] });
  assert.ok(existsSync(join(home, 'skills/daily/notes.txt')));
  editor.addSkill(move);
  assert.ok(!existsSync(join(home, 'skills/my-daily')));
  await editor.save();
  assert.deepEqual(editor.getSnapshot().save, { kind: 'saved' });
  assert.deepEqual(f.service.get(id).skillProfile, { mode: 'custom', enabled: ['user/my-daily'] });
  assert.equal(readFileSync(join(home, 'skills/my-daily/notes.txt'), 'utf8'), 'Fixture asset');
  const { requests } = await localModel(t, f, home, 'Skill', false, 'my-daily');
  const ref = await f.service.openSession(id, undefined, undefined, true, f.service.get(id).workspaces[0]!.id);
  const view = await f.service.skillCatalog(id);
  assert.equal(view.entries.find(row => row.id === 'user/my-daily')?.loaded, 1);
  assert.equal(view.entries.find(row => row.name === 'daily' && row.source === 'project')?.loaded, 0);
  const turn = await f.manager.get(ref.sessionId)!.runHostTurn('Read my-daily', { signal: AbortSignal.timeout(45_000) });
  assert.equal(turn.status, 'completed', turn.error);
  assert.ok(requests.some(raw => raw.includes('MY-DAILY-BODY')));
  assert.ok(!requests.some(raw => raw.includes('PRIVATE-NOTES-MARKER')));
});

test('command-only entries match actual Skill rejection without changing the Desktop reminder', { timeout: 90_000 }, async t => {
  const f = isolatedBots(t);
  const id = f.service.create({ name: 'Command only', model, sandbox }).bot_id;
  const { requests } = await localModel(t, f, f.store.homeDir(id), 'Skill', false, 'init');
  await f.save(id, { mode: 'custom', enabled: ['builtin/init'] });
  const ref = await f.service.openSession(id);
  const live = await f.service.skillCatalog(id);
  assert.equal(live.entries.find(row => row.id === 'builtin/init')?.commandOnly, true);
  assert.ok(!live.entries.find(row => row.id === 'bundled/simplify')?.commandOnly);
  const outcome = await f.manager.get(ref.sessionId)!.runHostTurn('Check the command.', { signal: AbortSignal.timeout(25_000) });
  assert.equal(outcome.status, 'completed', outcome.error);
  assert.deepEqual(modelSkills(requests[0]!), ['init']);
  assert.match(requests[1]!, /built-in CLI command/);
});

test('large custom selections persist beyond both legacy limits and start the right process', { timeout: 150_000 }, async t => {
  const f = isolatedBots(t);
  const workspaces = Array.from({ length: 16 }, (_, i) => ({ path: f.folder('workspace-' + i), mode: 'read' as const }));
  const idFor = (i: number) => 'a-long-personal-skill-for-testing-the-profile-' + i;
  for (const { path } of workspaces) {
    for (let i = 0; i < 65; i++) writeSkill(join(path, '.lingxi'), idFor(i), 'Preview ' + i);
  }
  const bot = f.service.create({ name: 'Large', sandbox, workspaces });
  const id = bot.bot_id;
  const preview = await f.service.skillCatalog(id);
  const removed = preview.entries.find(item => item.name === idFor(0) && item.workspace === 'workspace-0')!;
  const profile = customSkills(selectedSkills({ mode: 'code' }, preview.entries), removed.id);
  assert.ok(profile.mode === 'custom' && profile.enabled.length > 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(profile)) > 64 * 1024);
  await f.save(id, profile);
  assert.deepEqual(f.store.get(id).skillProfile, profile);
  const session = await f.service.openSession(id, undefined, undefined, true, bot.workspaces[0]!.id);
  const actual = JSON.parse(await f.manager.get(session.sessionId)!.botSkillCatalog()).botSkills;
  assert.equal(actual.find((item: { id: string }) => item.id === removed.id)?.loaded, false);
  assert.equal(actual.filter((item: { source: string; loaded: boolean }) => item.source === 'project' && item.loaded).length, 64);
  t.diagnostic(profile.enabled.length + ' selected IDs, ' + Buffer.byteLength(JSON.stringify(profile)) + ' bytes. Loaded 64 of 65 project items.');
});

test('batch export preserves nested assets and original names without deriving a description from the body', { timeout: 100_000 }, async t => {
  const f = isolatedBots(t);
  const id = f.service.create({ name: 'Batch', sandbox }).bot_id;
  const entry = 'PRIVATE-ONE-LINE-INSTRUCTION';
  for (const item of ['周报', 'vendor:news']) fixtureFile(join(f.defaultConfigHome, 'skills', item, 'SKILL.md'), entry);
  const files: Record<string, string> = {};
  for (let i = 0; i < 16; i++) files['skills/page-' + i + '/SKILL.md'] =
    '---\nname: page-' + i + '\ndescription: Page\n---\nRead project docs/roadmap.md';
  files['skills/page-0/SKILL.md'] += ' and references/guide.md. Include summary.txt.';
  files['skills/page-0/references/guide.md'] = 'See [Outline](outline.md)';
  files['skills/page-0/references/outline.md'] = 'Outline';
  files['skills/page-0/summary.txt'] = 'Summary';
  installPlugin(f.defaultConfigHome, 'bulk', files, true);
  const panel = f.panel(id);
  await panel.load();
  const choices = panel.getSnapshot().available!;
  assert.equal(choices.length, 18);
  assert.ok(!JSON.stringify(choices).includes(entry) && choices.every(item => !item.requiresPlugin));
  const editor = f.editor(id);
  await editor.load();
  const load = f.desktop.botSkillImports.bind(f.desktop);
  let calls = 0;
  f.desktop.botSkillImports = request => { calls++; return load(request); };
  for (const item of choices) editor.addSkill(item);
  await editor.save();
  assert.deepEqual(editor.getSnapshot().save, { kind: 'saved' });
  assert.equal(calls, 1, 'Expected one shared plugin discovery and export');
  const dir = join(f.store.homeDir(id), 'skills', 'bulk-page-0');
  assert.equal(readFileSync(join(dir, 'references/outline.md'), 'utf8'), 'Outline');
  assert.equal(readFileSync(join(dir, 'summary.txt'), 'utf8'), 'Summary');
  await f.service.openSession(id);
  const reopened = f.panel(id);
  await reopened.load();
  const state = reopened.getSnapshot();
  assert.equal(state.available!.length, 0);
  assert.ok(!JSON.stringify(state.catalog).includes(entry));
  for (const originalName of ['周报', 'vendor:news', 'bulk:page-0']) {
    const row = state.catalog!.entries.find(item => item.originalName === originalName);
    assert.ok(row, 'Original name missing: ' + originalName);
    assert.equal(row.loaded, 1);
    assert.ok(state.skills!.some(item => item.originalName === originalName));
  }
  t.diagnostic('16 ZIP prompts and 2 personal skills imported with a single discovery. Names and nested files survived reopening.');
});

function searchResults(request: string): string[] {
  const header = 'Skills relevant to your task:\n\n';
  const names: string[] = [];
  JSON.parse(request, (_key, value) => {
    if (typeof value === 'string' && value.includes(header)) {
      for (const line of value.split(header)[1]!.split('\n\n')[0]!.split('\n')) {
        if (line.startsWith('- ')) names.push(line.slice(2).split(': ')[0]!);
      }
    }
    return value;
  });
  return names.sort();
}

test('Skill Search uses the active Bot before truncation and excludes disabled prompts before the call', { timeout: 210_000 }, async t => {
  const f = isolatedBots(t);
  const target = 'zzzz-layout-notes';
  const description = 'OUTSIDE-THE-DISPLAY-BUDGET ' + 'Layout notes for a document. '.repeat(18);
  const query = 'Show the directory and create a document for the weekly layout check with project-recap and manual-recap.';
  const folder = f.folder('search-workspace');
  writeSkill(join(folder, '.lingxi'), 'project-recap', 'Project recap');
  const results: string[][] = [];
  for (const selected of [true, false]) {
    const bot = f.service.create({ name: selected ? 'Enabled' : 'Disabled', model, sandbox, workspaces: [{ path: folder, mode: 'read' }] });
    const id = bot.bot_id;
    const home = f.store.homeDir(id);
    fixtureFile(join(home, 'skills/manual-recap/SKILL.md'), '---\ndescription: Manual\ndisable-model-invocation: true\n---\nManual.');
    // This source is present even when only its name fits in the initial reminder.
    for (let i = 0; i < 220; i++) writeSkill(home, 'layout-test-' + i, 'Page templates for printed reports. '.repeat(14));
    const { requests } = await localModel(t, f, home, 'Skill', false, target, true);
    const ref = await f.service.openSession(id, undefined, undefined, true, bot.workspaces[0]!.id);
    const runtime = f.manager.get(ref.sessionId)!;
    fixtureFile(join(home, 'skills', target, 'SKILL.md'), '---\ndescription: ' + description + '\nwhen_to_use: weekly layout check\n---\nPRIVATE-NOTES-MARKER\n');
    await runtime.dispatchCommand({ type: 'run_slash_command', raw: '/reload-skills', images: [] });
    await until(async () => JSON.parse(await runtime.botSkillCatalog()).botSkills.some((row: { name: string }) =>
      row.name === target && !runtime.hasActiveWork), 'Late skill did not reload');
    if (!selected) {
      const catalog = await f.service.skillCatalog(id);
      const keep = catalog.entries.filter(row => row.name.startsWith('layout-test-')).map(row => row.id);
      await f.save(id, { mode: 'custom', enabled: keep });
      await f.service.settled();
    }
    const turn = await runtime.runHostTurn(query, { signal: AbortSignal.timeout(65_000) });
    assert.equal(turn.status, 'completed', turn.error);
    assert.equal(modelSkills(requests[0]!).includes(target), selected);
    assert.ok(!requests[0]!.includes('OUTSIDE-THE-DISPLAY-BUDGET'));
    // Inspect the search recommendation *before* the deterministic endpoint
    // requests the same skill in both sessions, including the denied case.
    const found = searchResults(requests[1]!);
    results.push(found);
    t.diagnostic(JSON.stringify({ selected, found, description: requests[1]!.includes('OUTSIDE-THE-DISPLAY-BUDGET'),
      body: requests.some(request => request.includes('PRIVATE-NOTES-MARKER')) }));
    assert.equal(requests[1]!.includes('OUTSIDE-THE-DISPLAY-BUDGET'), selected);
    assert.equal(requests.some(body => body.includes('PRIVATE-NOTES-MARKER')), selected);
    if (!selected) assert.match(requests[2]!, /Unknown skill/);
  }
  assert.deepEqual(results, [['document-authoring', 'project-recap', target], []]);
});

test('Skill Search uses the actual user request after an intervening Skill expansion', { timeout: 90_000 }, async t => {
  const f = isolatedBots(t);
  const id = f.service.create({ name: 'Search context', model, sandbox }).bot_id;
  const home = f.store.homeDir(id);
  fixtureFile(join(home, 'skills/greeting/SKILL.md'),
    '---\ndescription: Greeting\n---\nExample only: wildfloweralmanac-56');
  for (const topic of ['orchardforecast', 'wildfloweralmanac']) {
    for (let i = 1; i <= 90; i++) writeSkill(home, topic + '-' + i, 'Quarterly reporting presentation template. '.repeat(11));
  }
  fixtureFile(join(home, 'skills/custom-phrases/SKILL.md'),
    '---\ndescription: Fruit trees\ntriggers: [specificfruit]\n---\nExpert.');
  fixtureFile(join(home, 'skills/no-automatic-search/SKILL.md'),
    '---\ndescription: Private plans\nauto_search: false\n---\nPersonal.');
  const { requests } = await localModel(t, f, home, 'Skill', false, 'greeting', 'after-skill');
  const ref = await f.service.openSession(id);
  const turn = await f.manager.get(ref.sessionId)!.runHostTurn('Show the directory, then prepare orchardforecast-78 with specificfruit and no-automatic-search',
    { signal: AbortSignal.timeout(45_000) });
  assert.equal(turn.status, 'completed', turn.error);
  assert.ok(requests[1]!.includes('Example only: wildfloweralmanac-56'));
  const found = searchResults(requests[2]!);
  assert.ok(found.includes('orchardforecast-78'));
  assert.ok(found.includes('custom-phrases'));
  assert.ok(!found.includes('no-automatic-search'));
  assert.ok(!found.some(name => name.startsWith('wildfloweralmanac')));
});

test('Side Chat finds an enabled account short name using the full pre-budget catalog', { timeout: 100_000 }, async t => {
  const f = isolatedBots(t);
  const id = f.service.create({ name: 'Child discovery', model, sandbox }).bot_id;
  const home = f.store.homeDir(id);
  const enabled = ['account/owner-one/lingxi-skills:reports'];
  f.library.skills = [
    { name: 'reports', description: 'Quarterly sales digest', body: 'Report instructions', enabled: true },
    { name: 'omitted', description: 'Hidden account skill', body: 'Never load', enabled: true },
  ];
  for (let i = 0; i < 150; i++) {
    writeSkill(home, 'example-' + i, 'Page templates for printed forms. '.repeat(16));
    enabled.push('user/example-' + i);
  }
  const { requests } = await localModel(t, f, home, undefined, false, 'reports', true);
  await f.save(id, { mode: 'custom', enabled });
  await f.service.settled();
  const ref = await f.service.openSession(id);
  const engine = f.manager.get(ref.sessionId)!;
  let side: string | undefined;
  const errors: unknown[] = [];
  t.after(engine.observeRemote(o => {
    if (o.type !== 'event') return;
    const e = o.envelope.event;
    if (e.type === 'side_chat_created') side = e.side_id;
    if (e.type === 'side_chat_error') errors.push(e);
  }));
  await engine.dispatchCommand({ type: 'side_chat_create', request_id: 'search-create' });
  await until(() => !!side || !!errors.length, 'Side session missing');
  assert.deepEqual(errors, []);
  await engine.dispatchCommand({ type: 'side_chat_submit', request_id: 'find', side_id: side!,
    command_json: JSON.stringify({ type: 'send_prompt', text: 'Show the directory then use reports and omitted.', images: [] }) });
  await until(() => requests.length >= 2 || !!errors.length, 'No follow-up child request');
  assert.deepEqual(errors, []);
  const initial = modelSkills(requests[0]!);
  assert.ok(initial.includes('lingxi-skills:reports'));
  assert.ok(!initial.includes('lingxi-skills:omitted'));
  assert.deepEqual(searchResults(requests[1]!), ['lingxi-skills:reports']);
  await engine.dispatchCommand({ type: 'side_chat_end', side_id: side! });
});

test('a fresh delegation receives the target Bot profile and creation mode', { timeout: 90_000 }, async t => {
  const f = isolatedBots(t);
  const caller = f.service.create({ name: 'Author', sandbox });
  const receiver = f.service.create({ name: 'Reviewer', sandbox, model });
  const home = f.store.homeDir(receiver.bot_id);
  writeSkill(home, name, 'Team notes');
  writeSkill(home, 'unselected', 'Other notes');
  const { requests } = await localModel(t, f, home);
  f.store.update(receiver.bot_id, receiver.revision, {
    acceptFrom: [caller.bot_id], skillProfile: { mode: 'custom', enabled: ['user/' + name] },
  });
  const tasks = new BotTasks({
    store: f.store, available: () => true, isDeleting: () => false,
    warn: message => t.diagnostic(message), changed: () => {}, promptSent: () => {},
    runtimes: { withSession: (ref, empty, model, run) => {
      assert.equal(ref.mode, 'code');
      assert.equal(ref.expectedBotId, receiver.bot_id);
      return f.manager.withBackgroundSession(ref, empty, model, run);
    } },
  });
  const task = await tasks.delegate({ botId: caller.bot_id, sessionId: 'bdef7361-e23a-4360-88b3-418af992fea3' },
    { bot: receiver.bot_id, goal: 'Summarize these notes', inputs: [] });
  const current = () => tasks.list().find(row => row.task_id === task.task_id)!;
  await until(() => ['failed', 'completed', 'cancelled', 'rejected'].includes(current().state), 'No delegation outcome');
  assert.equal(current().state, 'completed', current().reason);
  assert.deepEqual(modelSkills(requests[0]!), [name]);
});

test('an active side turn finishes with its original skill before applying a new profile', { timeout: 100_000 }, async t => {
  const f = isolatedBots(t);
  const id = f.service.create({ name: 'Busy child', model, sandbox }).bot_id;
  const home = f.store.homeDir(id);
  writeSkill(home, name, 'Review notes');
  const { requests, firstRequest, reply } = await localModel(t, f, home, 'Skill', true);
  await f.save(id, { mode: 'custom', enabled: ['user/' + name] });
  await f.service.settled();
  const ref = await f.service.openSession(id);
  const engine = f.manager.get(ref.sessionId)!;
  let side: string | undefined;
  const errors: unknown[] = [];
  t.after(engine.observeRemote(o => {
    if (o.type !== 'event') return;
    const e = o.envelope.event;
    if (e.type === 'side_chat_created') side = e.side_id;
    if (e.type === 'side_chat_error') errors.push(e);
  }));
  await engine.dispatchCommand({ type: 'side_chat_create', request_id: 'busy-create' });
  await until(() => !!side || !!errors.length, 'Side session missing');
  assert.deepEqual(errors, []);
  await engine.dispatchCommand({ type: 'side_chat_submit', request_id: 'busy-query', side_id: side!,
    command_json: JSON.stringify({ type: 'send_prompt', text: 'Review notes', images: [] }) });
  try {
    await firstRequest.promise;
    assert.equal(engine.canUpdateSideChatSkills, false);
    await f.save(id, { mode: 'custom', enabled: [] });
    await f.service.settled();
    const view = await f.service.skillCatalog(id);
    assert.equal(view.pending, 'waiting');
    assert.equal(view.entries.find(row => row.name === name)?.loaded, 1);
  } finally { reply.resolve(); }
  await until(() => requests.length > 1 || !!errors.length, 'Missing child tool result');
  assert.deepEqual(errors, []);
  assert.ok(requests[1]!.includes('PRIVATE-NOTES-MARKER'));
  await until(async () => {
    const view = await f.service.skillCatalog(id);
    return !view.pending && view.sessions === 1 && !view.entries.some(row => row.loaded);
  }, 'Idle child did not apply the saved selection');
  await engine.dispatchCommand({ type: 'side_chat_end', side_id: side! });
});

test('a Bot with an idle side session applies a profile-only edit to both listings', { timeout: 100_000 }, async t => {
  const f = isolatedBots(t);
  const id = f.service.create({ name: 'Live profile', model, sandbox }).bot_id;
  const home = f.store.homeDir(id);
  writeSkill(home, name, 'Keep the session');
  writeSkill(home, 'hidden-note', 'Override description');
  writeSkill(home, 'name-note', 'Name-only description');
  const settings = join(home, 'settings.json');
  writeFileSync(settings, JSON.stringify({
    ...JSON.parse(readFileSync(settings, 'utf8')),
    skillOverrides: { 'hidden-note': 'off', 'name-note': 'name-only' },
  }));
  const { requests } = await localModel(t, f, home);
  const ref = await f.service.openSession(id);
  const engine = f.manager.get(ref.sessionId)!;
  const view = await f.service.skillCatalog(id);
  assert.equal(view.entries.find(row => row.name === 'hidden-note')?.listed, 0);
  assert.equal(view.entries.find(row => row.name === 'name-note')?.nameOnly, 1);
  let side: string | undefined;
  const errors: unknown[] = [];
  t.after(engine.observeRemote(o => {
    if (o.type !== 'event') return;
    const e = o.envelope.event;
    if (e.type === 'side_chat_created') side = e.side_id;
    if (e.type === 'side_chat_error') errors.push(e);
  }));
  await engine.dispatchCommand({ type: 'side_chat_create', request_id: 'live-create' });
  await until(() => !!side || !!errors.length, 'Side session missing');
  assert.deepEqual(errors, []);
  await engine.dispatchCommand({ type: 'side_chat_submit', request_id: 'child-turn', side_id: side!,
    command_json: JSON.stringify({ type: 'send_prompt', text: 'A brief greeting.', images: [] }) });
  await until(() => requests.length >= 1, 'No side prompt');
  assert.ok(requests[0]!.includes(name) && requests[0]!.includes('name-note'));
  assert.ok(!requests[0]!.includes('hidden-note') && !requests[0]!.includes('Name-only description'));
  await f.save(id, { mode: 'custom', enabled: [] });
  await f.service.settled();
  await until(async () => {
    const catalog = await f.service.skillCatalog(id);
    return !catalog.pending && catalog.sessions === 1 && !catalog.entries.some(row => row.loaded);
  }, 'Open side session prevented the selection change');
  assert.equal(f.manager.get(ref.sessionId), engine);
  const next = requests.length;
  const result = await engine.runHostTurn('Say hello.', { signal: AbortSignal.timeout(45_000) });
  assert.equal(result.status, 'completed', result.error);
  assert.ok(!requests[next]!.includes(name));
  const editor = f.editor(id);
  await editor.load();
  editor.addSkill({ name: 'late-skill', description: 'Added during side chat' }, 'Late instructions.');
  await editor.save();
  assert.deepEqual(editor.getSnapshot().save, { kind: 'saved' });
  await f.service.settled();
  await until(async () => {
    const catalog = await f.service.skillCatalog(id);
    return !catalog.pending && catalog.entries.some(row => row.name === 'late-skill' && row.listed === 1);
  }, 'An open Side Chat blocked new Bot files');
  const count = requests.length;
  await engine.dispatchCommand({ type: 'side_chat_submit', request_id: 'after-add', side_id: side!,
    command_json: JSON.stringify({ type: 'send_prompt', text: 'Hello again.', images: [] }) });
  await until(() => requests.length > count || !!errors.length, 'Original side session did not answer');
  assert.deepEqual(errors, []);
  assert.ok(requests[count]!.includes('Added during side chat'));
  assert.equal(f.manager.get(ref.sessionId), engine);
  await engine.dispatchCommand({ type: 'side_chat_end', side_id: side! });
  assert.deepEqual(errors, []);
});

test('Bot-owned plugins survive conversion and resolution-only aliases are reserved', { timeout: 100_000 }, async t => {
  const f = isolatedBots(t);
  const id = f.service.create({ name: 'Plugin test', model, sandbox }).bot_id;
  const home = f.store.homeDir(id);
  installPlugin(home, 'labtools', { 'skills/weekly/SKILL.md': '---\ndescription: Weekly\n---\nWeekly.' }, true);
  const view = await f.service.skillCatalog(id);
  assert.equal(view.incomplete, false);
  const plugin = view.entries.find(e => e.name === 'labtools:weekly')!;
  assert.ok(plugin && plugin.chat && plugin.code);
  const inventory = await f.content.importOptions();
  for (const reserved of ['settings', 'continue', 'allowed-tools', 'list-agents', 'peers', 'side']) assert.ok(inventory.reserved?.includes(reserved), reserved);
  const selected = selectedSkills({ mode: 'code' }, view.entries);
  selected.delete('bundled/simplify');
  await f.save(id, customSkills(selected));
  await f.service.settled();
  const { requests } = await localModel(t, f, home);
  const ref = await f.service.openSession(id);
  const result = await f.manager.get(ref.sessionId)!.runHostTurn('Say hello.', { signal: AbortSignal.timeout(45_000) });
  assert.equal(result.status, 'completed', result.error);
  assert.ok(modelSkills(requests[0]!).includes(plugin.name));
});

test('an already open Bot follows market updates and removals of its skills', { timeout: 100_000 }, async t => {
  const f = isolatedBots(t);
  const before = '---\ndescription: Release v1\n---\nMARKET-TEXT-V1\n';
  const after = '---\ndescription: Release v2\n---\nMARKET-TEXT-V2\n';
  const id = f.service.createFromMarket({ name: 'Release', model, sandbox }, {
    market: 'https://example.invalid', accountId: 'test', listingId: 'listing', releaseId: 'r1',
    digest: '1'.repeat(64), installIntent: '2'.repeat(64), copyIntent: '',
  }, record => {
    const dir = join(f.store.homeDir(record.bot_id), 'skills', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), before);
  }).bot_id;
  const home = f.store.homeDir(id);
  const { requests } = await localModel(t, f, home, 'Skill');
  const ref = await f.service.openSession(id);
  const runtime = f.manager.get(ref.sessionId)!;
  const active = async () => (await f.service.skillCatalog(id)).entries.find(row => row.name === name && row.loaded);
  const path = 'home/skills/' + name + '/SKILL.md';
  await until(async () => (await active())?.description === 'Release v1' && !runtime.hasActiveWork, 'No original release');
  await f.service.upgradeFromMarket(id, f.service.get(id).revision,
    { releaseId: 'r2', digest: '3'.repeat(64) }, [{ path, before, after }]);
  await f.service.settled();
  await until(async () => (await active())?.description === 'Release v2', 'Old skill remained loaded');
  const turn = await runtime.runHostTurn('Read notes-for-check.', { signal: AbortSignal.timeout(42_000) });
  assert.equal(turn.status, 'completed', turn.error);
  assert.ok(requests.some(body => body.includes('MARKET-TEXT-V2')));
  assert.ok(!requests.some(body => body.includes('MARKET-TEXT-V1')));
  await until(() => !runtime.hasActiveWork, 'Bot still busy');
  await f.service.upgradeFromMarket(id, f.service.get(id).revision,
    { releaseId: 'r3', digest: '4'.repeat(64) }, [{ path, before: after, after: null }]);
  await f.service.settled();
  await until(async () => {
    const view = await f.service.skillCatalog(id);
    return !view.pending && view.sessions === 1 && !view.incomplete && !view.entries.some(row => row.name === name);
  }, 'Removed skill remained in the live catalog');
  assert.ok(!existsSync(join(home, 'skills', name, 'SKILL.md')));
});

for (const [source, action] of [
  ['local', 'withdraw'], ['account', 'withdraw'], ['account', 'replace'], ['local', 'retain'], ['account', 'retain'],
] as const) {
  test('skill activation after compact: ' + action + ' ' + source, { timeout: 140_000 }, async t => {
    const f = isolatedBots(t);
    const id = f.service.create({ name: 'Compact ' + source, model, sandbox }).bot_id;
    const home = f.store.homeDir(id);
    const account = source === 'account';
    const target = account ? 'lingxi-skills:reports' : name;
    if (account) f.library.skills = [{ name: 'reports', description: 'Reports', body: 'PRIVATE-NOTES-MARKER', enabled: true }];
    else writeSkill(home, target, 'Neutral notes');
    const { requests, setCompaction } = await localModel(t, f, home, 'Skill', false, target);
    await f.save(id, { mode: 'custom', enabled: [(account ? 'account/owner-one/' : 'user/') + target] });
    await f.service.settled();
    const ref = await f.service.openSession(id);
    const runtime = f.manager.get(ref.sessionId)!;
    const ask = async (text: string) => {
      const result = await runtime.runHostTurn(text, { signal: AbortSignal.timeout(45_000) });
      assert.equal(result.status, 'completed', result.error);
    };
    await until(async () => (await f.service.skillCatalog(id)).entries.some(row => row.name === target && row.loaded === 1), 'No initial skill');
    await ask('Read the notes using ' + target);
    assert.ok(requests.some(raw => raw.includes('PRIVATE-NOTES-MARKER')));
    if (action === 'replace') {
      f.library.skills = [{ name: 'reports', description: 'Updated', body: 'REPLACED-SKILL-MARKER', enabled: true }];
      f.manager.refreshAccountSkills();
    } else if (action === 'withdraw') {
      if (account) {
        f.library.skills = [];
        f.manager.refreshAccountSkills();
      } else {
        await f.save(id, { mode: 'custom', enabled: [] });
        await f.service.settled();
      }
    }
    await until(async () => {
      const catalog = await f.service.skillCatalog(id);
      if (catalog.pending || catalog.sessions !== 1 || catalog.incomplete) return false;
      const selected = catalog.entries.filter(e => e.loaded);
      if (action === 'withdraw') return selected.length === 0;
      return selected.length === 1 && selected[0]?.name === target
        && (action !== 'replace' || selected[0].description === 'Updated');
    }, 'Skill status did not settle before compact');
    await ask('A short greeting.');
    let compact: 'pending' | 'busy' | 'complete' | 'failed' = 'pending';
    const states: string[] = [];
    t.after(runtime.observeRemote(o => {
      if (o.type !== 'event') return;
      const e = o.envelope.event;
      if (e.type === 'compaction_completed') compact = 'complete';
      if (e.type === 'compaction_status') {
        states.push(e.phase);
        if (['error', 'cancelled', 'skipped'].includes(e.phase)) compact = 'failed';
      }
      if (e.type === 'error') compact = String(e.message).includes('turn is in flight') ? 'busy' : 'failed';
    }));
    setCompaction(true);
    // The bridge can still be committing the preceding turn after the UI
    // reports it complete. Retry only the explicit pre-admission busy result.
    for (let attempt = 0; attempt < 8; attempt++) {
      await until(() => !runtime.hasActiveWork, 'Turn still active');
      await delay(250);
      compact = 'pending';
      await runtime.dispatchCommand({ type: 'force_compact' });
      await until(() => compact !== 'pending', 'Compact did not finish');
      if (String(compact) !== 'busy') break;
    }
    assert.equal(compact, 'complete', JSON.stringify(states));
    setCompaction(false);
    await until(() => !runtime.hasActiveWork, 'Compaction still running');
    const next = requests.length;
    await ask('What is two plus two?');
    assert.ok(requests.length > next);
    const restored = requests.slice(next);
    assert.equal(restored.some(raw => raw.includes('### Skill: ' + target)), action === 'retain');
    assert.equal(restored.some(raw => raw.includes('PRIVATE-NOTES-MARKER')), action === 'retain');
    assert.ok(!restored.some(raw => raw.includes('REPLACED-SKILL-MARKER')));
    t.diagnostic(source + ' / ' + action + ' – ' + states.join(', '));
  });
}

test('import never reenables a disabled namesake command and manual-only slash stays active', { timeout: 120_000 }, async t => {
  const f = isolatedBots(t);
  const id = f.service.create({ name: 'Import collision', model, sandbox }).bot_id;
  const home = f.store.homeDir(id);
  fixtureFile(join(home, 'commands/daily.md'), '---\ndescription: Old command\n---\nOLD-COMMAND-BODY');
  fixtureFile(join(home, 'skills/manual/SKILL.md'), '---\ndescription: Explicit\ndisable-model-invocation: true\n---\nEXPLICIT-MARKER');
  writeSkill(f.defaultConfigHome, 'daily', 'Personal skill');
  await f.save(id, { mode: 'custom', enabled: [] });
  await f.service.settled();
  const panel = f.panel(id);
  await panel.load();
  const copy = panel.getSnapshot().available!.find(row => row.importKey === 'daily')!;
  assert.equal(copy.name, 'my-daily');
  const editor = f.editor(id);
  await editor.load();
  editor.addSkill(copy);
  await editor.save();
  assert.deepEqual(editor.getSnapshot().save, { kind: 'saved' });
  assert.deepEqual(f.service.get(id).skillProfile, { mode: 'custom', enabled: ['user/my-daily'] });
  const { requests } = await localModel(t, f, home, 'Skill', false, copy.name);
  const ref = await f.service.openSession(id);
  const runtime = f.manager.get(ref.sessionId)!;
  const turn = await runtime.runHostTurn('Use the imported report.', { signal: AbortSignal.timeout(45_000) });
  assert.equal(turn.status, 'completed', turn.error);
  assert.ok(requests.at(-1)!.includes('PRIVATE-NOTES-MARKER'));
  assert.ok(!requests.some(raw => raw.includes('OLD-COMMAND-BODY')));
  const start = requests.length;
  await runtime.dispatchCommand({ type: 'run_slash_command', raw: '/manual', images: [] });
  await until(() => requests.length > start, 'Manual slash did not reach the model');
  assert.ok(requests[start]!.includes('EXPLICIT-MARKER'));
  assert.ok(!requests[start]!.includes('no active invocation in the current context'));
});

test('Bot reloading unchanged commands preserves directory skill precedence over workflows', { timeout: 80_000 }, async t => {
  const f = isolatedBots(t);
  const id = f.service.create({ name: 'Reload collision', sandbox }).bot_id;
  const home = f.store.homeDir(id);
  writeSkill(home, 'weekly', 'Directory version');
  fixtureFile(join(home, 'workflows/weekly.js'), 'export const meta = { name: "weekly", description: "Workflow version" };\nawait agent("report");\n');
  const ref = await f.service.openSession(id);
  const runtime = f.manager.get(ref.sessionId)!;
  const selected = async () => (await f.service.skillCatalog(id)).entries.find(row => row.id === 'user/weekly');
  assert.equal((await selected())?.description, 'Directory version');
  writeSkill(home, 'probe', 'New skill after reload');
  await runtime.dispatchCommand({ type: 'run_slash_command', raw: '/reload-skills', images: [] });
  await until(async () => (await f.service.skillCatalog(id)).entries.some(row => row.name === 'probe' && row.loaded > 0),
    'Reload did not publish new entries');
  assert.equal((await selected())?.description, 'Directory version');
  await f.save(id, { mode: 'custom', enabled: ['user/weekly'] });
  await f.service.settled();
  const panel = f.panel(id);
  await panel.load();
  panel.askDelete('weekly');
  await panel.confirmDelete();
  await f.service.settled();
  const workflow = (await f.service.skillCatalog(id)).entries.find(row => row.name === 'weekly');
  assert.equal(workflow?.id, 'user-workflow/weekly');
  assert.equal(workflow?.loaded, 0);
});

test('removing the last workspace in an import draft releases its names', { timeout: 60_000 }, async t => {
  const f = isolatedBots(t);
  const path = f.folder('old');
  const id = f.service.create({ name: 'Release names', sandbox, workspaces: [{ path, mode: 'read' }] }).bot_id;
  writeSkill(join(path, '.lingxi'), 'draft', 'Workspace skill');
  writeSkill(f.defaultConfigHome, 'draft', 'Personal skill');
  const panel = f.panel(id);
  await panel.load();
  const choice = () => panel.getSnapshot().available!.find(row => row.importKey === 'draft')!;
  assert.equal(choice().name, 'my-draft');
  panel.setDraftFolders([]);
  await panel.load();
  assert.equal(choice().name, 'draft');
  const editor = f.editor(id);
  await editor.load();
  editor.setDraft({ workspaces: [] });
  editor.addSkill(choice());
  await editor.save();
  assert.deepEqual(editor.getSnapshot().save, { kind: 'saved' });
  assert.ok(existsSync(join(f.store.homeDir(id), 'skills/draft/SKILL.md')));
});
