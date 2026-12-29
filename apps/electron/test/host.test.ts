import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CH_BRIDGE_RESTART,
  CH_PROJECT_SESSIONS_LIST,
  CH_SESSION_CLEAR,
  CH_SETTINGS_UPDATE,
  CH_WORKSPACE_FILE_PREVIEW,
  HostController,
  readWorkspaceFilePreview,
} from '../src/main/host';
import { DiagnosticBuffer } from '../src/main/host-utils';
import { SettingsStore } from '../src/main/settings';
import { CH_PROVIDER_ACCOUNTS, CH_PROVIDER_ACCOUNTS_CANCEL, CH_PROVIDER_IDENTITIES, CH_PROVIDER_SIGN_IN_PROGRESS, type ProviderSignInProgress } from '../src/shared/providerAccounts';
import { CH_PROJECT_OPEN } from '../src/shared/conversationSpaces';
import { audioConfigurationDefaults } from '../src/shared/generatedAudioConfiguration';

function deferred<T = void>(): { promise: Promise<T>; resolve(value?: T): void; reject(error: unknown): void } {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (error: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return { promise, resolve: (value?: T) => resolvePromise(value as T), reject: rejectPromise };
}

function fakeConversationSpaces() {
  return { snapshot: () => ({ activeMode: 'chat', projects: {}, sessions: [],
    navigation: { chat: { projectId: null }, code: { projectId: null } }, globalWorkspaces: { chat: '/global/chat', code: '/global/code' } }),
    find: () => undefined };
}

test('Host disposal keeps credential publication available until account cleanup settles', async () => {
  for (const failed of [false, true]) {
    const drain = deferred();
    const catalogDrain = deferred();
    let disposed = false;
    let published = false;
    const catalog = {
      dispose: () => { disposed = true; return catalogDrain.promise; },
      publishProviderAccountCredentialVersion: async () => {
        assert.equal(disposed, false, 'an admitted credential write must retain its metadata helper');
        published = true;
      },
    };
    const host = new HostController({} as any, {} as any, new DiagnosticBuffer(), catalog as any,
      { handle: () => {}, removeHandler: () => {} } as any);
    let stopped = false;
    const stopping = host.dispose(drain.promise).then(() => { stopped = true; });
    assert.equal(disposed, false);
    await catalog.publishProviderAccountCredentialVersion();
    if (failed) drain.reject(new Error('account cleanup failed after publication'));
    else drain.resolve();
    await drain.promise.catch(() => {});
    assert.equal(published, true);
    assert.equal(disposed, true, 'the helper is retired after either cleanup outcome');
    assert.equal(stopped, false, 'host disposal still waits for the catalog to drain');
    catalogDrain.resolve();
    await stopping;
  }
});

test('workspace preview is bounded UTF-8 and rejects traversal, binary content, and symlinks', () => {
  const projectDirectory = mkdtempSync(join(tmpdir(), 'lingxi-preview-project-'));
  const outsideDirectory = mkdtempSync(join(tmpdir(), 'lingxi-preview-outside-'));
  const project = realpathSync.native(projectDirectory);
  try {
    mkdirSync(join(project, 'src'));
    writeFileSync(join(project, 'src', 'app.ts'), 'export const answer = 42;\n');
    assert.deepEqual(readWorkspaceFilePreview(project, 'src/app.ts'), {
      kind: 'text',
      path: 'src/app.ts',
      size: 26,
      content: 'export const answer = 42;\n',
      truncated: false,
    });

    writeFileSync(join(project, 'invalid.bin'), Buffer.from([0x61, 0xff, 0x62]));
    assert.equal(readWorkspaceFilePreview(project, 'invalid.bin').kind, 'binary');
    writeFileSync(join(project, 'controls.bin'), Buffer.from([0, 1, 2, 3, 4, 5]));
    assert.equal(readWorkspaceFilePreview(project, 'controls.bin').kind, 'binary');

    const cap = 512 * 1024;
    writeFileSync(join(project, 'large.txt'), Buffer.concat([
      Buffer.alloc(cap - 1, 'a'),
      Buffer.from('😀tail'),
    ]));
    const large = readWorkspaceFilePreview(project, 'large.txt');
    assert.equal(large.kind, 'text');
    assert.equal(large.truncated, true);
    assert.equal(large.content?.length, cap - 1);

    writeFileSync(join(outsideDirectory, 'secret.txt'), 'outside');
    if (process.platform !== 'win32') {
      symlinkSync(join(outsideDirectory, 'secret.txt'), join(project, 'linked.txt'));
      symlinkSync(outsideDirectory, join(project, 'linked-dir'));
      assert.throws(() => readWorkspaceFilePreview(project, 'linked.txt'), /symlink/);
      assert.throws(() => readWorkspaceFilePreview(project, 'linked-dir/secret.txt'), /symlink/);
    }
    assert.throws(() => readWorkspaceFilePreview(project, '../secret.txt'), /traversal|outside/);
    assert.throws(() => readWorkspaceFilePreview(project, join(outsideDirectory, 'secret.txt')), /relative/);
    assert.throws(() => readWorkspaceFilePreview(project, 'bad\0path'), /invalid/);
  } finally {
    rmSync(projectDirectory, { recursive: true, force: true });
    rmSync(outsideDirectory, { recursive: true, force: true });
  }
});

test('workspace preview IPC is fenced to the exact active session and its project', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'lingxi-preview-ipc-settings-'));
  const projectDirectory = mkdtempSync(join(tmpdir(), 'lingxi-preview-ipc-project-'));
  const project = realpathSync.native(projectDirectory);
  const sessionId = '11111111-2222-4333-8444-555555555555';
  const otherSessionId = '22222222-3333-4444-8555-666666666666';
  writeFileSync(join(project, 'readme.txt'), 'hello');
  const settings = new SettingsStore(userData);
  settings.addProject(project);
  settings.activateProject(project);
  settings.setActiveSession({ projectPath: project, sessionId: otherSessionId });
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const ipc = {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => { handlers.set(channel, handler); },
    removeHandler: (channel: string) => { handlers.delete(channel); },
  };
  const bridge = {
    registerIpc: () => undefined,
    registerWindow: () => undefined,
    runtimeSummaries: [],
    isProjectClosing: () => false,
    get: (requested: string) => requested === sessionId
      ? { projectPath: project, connectionState: { status: 'connected' as const } }
      : undefined,
  };
  const host = new HostController(settings, bridge as any, new DiagnosticBuffer(), undefined, ipc as any);
  const frame = { url: 'http://127.0.0.1:4242' };
  const sender = { mainFrame: frame, isDestroyed: () => false, once: () => undefined, removeListener: () => undefined };
  host.registerWindow(sender as any, frame.url);
  host.registerIpc();
  const preview = handlers.get(CH_WORKSPACE_FILE_PREVIEW);
  assert.ok(preview);
  const event = { sender, senderFrame: frame };

  try {
    await assert.rejects(() => Promise.resolve(preview!(event, sessionId, 'readme.txt')), /not active/);
    settings.setActiveSession({ projectPath: project, sessionId });
    assert.equal((await preview!(event, sessionId, 'readme.txt') as { content?: string }).content, 'hello');
  } finally {
    host.dispose();
    rmSync(userData, { recursive: true, force: true });
    rmSync(projectDirectory, { recursive: true, force: true });
  }
});

