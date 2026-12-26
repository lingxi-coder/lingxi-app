import { datasetExecutorFixture, hasDatasetFixture } from './fixtures/dataset-task-staging.js';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { CronAutomationDto, CronJobDto, CronRequestDto } from '@lingxi/bridge-client';
import { DUE_SOON_MS, ScheduledTaskService, type RoutineBot, type RoutineBots, type RoutineCatalog, type ScheduledTaskServiceOptions } from '../src/main/scheduled';
import { DatasetTaskHost, scheduledDatasetProgram, taskRecipeDigest } from '../src/main/teams/datasetTasks.js';
import type { SessionRuntime } from '../src/main/bridge.js';
import type { SessionRuntimeManager } from '../src/main/sessionRuntimeManager.js';
import type { SettingsStore } from '../src/main/settings';
import type { ProjectSessionCatalog } from '../src/main/session-catalog';
import type { SessionRef } from '../src/shared/settings';
import type { OwnedConversation } from '../src/shared/conversationSpaces';
import { awakeFixture } from './bot-helpers.js';

const targetId = '11111111-2222-4333-8444-555555555555';
function claimWireId(occurrenceId: string, generation = 1): string {
  return `lingxi-cron-claim-v1:${JSON.stringify([occurrenceId, generation])}`;
}
function task(patch: Partial<CronAutomationDto> = {}): CronJobDto {
  return { id: 'task-1', cron: '0 9 * * *', prompt: '# Morning brief\n\nSummarize the project.', recurring: true, durable: true, permanent: false, created_at: 1,
    automation: { version: 2, status: 'active', model: 'openai/test-model', reasoning: { type: 'level', id: 'high' }, runMode: 'new_session', notificationPolicy: 'all', ...patch } };
}

test('Dataset approval survives a host restart, stays tied to the saved recipe and is withdrawn for only its account', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'lingxi-scheduled-dataset-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const secrets = new Map<string, string>();
  const receipts: { action: string; dataset: string }[] = [];
  let uid = 'owner';
  const account = { snapshot: () => ({ user: { uid } }), getIdToken: async () => 'unused', onChanged: () => () => {} };
  const vault = { read: async (key: string) => secrets.get(key), write: async (key: string, value: string) => { secrets.set(key, value); },
    remove: async (key: string) => { secrets.delete(key); } };
  const program = scheduledDatasetProgram(task(), '/project');
  function host(): DatasetTaskHost {
    return new DatasetTaskHost(directory, 'https://data.example', account, vault, async <T>(user: string, body: Record<string, unknown>) => {
      assert.equal(user, 'owner');
      const command = body.command as { action: string; plan?: { recipeSha256: string }; permit?: string };
      receipts.push({ action: command.action, dataset: String(body.dataset) });
      if (command.action === 'approveTask') {
        assert.equal(command.plan?.recipeSha256, taskRecipeDigest(program));
        return { permit: 'permit', credential: 'private-token', planDigest: 'plan-digest' } as T;
      }
      assert.equal(command.permit, 'permit');
      return {} as T;
    }, async (url, options) => {
      assert.equal(String(url), 'https://data.example/v2/dataset-runs');
      assert.equal(new Headers(options?.headers).get('Authorization'), 'DatasetTask private-token');
      assert.equal(JSON.parse(String(options?.body)).command.recipeSha256, taskRecipeDigest(program));
      return Response.json({ status: 'ready', inputs: [], automaticSteps: [], outputBindings: [], finished: true });
    });
  }
  assert.deepEqual(await host().approve(program, 'orders', {}, 'approval', uid), { permit: 'permit', planDigest: 'plan-digest' });
  assert.equal((await host().open(program, 'today'))?.finished, true);
  // The caller is shown the approved dataset before the run opens, and may stop it.
  const shown: string[] = [];
  assert.equal((await host().open(program, 'today', undefined, dataset => { shown.push(dataset); }))?.finished, true);
  await assert.rejects(host().open(program, 'today', undefined, () => { throw new Error('paused: out of scope'); }), /paused: out of scope/);
  assert.deepEqual(shown, ['orders']);
  await assert.rejects(host().open(scheduledDatasetProgram({ ...task(), cron: '0 10 * * *' }, '/project'), 'today'), /program changed/);
  uid = 'another-user';
  assert.equal(await host().open(program, 'today'), undefined);
  await assert.rejects(host().revoke(program, 'owner'), /STALE_ACCOUNT/);
  uid = 'owner';
  await host().revoke(program, 'owner');
  await host().revoke(program, 'owner');
  assert.equal(await host().open(program, 'today'), undefined);
  assert.equal(secrets.size, 0);
  assert.deepEqual(receipts, [{ action: 'approveTask', dataset: 'orders' }, { action: 'revokeTask', dataset: 'orders' }]);
});

function taskForClaim(saved: CronJobDto, occurrenceId: string, generation = 1): CronJobDto {
  const automation = saved.automation!;
  return {
    ...saved,
    automation: {
      ...automation,
      runs: [{ id: occurrenceId, taskId: saved.id, claimGeneration: generation, scheduledAt: 1,
        status: 'running' as const, model: automation.model, reasoning: automation.reasoning }],
    },
  };
}
function runClaim(service: ScheduledTaskService, source: SessionRuntime, occurrenceId: string, saved: CronJobDto, generation = 1) {
  const configured = (source as SessionRuntime & { fixtureTask(task: CronJobDto): CronJobDto }).fixtureTask(saved);
  return service.run(source, claimWireId(occurrenceId, generation), taskForClaim(configured, occurrenceId, generation));
}
async function writeCatalog(workspace: string, tasks: unknown[]): Promise<void> {
  await mkdir(join(workspace, '.lingxi'), { recursive: true });
  await writeFile(join(workspace, '.lingxi', 'scheduled_tasks.json'), JSON.stringify({ tasks }));
}
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
async function harness(t: TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'lingxi-scheduled-service-')));
  const project = join(directory, 'project');
  const global = join(directory, 'managed-scheduled-workspace');
  const projects = new Set([project]);
  const ordinaryGlobal = join(directory, 'general-chat-workspace');
  const owners = new Map<string, OwnedConversation>();
  const managedSessions = new Map<string, { projectPath: string; taskId: string; memory: string }>();
  const grants = new Map<string, readonly string[]>();
  const archived = new Set<string>();
  const catalogRows = new Map<string, { uuid: string; title: string; mode?: 'chat' | 'code'; path?: string; empty_session?: boolean }[]>([[project, [{ uuid: targetId, title: 'Chosen chat', mode: 'code' }]], [global, []]]);
  const ensured: { ref: SessionRef; empty: boolean; model?: string }[] = [];
  const background: { ref: SessionRef; empty: boolean; model?: string; transcriptPath?: string; durableAnchor?: string }[] = [];
  const mounted = new Set<string>();
  const mountedRuntimes = new Map<string, SessionRuntime>();
  const turns: { runId: string; task: CronJobDto; ref: SessionRef }[] = [];
  const requests: CronRequestDto[] = [];
  const bindings: {runId: string; sessionId: string}[] = [];
  const leases: { ref: SessionRef; released: boolean }[] = [];
  const notifications: { title: string; body: string; ref?: SessionRef }[] = [];
  const errors: unknown[] = [];
  let execute = async (_runId: string, _task: CronJobDto) => 'A completed summary';
  let prepareTarget = async (_ref: SessionRef, _durableAnchor?: string) => {};
  let resolveSource = async (ref: SessionRef) => {
    const row = await (service as any).catalogFor(ref.projectPath).find(ref.projectPath, ref.sessionId);
    if (!row) throw new Error('The target chat is unavailable.');
    return { path: row.path ?? join(ref.projectPath, `${ref.sessionId}.jsonl`), mode: row.mode as 'chat' | 'code' };
  };
  let afterBinding = async () => {};
  let checkBinding = async (_sessionId: string) => {};
  let ensureFailure: Error | undefined;
  let managed: CronJobDto[] = [];
  let manageHook: ((request: CronRequestDto) => CronJobDto[] | undefined) | undefined;
  const runtime = (ref: SessionRef, transcriptPath?: string) => ({ projectPath: ref.projectPath, sessionMode: ref.mode ?? 'code',
    fixtureTask: (saved: CronJobDto): CronJobDto => {
      const config = saved.automation!;
      const scopeKey = ref.projectPath === global ? 'global' : ref.projectPath;
      if (config.runMode === 'selected_session') {
        const selected = (service as any).targetRef(ref.projectPath, config.targetSessionId);
        const row = catalogRows.get(selected.projectPath)?.find(row => row.uuid === config.targetSessionId);
        return { ...saved, automation: { ...config, targetSessionScopeKey: config.targetSessionScopeKey ?? scopeKey,
          targetSessionTranscriptPath: config.targetSessionTranscriptPath ?? row?.path ?? join(selected.projectPath, `${config.targetSessionId}.jsonl`),
          targetSessionMode: config.targetSessionMode ?? row?.mode ?? 'code' } };
      }
      const owned = config.ownedSessionId;
      const selected = owned ? (service as any).targetRef(ref.projectPath, owned) : undefined;
      const row = selected && catalogRows.get(selected.projectPath)?.find(row => row.uuid === owned);
      return { ...saved, automation: { ...config, sessionMode: config.sessionMode ?? ref.mode ?? 'code', sessionScopeKey: config.sessionScopeKey ?? scopeKey,
        ...(owned ? { ownedSessionTranscriptPath: config.ownedSessionTranscriptPath ?? row?.path ?? join(selected.projectPath, `${owned}.jsonl`),
          ownedSessionMode: config.ownedSessionMode ?? row?.mode ?? 'code', ownedSessionScopeKey: config.ownedSessionScopeKey ?? scopeKey } : {}) } };
    },
    getWorkspaceState: async () => ({ transcript_path: transcriptPath ?? catalogRows.get(ref.projectPath)?.find(row => row.uuid === ref.sessionId)?.path ?? join(ref.projectPath, `${ref.sessionId}.jsonl`) }),
    markCronRunStarted: async (runId: string, sessionId: string) => { await checkBinding(sessionId); bindings.push({ runId, sessionId }); },
    manageCron: async (request: CronRequestDto) => { requests.push(request); return manageHook?.(request) ?? managed; },
    scheduledModelCatalog: async () => ({ details: [], current: 'openai/project-model' }),
    runScheduledTurn: async (runId: string, saved: CronJobDto, beforeStart?: () => Promise<void>) => { await beforeStart?.(); await afterBinding(); turns.push({ runId, task: saved, ref }); return execute(runId, saved); },
  }) as unknown as SessionRuntime;
  const settings = {
    scheduledWorkspace: global,
    conversationSpaces: { globalWorkspaces: { chat: ordinaryGlobal, code: ordinaryGlobal },
      findBySessionId: (id: string) => owners.get(id),
      snapshot: () => ({ activeMode: 'code', sessions: [...owners.values()] }),
      register: (owner: OwnedConversation) => { owners.set(owner.sessionId, owner); },
    },
    settingsPath: join(directory, 'settings.v1.json'),
    getPublic: () => ({ projects: [...projects], model: 'openai/default' }),
    hasProject: (path: string) => projects.has(path),
    isTrustedWorkspace: (path: string) => path === global || projects.has(path) || [...managedSessions.values()].some(row => row.projectPath === path),
    scheduledSessionWorkspace: (id: string) => managedSessions.get(id),
    scheduledSessionRefs: () => [...managedSessions].map(([sessionId, row]) => ({ sessionId, projectPath: row.projectPath })),
    registerScheduledSession: (ref: SessionRef, taskId: string, memory: string) => { managedSessions.set(ref.sessionId, { projectPath: ref.projectPath, taskId, memory }); },
    isSessionArchived: (ref: SessionRef) => archived.has(`${ref.projectPath}:${ref.sessionId}`),
  } as unknown as SettingsStore;
  const manager = {
    get: (id: string) => {
      if (!mounted.has(id)) return undefined;
      if (!mountedRuntimes.has(id)) mountedRuntimes.set(id, runtime({ projectPath: project, sessionId: id, mode: catalogRows.get(project)?.find(row => row.uuid === id)?.mode ?? 'code' }));
      return mountedRuntimes.get(id);
    },
    requireSavedSessionSource: (ref: SessionRef) => resolveSource(ref),
    setSessionDirectoryGrants: (id: string, directories: readonly string[]) => { grants.set(id, directories); },
    retainBackgroundSession: (ref: SessionRef) => { const lease = { ref, released: false }; leases.push(lease); return () => { lease.released = true; }; },
    ensure: async (ref: SessionRef, empty: boolean, model?: string) => { ensured.push({ ref, empty, model }); if (ensureFailure) throw ensureFailure; return runtime(ref); },
    withBackgroundSession: async <T>(ref: SessionRef, empty: boolean, model: string | undefined, operation: (runtime: SessionRuntime) => Promise<T>, transcriptPath?: string, durableAnchor?: string) => {
      background.push({ ref, empty, model, transcriptPath, durableAnchor });
      await prepareTarget(ref, durableAnchor);
      return operation(runtime(ref, transcriptPath));
    },
    activate: () => assert.fail('Scheduled tasks must not activate a foreground session'),
    newSession: () => assert.fail('Scheduled tasks must not create foreground drafts'),
  } as unknown as SessionRuntimeManager;
  const catalog = {
    productPaths: async () => ({ workspaceRoot: join(directory, '.test-brand-workspaces'), brandHome: join(directory, '.test-brand'), appProjectsRoot: join(directory, '.test-brand', 'apps') }),
    list: async (path: string, _scope?: string, include?: (row: any) => boolean) => ({ sessions: (catalogRows.get(path) ?? [])
      .map((row) => ({ ...row, mode: row.mode ?? 'code' as const })).filter((row) => include?.(row) ?? true).slice(0, 200) }),
    find: async (path: string, sessionId: string) => {
      const row = catalogRows.get(path)?.find((item) => item.uuid === sessionId);
      return row && { ...row, mode: row.mode ?? 'code' };
    },
  } as unknown as ProjectSessionCatalog;
  const createService = (options: ScheduledTaskServiceOptions = {}) => new ScheduledTaskService(settings, manager, catalog, (title, body, ref) => notifications.push({ title, body, ref }), (error) => errors.push(error), options);
  const service = createService();
  t.after(async () => { service.dispose(); await rm(directory, { recursive: true, force: true }); });
  return { directory, catalog, project, global, ordinaryGlobal, owners, managedSessions, grants, projects, archived, catalogRows, ensured, background, turns, requests, leases, notifications, errors, bindings, service, createService,
    source: runtime({ projectPath: project, sessionId: targetId }),
    globalSource: runtime({ projectPath: global, sessionId: targetId }),
    runtime, mounted,
    setManaged: (jobs: CronJobDto[]) => { managed = jobs; },
    setManageHook: (hook: typeof manageHook) => { manageHook = hook; },
    setExecute: (callback: typeof execute) => { execute = callback; },
    setPrepareTarget: (callback: typeof prepareTarget) => { prepareTarget = callback; },
    setResolveSource: (callback: typeof resolveSource) => { resolveSource = callback; },
    setAfterBinding: (callback: typeof afterBinding) => { afterBinding = callback; },
    setCheckBinding: (callback: typeof checkBinding) => { checkBinding = callback; },
    failEnsure: (error: Error) => { ensureFailure = error; },
  };
}

