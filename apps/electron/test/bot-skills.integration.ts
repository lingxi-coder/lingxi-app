/** Run explicitly with LINGXI_BRIDGE_SERVER_BIN pointing at a freshly built bridge-server. */
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BotService } from '../src/main/bots/service.js';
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
  const content = new BotContent(f.store, request => desktop.botSkillImports(request));
  const handlers = new BotsUi({ service, content, tasks: noTasks, loginItem: noLoginItem }).handlers();
  const editor = (id: string) => new BotEditorController({
    get: owner => handlers[CH_BOTS_GET]!(owner) as Promise<BotUi>,
    update: (owner, revision, patch) => handlers[CH_BOTS_UPDATE]!(owner, revision, patch) as Promise<BotUi>,
    persona: { get: owner => handlers[CH_BOTS_PERSONA_GET]!(owner) as Promise<string>, set: async () => assert.fail('Unexpected persona write') },
  }, id, () => {});
  const panel = (botId: string) => {
    const controller = new BotSkillsController({
      catalog: id => service.skillCatalog(id), list: id => content.listSkills(id),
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
  return { ...f, manager, service, panel, editor, launch, catalogFor, save, desktopSessions, library };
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
  const enabled = [account.id, 'user/demo-weekly', 'user/written', 'user/command-brief', 'user/personal'];
  await f.save(id, { mode: 'custom', enabled });
  assert.deepEqual(JSON.parse(f.service.accountSkillPayload(id)).map((s: AccountSkill) => s.name), ['first']);
  assert.deepEqual(JSON.parse(f.service.accountSkillPayload(other.bot_id)), []);
  await f.service.openSession(id);
  const loaded = async () => (await f.service.skillCatalog(id)).entries.filter(row => row.loaded).map(row => row.id).sort();
  await until(async () => (await loaded()).length === enabled.length, 'The real Bot did not load the selected Desktop skills');
  assert.deepEqual(await loaded(), [...enabled].sort());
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

async function localModel(t: TestContext, f: ReturnType<typeof isolatedBots>, home: string, tool?: 'Skill' | 'Agent', changeWhileBusy = false) {
  let sentToolCall = false;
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
      const content = body.includes(name) ? '<block>no</block>' : '<block>yes</block>';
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
    if (tool && !sentToolCall) {
      sentToolCall = true;
      firstRequest.resolve();
      if (changeWhileBusy) await reply.promise;
      const args = tool === 'Skill' ? { skill: name } : {
        subagent_type: 'notes-helper', description: 'Test preloading', prompt: 'Summarize notes-for-check as a child',
        run_in_background: false,
      };
      send({ tool_calls: [{ index: 0, id: 'call_notes', type: 'function', function: { name: tool, arguments: JSON.stringify(args) } }] });
      send({}, 'tool_calls');
    } else {
      send({ content: 'Local turn complete' });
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
  return { firstRequest, reply, requests };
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
    ['SKILL.md', 'templates', join('templates', 'outline.md')].sort());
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
