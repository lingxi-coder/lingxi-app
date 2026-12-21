/** Run explicitly with LINGXI_BRIDGE_SERVER_BIN pointing at a freshly built bridge-server. */
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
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
import { CH_BOTS_SKILL_DELETE, CH_BOTS_SKILL_IMPORT, CH_BOTS_UPDATE, type BotSkillProfile } from '../src/shared/bots.js';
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
  const desktopSessions = new Set<string>();
  symlinkSync(dirname(serverBin), join(f.root, 'bin'), 'dir');
  const manager: SessionRuntimeManager = new SessionRuntimeManager({
    isPackaged: true, resourcesPath: f.root, diagnostics, bridgeRoot: join(f.root, 'bridge'), lockfileTimeoutMs: 45_000,
    accessState: ref => ({ workspace: ref.projectPath, trusted: true }),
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
    skillsChanged: id => { for (const callback of changes) callback(id); },
  });
  const content = new BotContent(f.store);
  const handlers = new BotsUi({ service, content, tasks: noTasks, loginItem: noLoginItem }).handlers();
  const panel = (botId: string) => {
    const controller = new BotSkillsController({
      catalog: id => service.skillCatalog(id), list: id => content.listSkills(id),
      listImportable: () => content.listImportableSkills(),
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
  return { ...f, manager, service, panel, launch, catalogFor, save, desktopSessions };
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

test('Bot Chat and Code match Desktop skill listings at the model boundary', { timeout: 120_000 }, async t => {
  const f = isolatedBots(t);
  const bot = f.service.create({ name: 'Templates', model, sandbox });
  const id = bot.bot_id;
  const home = f.store.homeDir(id);
  writeSkill(home, name, 'No modes declared');
  writeSkill(home, 'declared-chat', 'Chat in frontmatter', 'chat');
  const { requests } = await localModel(t, f, home);
  const names = (await f.service.skillCatalog(id)).entries.map(row => row.name);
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
      lists.push(names.filter(item => request.includes(item + ': ') || request.includes(item + ' - ')));
      await f.manager.closeSession({ projectPath: ref.projectPath, sessionId: ref.sessionId, mode: runtime.sessionMode });
    }
    assert.ok(lists[0]!.includes(name) && lists[0]!.includes('declared-chat'));
    assert.equal(lists[0]!.includes('local-app'), mode === 'code');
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
      writeSkill(home, name, 'Summarize notes');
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