test('scheduled scopes isolate no-project workspace and reject arbitrary paths before acquiring a runtime', async (t) => {
  const h = await harness(t);
  assert.equal(h.service.resolveScope('global'), h.global);
  assert.notEqual(h.global, h.project);
  assert.notEqual(h.global, process.cwd());
  assert.deepEqual(h.service.scopes().map((scope) => scope.id), ['global', h.project]);
  await assert.rejects(h.service.manage(join(h.directory, 'unauthorized'), { action: 'list' }), /unavailable/);
  assert.equal(h.ensured.length, 0);
  await writeCatalog(h.global, [task()]);
  await h.service.manage('global', { action: 'list' });
  assert.equal(h.ensured[0].ref.projectPath, h.global);
  assert.equal(h.requests[0].action, 'list');
  assert.equal(h.projects.has(h.global), false, 'managed workspace is not added as a user project');
});

test('scheduled creation carries its source mode and existing targets use their recorded mode', async t => {
  const h = await harness(t);
  const chatSource = h.runtime({ projectPath: h.project, sessionId: targetId, mode: 'chat' });
  await runClaim(h.service, chatSource, 'new-chat', task({ notificationPolicy: 'none' }));
  assert.equal(h.background[0].ref.mode, 'chat');
  await runClaim(h.service, chatSource, 'existing-code', task({ runMode: 'selected_session', targetSessionId: targetId, notificationPolicy: 'none' }));
  assert.equal(h.background[1].ref.mode, 'code');
  (chatSource as any).sessionMode = undefined;
  await assert.rejects(h.service.run(chatSource, claimWireId('unknown-mode'), taskForClaim(task({ notificationPolicy: 'none', sessionScopeKey: h.project }), 'unknown-mode')), /owner is unavailable/);
  assert.equal(h.background.length, 2);
});

test('scheduled cold targets use the exact catalog anchor and leave live owners untouched', async t => {
  const h = await harness(t);
  const selected = { uuid: targetId, title: 'Anchor', mode: 'chat' as const, path: `/saved/${targetId}.jsonl`, empty_session: true };
  h.catalogRows.set(h.project, [selected]);
  const saved = task({ runMode: 'selected_session', targetSessionId: targetId, notificationPolicy: 'none' });
  await runClaim(h.service, h.source, 'cold-target', saved);
  assert.equal(h.background[0].ref.mode, 'chat');
  assert.equal(h.background[0].empty, false);
  assert.equal(h.background[0].transcriptPath, selected.path);
  h.mounted.add(targetId);
  await runClaim(h.service, h.source, 'live-target', saved);
  assert.equal(h.background[1].transcriptPath, undefined);
});

test('scheduled cold targets reject missing sources and use the saved path instead of a UUID catalog copy', async t => {
  const h = await harness(t);
  const job = task({ runMode: 'selected_session', targetSessionId: targetId, notificationPolicy: 'none' });
  h.setResolveSource(async () => { throw new Error('The session source is unavailable.'); });
  await assert.rejects(runClaim(h.service, h.source, 'missing-source', job), /source is unavailable/);
  assert.equal(h.background.length, 0);
  const savedPath = `/saved/${targetId}.jsonl`;
  h.setResolveSource(async () => ({ path: savedPath, mode: 'code' }));
  Object.assign(job.automation!, { targetSessionTranscriptPath: savedPath, targetSessionMode: 'code', targetSessionScopeKey: h.project });
  h.catalogRows.set(h.project, [{ uuid: targetId, title: 'Different copy', mode: 'chat', path: `/other/${targetId}.jsonl` }]);
  await runClaim(h.service, h.source, 'saved-source', job);
  assert.equal(h.background[0].transcriptPath, savedPath);
  assert.equal(h.background[0].ref.mode, 'code');
  let checks = 0;
  h.setResolveSource(async () => ({ path: `/${++checks === 1 ? 'first' : 'different'}/${targetId}.jsonl`, mode: 'code' }));
  await assert.rejects(runClaim(h.service, h.source, 'changed-source', job), /source changed/);
  assert.equal(h.background.length, 1);
});

test('a bound TaskSession cancelled before send remains resumable on the next occurrence', async t => {
  const h = await harness(t);
  h.setPrepareTarget(async (ref, durableAnchor) => {
    if (durableAnchor) h.catalogRows.set(ref.projectPath, [{ uuid: ref.sessionId, title: 'Task chat',
      mode: ref.mode, path: `/sessions/${ref.sessionId}.jsonl`, empty_session: true }]);
  });
  h.setCheckBinding(async (sessionId) => {
    assert.equal(h.catalogRows.get(h.project)?.[0].uuid, sessionId, 'the target anchor is ready before binding');
  });
  h.setAfterBinding(async () => { throw new Error('cancelled: before scheduled send'); });
  const first = task({ runMode: 'task_session', notificationPolicy: 'none' });
  await assert.rejects(runClaim(h.service, h.source, 'first-occurrence', first), /cancelled: before scheduled send/);
  assert.equal(h.background[0].durableAnchor, 'Morning brief');
  assert.equal(h.bindings.length, 1, 'the source has durably bound the prepared target');
  const boundId = h.bindings[0].sessionId;
  assert.equal(h.catalogRows.get(h.project)?.[0].uuid, boundId, 'the anchor is ready before binding');
  h.setAfterBinding(async () => {});
  const retry = task({ runMode: 'task_session', ownedSessionId: boundId, notificationPolicy: 'none' });
  const result = await runClaim(h.service, h.source, 'next-occurrence', retry);
  assert.equal(result.sessionId, boundId);
  assert.equal(h.background[1].ref.mode, 'code');
  assert.equal(h.background[1].empty, false, 'the existing anchor is resumed from its exact saved source');
  assert.equal(h.background[1].transcriptPath, `/sessions/${boundId}.jsonl`);
  assert.equal(h.background[1].durableAnchor, undefined, 'a restored target is not re-anchored');
});