test('bridge restart IPC re-checks session ownership and active work at execution time', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'lingxi-restart-ipc-settings-'));
  const projectDirectory = mkdtempSync(join(tmpdir(), 'lingxi-restart-ipc-project-'));
  const project = realpathSync.native(projectDirectory);
  const sessionId = '11111111-2222-4333-8444-555555555555';
  const otherSessionId = '22222222-3333-4444-8555-666666666666';
  const settings = new SettingsStore(userData);
  settings.addProject(project);
  settings.activateProject(project);
  settings.setActiveSession({ projectPath: project, sessionId });

  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const ipc = {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => { handlers.set(channel, handler); },
    removeHandler: (channel: string) => { handlers.delete(channel); },
  };
  const runtime = {
    projectPath: project,
    connectionState: { status: 'connected' as const },
    turnActive: false,
    pendingInteractions: 0,
  };
  let runtimeOpen = true;
  let restartCalls = 0;
  const bridge = {
    registerIpc: () => undefined,
    registerWindow: () => undefined,
    get: (requestedSessionId: string) => runtimeOpen && requestedSessionId === sessionId ? runtime : undefined,
    hasActiveWork: () => runtime.turnActive || runtime.pendingInteractions > 0,
    restart: async (_ref: unknown, beforeRestart?: () => void) => {
      // Simulate work arriving after the handler's first check but before the
      // manager's queued restart starts.
      runtime.turnActive = true;
      beforeRestart?.();
      restartCalls += 1;
    },
  };
  const host = new HostController(settings, bridge as any, new DiagnosticBuffer(), undefined, ipc as any);
  const frame = { url: 'http://127.0.0.1:4242' };
  const sender = {
    mainFrame: frame,
    isDestroyed: () => false,
    once: () => undefined,
    removeListener: () => undefined,
  };
  host.registerWindow(sender as any, frame.url);
  host.registerIpc();
  const restart = handlers.get(CH_BRIDGE_RESTART);
  assert.ok(restart);
  const event = { sender, senderFrame: frame };

  try {
    await assert.rejects(
      () => Promise.resolve(restart!(event, sessionId)),
      /cancel active turns and pending interactions/,
    );
    assert.equal(restartCalls, 0);

    runtime.turnActive = false;
    settings.setActiveSession({ projectPath: project, sessionId: otherSessionId });
    await assert.rejects(
      () => Promise.resolve(restart!(event, sessionId)),
      /no longer active/,
    );
    assert.equal(restartCalls, 0);

    settings.setActiveSession({ projectPath: project, sessionId });
    runtimeOpen = false;
    await assert.rejects(
      () => Promise.resolve(restart!(event, sessionId)),
      /session runtime is not open/,
    );
    assert.equal(restartCalls, 0);
  } finally {
    host.dispose();
    rmSync(userData, { recursive: true, force: true });
    rmSync(projectDirectory, { recursive: true, force: true });
  }
});

test('session clear uses dedicated IPC and re-checks active work plus pending interactions', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'lingxi-clear-session-settings-'));
  const projectDirectory = mkdtempSync(join(tmpdir(), 'lingxi-clear-session-project-'));
  const project = realpathSync.native(projectDirectory);
  const sessionId = '11111111-2222-4333-8444-555555555555';
  const replacementId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const settings = new SettingsStore(userData);
  settings.addProject(project);
  settings.activateProject(project);
  await settings.conversationSpaces.register({ projectPath: project, projectId: project, sessionId, mode: 'code' });
  await settings.conversationSpaces.setMode('code');
  settings.setActiveSession({ projectPath: project, sessionId });
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const ipc = {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => { handlers.set(channel, handler); },
    removeHandler: (channel: string) => { handlers.delete(channel); },
  };
  const runtime = { pendingInteractions: 0, pendingAskUserQuestions: [] as unknown[] };
  let activeWork = true;
  let closeCalls = 0;
  let newCalls = 0;
  const bridge = {
    registerIpc: () => undefined,
    registerWindow: () => undefined,
    get: (requestedSessionId: string) => requestedSessionId === sessionId ? runtime : undefined,
    hasActiveWork: (projectPath: string) => projectPath === project && activeWork,
    closeSession: async () => { closeCalls += 1; },
    newSession: async () => {
      newCalls += 1;
      return { projectPath: project, sessionId: replacementId };
    },
  };
  const host = new HostController(settings, bridge as any, new DiagnosticBuffer(), undefined, ipc as any);
  const frame = { url: 'http://127.0.0.1:4242' };
  const sender = { mainFrame: frame, isDestroyed: () => false, once: () => undefined, removeListener: () => undefined };
  host.registerWindow(sender as any, frame.url);
  host.registerIpc();
  const clear = handlers.get(CH_SESSION_CLEAR);
  assert.ok(clear);
  const event = { sender, senderFrame: frame };

  try {
    await assert.rejects(() => Promise.resolve(clear!(event, sessionId)), /cancel the active turn/);
    activeWork = false;
    runtime.pendingInteractions = 1;
    await assert.rejects(() => Promise.resolve(clear!(event, sessionId)), /resolve pending interactions/);
    runtime.pendingInteractions = 0;
    runtime.pendingAskUserQuestions = [{}];
    await assert.rejects(() => Promise.resolve(clear!(event, sessionId)), /resolve pending interactions/);
    runtime.pendingAskUserQuestions = [];
    await clear!(event, sessionId);

    assert.equal(closeCalls, 1);
    assert.equal(newCalls, 1);
    assert.deepEqual(settings.getPublic().activeSession, { projectPath: project, projectId: project, sessionId: replacementId, mode: 'code' });
  } finally {
    host.dispose();
    rmSync(userData, { recursive: true, force: true });
    rmSync(projectDirectory, { recursive: true, force: true });
  }
});

test('session clear accepts Claude Code name syntax and labels the session being left', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'lingxi-clear-named-settings-'));
  const projectDirectory = mkdtempSync(join(tmpdir(), 'lingxi-clear-named-project-'));
  const project = realpathSync.native(projectDirectory);
  const sessionId = '11111111-2222-4333-8444-555555555555';
  const replacementId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const transcriptPath = join(project, `${sessionId}.jsonl`);
  writeFileSync(transcriptPath, '{"type":"user"}\n');
  const row = {
    uuid: sessionId,
    title: 'old title',
    modified_rfc3339: '2026-09-22T00:00:00Z',
    message_count: 1,
    mode: 'code',
    path: transcriptPath,
    empty_session: false,
  };
  const settings = new SettingsStore(userData);
  settings.addProject(project);
  settings.activateProject(project);
  await settings.conversationSpaces.register({ projectPath: project, projectId: project, sessionId, mode: 'code' });
  await settings.conversationSpaces.setMode('code');
  settings.setActiveSession({ projectPath: project, sessionId });
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const ipc = {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => { handlers.set(channel, handler); },
    removeHandler: (channel: string) => { handlers.delete(channel); },
  };
  const events: string[] = [];
  let leases = 0;
  const runtime = {
    projectPath: project,
    sessionMode: 'code' as const,
    connectionState: { status: 'connected' as const },
    getWorkspaceState: async () => ({ cwd: project, additional_directories: [], transcript_path: transcriptPath }),
    captureSessionMetadataOwner: async (path: string, mode: string) => {
      assert.equal(path, transcriptPath);
      assert.equal(mode, 'code');
      assert.equal(leases, 1);
      events.push('capture');
      return { apply: async (action: string, title?: string) => {
        assert.equal(action, 'rename');
        assert.equal(title, 'investigation');
        assert.equal(leases, 1);
        events.push('rename');
        appendFileSync(path, `${JSON.stringify({ type: 'custom-title', customTitle: title, sessionId })}\n`);
      }, release: async () => {} };
    },
    pendingInteractions: 0,
    pendingAskUserQuestions: [],
  };
  const bridge = {
    registerIpc: () => undefined,
    registerWindow: () => undefined,
    get: (requestedSessionId: string) => requestedSessionId === sessionId ? runtime : undefined,
    hasActiveWork: () => false,
    isProjectClosing: () => false,
    retainBackgroundSession: (ref: { sessionId: string }) => {
      assert.equal(ref.sessionId, sessionId);
      leases++;
      events.push('lease');
      return () => { leases--; events.push('release'); };
    },
    closeSession: async () => { events.push('close'); },
    newSession: async () => { events.push('new'); return { projectPath: project, sessionId: replacementId }; },
  };
  const catalog = {
    find: async () => row,
    list: async () => ({ sessions: [row] }),
    invalidate: () => undefined,
  };
  const host = new HostController(settings, bridge as any, new DiagnosticBuffer(), catalog as any, ipc as any);
  const frame = { url: 'http://127.0.0.1:4242' };
  const sender = { mainFrame: frame, isDestroyed: () => false, once: () => undefined, removeListener: () => undefined };
  host.registerWindow(sender as any, frame.url);
  host.registerIpc();
  const clear = handlers.get(CH_SESSION_CLEAR);
  assert.ok(clear);

  try {
    await clear!({ sender, senderFrame: frame }, sessionId, 'investigation');
    assert.deepEqual(JSON.parse(readFileSync(transcriptPath, 'utf8').trim().split('\n').at(-1)!),
      { type: 'custom-title', customTitle: 'investigation', sessionId });
    assert.deepEqual(events, ['lease', 'capture', 'rename', 'release', 'close', 'new']);
    assert.equal(leases, 0);
    assert.deepEqual(settings.getPublic().activeSession, { projectPath: project, projectId: project, sessionId: replacementId, mode: 'code' });
  } finally {
    host.dispose();
    rmSync(userData, { recursive: true, force: true });
    rmSync(projectDirectory, { recursive: true, force: true });
  }
});

