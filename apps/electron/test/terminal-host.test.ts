import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostController } from '../src/main/host';
import { DiagnosticBuffer } from '../src/main/host-utils';
import { SettingsStore } from '../src/main/settings';
import { CH_TERMINAL_EVENT, CH_TERMINAL_REQUEST, type TerminalEvent, type TerminalScope, type TerminalSnapshot } from '../src/shared/terminal';

test('terminal IPC validates sender, scope and window attachment without a connected model', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lingxi-terminal-host-'));
  const project = realpathSync.native(directory);
  const settings = new SettingsStore(join(directory, 'settings'));
  settings.addProject(project);
  const sessionId = '11111111-2222-4333-8444-555555555555';
  const scope = { projectPath: project, sessionId };
  settings.setActiveSessionDraft(scope);
  const handlers = new Map<string, (...args: any[]) => any>();
  const ipc = { handle: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn), removeHandler: (name: string) => handlers.delete(name) };
  const bridge = { registerWindow() {}, registerIpc() {}, isProjectClosing: () => false, get: (id: string) => id === sessionId ? { projectPath: project, connectionState: { status: 'idle' } } : { projectPath: '/another' } };
  const rows = new Map<string, TerminalSnapshot>();
  const input: string[] = [];
  const resized: string[] = [];
  let emit!: (event: TerminalEvent) => void;
  const manager = {
    setOutputPaused() {}, onEvent: (listener: typeof emit) => { emit = listener; return () => {}; }, scopeOf: (id: string) => rows.get(id)?.scope,
    hasScope: (owner: TerminalScope) => [...rows.values()].some(row => row.scope.sessionId === owner.sessionId),
    get: (id: string) => rows.get(id),
    statusOf: (id: string) => rows.get(id)?.status,
    listTabs: (owner: TerminalScope) => [...rows.values()].filter(row => row.scope.sessionId === owner.sessionId)
      .map(({ output: _, ...tab }) => tab),
    create: async (owner: TerminalScope) => { const row: TerminalSnapshot = { id: 'terminal-a', scope: owner, title: 'test', status: 'running', output: '', sequence: 0, exitCode: null }; rows.set(row.id, row); return row; },
    input: async (_id: string, data: string) => { input.push(data); }, resize: async (id: string) => { resized.push(id); }, close: async (id: string) => { rows.delete(id); },
  };
  const host = new HostController(settings, bridge as any, new DiagnosticBuffer(), undefined, ipc as any);
  host.attachTerminals(manager as any);
  const makeSender = () => {
    const frame = { url: 'http://127.0.0.1:4242' };
    const received: TerminalEvent[] = [];
    const sender = {
      mainFrame: frame, isDestroyed: () => false, once() {},
      send(channel: string, value: TerminalEvent) { if (channel === CH_TERMINAL_EVENT) received.push(value); },
    };
    host.registerWindow(sender as any, frame.url);
    return { sender, senderFrame: frame, received };
  };
  const event = makeSender(); const second = makeSender();
  host.registerIpc();
  const invoke = (request: object, from = event) => handlers.get(CH_TERMINAL_REQUEST)!(from, request);
  try {
    await assert.rejects(invoke({ kind: 'create', scope }, { ...event, senderFrame: { url: event.senderFrame.url } }), /unauthorized/);
    await assert.rejects(invoke({ kind: 'create', scope: { ...scope, sessionId: '22222222-3333-4444-8555-666666666666' } }), /different project/);
    await assert.rejects(invoke({ kind: 'create', scope: { ...scope, sessionId: '__draft__' } }), /active session/);
    const terminal = await invoke({ kind: 'create', scope });
    assert.equal(terminal.scope.sessionId, sessionId);
    const draft = { ...scope, sessionId: '__draft__' };
    await assert.rejects(invoke({ kind: 'list', scope }, second), /unsupported terminal request/);
    await assert.rejects(invoke({ kind: 'listTabs', scope: draft }, { ...second, senderFrame: { url: second.senderFrame.url } }), /unauthorized/);
    await assert.rejects(invoke({ kind: 'listTabs', scope: { ...draft, projectPath: tmpdir() } }), /project is not in the project list/);
    const resize = { kind: 'resize', terminalId: terminal.id, rows: 24, cols: 80 };
    await assert.rejects(invoke(resize, second), /not attached/);
    await invoke(resize);
    await assert.rejects(invoke({ kind: 'input', terminalId: terminal.id, data: 'pwd\r' }, second), /not attached/);
    rows.set('other', { ...terminal, id: 'other', scope: { ...scope, sessionId: 'elsewhere' } });
    assert.equal(await invoke({ kind: 'snapshot', scope, terminalId: 'other' }), undefined);
    await assert.rejects(invoke({ kind: 'input', terminalId: 'other', data: 'pwd\r' }), /not attached/);
    rows.set('foreign-project', { ...terminal, id: 'foreign-project', scope: { ...scope, projectPath: tmpdir() } });
    assert.equal(await invoke({ kind: 'snapshot', scope, terminalId: 'foreign-project' }), undefined);
    rows.delete('foreign-project');
    await assert.rejects(invoke({ kind: 'snapshot', scope, terminalId: '' }), /invalid terminal id/);
    await assert.rejects(invoke({ kind: 'snapshot', scope, terminalId: terminal.id },
      { ...second, senderFrame: { url: second.senderFrame.url } }), /unauthorized/);
    assert.deepEqual(await invoke({ kind: 'listTabs', scope: draft }, second), []);
    assert.equal(await invoke({ kind: 'snapshot', scope: draft, terminalId: terminal.id }, second), undefined);
    await assert.rejects(invoke(resize, second), /not attached/);
    const tabs = await invoke({ kind: 'listTabs', scope });
    assert.equal(tabs.length, 1);
    assert.equal('output' in tabs[0], false);
    assert.deepEqual(await invoke({ kind: 'snapshot', scope, terminalId: terminal.id }), terminal);
    await invoke({ kind: 'input', terminalId: terminal.id, data: 'pwd\r' });
    assert.deepEqual(input, ['pwd\r']);
    await assert.rejects(invoke({ kind: 'resize', terminalId: terminal.id, rows: 0, cols: 80 }), /dimensions/);
    await assert.rejects(invoke({ kind: 'input', terminalId: terminal.id, data: 'x'.repeat(65_537) }), /input/);
    await invoke({ kind: 'listTabs', scope }, second);
    const reset = { kind: 'reset' as const, terminalId: terminal.id, data: '', sequence: 1 };
    emit(reset);
    assert.deepEqual(event.received, [reset], 'relisting must preserve an existing stream');
    assert.deepEqual(second.received, [], 'a tab list alone has no output consumer');
    rows.set(terminal.id, { ...terminal, sequence: 1 });
    assert.deepEqual(await invoke({ kind: 'snapshot', scope, terminalId: terminal.id }, second), rows.get(terminal.id));
    emit({ ...reset, sequence: 2 });
    assert.deepEqual(second.received, [{ ...reset, sequence: 2 }], 'a scoped snapshot subscribes to output');
    await invoke({ kind: 'input', terminalId: terminal.id, data: 'echo hello\r' }, second);
    rows.set(terminal.id, { ...terminal, status: 'exited' });
    await invoke(resize);
    await invoke({ kind: 'close', terminalId: terminal.id });
    await invoke(resize);
    assert.deepEqual(resized, [terminal.id]);
    await assert.rejects(invoke({ ...resize, cols: 0 }), /dimensions/);
    await assert.rejects(invoke({ kind: 'input', terminalId: terminal.id, data: 'pwd\r' }), /no longer exists/);
    await invoke({ kind: 'create', scope });
    settings.removeProject(project);
    await assert.rejects(invoke({ kind: 'input', terminalId: terminal.id, data: 'pwd\r' }), /unavailable/);
  } finally { host.dispose(); rmSync(directory, { recursive: true, force: true }); }
});