test('listing a scope with no persisted catalog answers without starting an engine', async (t) => {
  const h = await harness(t);
  assert.deepEqual(await h.service.manage(h.project, { action: 'list' }), []);
  assert.deepEqual(await h.service.manage(h.project, { action: 'history', id: 'task-1' }), []);
  assert.deepEqual(await h.service.manage('global', { action: 'list' }), []);
  assert.equal(h.ensured.length, 0, 'an empty scope must not lease a controller runtime');
  assert.equal(h.leases.length, 0);
  assert.deepEqual(h.errors, []);
});

test('an unreadable catalog body is not reported as an empty scope', async (t) => {
  const h = await harness(t);
  await mkdir(join(h.project, '.lingxi'), { recursive: true });
  await writeFile(join(h.project, '.lingxi', 'scheduled_tasks.json'), JSON.stringify({ tasks: {} }));
  await h.service.manage(h.project, { action: 'list' });
  assert.equal(h.ensured.length, 1, 'a body without a tasks array must reach the engine, which reports the corruption');
  assert.equal(h.requests[0].action, 'list');
});

test('an emptied catalog retires the cached jobs of that scope', async (t) => {
  const h = await harness(t);
  await writeFile(join(h.directory, 'scheduled-scopes.json'), JSON.stringify([{ path: h.project, label: 'project', jobs: [task()] }]));
  const service = h.createService();
  t.after(() => service.dispose());
  assert.deepEqual(await service.manage(h.project, { action: 'list' }), []);
  h.projects.delete(h.project);
  assert.equal(service.scopes().some((scope) => scope.unavailable), false, 'an emptied scope must not be advertised as unavailable with stale jobs');
});

test('new-session runs use unique background sessions and forward the fixed model/effort snapshot', async (t) => {
  const h = await harness(t);
  const saved = task();
  const firstTask = (h.source as any).fixtureTask(taskForClaim(saved, 'run-a'));
  const secondTask = (h.source as any).fixtureTask(taskForClaim(saved, 'run-b'));
  const first = await h.service.run(h.source, claimWireId('run-a'), firstTask);
  const second = await h.service.run(h.source, claimWireId('run-b'), secondTask);
  assert.notEqual(first.sessionId, second.sessionId);
  assert.deepEqual(h.background.map((item) => [item.ref.projectPath, item.empty, item.model]), [[h.project, true, saved.automation!.model], [h.project, true, saved.automation!.model]]);
  assert.deepEqual(h.bindings, [{runId: claimWireId('run-a'), sessionId: first.sessionId}, {runId: claimWireId('run-b'), sessionId: second.sessionId}]);
  assert.equal(h.turns[0].task, firstTask, 'the per-run claim snapshot is delivered unchanged');
  assert.deepEqual(h.turns[0].task.automation?.reasoning, { type: 'level', id: 'high' });
  assert.deepEqual(h.turns.map((turn) => turn.runId), [claimWireId('run-a'), claimWireId('run-b')]);
  assert.equal(h.notifications.length, 2);
  assert.equal(h.notifications[0].ref?.sessionId, first.sessionId);
});

test('selected-session runs serialize and revalidate a queued target after archive', async (t) => {
  const h = await harness(t);
  const entered = deferred(); const finish = deferred<string>();
  h.setExecute(async () => { entered.resolve(); return finish.promise; });
  const saved = task({ runMode: 'selected_session', targetSessionId: targetId });
  const first = runClaim(h.service, h.source, 'first', saved);
  await entered.promise;
  const second = runClaim(h.service, h.source, 'second', saved);
  const rejected = assert.rejects(second, /archived/);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(h.turns.length, 1, 'second run must not overlap the first');
  h.archived.add(`${h.project}:${targetId}`);
  finish.resolve('Finished first run');
  await first; await rejected;
  assert.equal(h.turns.length, 1, 'archived target must not receive the queued turn');
  assert.equal(h.background[0].empty, false);
});

test('selected-session creation rejects malformed, missing and archived targets', async (t) => {
  const h = await harness(t);
  for (const id of ['../invalid', '22222222-3333-4444-8555-666666666666']) {
    await assert.rejects(h.service.manage(h.project, { action: 'create', automation: task({ runMode: 'selected_session', targetSessionId: id }).automation }), /target chat|unavailable/);
  }
  h.archived.add(`${h.project}:${targetId}`);
  await assert.rejects(h.service.manage(h.project, { action: 'create', automation: task({ runMode: 'selected_session', targetSessionId: targetId }).automation }), /archived/);
  assert.equal(h.ensured.length, 0);
});

test('dedicated task chat reuses persisted ownership and never recreates a missing owner', async (t) => {
  const h = await harness(t);
  const first = await runClaim(h.service, h.source, 'first', task({ runMode: 'task_session' }));
  h.catalogRows.get(h.project)!.push({ uuid: first.sessionId, title: 'Dedicated task' });
  const saved = task({ runMode: 'task_session', ownedSessionId: first.sessionId });
  const second = await runClaim(h.service, h.source, 'second', saved);
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(h.background[0].empty, true);
  assert.equal(h.background[1].empty, false);
  h.catalogRows.set(h.project, []);
  await assert.rejects(runClaim(h.service, h.source, 'third', saved), /unavailable/);
  assert.equal(h.background.length, 2);
});

test('notification policy reports each success/failure once and suppresses disabled notifications', async (t) => {
  const h = await harness(t);
  for (const policy of ['all', 'failed', 'none'] as const) {
    h.notifications.length = 0;
    h.setExecute(async () => 'summary');
    await runClaim(h.service, h.source, `${policy}-success`, task({ notificationPolicy: policy }));
    assert.equal(h.notifications.length, policy === 'all' ? 1 : 0);
    h.notifications.length = 0;
    h.setExecute(async () => { throw new Error('model request failed'); });
    await assert.rejects(runClaim(h.service, h.source, `${policy}-failed`, task({ notificationPolicy: policy })), /model request failed/);
    assert.equal(h.notifications.length, policy === 'none' ? 0 : 1);
  }
});

test('configuration failures notify according to failure policy before execution starts', async (t) => {
  const h = await harness(t);
  h.archived.add(`${h.project}:${targetId}`);
  await assert.rejects(runClaim(h.service, h.source, 'archived', task({ runMode: 'selected_session', targetSessionId: targetId, notificationPolicy: 'failed' })), /archived/);
  assert.equal(h.background.length, 0);
  assert.equal(h.notifications.length, 1);
  h.projects.delete(h.project);
  await assert.rejects(runClaim(h.service, h.source, 'removed', task({ notificationPolicy: 'none' })), /unavailable/);
  assert.equal(h.notifications.length, 1, 'disabled notifications stay silent on configuration failure');
});

test('context loads scoped model catalog and omits archived chats', async (t) => {
  const h = await harness(t);
  h.archived.add(`${h.project}:${targetId}`);
  const context = await h.service.context(h.project, 'code');
  assert.equal(context.currentModel, 'openai/project-model');
  assert.deepEqual(context.sessions, []);
  assert.equal(h.ensured[0].ref.projectPath, h.project);
});

test('scheduled session choices filter by captured space before the catalog limit', async (t) => {
  const h = await harness(t);
  const rows = Array.from({ length: 200 }, (_, index) => ({
    uuid: `00000000-0000-4${index.toString(16).padStart(3, '0')}-8000-${index.toString(16).padStart(12, '0')}`,
    title: `Code ${index}`, mode: 'code' as const,
  }));
  h.catalogRows.set(h.project, [...rows, { uuid: targetId, title: 'Chat', mode: 'chat' }]);
  assert.deepEqual((await h.service.context(h.project, 'chat')).sessions, [{ uuid: targetId, title: 'Chat' }]);
  assert.equal((await h.service.context(h.project, 'code')).sessions.length, 200);
});

test('discovery keeps active scopes alive and releases controllers for removed projects', async (t) => {
  const h = await harness(t);
  await mkdir(join(h.project, '.lingxi'), { recursive: true });
  await writeFile(join(h.project, '.lingxi', 'scheduled_tasks.json'), JSON.stringify({ tasks: [{ automation: { status: 'active' } }] }));
  await h.service.sync();
  assert.equal(h.leases.length, 1);
  assert.equal(h.leases[0].released, false);
  h.projects.delete(h.project);
  await h.service.sync();
  assert.equal(h.leases[0].released, true);
  assert.deepEqual(h.errors, []);
});

test('failed controller startup releases its lease and disposed services reject new controllers', async (t) => {
  const h = await harness(t);
  await writeCatalog(h.project, [task()]);
  h.failEnsure(new Error('engine failed to start'));
  await assert.rejects(h.service.manage(h.project, { action: 'list' }), /failed to start/);
  assert.equal(h.leases[0].released, true);
  h.service.dispose();
  await assert.rejects(h.service.manage(h.project, { action: 'list' }), /closed/);
});

test('notification delivery suppresses duplicate run IDs across service restarts', async (t) => {
  const h = await harness(t);
  await runClaim(h.service, h.source, 'same-occurrence', task());
  await runClaim(h.service, h.source, 'same-occurrence', task());
  assert.equal(h.notifications.length, 1);
  h.service.dispose();
  const reopened = h.createService();
  t.after(() => reopened.dispose());
  await runClaim(reopened, h.source, 'same-occurrence', task());
  assert.equal(h.notifications.length, 1, 'delivered notification reservation survives restart');
  await runClaim(reopened, h.source, 'next-occurrence', task());
  assert.equal(h.notifications.length, 2);
});