test('adding the first project uses the real settings store, trusts it, and starts one session without restarting', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'lingxi-auto-trust-settings-'));
  const workspace = mkdtempSync(join(tmpdir(), 'lingxi-auto-trust-project-'));
  const calls: string[] = [];
  const settings = new SettingsStore(userData);
  const sessionId = '11111111-2222-4333-8444-555555555555';
  const bridge = {
    newSession: async (projectPath: string) => {
      calls.push(`new:${projectPath}`);
      return { projectPath, sessionId };
    },
  };
  const host = new HostController(settings as any, bridge as any, new DiagnosticBuffer());

  try {
    const result = await (host as any).selectWorkspace(workspace, true);
    const canonical = realpathSync.native(workspace);
    assert.deepEqual(calls, [`new:${canonical}`]);
    assert.equal(result.trusted, true);
    assert.deepEqual(settings.getPublic().activeSession, { projectPath: canonical, projectId: canonical, sessionId, mode: 'chat' });
    assert.equal(JSON.parse(readFileSync(settings.settingsPath, 'utf8')).activeSession, undefined);
  } finally {
    rmSync(userData, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('failed first-session startup still exposes the saved project in bootstrap', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'lingxi-add-failed-settings-'));
  const workspace = mkdtempSync(join(tmpdir(), 'lingxi-add-failed-project-'));
  const settings = new SettingsStore(userData);
  const bridge = {
    newSession: async () => { throw new Error('engine startup failed'); },
    get: () => undefined,
    runtimeSummaries: [],
  };
  const host = new HostController(settings, bridge as any, new DiagnosticBuffer());
  try {
    await assert.rejects(() => (host as any).selectWorkspace(workspace, true), /engine startup failed/);
    const snapshot = await (host as any).bootstrap();
    const canonical = realpathSync.native(workspace);
    assert.deepEqual(snapshot.settings.projects, [canonical]);
    assert.equal(snapshot.settings.activeProject, canonical);
    assert.equal(snapshot.activeSession, undefined);
    assert.deepEqual(new SettingsStore(userData).getPublic().projects, [canonical]);
  } finally {
    rmSync(userData, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('activating an existing project always returns membership-backed trust', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'lingxi-existing-project-settings-'));
  const projectDirectory = mkdtempSync(join(tmpdir(), 'lingxi-existing-project-'));
  const project = realpathSync.native(projectDirectory);
  const settings = new SettingsStore(userData);
  settings.addProject(project);
  const host = new HostController(settings, {} as any, new DiagnosticBuffer());
  try {
    const metadata = await (host as any).selectWorkspace(project, false);
    assert.equal(metadata.path, project);
    assert.equal(metadata.trusted, true);
  } finally {
    rmSync(userData, { recursive: true, force: true });
    rmSync(projectDirectory, { recursive: true, force: true });
  }
});

test('failed session resume does not change the selected project or active session', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'lingxi-transactional-open-settings-'));
  const firstProject = mkdtempSync(join(tmpdir(), 'lingxi-first-project-'));
  const targetProject = mkdtempSync(join(tmpdir(), 'lingxi-target-project-'));
  const settings = new SettingsStore(userData);
  const first = realpathSync.native(firstProject);
  const target = realpathSync.native(targetProject);
  const firstSession = '11111111-2222-4333-8444-555555555555';
  const targetSession = '22222222-3333-4444-8555-666666666666';
  settings.addProject(first);
  settings.addProject(target);
  await settings.conversationSpaces.register({ projectPath: target, projectId: target, sessionId: targetSession, mode: 'code' });
  settings.activateProject(first);
  settings.setActiveSession({ projectPath: first, sessionId: firstSession });
  const bridge = {
    get: () => undefined,
    isProjectClosing: () => false,
    openSession: async () => { throw new Error('resume failed'); },
  };
  const targetRow = { uuid: targetSession, title: 'Target', modified_rfc3339: '', message_count: 1, mode: 'code', path: join(target, `${targetSession}.jsonl`) };
  const catalog = {
    list: async () => ({ sessions: [targetRow] }),
    find: async (_projectPath: string, requestedId: string) => requestedId === targetSession
      ? targetRow
      : undefined,
    select: async () => targetRow,
    invalidate: () => undefined,
  };
  const host = new HostController(settings, bridge as any, new DiagnosticBuffer(), catalog as any);
  try {
    await assert.rejects(
      host.openSessionAndActivate({ projectPath: target, sessionId: targetSession }, { scope: 'current', transcriptPath: targetRow.path }),
      /resume failed/,
    );
    assert.equal(settings.getPublic().activeProject, first);
    assert.deepEqual(settings.getPublic().activeSession, { projectPath: first, sessionId: firstSession });
  } finally {
    rmSync(userData, { recursive: true, force: true });
    rmSync(firstProject, { recursive: true, force: true });
    rmSync(targetProject, { recursive: true, force: true });
  }
});

test('different session loads overlap and the latest selection wins before the older load finishes', async () => {
  let activated: string | undefined;
  const userData = mkdtempSync(join(tmpdir(), 'lingxi-ordered-navigation-settings-'));
  const projectDirectoryA = mkdtempSync(join(tmpdir(), 'lingxi-ordered-navigation-a-'));
  const projectDirectoryB = mkdtempSync(join(tmpdir(), 'lingxi-ordered-navigation-b-'));
  const projectA = realpathSync.native(projectDirectoryA);
  const projectB = realpathSync.native(projectDirectoryB);
  const sessionA = '66666666-7777-4888-8999-aaaaaaaaaaaa';
  const sessionB = '77777777-8888-4999-8aaa-bbbbbbbbbbbb';
  const settings = new SettingsStore(userData);
  settings.addProject(projectA);
  settings.addProject(projectB);
  await settings.conversationSpaces.register({ projectPath: projectA, projectId: projectA, sessionId: sessionA, mode: 'code' });
  await settings.conversationSpaces.register({ projectPath: projectB, projectId: projectB, sessionId: sessionB, mode: 'code' });
  settings.setTrust(projectA, true);
  settings.setTrust(projectB, true);
  const gates = new Map([[sessionA, deferred<void>()], [sessionB, deferred<void>()]]);
  const calls: string[] = [];
  const bridge = {
    get: () => undefined,
    isProjectClosing: () => false,
    runtimeSummaries: [],
    activateSession: (ref: { sessionId: string }) => { activated = ref.sessionId; },
    openSession: async (ref: { sessionId: string }) => {
      calls.push(ref.sessionId);
      await gates.get(ref.sessionId)?.promise;
    },
  };
  const row = (projectPath: string, sessionId: string) => ({
      uuid: sessionId,
      title: sessionId,
      modified_rfc3339: '',
      message_count: 1, mode: 'code',
      path: join(projectPath, `${sessionId}.jsonl`),
    });
  const catalog = {
    find: async (projectPath: string, sessionId: string) => row(projectPath, sessionId),
    select: async (projectPath: string, sessionId: string) => row(projectPath, sessionId),
    invalidate: () => undefined,
  };
  const host = new HostController(settings, bridge as any, new DiagnosticBuffer(), catalog as any);

  try {
    const first = host.openSessionAndActivate({ projectPath: projectA, sessionId: sessionA }, { scope: 'current', transcriptPath: row(projectA, sessionA).path });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const second = host.openSessionAndActivate({ projectPath: projectB, sessionId: sessionB, projectId: projectB, mode: 'code' }, { scope: 'current', transcriptPath: row(projectB, sessionB).path });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, [sessionA, sessionB]);
    gates.get(sessionB)?.resolve();
    await second;

    assert.equal(settings.getPublic().activeSession?.sessionId, sessionB, 'B publishes while A is still loading');
    gates.get(sessionA)?.resolve();
    await first;

    assert.equal(settings.getPublic().activeProject, projectB);
    assert.deepEqual(settings.getPublic().activeSession, { projectPath: projectB, sessionId: sessionB, projectId: projectB, mode: 'code' });
    assert.equal(activated, sessionB, 'selection activates only after successful preparation');
  } finally {
    rmSync(userData, { recursive: true, force: true });
    rmSync(projectDirectoryA, { recursive: true, force: true });
    rmSync(projectDirectoryB, { recursive: true, force: true });
  }
});