/**
 * A terminal outlives the turn that opened it, so nothing in the terminal
 * manager notices that its chat or project went away — the host has to say so.
 * Every one of these hooks existed on `TerminalManager` and had no caller:
 * archiving or clearing a chat, or removing a project, left its shells running
 * with no surface that could ever reach them again, and a shell opened in the
 * draft scope was orphaned the moment the draft became a real session.
 */
test('the host tells the terminal manager when a chat or project goes away', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lingxi-terminal-lifecycle-'));
  const project = realpathSync.native(directory);
  const settings = new SettingsStore(join(directory, 'settings'));
  settings.addProject(project);
  const sessionId = '11111111-2222-4333-8444-555555555555';
  const ref = { projectPath: project, sessionId };
  const calls: string[] = [];
  const manager = {
    setOutputPaused() {}, onEvent: () => () => {},
    closeScope: async (scope: TerminalScope) => { calls.push(`closeScope:${scope.sessionId}`); },
    closeProject: async (path: string) => { calls.push(`closeProject:${path === project}`); },
    migrateScope: (from: TerminalScope, to: TerminalScope) => { calls.push(`migrate:${from.sessionId}->${to.sessionId}`); },
  };
  const replacement = { projectPath: project, sessionId: '22222222-3333-4444-8555-666666666666' };
  let newCount = 0;
  const bridge = {
    registerWindow() {}, registerIpc() {}, isProjectClosing: () => false, hasActiveWork: () => false,
    get: () => undefined,
    closeSession: async () => { calls.push('closeSession'); },
    closeProject: async () => { calls.push('closeProject:bridge'); },
    newSession: async () => ++newCount === 1 ? replacement : { projectPath: project, sessionId: '33333333-4444-4555-8666-777777777777' },
    withBackgroundSession: () => { throw new Error('archive must not start a cold session'); },
  };
  const host = new HostController(settings, bridge as any, new DiagnosticBuffer());
  host.attachTerminals(manager as any);
  (host as any).bootstrap = () => ({ settings: settings.getPublic() });
  (host as any).assertSessionBelongsToProject = async () => ({ title: 'chat' });
  (host as any).loadProjectSessions = async () => ({ sessions: [] });
  try {
    // A draft chat's shells follow it into the session it becomes: the scope id
    // is what addresses a shell, and `__draft__` stops addressing anything the
    // moment the engine hands back a real session id.
    const path = join(project, `${sessionId}.jsonl`);
    writeFileSync(path, `${JSON.stringify({ type: 'user', sessionId, cwd: project, message: { role: 'user', content: 'chat' } })}\n`);
    const row = { uuid: sessionId, title: 'chat', path, workspace_path: project,
      modified_rfc3339: new Date().toISOString(), message_count: 1, mode: 'code', empty_session: false };
    const persisted = async (source: string, id: string) => source === project && id === sessionId ? row : undefined;
    (host as any).sessionCatalog = { list: async () => ({ sessions: [] }), find: persisted, select: persisted, invalidate: () => undefined };
    const restored = await host.restoreProjectSession(project);
    assert.equal(restored.sessionId, replacement.sessionId);
    assert.deepEqual(calls, [`migrate:__draft__->${replacement.sessionId}`]);
    calls.length = 0;

    await settings.conversationSpaces.register({ ...ref, mode: 'code', projectId: project });
    await settings.conversationSpaces.setMode('code');
    settings.setActiveSession(ref);
    await (host as any).clearActiveSession(sessionId);
    assert.ok(calls.includes(`closeScope:${sessionId}`), 'clearing a chat closes its shells');
    assert.ok(calls.indexOf(`closeScope:${sessionId}`) < calls.indexOf('closeSession'),
      'the shells must be closed while the session is still addressable');

    calls.length = 0;
    settings.setActiveSession(ref);
    (host as any).scheduled = { manage: async (scope: string, request: { action: string }) => {
      assert.equal(scope, project); assert.equal(request.action, 'list'); return [];
    }, dispose() {} };
    const captured = { requested: ref, source: { ref: { ...ref, mode: 'code' }, row, transcriptPath: path },
      owner: { ...ref, mode: 'code', projectId: project }, selection: { scope: 'current', transcriptPath: path },
      apply: async (action: string) => { assert.equal(action, 'verify'); } };
    await (host as any).archiveSessionInternal(ref, captured);
    assert.ok(calls.includes(`closeScope:${sessionId}`), 'archiving a chat closes its shells');

    calls.length = 0;
    await (host as any).removeProjectInternal(project);
    assert.ok(calls.includes('closeProject:true'), 'removing a project closes every shell under it');
    assert.ok(calls.indexOf('closeProject:true') < calls.indexOf('closeProject:bridge'),
      'the shells must be closed before the runtimes they live beside');
  } finally { host.dispose(); rmSync(directory, { recursive: true, force: true }); }
});