test('history retention prunes oldest terminal records across scopes without pruning active runs', async (t) => {
  const h = await harness(t);
  const records = (count: number, offset: number) => Array.from({ length: count }, (_, index) => ({ id: `run-${offset + index}`, taskId: 'task-1', scheduledAt: offset + index, finishedAt: offset + index, status: 'succeeded' as const, model: 'openai/test-model', reasoning: { type: 'automatic' as const } }));
  for (const [path, runs] of [[h.project, records(251, 0)], [h.global, records(251, 251)]] as const) {
    await mkdir(join(path, '.lingxi'), { recursive: true });
    await writeFile(join(path, '.lingxi', 'scheduled_tasks.json'), JSON.stringify({ tasks: [{ ...task(), automation: { ...task().automation, runs: [...runs, { id: `running-${path}`, taskId: 'task-1', scheduledAt: 0, status: 'running', model: 'openai/test-model', reasoning: { type: 'automatic' } }] } }] }));
  }
  await h.service.sync();
  const pruning = h.requests.filter((request) => request.action === 'prune_history');
  assert.equal(pruning.length, 1);
  assert.deepEqual(pruning[0].automation?.runs?.map((run) => run.id), ['run-1', 'run-0']);
  assert.equal(pruning[0].automation?.runs?.some((run) => run.status === 'running'), false);
  assert.deepEqual(h.errors, []);
});

test('pausing an invalid selected target still reaches the lifecycle endpoint', async (t) => {
  const h = await harness(t);
  h.archived.add(`${h.project}:${targetId}`);
  await h.service.manage(h.project, { action: 'pause', id: 'task-1', automation: { ...task({ runMode: 'selected_session', targetSessionId: targetId }).automation!, statusReason: 'Target chat was archived.' } });
  const change = h.requests.find((request) => request.action === 'pause');
  assert.equal(change?.automation?.statusReason, 'Target chat was archived.');
});

test('selected and task-owned targets beyond the sidebar limit remain valid authoritative sessions', async (t) => {
  const h = await harness(t);
  h.catalogRows.set(h.project, Array.from({ length: 200 }, (_, index) => ({
    uuid: `00000000-0000-4${String(index).padStart(3, '0')}-8000-${String(index).padStart(12, '0')}`,
    title: `Newer chat ${index}`,
  })).concat([{ uuid: targetId, title: 'Older persistent target' }]));
  assert.ok(!(await h.service.context(h.project, 'code')).sessions.some((session) => session.uuid === targetId));
  await h.service.manage(h.project, { action: 'create', automation: task({ runMode: 'selected_session', targetSessionId: targetId }).automation });
  const selected = await runClaim(h.service, h.source, 'old-selected', task({ runMode: 'selected_session', targetSessionId: targetId, notificationPolicy: 'none' }));
  const owned = await runClaim(h.service, h.source, 'old-task-owner', task({ runMode: 'task_session', ownedSessionId: targetId, notificationPolicy: 'none' }));
  assert.equal(selected.sessionId, targetId);
  assert.equal(owned.sessionId, targetId);
  assert.equal(h.turns.length, 2);
  assert.deepEqual(h.background.map(({ empty }) => empty), [false, false]);
});


test('no-project runs use branded per-run workspaces, stable task memory, and resolvable history', async (t) => {
  const h = await harness(t);
  const saved = task();
  const first = await runClaim(h.service, h.globalSource, 'global-first', saved);
  const second = await runClaim(h.service, h.globalSource, 'global-second', saved);
  const one = h.managedSessions.get(first.sessionId)!;
  const two = h.managedSessions.get(second.sessionId)!;
  assert.notEqual(one.projectPath, two.projectPath);
  assert.ok(one.projectPath.startsWith(join(h.directory, '.test-brand-workspaces', 'cron') + sep));
  assert.match(basename(dirname(one.projectPath)), /^\d{4}-\d{2}-\d{2}$/);
  assert.match(basename(one.projectPath), /^Morning-brief-[a-f0-9-]+$/);
  assert.deepEqual((await readdir(one.projectPath)).sort(), ['outputs', 'work']);
  assert.equal(one.memory, two.memory, 'runs of the same task share durable memory');
  assert.equal(await readFile(one.memory, 'utf8'), '');
  assert.ok((await stat(join(one.projectPath, 'outputs'))).isDirectory());
  assert.equal(h.background[0].ref.projectPath, one.projectPath, 'the engine really launches in the generated directory');
  const publicRef = { projectPath: h.background[0].ref.projectPath, sessionId: first.sessionId };
  assert.deepEqual(h.service.resolveSession('global', first.sessionId), { ...publicRef, mode: 'code' });
  assert.deepEqual(h.notifications[0].ref, { ...publicRef, mode: 'code' });
  assert.equal(h.projects.size, 1, 'generated directories are not user projects');
  assert.match(h.turns[0].task.prompt, /Task memory:/);
  assert.ok(h.turns[0].task.prompt.includes(JSON.stringify(join(one.projectPath, 'outputs'))));
  assert.equal(saved.prompt, '# Morning brief\n\nSummarize the project.', 'host guidance does not mutate the persisted prompt');
  assert.equal(h.grants.get(first.sessionId)?.[0], dirname(one.memory));
  h.catalogRows.set(one.projectPath, [{ uuid: first.sessionId, title: 'Generated run' }]);
  const context = await h.service.context('global', 'code');
  assert.ok(context.sessions.some(row => row.uuid === first.sessionId));
  const continued = await runClaim(h.service, h.globalSource, 'global-owned', task({ runMode: 'task_session', ownedSessionId: first.sessionId }));
  assert.equal(continued.sessionId, first.sessionId);
  assert.equal(h.background.at(-1)?.ref.projectPath, one.projectPath);
  assert.equal(h.background.at(-1)?.empty, false);
  assert.equal(h.managedSessions.size, 2);
  await runClaim(h.service, h.globalSource, 'another-task-selected', { ...task({ runMode: 'selected_session', targetSessionId: first.sessionId }), id: 'another-task' });
  assert.ok(!h.turns.at(-1)!.task.prompt.includes(one.memory), 'another task cannot take ownership of the original task memory');
});


test('brand discovery failures never fall back to an unrelated workspace', async t => {
  const h = await harness(t);
  h.catalog.productPaths = async () => { throw new Error('brand paths unavailable'); };
  await assert.rejects(runClaim(h.service, h.globalSource, 'failed-discovery', task()), /brand paths unavailable/);
  assert.equal(h.background.length, 0);
  assert.equal(h.managedSessions.size, 0);
  assert.deepEqual(await readdir(h.directory), ['scheduled-notification-receipts.json']);
});

// ---- The workspaces of Bots ----

const botTarget = '66666666-7777-4888-8999-000000000000';

/** The Bots the scheduler is told of: one that exists, as `BotService` answers for its folder. */
function botsOf(h: Awaited<ReturnType<typeof harness>>, options: { model?: string; folders?: { id: string; path: string; label?: string }[] } = {}) {
  const root = join(h.directory, 'bots');
  const workspace = join(root, 'Bot0000000000000000001', 'workspace');
  const rows: { uuid: string; title: string; mode: 'code' }[] = [{ uuid: botTarget, title: 'Bot chat', mode: 'code' }];
  const catalogCalls: string[] = [];
  const catalog: RoutineCatalog = {
    list: async (path) => { catalogCalls.push(`list ${path}`); return { sessions: rows } as never; },
    find: async (path, sessionId) => { catalogCalls.push(`find ${path} ${sessionId}`); return rows.find((row) => row.uuid === sessionId) as never; },
  };
  // The folders the owner gave the Bot, what each routine was told, the chats that work in a folder, and the sessions claimed (with how many runs had started by then).
  const extra = [...(options.folders ?? [])];
  const chosen = new Map<string, string>();
  const claims: { sessionId: string; startedBefore: number }[] = [];
  const chats = new Map<string, string>();
  // The datasets the Bot's scope names.
  const datasets = new Set<string>();
  const folders = () => [{ id: 'default', path: workspace, label: '' }, ...extra.map((folder) => ({ id: folder.id, path: folder.path, label: folder.label ?? basename(folder.path) }))];
  const bot: RoutineBot = {
    botId: 'Bot0000000000000000001', name: 'Research', workspace, ...(options.model ? { model: options.model } : {}), catalog: () => catalog,
    folders,
    folderOf: (routineId) => { const found = folders().find((folder) => folder.id === (chosen.get(routineId) ?? 'default')); return found && { id: found.id, path: found.path }; },
    setFolder: (routineId, workspaceId) => { if (workspaceId === undefined) chosen.delete(routineId); else chosen.set(routineId, workspaceId); },
    chosenFolders: () => Object.fromEntries(chosen),
    claim: (sessionId) => { claims.push({ sessionId, startedBefore: h.background.length }); },
    folderOfChat: (sessionId) => chats.get(sessionId),
    reachesDataset: (dataset) => datasets.has(dataset),
  };
  const present = new Set([workspace]);
  const deleting = new Set<string>();
  const api: RoutineBots = {
    routineBots: () => present.has(workspace) && !deleting.has(workspace) ? [bot] : [],
    routineBotFor: (path) => path === workspace && present.has(workspace) && !deleting.has(workspace) ? bot : undefined,
    isBotWorkspace: (path) => basename(path) === 'workspace' && dirname(dirname(path)) === root,
  };
  h.service.attachBots(api);
  return { bot, workspace, rows, catalogCalls, deleting, remove: () => { present.delete(workspace); }, api, extra, chosen, claims, chats, datasets };
}

async function until(condition: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail('the condition did not come true');
}

test('the workspace of a Bot is a scope named for the Bot, and is not a project', async (t) => {
  const h = await harness(t);
  const b = botsOf(h);
  assert.deepEqual(h.service.scopes(), [
    { id: 'global', label: 'No project' },
    { id: h.project, projectPath: h.project, label: 'project' },
    { id: b.workspace, label: 'Research', botId: b.bot.botId },
  ]);
  assert.ok(!('projectPath' in h.service.scopes()[2]!), 'the Bot\'s folder is not offered as a project');
  assert.equal(h.service.resolveScope(b.workspace), b.workspace);
  assert.equal(h.projects.has(b.workspace), false);
  await assert.rejects(async () => h.service.resolveScope(join(dirname(b.workspace), 'home')), /Project is unavailable/);
  await assert.rejects(async () => h.service.resolveScope(join(h.directory, 'bots', 'Bot0000000000000000002', 'workspace')), /This Bot is unavailable/, 'the folder of a Bot that is not there');
});