test('historical startup opens the catalog session before persisting it active', async () => {
  let activated: string | undefined;
  const userData = mkdtempSync(join(tmpdir(), 'lingxi-restore-settings-'));
  const projectDirectory = mkdtempSync(join(tmpdir(), 'lingxi-restore-project-'));
  const project = realpathSync.native(projectDirectory);
  const sessionId = '33333333-4444-4555-8666-777777777777';
  const settings = new SettingsStore(userData);
  settings.addProject(project);
  await settings.conversationSpaces.register({ projectPath: project, projectId: project, sessionId, mode: 'code' });
  await settings.conversationSpaces.setMode('code');
  const calls: string[] = [];
  const bridge = {
    runtimeSummaries: [],
    get: () => undefined,
    isProjectClosing: () => false,
    activateSession: (ref: { sessionId: string }) => { activated = ref.sessionId; },
    openSession: async (ref: { sessionId: string }) => { calls.push(`open:${ref.sessionId}`); },
    newSession: async () => { throw new Error('must restore history instead of creating'); },
  };
  const restoredRow = { uuid: sessionId, title: 'History', modified_rfc3339: '', message_count: 2, mode: 'code', path: join(project, `${sessionId}.jsonl`) };
  const catalog = {
    list: async () => ({ sessions: [restoredRow] }),
    select: async () => restoredRow,
    invalidate: () => undefined,
  };
  const host = new HostController(settings, bridge as any, new DiagnosticBuffer(), catalog as any);
  try {
    await host.restoreProjectSession(project);
    assert.deepEqual(calls, [`open:${sessionId}`]);
    assert.deepEqual(settings.getPublic().activeSession, { projectPath: project, projectId: project, sessionId, mode: 'code' });
    assert.equal(activated, sessionId, 'selection activates only after successful preparation');
  } finally {
    rmSync(userData, { recursive: true, force: true });
    rmSync(projectDirectory, { recursive: true, force: true });
  }
});

test('opening a project switches the active conversation and treats unowned history as empty', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lingxi-project-navigation-'));
  const settings = new SettingsStore(join(root, 'settings'));
  const history = join(realpathSync.native(root), 'history');
  const empty = join(realpathSync.native(root), 'empty');
  const historyId = '33333333-4444-4555-8666-777777777777';
  const draftId = '34343434-4444-4555-8666-777777777777';
  const staleDraftId = '35353535-4444-4555-8666-777777777777';
  const row = { uuid: historyId, title: 'Saved chat', modified_rfc3339: '2026-11-18T00:00:00Z',
    message_count: 2, mode: 'chat', path: join(history, `${historyId}.jsonl`) };
  const handlers = new Map<string, (...args: unknown[]) => any>();
  const ipc = {
    handle: (channel: string, handler: (...args: unknown[]) => any) => { handlers.set(channel, handler); },
    removeHandler: (channel: string) => { handlers.delete(channel); },
  };
  const calls: string[] = [];
  const bridge = {
    registerIpc: () => undefined, registerWindow: () => undefined, runtimeSummaries: [],
    get: () => undefined, isProjectClosing: () => false, activateSession: () => undefined,
    hasOwnedDraft: (ref: { sessionId: string }) => ref.sessionId === draftId,
    newSession: async (projectPath: string) => { calls.push('draft'); return { projectPath, sessionId: draftId }; },
    openSession: async () => { calls.push('history'); },
  };
  let historyReadable = true;
  const catalog = {
    list: async (projectPath: string) => {
      if (projectPath === history && historyReadable) return { sessions: [row] };
      throw new Error('session catalog is unavailable');
    },
    find: async (_projectPath: string, sessionId: string) => {
      assert.equal(sessionId, staleDraftId);
      return undefined;
    },
    select: async () => row,
    dispose: () => undefined,
  };
  const host = new HostController(settings, bridge as any, new DiagnosticBuffer(), catalog as any, ipc as any);
  const frame = { url: 'http://127.0.0.1:4242' };
  const sender = { mainFrame: frame, isDestroyed: () => false, once: () => undefined, removeListener: () => undefined };
  const event = { sender, senderFrame: frame };
  host.registerWindow(sender as any, frame.url);
  host.registerIpc();

  try {
    for (const project of [history, empty]) {
      mkdirSync(project);
      settings.addProject(project);
      await settings.conversationSpaces.addProject(project, 'chat');
    }
    await settings.conversationSpaces.register({ projectPath: history, projectId: history, sessionId: historyId, mode: 'chat' });

    await settings.conversationSpaces.register({ projectPath: empty, projectId: empty, sessionId: staleDraftId, mode: 'chat' });

    const open = handlers.get(CH_PROJECT_OPEN)!;
    const list = handlers.get(CH_PROJECT_SESSIONS_LIST)!;
    const saved = await open(event, history);
    assert.equal(saved.activeSession.sessionId, historyId);
    assert.equal(saved.activeSession.projectId, history);
    const blank = await open(event, empty);
    assert.equal(blank.activeSession.sessionId, draftId);
    assert.equal(blank.activeSession.projectId, empty);
    assert.equal(blank.workspace.path, empty);
    assert.deepEqual(blank.projectCatalogs[empty], { sessions: [] });
    assert.equal((await list(event, empty)).error, undefined, 'a live unsent draft is still an empty history');
    assert.equal(JSON.parse(readFileSync(settings.settingsPath, 'utf8')).activeSession.sessionId, historyId);
    assert.deepEqual(calls, ['history', 'draft']);

    historyReadable = false;
    assert.equal((await list(event, history)).error, 'session catalog is unavailable');
    await assert.rejects(open(event, history), /session catalog is unavailable/);
    assert.equal(settings.getPublic().activeSession?.sessionId, draftId);
  } finally {
    host.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('session open rejects a UUID absent from the selected project catalog', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'lingxi-session-owner-settings-'));
  const projectDirectory = mkdtempSync(join(tmpdir(), 'lingxi-session-owner-project-'));
  const project = realpathSync.native(projectDirectory);
  const settings = new SettingsStore(userData);
  settings.addProject(project);
  let opened = false;
  const host = new HostController(
    settings,
    { get: () => undefined, isProjectClosing: () => false, openSession: async () => { opened = true; } } as any,
    new DiagnosticBuffer(),
    { list: async () => ({ sessions: [] }), find: async () => undefined, select: async () => undefined } as any,
  );
  try {
    await assert.rejects(
      host.openSessionAndActivate({ projectPath: project, sessionId: '44444444-5555-4666-8777-888888888888' }, { scope: 'current', transcriptPath: join(project, '44444444-5555-4666-8777-888888888888.jsonl') }),
      /does not belong/,
    );
    assert.equal(opened, false);
  } finally {
    rmSync(userData, { recursive: true, force: true });
    rmSync(projectDirectory, { recursive: true, force: true });
  }
});