test('a shell opened in the draft scope follows the chat the New-chat action creates', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lingxi-terminal-draft-'));
  const project = realpathSync.native(directory);
  const settings = new SettingsStore(join(directory, 'settings'));
  settings.addProject(project);
  await settings.conversationSpaces.addProject(project, 'chat');
  const created = { projectPath: project, sessionId: '33333333-4444-4555-8666-777777777777' };
  const migrations: string[] = [];
  const handlers = new Map<string, (...args: any[]) => any>();
  const ipc = { handle: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn), removeHandler: (name: string) => handlers.delete(name) };
  const bridge = { registerWindow() {}, registerIpc() {}, isProjectClosing: () => false, newSession: async () => created, get: () => undefined, activateSession() {} };
  const host = new HostController(settings, bridge as any, new DiagnosticBuffer(), undefined, ipc as any);
  host.attachTerminals({
    setOutputPaused() {}, onEvent: () => () => {},
    migrateScope: (from: TerminalScope, to: TerminalScope) => { migrations.push(`${from.sessionId}->${to.sessionId}`); },
  } as any);
  (host as any).bootstrap = () => ({ settings: settings.getPublic() });
  const frame = { url: 'http://127.0.0.1:4242' };
  const sender = { mainFrame: frame, isDestroyed: () => false, once() {}, send() {} };
  host.registerWindow(sender as any, frame.url);
  host.registerIpc();
  try {
    await handlers.get('lingxi:session:new')!({ sender, senderFrame: frame }, project, undefined);
    assert.deepEqual(migrations, [`__draft__->${created.sessionId}`]);
    assert.equal(settings.getPublic().activeSession?.sessionId, created.sessionId);
  } finally { host.dispose(); rmSync(directory, { recursive: true, force: true }); }
});