test('a Bot that is being deleted, or is gone, is not a scope and starts no controller', async (t) => {
  const h = await harness(t);
  const b = botsOf(h);
  await writeCatalog(b.workspace, [task()]);
  b.deleting.add(b.workspace);
  assert.deepEqual(h.service.scopes().map((scope) => scope.id), ['global', h.project]);
  assert.throws(() => h.service.resolveScope(b.workspace), /This Bot is unavailable/);
  await assert.rejects(h.service.manage(b.workspace, { action: 'list' }), /This Bot is unavailable/);
  await assert.rejects(h.service.manage(b.workspace, { action: 'create', automation: task().automation }), /This Bot is unavailable/);
  await assert.rejects(h.service.context(b.workspace, 'code'), /This Bot is unavailable/);
  assert.equal(h.ensured.length, 0, 'no engine was started for it');
  assert.equal(h.leases.length, 0, 'and no lease taken');
  b.deleting.delete(b.workspace);
  b.remove();
  assert.deepEqual(h.service.scopes().map((scope) => scope.id), ['global', h.project]);
  await assert.rejects(h.service.manage(b.workspace, { action: 'list' }), /This Bot is unavailable/);
});

test('a Bot that begins to be deleted while the scheduler is reading its catalog gets no controller and no lease', async (t) => {
  const h = await harness(t);
  const b = botsOf(h);
  // The scope was listed and its catalog read; only then did the deletion start. The scheduler gets to the controller last.
  b.deleting.add(b.workspace);
  await assert.rejects((h.service as any).controller(b.workspace), /This Bot is unavailable/);
  assert.equal(h.leases.length, 0);
  assert.equal(h.ensured.length, 0);
});

test('a Bot\'s routines are managed in its workspace, by a controller that starts on the Bot\'s model and not the owner\'s', async (t) => {
  const h = await harness(t);
  const b = botsOf(h, { model: 'bot/model' });
  await writeCatalog(b.workspace, [task()]);
  await writeCatalog(h.project, [task()]);
  await h.service.manage(b.workspace, { action: 'list' });
  await h.service.manage(h.project, { action: 'list' });
  assert.equal(h.ensured[0]!.ref.projectPath, b.workspace);
  assert.equal(h.ensured[0]!.empty, true);
  assert.equal(h.ensured[0]!.model, 'bot/model');
  assert.equal(h.ensured[1]!.ref.projectPath, h.project);
  assert.equal(h.ensured[1]!.model, 'openai/default', 'a project still starts on the owner\'s model');
  assert.ok(h.service.isControllerSession(b.workspace, h.ensured[0]!.ref.sessionId));
  assert.deepEqual(h.errors, []);
});

test('reading the routines of a Bot that has none starts no engine, so opening a Bot\'s page costs nothing', async (t) => {
  const h = await harness(t);
  const b = botsOf(h);
  assert.deepEqual(await h.service.manage(b.workspace, { action: 'list' }), []);
  assert.deepEqual(await h.service.manage(b.workspace, { action: 'history', id: 'task-1' }), []);
  assert.equal(h.ensured.length, 0);
  assert.equal(h.leases.length, 0);
  assert.deepEqual(h.errors, []);
});

test('a Bot without a model of its own starts its controller on no model, which the Bot\'s launch then settles', async (t) => {
  const h = await harness(t);
  const b = botsOf(h);
  await writeCatalog(b.workspace, [task()]);
  await h.service.manage(b.workspace, { action: 'list' });
  assert.equal(h.ensured[0]!.model, undefined, 'the owner\'s model must not be passed on: it would win over what the Bot is set to');
});

test('discovery finds the routines a chat of the Bot scheduled, and lets go of the Bot\'s controller when the Bot goes', async (t) => {
  const h = await harness(t);
  const b = botsOf(h);
  await writeCatalog(b.workspace, [{ automation: { status: 'active' } }]);
  await h.service.sync();
  assert.equal(h.leases.length, 1);
  assert.equal(h.leases[0]!.ref.projectPath, b.workspace);
  assert.equal(h.leases[0]!.released, false);
  b.deleting.add(b.workspace);
  await h.service.sync();
  assert.equal(h.leases[0]!.released, true);
  assert.deepEqual(h.errors, []);
});

test('a routine of a Bot runs in the Bot\'s workspace although it is not a project', async (t) => {
  const h = await harness(t);
  const b = botsOf(h);
  const source = h.runtime({ projectPath: b.workspace, sessionId: targetId });
  const result = await runClaim(h.service, source, 'bot-run', task({ model: 'bot/model' }));
  assert.deepEqual(h.background.map((item) => [item.ref.projectPath, item.empty, item.model]), [[b.workspace, true, 'bot/model']]);
  assert.deepEqual(h.notifications.map((item) => item.ref), [{ projectPath: b.workspace, sessionId: result.sessionId }], 'the notification names the Bot\'s workspace, which the host opens as the Bot\'s chat');
  assert.deepEqual(h.bindings.map((binding) => binding.sessionId), [result.sessionId]);
});

test('a routine of a Bot runs as the Bot in the folder it was given, and the notification names that folder', async (t) => {
  const h = await harness(t);
  const folder = join(h.directory, 'owner-repo');
  const b = botsOf(h, { folders: [{ id: 'wabc', path: folder }] });
  b.chosen.set('task-1', 'wabc');
  const source = h.runtime({ projectPath: b.workspace, sessionId: targetId });
  const result = await runClaim(h.service, source, 'bot-folder', task({ model: 'bot/model' }));
  assert.deepEqual(h.background.map((item) => [item.ref.projectPath, item.empty]), [[folder, true]], 'the run works in the folder, not in the Bot\'s own');
  assert.deepEqual(b.claims, [{ sessionId: result.sessionId, startedBefore: 0 }], 'the session is the Bot\'s before its engine starts');
  assert.deepEqual(h.notifications.map((item) => item.ref), [{ projectPath: folder, sessionId: result.sessionId }]);
  assert.deepEqual(h.bindings.map((binding) => binding.sessionId), [result.sessionId]);
  assert.deepEqual(h.errors, []);
});

test('a routine of a Bot pauses rather than run without its dataset once the Bot\'s scope no longer names it', async (t) => {
  const h = await harness(t);
  const opened: string[] = [];
  const service = h.createService({ datasetTasks: () => ({ async open(_program, logicalRun, _signal, checkDataset) {
    checkDataset?.('orders', 'b'.repeat(64));
    opened.push(logicalRun);
    return undefined;
  } }) });
  t.after(() => service.dispose());
  const b = botsOf(h);
  service.attachBots(b.api);
  const source = h.runtime({ projectPath: b.workspace, sessionId: targetId });
  await assert.rejects(runClaim(service, source, 'dataset-gone', task()), /paused: The dataset this routine reads is not one the Bot can use any more/);
  assert.deepEqual([opened, h.background.length, b.claims], [[], 0, []], 'the dataset is not opened, and nothing starts');
  assert.match(h.notifications.at(-1)?.body ?? '', /not one the Bot can use any more/);
  // The dataset is the Bot's again, and the routine reads it.
  b.datasets.add('orders');
  await runClaim(service, source, 'dataset-back', task());
  assert.deepEqual([opened, h.background.length], [['dataset-back'], 1]);
});

test('a dataset can be approved for a Bot\'s routine only if the Bot\'s scope names it, and for any other scope\'s routine freely', async (t) => {
  const h = await harness(t);
  const b = botsOf(h);
  assert.throws(() => h.service.assertRoutineDataset(b.workspace, 'orders'), /DATASET_OUTSIDE_BOT_SCOPE/);
  b.datasets.add('orders');
  h.service.assertRoutineDataset(b.workspace, 'orders');
  b.remove();
  assert.throws(() => h.service.assertRoutineDataset(b.workspace, 'orders'), /DATASET_OUTSIDE_BOT_SCOPE/, 'a Bot that is gone reaches nothing');
  h.service.assertRoutineDataset(h.project, 'anything');
});

test('a Bot routine pauses when its Bot is deleted while preparing the run', async t => {
  const h = await harness(t), b = botsOf(h);
  const entered = deferred(), release = deferred();
  const service = h.createService({ datasetTasks: () => ({ async open() {
    entered.resolve();
    await release.promise;
    return undefined;
  } }) });
  t.after(() => service.dispose());
  service.attachBots(b.api);
  const run = runClaim(service, h.runtime({ projectPath: b.workspace, sessionId: targetId }), 'deleted-during-prepare', task());
  await entered.promise;
  b.deleting.add(b.workspace);
  release.resolve();
  await assert.rejects(run, /paused: The Bot is unavailable/u);
  assert.deepEqual([b.claims, h.background, h.turns, h.bindings], [[], [], [], []]);
});

test('a routine of a Bot that was given no folder runs in the Bot\'s own, and is claimed all the same', async (t) => {
  const h = await harness(t);
  const b = botsOf(h, { folders: [{ id: 'wabc', path: join(h.directory, 'owner-repo') }] });
  const result = await runClaim(h.service, h.runtime({ projectPath: b.workspace, sessionId: targetId }), 'bot-own', task());
  assert.deepEqual(h.background.map((item) => item.ref.projectPath), [b.workspace]);
  assert.deepEqual(b.claims, [{ sessionId: result.sessionId, startedBefore: 0 }]);
});