test('session open accepts a matching UUID outside the bounded project list', async () => {
  let activated: string | undefined;
  const userData = mkdtempSync(join(tmpdir(), 'lingxi-session-owner-long-settings-'));
  const projectDirectory = mkdtempSync(join(tmpdir(), 'lingxi-session-owner-long-project-'));
  const project = realpathSync.native(projectDirectory);
  const sessionId = '55555555-6666-4777-8888-999999999999';
  const settings = new SettingsStore(userData);
  settings.addProject(project);
  await settings.conversationSpaces.register({ projectPath: project, projectId: project, sessionId, mode: 'code' });
  let opened: {
    ref: { projectPath: string; sessionId: string };
    empty?: boolean;
    resumeModel?: string;
  } | undefined;
  const row = { uuid: sessionId, title: 'Old session', modified_rfc3339: '', message_count: 1, mode: 'code',
    path: join(project, `${sessionId}.jsonl`), resume_model: 'openrouter/cohere/north-mini-code:free' };
  const host = new HostController(
    settings,
    {
      get: () => undefined,
      isProjectClosing: () => false,
      runtimeSummaries: [],
      activateSession: (ref: { sessionId: string }) => { activated = ref.sessionId; },
      openSession: async (
        ref: { projectPath: string; sessionId: string },
        empty?: boolean,
        resumeModel?: string,
      ) => { opened = { ref, empty, resumeModel }; },
    } as any,
    new DiagnosticBuffer(),
    {
      list: async () => ({ sessions: [] }),
      find: async (_projectPath: string, requestedId: string) => requestedId === sessionId
        ? row
        : undefined,
      select: async () => row,
    } as any,
  );
  try {
    await host.openSessionAndActivate({ projectPath: project, sessionId }, { scope: 'current', transcriptPath: row.path });
    assert.deepEqual(opened, {
      ref: { projectPath: project, projectId: project, sessionId, mode: 'code' },
      empty: false,
      resumeModel: 'openrouter/cohere/north-mini-code:free',
    });
    assert.deepEqual(settings.getPublic().activeSession, { projectPath: project, projectId: project, sessionId, mode: 'code' });
    assert.equal(activated, sessionId, 'selection activates only after successful preparation');
  } finally {
    rmSync(userData, { recursive: true, force: true });
    rmSync(projectDirectory, { recursive: true, force: true });
  }
});

test('host passes zero-count catalog rows to the empty-session open path', async () => {
  let activated: string | undefined;
  const userData = mkdtempSync(join(tmpdir(), 'lingxi-empty-session-settings-'));
  const projectDirectory = mkdtempSync(join(tmpdir(), 'lingxi-empty-session-project-'));
  const project = realpathSync.native(projectDirectory);
  const sessionId = '88888888-9999-4aaa-8bbb-cccccccccccc';
  const settings = new SettingsStore(userData);
  settings.addProject(project);
  await settings.conversationSpaces.register({ projectPath: project, projectId: project, sessionId, mode: 'code' });
  let opened: { ref: { projectPath: string; sessionId: string }; empty?: boolean } | undefined;
  const row = { uuid: sessionId, title: 'Empty', modified_rfc3339: '', message_count: 0, mode: 'code',
    path: join(project, `${sessionId}.jsonl`), empty_session: true };
  const host = new HostController(
    settings,
    {
      get: () => undefined,
      isProjectClosing: () => false,
      runtimeSummaries: [],
      activateSession: (ref: { sessionId: string }) => { activated = ref.sessionId; },
      openSession: async (ref: { projectPath: string; sessionId: string }, empty?: boolean) => { opened = { ref, empty }; },
    } as any,
    new DiagnosticBuffer(),
    {
      list: async () => ({ sessions: [] }),
      find: async () => row,
      select: async () => row,
    } as any,
  );
  try {
    await host.openSessionAndActivate({ projectPath: project, sessionId }, { scope: 'current', transcriptPath: row.path });
    assert.deepEqual(opened, { ref: { projectPath: project, projectId: project, sessionId, mode: 'code' }, empty: true });
    assert.equal(activated, sessionId, 'selection activates only after successful preparation');
  } finally {
    rmSync(userData, { recursive: true, force: true });
    rmSync(projectDirectory, { recursive: true, force: true });
  }
});

test('zero-visible historical rows still use resume_session path', async () => {
  let activated: string | undefined;
  const userData = mkdtempSync(join(tmpdir(), 'lingxi-zero-visible-settings-'));
  const projectDirectory = mkdtempSync(join(tmpdir(), 'lingxi-zero-visible-project-'));
  const project = realpathSync.native(projectDirectory);
  const sessionId = '89898989-9999-4aaa-8bbb-cccccccccccc';
  const settings = new SettingsStore(userData);
  settings.addProject(project);
  await settings.conversationSpaces.register({ projectPath: project, projectId: project, sessionId, mode: 'code' });
  let emptyMode: boolean | undefined;
  const row = { uuid: sessionId, title: sessionId.slice(0, 8), modified_rfc3339: '', message_count: 0,
    mode: 'code', path: join(project, `${sessionId}.jsonl`), empty_session: false };
  const host = new HostController(
    settings,
    {
      get: () => undefined,
      isProjectClosing: () => false,
      runtimeSummaries: [],
      activateSession: (ref: { sessionId: string }) => { activated = ref.sessionId; },
      openSession: async (_ref: unknown, empty?: boolean) => { emptyMode = empty; },
    } as any,
    new DiagnosticBuffer(),
    {
      find: async () => row,
      select: async () => row,
    } as any,
  );
  try {
    await host.openSessionAndActivate({ projectPath: project, sessionId }, { scope: 'current', transcriptPath: row.path });
    assert.equal(emptyMode, false);
    assert.equal(activated, sessionId, 'selection activates only after successful preparation');
  } finally {
    rmSync(userData, { recursive: true, force: true });
    rmSync(projectDirectory, { recursive: true, force: true });
  }
});

test('opening an already-connected runtime does not require a persisted catalog row', async () => {
  let activated: string | undefined;
  const userData = mkdtempSync(join(tmpdir(), 'lingxi-connected-session-settings-'));
  const projectDirectory = mkdtempSync(join(tmpdir(), 'lingxi-connected-session-project-'));
  const project = realpathSync.native(projectDirectory);
  const sessionId = '99999999-aaaa-4bbb-8ccc-dddddddddddd';
  const settings = new SettingsStore(userData);
  settings.addProject(project);
  await settings.conversationSpaces.register({ projectPath: project, projectId: project, sessionId, mode: 'code' });
  let catalogLookups = 0;
  let opened = false;
  const host = new HostController(
    settings,
    {
      get: () => ({ projectPath: project, sessionMode: 'code', connectionState: { status: 'connected' } }),
      isProjectClosing: () => false,
      runtimeSummaries: [],
      activateSession: (ref: { sessionId: string }) => { activated = ref.sessionId; },
      openSession: async () => { opened = true; },
    } as any,
    new DiagnosticBuffer(),
    {
      list: async () => ({ sessions: [] }),
      find: async () => { catalogLookups += 1; return undefined; },
    } as any,
  );
  try {
    await host.openSessionAndActivate({ projectPath: project, sessionId });
    assert.equal(opened, true);
    assert.equal(catalogLookups, 0);
    assert.deepEqual(settings.getPublic().activeSession, { projectPath: project, projectId: project, sessionId, mode: 'code' });
    assert.equal((await (host as any).bootstrap()).workspace.trusted, true);
    assert.equal(activated, sessionId, 'selection activates only after successful preparation');
  } finally {
    rmSync(userData, { recursive: true, force: true });
    rmSync(projectDirectory, { recursive: true, force: true });
  }
});

test('bootstrap surfaces an explicit recovery state when the persisted workspace is missing', async () => {
  const diagnostics = new DiagnosticBuffer();
  const workspace = '/missing/workspace';
  const missing = Object.assign(new Error('workspace path is not a directory'), { code: 'ENOENT' });
  const settings = {
    conversationSpaces: fakeConversationSpaces(),
    getWorkspace: () => workspace,
    getTrust: () => { throw missing; },
    getPublic: () => ({ version: 1, activeProject: workspace, projects: [workspace], pinnedSessions: [] }),
    credentialMetadata: () => ({ configured: false, encryptionAvailable: true }),
  };
  const bridge = { get: () => undefined, runtimeSummaries: [] };
  const host = new HostController(settings as any, bridge as any, diagnostics);

  const bootstrap = await (host as any).bootstrap();
  const report = JSON.parse((host as any).diagnosticReport());
  const nextBootstrap = await (host as any).bootstrap();

  assert.equal(nextBootstrap.revision, bootstrap.revision + 1);
  assert.equal('diagnostics' in bootstrap, false);
  assert.equal('diagnostics' in nextBootstrap, false);
  assert.match(report.diagnostics[0].message, /workspace path is not a directory/);

  assert.deepEqual(bootstrap.workspace, {
    path: workspace,
    trusted: false,
    recovery: {
      state: 'missing',
      message: `stored project is unavailable: ${workspace}`,
    },
  });
  assert.deepEqual(report.workspace.recovery, {
    state: 'missing',
    message: `stored project is unavailable: ${workspace}`,
  });
  assert.equal(report.bridgeRuntime, undefined);
  assert.match(diagnostics.snapshot()[0]?.message ?? '', /workspace path is not a directory/);
});

test('bootstrap replays pending AskUserQuestion requests after a renderer reload', async () => {
  const diagnostics = new DiagnosticBuffer();
  const settings = {
    conversationSpaces: fakeConversationSpaces(),
    getWorkspace: () => '/workspace',
    getTrust: () => ({ trusted: true, fingerprint: 'fingerprint' }),
    getPublic: () => ({ version: 1, activeProject: '/workspace', projects: ['/workspace'], pinnedSessions: [], activeSession: { projectPath: '/workspace', sessionId: '11111111-2222-4333-8444-555555555555' } }),
    credentialMetadata: () => ({ configured: false, encryptionAvailable: false }),
    providerCredentialMetadataFor: () => [],
  };
  const runtime = {
    connectionState: { status: 'connected' as const },
    pendingAskUserQuestions: [{
      request_id: 7,
      questions: [{
        question: 'Choose a mode',
        header: 'Mode',
        options: [{ label: 'Safe', description: 'Keep safeguards enabled' }],
        multi_select: false,
      }],
      timeout_secs: 60,
    }],
  };
  let reads = 0;
  const bridge = { get: () => runtime, get runtimeSummaries() {
    ++reads;
    return ['normal', 'bot', 'controller'].map(sessionId => ({ projectPath: '/workspace', sessionId, connection: runtime.connectionState }));
  } };
  const host = new HostController(settings as any, bridge as any, diagnostics);
  (host as any).botsUi = { botIdOfSession: ({ sessionId }: { sessionId: string }) => sessionId === 'normal' ? undefined : 'bot' };
  (host as any).scheduled = { isControllerSession: (_: string, sessionId: string) => sessionId === 'controller' };

  const bootstrap = await (host as any).bootstrap();

  assert.equal(reads, 1);
  assert.deepEqual(bootstrap.runtimes.map((row: { sessionId: string }) => row.sessionId), ['normal', 'bot']);
  const completed = diagnostics.snapshot().find(row => row.message.includes('bootstrap_completed'));
  assert.equal(JSON.parse(completed!.message).runtimeCount, bootstrap.runtimes.length);
  assert.deepEqual(bootstrap.pendingAskUserQuestions, runtime.pendingAskUserQuestions);
});

test('project session catalogs are patched independently and preserved in bootstrap', async () => {
  const projectA = '/projects/a';
  const projectB = '/projects/b';
  const row = (uuid: string, title: string) => ({
    uuid,
    title,
    modified_rfc3339: '2026-08-26T00:00:00Z',
    message_count: 1,
    mode: 'code',
    path: `/sessions/${uuid}.jsonl`,
    empty_session: false,
  });
  const settings = {
    conversationSpaces: { ...fakeConversationSpaces(), findBySessionId: () => ({ mode: 'code', projectId: projectA }) },
    isSessionArchived: () => false,
    getWorkspace: () => projectA,
    getTrust: () => ({ trusted: true, fingerprint: 'fingerprint' }),
    getPublic: () => ({ version: 1, activeProject: projectA, projects: [projectA, projectB], pinnedSessions: [] }),
    credentialMetadata: () => ({ configured: false, encryptionAvailable: false }),
    providerCredentialMetadataFor: () => [],
  };
  const calls: string[] = [];
  const catalog = {
    list: async (projectPath: string) => {
      calls.push(projectPath);
      return { sessions: [row(projectPath === projectA ? 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' : 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', projectPath)] };
    },
    invalidate: () => undefined,
  };
  const host = new HostController(settings as any, { get: () => undefined, runtimeSummaries: [], hasActiveWork: () => false } as any, new DiagnosticBuffer(), catalog as any);

  await (host as any).loadProjectSessions(projectA);
  await (host as any).loadProjectSessions(projectB);

  const bootstrap = await (host as any).bootstrap();
  assert.deepEqual(calls, [projectA, projectB]);
  assert.equal(bootstrap.projectCatalogs[projectA].sessions[0].title, projectA);
  assert.equal(bootstrap.projectCatalogs[projectB].sessions[0].title, projectB);
  assert.equal('empty_session' in bootstrap.projectCatalogs[projectA].sessions[0], false);
});

test('host catalog generations keep only the newest deferred response', async () => {
  const projectPath = '/projects/race';
  const first = deferred<{ sessions: Array<Record<string, unknown>> }>();
  const second = deferred<{ sessions: Array<Record<string, unknown>> }>();
  let calls = 0;
  const catalog = {
    list: async () => (++calls === 1 ? first.promise : second.promise),
    invalidate: () => undefined,
  };
  const settings = {
    conversationSpaces: { ...fakeConversationSpaces(), findBySessionId: () => ({ mode: 'code', projectId: projectPath }) },
    isSessionArchived: () => false,
    getWorkspace: () => projectPath,
    getTrust: () => ({ trusted: true, fingerprint: 'fingerprint' }),
    getPublic: () => ({ version: 1, activeProject: projectPath, projects: [projectPath], pinnedSessions: [] }),
    credentialMetadata: () => ({ configured: false, encryptionAvailable: false }),
    providerCredentialMetadataFor: () => [],
  };
  const host = new HostController(settings as any, { get: () => undefined, runtimeSummaries: [], hasActiveWork: () => false } as any, new DiagnosticBuffer(), catalog as any);
  const row = (title: string) => ({
    uuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    title,
    modified_rfc3339: '2026-08-26T00:00:00Z',
    message_count: 1,
    mode: 'code',
    path: '/session.jsonl',
    empty_session: false,
  });

  const firstLoad = (host as any).loadProjectSessions(projectPath);
  const secondLoad = (host as any).loadProjectSessions(projectPath);
  second.resolve({ sessions: [row('new')] });
  await secondLoad;
  first.resolve({ sessions: [row('old')] });
  await firstLoad;

  assert.equal((await (host as any).bootstrap()).projectCatalogs[projectPath].sessions[0].title, 'new');
});