test('a routine whose folder is not the Bot\'s any more pauses with the reason instead of running somewhere else', async (t) => {
  const h = await harness(t);
  const b = botsOf(h);
  b.chosen.set('task-1', 'wgone');
  const source = h.runtime({ projectPath: b.workspace, sessionId: targetId });
  await assert.rejects(runClaim(h.service, source, 'folder-gone', task()), /paused: The folder this routine works in is not one of the Bot's any more/);
  assert.equal(h.background.length, 0, 'nothing started, in the Bot\'s own folder or anywhere');
  assert.deepEqual(b.claims, []);
  assert.match(h.notifications.at(-1)?.body ?? '', /not one of the Bot's any more/);
  // The folder comes back, and the routine runs again where it was.
  b.extra.push({ id: 'wgone', path: join(h.directory, 'back') });
  await runClaim(h.service, source, 'folder-back', task());
  assert.deepEqual(h.background.map((item) => item.ref.projectPath), [join(h.directory, 'back')]);
});

test('a routine that targets a chat of the Bot runs where that chat works, in a folder of the Bot or its own', async (t) => {
  const h = await harness(t);
  const folder = join(h.directory, 'owner-repo');
  const b = botsOf(h, { folders: [{ id: 'wabc', path: folder }] });
  const inFolder = '22222222-3333-4444-8555-666666666666';
  b.chats.set(inFolder, folder);
  h.setResolveSource(async (ref) => ({ path: join(ref.projectPath, `${ref.sessionId}.jsonl`), mode: 'code' }));
  const source = h.runtime({ projectPath: b.workspace, sessionId: targetId });
  await runClaim(h.service, source, 'target-folder', task({ runMode: 'selected_session', targetSessionId: inFolder }));
  assert.deepEqual(h.background.map((item) => [item.ref.projectPath, item.ref.sessionId]), [[folder, inFolder]]);
  assert.deepEqual(b.claims.map((claim) => claim.sessionId), [inFolder]);
  await runClaim(h.service, source, 'target-own', task({ runMode: 'selected_session', targetSessionId: botTarget }));
  assert.equal(h.background[1]!.ref.projectPath, b.workspace, 'a chat the Bot has not put elsewhere is in its own folder');
});

test('a Bot\'s scope lists its folders for the routine to choose from, only when it has folders besides its own', async (t) => {
  const h = await harness(t);
  const alone = botsOf(h);
  assert.equal('folders' in h.service.scopes()[2]!, false);
  alone.extra.push({ id: 'wabc', path: join(h.directory, 'owner-repo'), label: 'Repo' }, { id: 'wdef', path: join(h.directory, 'notes') });
  assert.deepEqual(h.service.scopes()[2], { id: alone.workspace, label: 'Research', botId: alone.bot.botId, folders: [{ id: 'default', label: '' }, { id: 'wabc', label: 'Repo' }, { id: 'wdef', label: 'notes' }] });
});

test('the folder of a routine is chosen when it is made or changed, and forgotten with it', async (t) => {
  const h = await harness(t);
  const b = botsOf(h, { folders: [{ id: 'wabc', path: join(h.directory, 'owner-repo') }] });
  await writeCatalog(b.workspace, [task()]);
  const second = { ...task(), id: 'task-2', automation: { ...task().automation!, sessionMode: 'code' as const } };
  let made = false;
  h.setManageHook((request) => {
    if (request.action === 'create') { made = true; return [task(), second]; }
    if (request.action === 'delete') { made = false; return [task()]; }
    return made ? [task(), second] : [task()];
  });
  await h.service.manage(b.workspace, { action: 'create', automation: task().automation }, 'code', 'wabc');
  assert.deepEqual(b.chosen, new Map([['task-2', 'wabc']]), 'the routine that is new is the one that was told a folder');
  assert.deepEqual(h.service.routineFolders(b.workspace), { 'task-2': 'wabc' });
  await h.service.manage(b.workspace, { action: 'update', id: 'task-2', automation: second.automation }, 'code', 'default');
  assert.deepEqual(h.service.routineFolders(b.workspace), {}, 'the Bot\'s own folder is the one nothing is kept for');
  await h.service.manage(b.workspace, { action: 'update', id: 'task-2', automation: second.automation }, 'code', 'wabc');
  assert.deepEqual(h.service.routineFolders(b.workspace), { 'task-2': 'wabc' });
  await h.service.manage(b.workspace, { action: 'update', id: 'task-2', automation: second.automation });
  assert.deepEqual(h.service.routineFolders(b.workspace), { 'task-2': 'wabc' }, 'a change that names no folder leaves it');
  await h.service.manage(b.workspace, { action: 'delete', id: 'task-2' });
  assert.deepEqual(h.service.routineFolders(b.workspace), {}, 'the folder goes with the routine');
  assert.deepEqual(h.errors, []);
});

test('only the routines of a Bot have a folder to choose, and only one the Bot has, when made or changed', async (t) => {
  const h = await harness(t);
  const b = botsOf(h, { folders: [{ id: 'wabc', path: join(h.directory, 'owner-repo') }] });
  await assert.rejects(h.service.manage(h.project, { action: 'create', automation: task().automation }, 'code', 'wabc'), /Only the routines of a Bot/);
  await assert.rejects(h.service.manage(b.workspace, { action: 'create', automation: task().automation }, 'code', 'wnope'), /no such folder/);
  await assert.rejects(h.service.manage(b.workspace, { action: 'list' }, 'code', 'wabc'), /made or changed/);
  assert.equal(h.ensured.length, 0, 'nothing started for a request that was refused');
  assert.deepEqual(h.service.routineFolders(h.project), {}, 'a project has no folders of routines');
});

test('a routine of a Bot that is being deleted, or is gone, does not run', async (t) => {
  const h = await harness(t);
  const b = botsOf(h);
  const source = h.runtime({ projectPath: b.workspace, sessionId: targetId });
  b.deleting.add(b.workspace);
  await assert.rejects(runClaim(h.service, source, 'deleting', task()), /paused: The Bot is unavailable\./);
  b.deleting.delete(b.workspace);
  b.remove();
  await assert.rejects(runClaim(h.service, source, 'gone', task()), /paused: The Bot is unavailable\./);
  assert.equal(h.background.length, 0);
  assert.equal(h.notifications.at(-1)?.body, 'The Bot is unavailable.');
  // Another folder that is neither a project nor a Bot's is still the project that is unavailable.
  await assert.rejects(runClaim(h.service, h.runtime({ projectPath: join(h.directory, 'elsewhere'), sessionId: targetId }), 'stranger', task()), /paused: The project is unavailable\./);
});

test('a routine queued behind another one is checked again once it is its turn, and the Bot may be gone by then', async (t) => {
  const h = await harness(t);
  const b = botsOf(h);
  const source = h.runtime({ projectPath: b.workspace, sessionId: targetId });
  const entered = deferred(); const finish = deferred<string>();
  h.setExecute(async () => { entered.resolve(); return finish.promise; });
  const saved = task({ runMode: 'selected_session', targetSessionId: botTarget });
  const first = runClaim(h.service, source, 'first', saved);
  await entered.promise;
  const second = runClaim(h.service, source, 'second', saved);
  const rejected = assert.rejects(second, /The Bot is unavailable/);
  await new Promise<void>((resolve) => setImmediate(resolve));
  b.deleting.add(b.workspace);
  finish.resolve('Finished first run');
  await first; await rejected;
  assert.equal(h.turns.length, 1, 'the second run never started');
});

test('the chats a routine can target are the Bot\'s own, not the owner\'s', async (t) => {
  const h = await harness(t);
  const b = botsOf(h);
  const context = await h.service.context(b.workspace, 'code');
  assert.deepEqual(context.sessions, [{ uuid: botTarget, title: 'Bot chat' }]);
  assert.deepEqual(b.catalogCalls, [`list ${b.workspace}`]);
  assert.equal(h.ensured[0]!.ref.projectPath, b.workspace);
  await h.service.manage(b.workspace, { action: 'create', automation: task({ runMode: 'selected_session', targetSessionId: botTarget }).automation });
  assert.ok(b.catalogCalls.includes(`find ${b.workspace} ${botTarget}`), 'a target is looked up in the Bot\'s catalog');
  await assert.rejects(h.service.manage(b.workspace, { action: 'create', automation: task({ runMode: 'selected_session', targetSessionId: targetId }).automation }), /target chat is unavailable/, 'a chat of the owner\'s is not the Bot\'s');
  // And a project\'s routine still looks in the owner\'s catalog.
  await h.service.manage(h.project, { action: 'create', automation: task({ runMode: 'selected_session', targetSessionId: targetId }).automation });
  assert.ok(!b.catalogCalls.some((call) => call.includes(h.project)));
});

test('the tasks of a Bot are never kept for an unavailable project, whether the Bot is there or not', async (t) => {
  const h = await harness(t);
  const b = botsOf(h);
  h.setManaged([task()]);
  await h.service.manage(b.workspace, { action: 'create', automation: task().automation });
  await h.service.manage(h.project, { action: 'create', automation: task().automation });
  const cacheFile = join(h.directory, 'scheduled-scopes.json');
  const cached = JSON.parse(await readFile(cacheFile, 'utf8')) as { path: string }[];
  assert.deepEqual(cached.map((row) => row.path), [h.project], 'only the project is remembered');
  h.projects.delete(h.project);
  b.deleting.add(b.workspace);
  assert.deepEqual(h.service.scopes().filter((scope) => scope.unavailable).map((scope) => scope.id), [h.project], 'the Bot is not listed as an unavailable project');
  b.remove();
  assert.deepEqual(h.service.scopes().filter((scope) => scope.unavailable).map((scope) => scope.id), [h.project]);
});

test('an entry kept for the folder of a Bot is never offered as an unavailable project, and is dropped when the Bot is released', async (t) => {
  const h = await harness(t);
  const b = botsOf(h);
  const cacheFile = join(h.directory, 'scheduled-scopes.json');
  await writeFile(cacheFile, JSON.stringify([{ path: b.workspace, label: 'workspace', jobs: [task()] }, { path: h.project, label: 'project', jobs: [task()] }]));
  const service = h.createService();
  t.after(() => service.dispose());
  service.attachBots(b.api);
  h.projects.delete(h.project);
  b.remove();
  assert.deepEqual(service.scopes().filter((scope) => scope.unavailable).map((scope) => scope.id), [h.project]);
  service.releaseScope(b.workspace);
  const cachedPaths = async () => (JSON.parse(await readFile(cacheFile, 'utf8')) as { path: string }[]).map(row => row.path);
  await until(async () => !(await cachedPaths()).includes(b.workspace));
  assert.deepEqual(await cachedPaths(), [h.project], 'what was kept for the project is kept');
});

test('releasing a scope lets go of its controller at once, and the scheduler may start another when the scope is listed again', async (t) => {
  const h = await harness(t);
  const b = botsOf(h);
  h.setManaged([task()]);
  await writeCatalog(b.workspace, [task()]);
  await h.service.manage(b.workspace, { action: 'list' });
  assert.equal(h.leases.length, 1);
  assert.equal(h.leases[0]!.released, false, 'an active routine keeps the controller');
  h.service.releaseScope(b.workspace);
  assert.equal(h.leases[0]!.released, true);
  h.service.releaseScope(b.workspace);
  h.service.releaseScope(join(h.directory, 'never-seen'));
  assert.equal(h.leases.length, 1, 'releasing what is not held is harmless');
  await h.service.manage(b.workspace, { action: 'list' });
  assert.equal(h.leases.length, 2);
  assert.equal(h.leases[1]!.released, false);
});

test('without Bots attached the scheduler is what it was: projects only, and a Bot\'s folder is just an unknown path', async (t) => {
  const h = await harness(t);
  assert.deepEqual(h.service.scopes().map((scope) => scope.id), ['global', h.project]);
  assert.throws(() => h.service.resolveScope(join(h.directory, 'bots', 'Bot0000000000000000001', 'workspace')), /Project is unavailable/);
});

// ---- Waking up ----

test('the computer waking up before the scheduler has started does nothing', async (t) => {
  const h = await harness(t);
  await writeCatalog(h.project, [{ automation: { status: 'active' } }]);
  h.service.wake();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(h.leases.length, 0, 'nothing was looked at');
  assert.equal(h.ensured.length, 0);
  assert.deepEqual(h.errors, []);
});

test('the computer waking up makes the scheduler look at the routines at once, not at its next tick', async (t) => {
  const h = await harness(t);
  h.service.start();
  await h.service.sync();
  assert.equal(h.leases.length, 0);
  // What happened during the sleep: a routine of the project was found in its catalog.
  await writeCatalog(h.project, [{ automation: { status: 'active' } }]);
  h.service.wake();
  await h.service.sync();
  assert.equal(h.leases.length, 1, 'the sync that waking began has run');
  assert.equal(h.leases[0]!.ref.projectPath, h.project);
  assert.deepEqual(h.errors, []);
});

test('a sync that waking began and that fails goes to the reporter the tick uses', async (t) => {
  const h = await harness(t);
  h.service.start();
  await h.service.sync();
  (h.service as unknown as { sync(): Promise<void> }).sync = () => Promise.reject(new Error('the catalog cannot be read'));
  h.service.wake();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(h.errors.map(String), ['Error: the catalog cannot be read']);
});

test('the computer waking up after the scheduler was closed does nothing', async (t) => {
  const h = await harness(t);
  h.service.start();
  await h.service.sync();
  h.service.dispose();
  await writeCatalog(h.project, [{ automation: { status: 'active' } }]);
  h.service.wake();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(h.leases.length, 0);
  assert.deepEqual(h.errors, []);
});

// ---- Keeping the computer awake for the routines of Bots ----

/** A scheduler that keeps the computer awake as the owner has asked, a Bot, and a clock the test moves. */
function awakeScheduler(h: Awaited<ReturnType<typeof harness>>, t: TestContext, options: { enabled?: boolean } = {}) {
  const awake = awakeFixture(options.enabled ?? true);
  const clock = { time: 1_800_000_000_000 };
  const service = h.createService({ keepAwake: awake.keepAwake, now: () => clock.time });
  t.after(() => service.dispose());
  const b = botsOf(h);
  service.attachBots(b.api);
  return { ...awake, clock, service, b };
}

/** The Bot has a routine that runs next at `next`, and the scheduler looks. */
async function lookWhenNext(s: ReturnType<typeof awakeScheduler>, h: Awaited<ReturnType<typeof harness>>, next: number | undefined, patch: Partial<CronAutomationDto> = {}): Promise<void> {
  await writeCatalog(s.b.workspace, [{ automation: { status: 'active' } }]);
  h.setManaged([{ ...task(patch), ...(next !== undefined ? { next_run_at: next } : {}) }]);
  await s.service.sync();
}

test('a routine of a Bot keeps the computer awake while it runs, and one of the owner\'s does not', async (t) => {
  const h = await harness(t);
  const s = awakeScheduler(h, t);
  const entered = deferred(); const finish = deferred<string>();
  h.setExecute(async () => { entered.resolve(); return finish.promise; });
  const running = runClaim(s.service, h.runtime({ projectPath: s.b.workspace, sessionId: targetId }), 'bot-run', task());
  await entered.promise;
  assert.deepEqual(s.log, ['start 41']);
  finish.resolve('Done');
  await running;
  assert.deepEqual(s.log, ['start 41', 'stop 41']);

  await runClaim(s.service, h.source, 'owner-run', task());
  assert.deepEqual(s.log, ['start 41', 'stop 41'], 'the owner\'s own routine asked nothing');
});

test('a routine of a Bot that fails lets the computer sleep again', async (t) => {
  const h = await harness(t);
  const s = awakeScheduler(h, t);
  h.setExecute(async () => { throw new Error('interrupted: The session was lost.'); });
  await assert.rejects(runClaim(s.service, h.runtime({ projectPath: s.b.workspace, sessionId: targetId }), 'bot-run', task()), /session was lost/);
  assert.deepEqual(s.log, ['start 41', 'stop 41']);
});

test('a routine of a Bot that is being deleted, or is gone, does not run and keeps nothing awake', async (t) => {
  const h = await harness(t);
  const s = awakeScheduler(h, t);
  s.b.deleting.add(s.b.workspace);
  await assert.rejects(runClaim(s.service, h.runtime({ projectPath: s.b.workspace, sessionId: targetId }), 'deleting', task()), /The Bot is unavailable/);
  assert.deepEqual(s.log, []);
});

test('the computer is kept awake from ten minutes before a routine of a Bot is due, to the moment it is run', async (t) => {
  const h = await harness(t);
  const s = awakeScheduler(h, t);
  const due = s.clock.time + 3 * 60 * 60_000;
  assert.equal(DUE_SOON_MS, 10 * 60_000);

  s.clock.time = due - DUE_SOON_MS - 1;
  await lookWhenNext(s, h, due);
  assert.deepEqual(s.log, [], 'not yet: a millisecond more than ten minutes');

  s.clock.time = due - DUE_SOON_MS;
  await s.service.sync();
  assert.deepEqual(s.log, ['start 41'], 'ten minutes exactly is soon enough');

  s.clock.time = due - 1_000;
  await s.service.sync();
  await s.service.sync();
  assert.deepEqual(s.log, ['start 41'], 'looking again changes nothing');

  // It runs: the run holds the computer from here on, and the next one is tomorrow.
  s.clock.time = due + 5_000;
  h.setManaged([{ ...task(), next_run_at: due + 24 * 60 * 60_000 }]);
  await s.service.sync();
  assert.deepEqual(s.log, ['start 41', 'stop 41']);
});

test('a routine that is overdue, waiting to be claimed, counts as due', async (t) => {
  const h = await harness(t);
  const s = awakeScheduler(h, t);
  await lookWhenNext(s, h, s.clock.time - 45 * 60_000);
  assert.deepEqual(s.log, ['start 41']);
});

test('routines that will not run, and routines of the owner\'s, keep nothing awake', async (t) => {
  const h = await harness(t);
  const s = awakeScheduler(h, t);
  const soon = s.clock.time + 60_000;
  await lookWhenNext(s, h, soon, { status: 'paused' });
  assert.deepEqual(s.log, [], 'a paused routine');
  await lookWhenNext(s, h, undefined);
  assert.deepEqual(s.log, [], 'a routine with no next time, such as one that has run for the last time');
  // The same due time, in a project.
  h.setManaged([{ ...task(), next_run_at: soon }]);
  await writeCatalog(s.b.workspace, []);
  await writeCatalog(h.project, [{ automation: { status: 'active' } }]);
  await s.service.sync();
  assert.deepEqual(s.log, [], 'a routine of the owner\'s');
});

test('one routine soon due is enough, and the computer sleeps again when none is', async (t) => {
  const h = await harness(t);
  const s = awakeScheduler(h, t);
  const now = s.clock.time;
  await writeCatalog(s.b.workspace, [{ automation: { status: 'active' } }]);
  h.setManaged([{ ...task(), id: 'later', next_run_at: now + 5 * 60 * 60_000 }, { ...task(), id: 'soon', next_run_at: now + 4 * 60_000 }]);
  await s.service.sync();
  assert.deepEqual(s.log, ['start 41']);
  h.setManaged([{ ...task(), id: 'later', next_run_at: now + 5 * 60 * 60_000 }]);
  await s.service.sync();
  assert.deepEqual(s.log, ['start 41', 'stop 41']);
});

test('a catalog that cannot be read, or a Bot that is gone, ends the wait rather than extending it', async (t) => {
  const h = await harness(t);
  const s = awakeScheduler(h, t);
  await lookWhenNext(s, h, s.clock.time + 60_000);
  assert.deepEqual(s.log, ['start 41']);
  await writeFile(join(s.b.workspace, '.lingxi', 'scheduled_tasks.json'), '{ this is not json');
  await s.service.sync();
  assert.deepEqual(s.log, ['start 41', 'stop 41']);
  assert.equal(h.errors.length, 1, 'and the reason was reported');

  await lookWhenNext(s, h, s.clock.time + 60_000);
  assert.deepEqual(s.log, ['start 41', 'stop 41', 'start 42']);
  s.b.deleting.add(s.b.workspace);
  await s.service.sync();
  assert.deepEqual(s.log, ['start 41', 'stop 41', 'start 42', 'stop 42']);
});

test('waking is when the clock shows a routine of a Bot has become due, and the computer is held for it', async (t) => {
  const h = await harness(t);
  const s = awakeScheduler(h, t);
  await writeCatalog(s.b.workspace, [{ automation: { status: 'active' } }]);
  const due = s.clock.time + 2 * 60 * 60_000;
  h.setManaged([{ ...task(), next_run_at: due }]);
  s.service.start();
  await s.service.sync();
  assert.deepEqual(s.log, []);
  // The computer slept through two hours; its first words on waking are the clock.
  s.clock.time = due + 60_000;
  s.service.wake();
  await s.service.sync();
  assert.deepEqual(s.log, ['start 41']);
});

test('closing the scheduler lets the computer sleep, and a look that was under way takes no hold afterwards', async (t) => {
  const h = await harness(t);
  const s = awakeScheduler(h, t);
  await lookWhenNext(s, h, s.clock.time + 60_000);
  assert.deepEqual(s.log, ['start 41']);
  s.service.dispose();
  assert.deepEqual(s.log, ['start 41', 'stop 41']);
  s.service.dispose();
  assert.deepEqual(s.log, ['start 41', 'stop 41'], 'closing twice lets go once');

  // A look that is in the middle of listing the routines when the scheduler is closed.
  const other = h.createService({ keepAwake: s.keepAwake, now: () => s.clock.time });
  t.after(() => other.dispose());
  other.attachBots(s.b.api);
  h.setManaged([{ ...task(), next_run_at: s.clock.time + 60_000 }]);
  const request = h.requests.push.bind(h.requests);
  h.requests.push = (...items) => { other.dispose(); return request(...items); };
  await other.sync();
  assert.deepEqual(s.log, ['start 41', 'stop 41'], 'it held nothing');
});

test('nothing is asked of the computer when the owner has not asked for it', async (t) => {
  const h = await harness(t);
  const s = awakeScheduler(h, t, { enabled: false });
  await lookWhenNext(s, h, s.clock.time + 60_000);
  h.setExecute(async () => 'Done');
  await runClaim(s.service, h.runtime({ projectPath: s.b.workspace, sessionId: targetId }), 'bot-run', task());
  assert.deepEqual(s.log, []);
});


test('ordinary Global targets keep their logical owner after cd into a project', async t => {
  const h = await harness(t);
  const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const exact = `/captured/${id}.jsonl`;
  h.owners.set(id, { sessionId: id, projectId: null, projectPath: h.ordinaryGlobal, mode: 'chat' });
  h.catalogRows.set(h.ordinaryGlobal, [{ uuid: id, title: 'Ordinary Global', mode: 'chat', path: exact }]);
  assert.deepEqual((await h.service.context('global', 'chat')).sessions, [{ uuid: id, title: 'Ordinary Global' }]);
  h.owners.set(id, { ...h.owners.get(id)!, projectPath: h.project });
  h.catalogRows.set(h.project, [{ uuid: id, title: 'Moved Global', mode: 'chat', path: exact }]);
  assert.deepEqual((await h.service.context(h.project, 'chat')).sessions, []);
  assert.deepEqual((await h.service.context('global', 'chat')).sessions, [{ uuid: id, title: 'Moved Global' }]);
  assert.deepEqual((await h.service.context('global', 'code')).sessions, []);
  await assert.rejects(h.service.manage(h.project, { action: 'create', automation: task({ runMode: 'selected_session', targetSessionId: id }).automation }, 'chat'), /another scope/);
  await h.service.manage('global', { action: 'create', automation: task({ runMode: 'selected_session', targetSessionId: id }).automation }, 'chat');
  const captured = h.requests.at(-1)!.automation!;
  assert.equal(captured.targetSessionMode, 'chat');
  assert.equal(captured.targetSessionTranscriptPath, exact);
  assert.equal(captured.targetSessionScopeKey, 'global');
  await runClaim(h.service, h.globalSource, 'global-existing', task(captured));
  assert.equal(h.background.at(-1)!.ref.projectPath, h.project);
  assert.equal(h.background.at(-1)!.ref.mode, 'chat');
  assert.equal(h.background.at(-1)!.transcriptPath, exact);
});

test('saving a target rejects a mode conflict and a relocated owner during source lookup', async t => {
  const h = await harness(t);
  const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const owner = { sessionId: id, projectId: null, projectPath: h.ordinaryGlobal, mode: 'chat' as const };
  h.owners.set(id, owner);
  h.catalogRows.set(h.ordinaryGlobal, [{ uuid: id, title: 'Global', mode: 'chat', path: `/captured/${id}.jsonl` }]);
  const request = { action: 'create' as const, automation: task({ runMode: 'selected_session', targetSessionId: id }).automation };
  await assert.rejects(h.service.manage('global', request, 'code'), /another conversation space/);
  h.setResolveSource(async () => {
    h.owners.set(id, { ...owner, projectPath: h.project });
    return { mode: 'chat', path: `/captured/${id}.jsonl` };
  });
  await assert.rejects(h.service.manage('global', request, 'chat'), /owner changed/);
  assert.equal(h.requests.length, 0);
});

for (const runMode of ['new_session', 'task_session', 'selected_session'] as const) {
  test(`editing a Code ${runMode} task from Chat preserves its captured mode`, async t => {
    const h = await harness(t);
    h.owners.set(targetId, { projectPath: h.ordinaryGlobal, projectId: null, sessionId: targetId, mode: 'code' });
    h.catalogRows.set(h.ordinaryGlobal, [{ uuid: targetId, title: 'Code target', mode: 'code' }]);
    const saved = task({ runMode, sessionMode: 'code', sessionScopeKey: 'global',
      ...(runMode === 'selected_session' ? { targetSessionId: targetId,
        targetSessionTranscriptPath: join(h.ordinaryGlobal, `${targetId}.jsonl`), targetSessionMode: 'code', targetSessionScopeKey: 'global' } : {}),
      ...(runMode === 'task_session' ? { ownedSessionId: targetId,
        ownedSessionTranscriptPath: join(h.ordinaryGlobal, `${targetId}.jsonl`), ownedSessionMode: 'code', ownedSessionScopeKey: 'global' } : {}) });
    h.setManaged([saved]);
    const form = task({ runMode, ...(runMode === 'selected_session' ? { targetSessionId: targetId } : {}) }).automation!;
    await h.service.manage('global', { action: 'update', id: saved.id, prompt: '# Renamed\n\nSame task', automation: form }, 'chat');
    const request = h.requests.find(request => request.action === 'update')!;
    assert.equal(runMode === 'selected_session' ? request.automation?.targetSessionMode : request.automation?.sessionMode, 'code');
    assert.equal(request.automation?.targetSessionTranscriptPath, runMode === 'selected_session' ? join(h.ordinaryGlobal, `${targetId}.jsonl`) : undefined);
  });
}

test('a new-session run bound before cancellation leaves an openable durable source', async t => {
  const h = await harness(t);
  h.setPrepareTarget(async (ref, durableAnchor) => {
    assert.equal(durableAnchor, 'Morning brief');
    h.catalogRows.set(ref.projectPath, [{ uuid: ref.sessionId, title: 'Cancelled run', mode: ref.mode,
      path: `/sessions/${ref.sessionId}.jsonl`, empty_session: true }]);
  });
  h.setCheckBinding(async id => { assert.equal(h.catalogRows.get(h.project)?.[0].uuid, id); });
  h.setAfterBinding(async () => { throw new Error('cancelled: after bind'); });
  await assert.rejects(runClaim(h.service, h.source, 'new-cancelled', task({ runMode: 'new_session', notificationPolicy: 'none' })), /after bind/);
  assert.equal(h.bindings.length, 1);
  const source = await (h.service as any).validateTarget(h.project, h.bindings[0].sessionId);
  assert.equal(source.mode, 'code');
  assert.equal(source.path, `/sessions/${h.bindings[0].sessionId}.jsonl`);
});

test('Dataset v2 normal scheduled occurrence writes its approved summary', { skip: !hasDatasetFixture }, async t => {
  const staging = await datasetExecutorFixture(t, 'nativeSchedule');
  const h = await harness(t);
  const service = h.createService({ datasetTasks: () => staging.hooks });
  t.after(() => service.dispose());
  await runClaim(service, h.source, staging.runId, task({ notificationPolicy: 'none' }));
  await staging.assertOutput('A completed summary');
});

test('notification receipts reject corrupt input and failed reservations never leak into later writes', async t => {
  const h = await harness(t);
  const path = join(h.directory, 'scheduled-notification-receipts.json');
  const send = (key: string, service = h.service) => (service as any).notifyOnce(key, 'summary', key);
  for (const malformed of ['{', '[1]', 'null']) {
    await writeFile(path, malformed);
    await send('corrupt');
    assert.equal(await readFile(path, 'utf8'), malformed);
  }
  assert.equal(h.errors.length, 3);
  await writeFile(path, '["old"]');
  await send('old');
  await rm(path);
  await mkdir(path);
  await send('A');
  assert.equal(h.errors.length, 4);
  assert.equal(h.notifications.length, 0);
  await rm(path, { recursive: true });
  await send('B');
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), ['old', 'B']);
  await Promise.all([send('A'), send('A')]);
  const restart = h.createService();
  t.after(() => restart.dispose());
  await send('A', restart);
  assert.deepEqual(h.notifications.map(n => n.body), ['B', 'A']);
  assert.deepEqual((await readdir(h.directory)).filter(name => name.endsWith('.tmp')), []);
});