test('bootstrap returns the canonical provider account snapshot', async () => {
  const settings = {
    conversationSpaces: fakeConversationSpaces(),
    getWorkspace: () => '/workspace',
    getTrust: () => ({ trusted: true, fingerprint: 'fingerprint' }),
    getPublic: () => ({ version: 1, activeProject: '/workspace', projects: ['/workspace'], pinnedSessions: [] }),
    credentialMetadata: () => ({ configured: false, encryptionAvailable: false }),
    providerCredentialMetadataFor: () => [],
  };
  const bridge = { get: () => undefined, runtimeSummaries: [] };
  const broker = {
    health: async () => ({ protocolVersion: 1, buildVersion: 'test' }),
    listStatus: async () => [],
    preview: async (providerId: string) => ({ providerId, configured: false }),
    resolve: async () => undefined,
    set: async (providerId: string) => ({ providerId, configured: true, maskedValue: '••••test' }),
    delete: async () => undefined,
  };
  const host = new HostController(
    settings as any,
    bridge as any,
    new DiagnosticBuffer(),
    undefined,
    undefined,
    undefined,
    broker,
  );

  const accountSnapshot = { storeScope: 'test-scope', configRevision: 4, accounts: [], health: [], modelEntitlements: [], modelAvailability: [] };
  host.attachProviderAccounts({ latestSnapshot: accountSnapshot, snapshot: async () => accountSnapshot } as any);
  const bootstrap = await (host as any).bootstrap();
  assert.deepEqual(bootstrap.providerAccountSnapshot, accountSnapshot);
  assert.equal('providerCredentials' in bootstrap, false);
});

test('bootstrap returns while an account status read is pending and shares the background read', async () => {
  const status = deferred<void>();
  const accountSnapshot = { storeScope: 'test-scope', configRevision: 4, accounts: [], health: [] };
  let reads = 0;
  const settings = {
    conversationSpaces: fakeConversationSpaces(), getWorkspace: () => '/workspace',
    getTrust: () => ({ trusted: true }),
    getPublic: () => ({ version: 1, projects: ['/workspace'], pinnedSessions: [] }),
  };
  const host = new HostController(settings as any, { get: () => undefined, runtimeSummaries: [] } as any,
    new DiagnosticBuffer(), undefined, undefined, undefined, {} as any);
  host.attachProviderAccounts({ cancel() {}, latestSnapshot: accountSnapshot, snapshot: async () => { reads++; await status.promise; return accountSnapshot; } } as any);
  try {
    const first = await (host as any).bootstrap();
    const second = await (host as any).bootstrap();
    assert.equal(reads, 1);
    assert.deepEqual(first.providerAccountSnapshot, accountSnapshot);
    assert.equal(second.revision, first.revision + 1);
  } finally { status.resolve(); await (host as any).brokerStatusRefresh; host.dispose(); }
});

test('display identities require a trusted local main frame and are detached on disposal', async () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const ipc = {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel),
  };
  const settings = { conversationSpaces: fakeConversationSpaces(), getPublic: () => ({}) };
  const bridge = { registerIpc() {}, registerWindow() {}, runtimeSummaries: [] };
  const host = new HostController(settings as any, bridge as any, new DiagnosticBuffer(), undefined, ipc as any);
  const calls: unknown[] = [];
  host.attachProviderAccounts({ displayIdentities: async (...args: unknown[]) => { calls.push(args); return []; }, cancel() {} } as any);
  const frame = { url: 'http://127.0.0.1:4242' };
  const sender = { mainFrame: frame, isDestroyed: () => false, once() {}, removeListener() {} };
  try {
    host.registerWindow(sender as any, frame.url);
    host.registerIpc();
    const invoke = handlers.get(CH_PROVIDER_IDENTITIES)!;
    assert.throws(() => invoke({ sender, senderFrame: { ...frame } }, 'openai', 'scope', 4), /unauthorized/);
    await invoke({ sender, senderFrame: frame }, 'openai', 'scope', 4);
    await invoke({ sender, senderFrame: frame }, 'openai', 'scope', 4, 'saved');
    await invoke({ sender, senderFrame: frame }, 'openai', 'scope', 4, 'refresh');
    assert.throws(() => invoke({ sender, senderFrame: frame }, 'openai', 'scope', 4, 'unknown'), /Invalid profile read/);
    assert.deepEqual(calls, [['openai', 'scope', 4, undefined], ['openai', 'scope', 4, 'saved'], ['openai', 'scope', 4, 'refresh']]);
  } finally { host.dispose(); }
  assert.equal(handlers.has(CH_PROVIDER_IDENTITIES), false);
});

test('only the initiating account window gets OAuth progress and can cancel its operation', async () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const ipc = {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel),
  };
  const settings = { conversationSpaces: fakeConversationSpaces(), getPublic: () => ({}) };
  const bridge = { registerIpc() {}, registerWindow() {}, runtimeSummaries: [] };
  const host = new HostController(settings as any, bridge as any, new DiagnosticBuffer(), undefined, ipc as any);
  const received: unknown[][] = [];
  const window = () => {
    const frame = { url: 'http://127.0.0.1:4242', send: (...args: unknown[]) => received.push([frame, ...args]) };
    const sender = { mainFrame: frame, isDestroyed: () => false, once() {}, removeListener() {} };
    host.registerWindow(sender as any, frame.url);
    return { sender, senderFrame: frame };
  };
  const first = window(), other = window();
  let active!: AbortSignal, started!: () => void;
  const pending = new Promise<void>(resolve => { started = resolve; });
  host.attachProviderAccounts({
    async command(_request: unknown, _credential: unknown, signal: AbortSignal, progress: (event: ProviderSignInProgress) => void) {
      active = signal;
      progress({ phase: 'exchanging' });
      started();
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    },
    cancel() {},
  } as any);
  try {
    host.registerIpc();
    const signIn = handlers.get(CH_PROVIDER_ACCOUNTS)!(first, { action: 'add', expectedRevision: 1, operationId: 10,
      providerId: 'openai', executionBindingId: 'openai-chatgpt', authKind: 'oauth' });
    await pending;
    assert.deepEqual(received, [[first.senderFrame, CH_PROVIDER_SIGN_IN_PROGRESS, { phase: 'exchanging', operationId: 10 }]]);
    const cancel = handlers.get(CH_PROVIDER_ACCOUNTS_CANCEL)!;
    cancel(other, 10);
    cancel(first, 11);
    assert.equal(active.aborted, false);
    cancel(first, 10);
    assert.equal(active.aborted, true);
    await signIn;
  } finally { host.dispose(); }
});

test('a live turn allows adding accounts and changing priority while protecting credential edits', async () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const ipc = {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel),
  };
  const settings = { conversationSpaces: fakeConversationSpaces(), getPublic: () => ({}) };
  const bridge = { registerIpc() {}, registerWindow() {}, runtimeSummaries: [{ turnActive: true }] };
  const host = new HostController(settings as any, bridge as any, new DiagnosticBuffer(), undefined, ipc as any);
  const calls: unknown[] = [];
  host.attachProviderAccounts({ command: async (request: unknown) => { calls.push(request); }, cancel() {} } as any);
  const frame = { url: 'http://127.0.0.1:4242' };
  const sender = { mainFrame: frame, isDestroyed: () => false, once() {}, removeListener() {} };
  try {
    host.registerWindow(sender as any, frame.url);
    host.registerIpc();
    const invoke = handlers.get(CH_PROVIDER_ACCOUNTS)!;
    const event = { sender, senderFrame: frame };
    const reorder = { action: 'reorder', expectedRevision: 4, providerId: 'openai', accountIds: ['b', 'a'] };
    await invoke(event, reorder);

    const oauth = { action: 'add', expectedRevision: 5, providerId: 'openai', executionBindingId: 'openai-chatgpt', authKind: 'oauth' };
    const key = { ...oauth, expectedRevision: 6, executionBindingId: 'openai', authKind: 'api_key' };
    await invoke(event, oauth);
    await invoke(event, key, 'fixture-key');
    await assert.rejects(async () => invoke(event, { ...oauth, executionBindingId: 'openai' }), /Authentication method/);
    await assert.rejects(async () => invoke(event, { ...oauth, action: 'reconnect', accountId: 'a' }), /active turn/);
    const remove = { action: 'remove', accountId: 'a', expectedRevision: 7 };
    await invoke(event, remove);
    assert.deepEqual(calls, [reorder, oauth, key, remove]);
  } finally { host.dispose(); }
});