test('a refused notification with failed rollback is repaired before the next reservation', async t => {
  const h = await harness(t);
  const file = join(h.directory, 'scheduled-notification-receipts.json');
  const { mkdirSync, unlinkSync } = await import('node:fs');
  const seen: string[] = [];
  const send = (key: string) => (h.service as any).notifyOnce(key, 'summary', key);
  (h.service as any).notify = () => {
    unlinkSync(file);
    mkdirSync(file);
    return false;
  };
  await send('refused');
  assert.match(String(h.errors[0]), /rollback pending/);
  await rm(file, { recursive: true });
  (h.service as any).notify = (_title: string, body: string) => { seen.push(body); return true; };
  await send('other');
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), ['other']);
  await send('refused');
  assert.deepEqual(seen, ['other', 'refused']);
  assert.equal(h.turns.length, 0);
});

test('ten unchanged workspaces share a scope write and a failed write remains dirty', async t => {
  const h = await harness(t);
  for (let i = 0; i < 9; i++) h.projects.add(join(h.directory, 'extra-' + i));
  for (const scope of h.projects) await writeCatalog(scope, [task()]);
  h.setManageHook(() => [task()]);
  const service = h.service as any;
  const persist = service.persistCache.bind(service);
  let writes = 0;
  service.persistCache = () => { writes++; return persist(); };
  await h.service.sync();
  await h.service.sync();
  assert.equal(writes, 1);
  const file = join(h.directory, 'scheduled-scopes.json');
  assert.equal(JSON.parse(await readFile(file, 'utf8')).length, 10);
  await rm(file);
  await mkdir(file);
  h.setManageHook(() => [{ ...task(), prompt: 'changed' }]);
  await h.service.sync();
  assert.equal(h.errors.length, 1);
  await rm(file, { recursive: true });
  await h.service.sync();
  await h.service.sync();
  assert.equal(writes, 3);
  assert.ok(JSON.parse(await readFile(file, 'utf8')).every((s: any) => s.jobs[0].prompt === 'changed'));
});