test('settings model, voice and Thought patches persist without restarting a live session', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'lingxi-settings-update-voice-'));
  const settings = new SettingsStore(userData);
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const ipc = {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => { handlers.set(channel, handler); },
    removeHandler: (channel: string) => { handlers.delete(channel); },
  };
  let restartCalls = 0;
  const mediaUpdates: Array<{ sessionId: string; configuration: unknown }> = [];
  const bridge = {
    registerIpc: () => undefined,
    registerWindow: () => undefined,
    runtimeSummaries: [
      { sessionId: 'connected', connection: { status: 'connected' } },
      { sessionId: 'disconnected', connection: { status: 'disconnected' } },
    ],
    get: (sessionId: string) => ({
      updateMediaAudioSettings: async (configuration: string) => {
        mediaUpdates.push({ sessionId, configuration: JSON.parse(configuration) });
      },
    }),
    // If a `voice`-only patch ever triggered a restart, this would be
    // called — `main/host.ts`'s own `restartsBridge` check only looks at
    // `'model' in patch || 'apiBaseUrl' in patch`, deliberately excluding
    // `voice` (see its comment: recognition/synthesis read
    // `bootstrap.settings.voice` fresh on every audio request, so a write
    // takes effect on the next request with no restart needed).
    restart: async () => { restartCalls += 1; },
  };
  const host = new HostController(settings, bridge as any, new DiagnosticBuffer(), undefined, ipc as any);
  const frame = { url: 'http://127.0.0.1:4242' };
  const sender = {
    mainFrame: frame,
    isDestroyed: () => false,
    once: () => undefined,
    removeListener: () => undefined,
  };
  host.registerWindow(sender as any, frame.url);
  host.registerIpc();
  const update = handlers.get(CH_SETTINGS_UPDATE);
  assert.ok(update);
  const event = { sender, senderFrame: frame };

  try {
    const modelResult = await Promise.resolve(update!(event, {
      model: 'openrouter/minimax/minimax-m3:free',
    })) as { model?: string | null };
    assert.equal(modelResult.model, 'openrouter/minimax/minimax-m3:free');
    assert.equal(restartCalls, 0, 'persisting a selected model must not restart its session engine');

    const expectedVoiceRevision = settings.getPublic().voiceRevision ?? 0;
    const voice = audioConfigurationDefaults();
    voice.recognition.source = 'offline';
    voice.speech.source = 'system';
    voice.speech.voice = { source: 'system', id: 'Alex' };
    voice.language = '  ZH-cn  ';
    voice.rate = 99;
    voice.autoPlayReplies = true;
    const result = await Promise.resolve(update!(event, {
      voiceRevision: expectedVoiceRevision,
      voice,
    })) as { voice?: Record<string, unknown>; voiceRevision?: number };

    // The current v4 contract normalizes rather than echoing the patch: it
    // preserves source intent, trims language, clamps rate, and fills the
    // independent cloud/conversation defaults.
    assert.deepEqual(result.voice, {
      schemaVersion: 4,
      recognition: {
        source: 'offline', offlineModelId: null,
        cloud: { binding: 'follow_session', profileId: null, modelId: null },
      },
      speech: {
        source: 'system',
        offlineModelId: null,
        voice: { source: 'system', id: 'Alex' },
        cloud: { binding: 'follow_session', profileId: null, modelId: null },
      },
      conversation: {
        mode: 'agent', interaction: 'turn_based',
        cloud: { binding: 'follow_session', profileId: null, modelId: null }, voice: null,
      },
      language: 'ZH-cn',
      rate: 2.0,
      autoPlayReplies: true,
    });
    assert.equal(result.voiceRevision, expectedVoiceRevision + 1);
    assert.deepEqual(settings.getPublic().voice, result.voice, 'the IPC response must reflect what was actually persisted, not an optimistic echo');
    assert.deepEqual(new SettingsStore(userData).getPublic().voice, result.voice, 'v4 preferences must survive reopening the settings store');
    assert.deepEqual(mediaUpdates, [{ sessionId: 'connected', configuration: result.voice }],
      'saved voice configuration reaches connected media sessions only');
    assert.equal(restartCalls, 0, 'a voice-only patch must never restart the bridge');

    for (const value of [false, true]) {
      const thoughtResult = await update!(event, { collapseThoughtsByDefault: value }) as { collapseThoughtsByDefault?: boolean };
      assert.equal(thoughtResult.collapseThoughtsByDefault, value);
      assert.equal(new SettingsStore(userData).getPublic().collapseThoughtsByDefault, value);
      assert.equal(restartCalls, 0, 'Thought preference must not restart the session');
    }
    await assert.rejects(() => Promise.resolve(update!(event, { collapseThoughtsByDefault: 'false' })), /invalid collapseThoughtsByDefault/);

    // The allowlist genuinely rejects anything else — `voice` joining it
    // must not have accidentally opened the gate to arbitrary keys.
    await assert.rejects(
      () => Promise.resolve(update!(event, { notARealSetting: true })),
      /unsupported setting/,
    );
  } finally {
    host.dispose();
    rmSync(userData, { recursive: true, force: true });
  }
});

test('browser frames follow only the current main agent and the original window subscription', async () => {
  const { createHash, randomUUID } = await import('node:crypto');
  const { CH_BROWSER_PREVIEW } = await import('../src/shared/computerSettings');
  const sessionId = randomUUID();
  const identity = (agent: string) => createHash('sha256').update('sess:' + sessionId + ':' + agent).digest('hex') + ':sess:' + randomUUID();
  const handlers = new Map();
  const ipc = { handle: (key: string, handler: Function) => handlers.set(key,handler), removeHandler: () => {} };
  const bridge = { registerWindow: () => {}, registerIpc: () => {}, runtimeSummaries: [] };
  let active = sessionId;
  const host = new HostController({ getPublic: () => ({ activeSession: { sessionId: active } }) } as any,
    bridge as any, new DiagnosticBuffer(), undefined, ipc as any);
  const frame = { url:'http://127.0.0.1:4242' };
  const sent: unknown[] = [];
  const sender = { mainFrame:frame, isDestroyed:() => false, once:() => {}, send:(...args:unknown[]) => sent.push(args) };
  host.registerWindow(sender as any,frame.url);
  host.registerIpc();
  const watch = handlers.get(CH_BROWSER_PREVIEW);
  const event = { sender,senderFrame:frame };
  const token = randomUUID();
  try {
    assert.throws(() => watch({ sender,senderFrame:{...frame} },token,sessionId),/unauthorized/);
    const { CH_BROWSER_PANEL } = await import('../src/shared/browserPanel');
    const panel = handlers.get(CH_BROWSER_PANEL);
    host.attachComputerSettings({ panel: (owner: string) => owner } as any);
    assert.equal(await panel(event, sessionId, { action:'open' }), identity('main').split(':')[0]);
    await assert.rejects(panel(event, randomUUID(), { action:'open' }), /no longer selected/);
    watch(event,token,sessionId);
    assert.equal(host.browserAudience(identity('child')),undefined);
    const receiver = host.browserAudience(identity('main'))!;
    receiver.send(null);
    assert.deepEqual(sent,[[CH_BROWSER_PREVIEW,token,null]]);
    active = randomUUID();
    assert.equal(receiver.active(),false);
    assert.equal(host.browserAudience(identity('main')),undefined);
    const image = { browser:'chrome' as const, action:'click', jpeg:'/9j/AA==' };
    receiver.send(image);
    receiver.send(null);
    assert.deepEqual(sent.slice(1),[[CH_BROWSER_PREVIEW,token,null]]);
    active = sessionId;
    frame.url = 'https://other.test/';
    assert.equal(receiver.active(),false);
    receiver.send(image);
    assert.equal(sent.length,2);
    frame.url = 'http://127.0.0.1:4242';
    watch(event,randomUUID(),sessionId);
    watch(event,token,null);
    assert.equal(receiver.active(),false);
    assert.ok(host.browserAudience(identity('main'))?.active());
  } finally { await host.dispose(); }
});