test('one sync parses an unchanged paused catalog once and rereads a runtime replacement before retention', async t => {
  const h = await harness(t);
  const paused = task({ status: 'paused' });
  await writeCatalog(h.project, [paused]);
  const parse = t.mock.method(JSON, 'parse');
  await h.service.sync();
  const reads = parse.mock.calls.filter(c => c.arguments[0] === JSON.stringify({ tasks: [paused] }));
  parse.mock.restore();
  assert.equal(reads.length, 1);
  const { writeFileSync } = await import('node:fs');
  await writeCatalog(h.project, [task()]);
  h.setManageHook(request => {
    if (request.action !== 'list') return [];
    const runs = Array.from({ length: 501 }, (_, i) => ({ id: 'new-' + i, taskId: 'task-1', scheduledAt: i,
      finishedAt: i, status: 'succeeded', model: 'openai/test-model', reasoning: { type: 'automatic' } }));
    writeFileSync(join(h.project, '.lingxi', 'scheduled_tasks.json'), JSON.stringify({ tasks: [task({ runs } as any)] }));
    return [];
  });
  await h.service.sync();
  const prune = h.requests.filter(request => request.action === 'prune_history');
  assert.deepEqual(prune.map(request => request.automation?.runs?.map(run => run.id)), [['new-0']]);
});
