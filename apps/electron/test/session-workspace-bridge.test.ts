import { FUSION_AVAILABLE, unavailableFusionCommand } from '../src/shared/fusionAvailability.js';
import { tr } from '../src/renderer/i18n/locale';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { isGoalClearCommand } from '../src/shared/clientCommands';
import { runInNewContext } from 'node:vm';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import {
  beginProjectCatalogRequest,
  displayedSession,
  isLatestOperation,
  isLatestProjectCatalogRequest,
  nextOperationId,
  pruneRuntimeMaps,
  recoverLatestNavigationFailure,
  shouldApplyBootstrapSnapshot,
} from '../src/renderer/bridge/bridgeRuntimeState';
import { ALL_DESKTOP_COMMANDS } from '../src/renderer/bridge/desktopCommands';
import { desktopCommandIsShadowed, resolveDesktopCommand } from '../src/renderer/bridge/slashDispatch';
import { CH_SESSION_WORKSPACE, SESSION_PICKER_EVENT } from '../src/shared/sessionWorkspace';
import { HANDOFF_PROJECT_UNAVAILABLE, HANDOFF_RETRY_EXPIRED } from '../src/shared/conversationSpaces';
import { PermissionPrompt } from '../src/renderer/components/PermissionPrompt';
import { AskUserQuestionPrompt } from '../src/renderer/components/AskUserQuestionPrompt';
import { ComputerAccessPrompt } from '../src/renderer/components/ComputerAccessPrompt';
import { conversationFromMessages } from '../src/renderer/bridge/conversation';
import { recentTranscript } from '../src/shared/sessionHistory';
import { Theme } from '../src/renderer/theme/ThemeContext';
import { tokens } from '../src/renderer/theme/tokens';

function source(path: string) {
  return ts.createSourceFile(path, readFileSync(resolve(path), 'utf8'), ts.ScriptTarget.Latest, true,
    path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}
const bridgeSource = source('src/renderer/bridge/useBridge.ts');
const composerSource = source('src/renderer/components/BetaDesktop.tsx');
const preloadSource = source('src/preload/index.ts');
const appSource = source('src/renderer/App.tsx');

function initializer(file: ts.SourceFile, name: string, property = false): string {
  let found: ts.Expression | undefined;
  const walk = (node: ts.Node): void => {
    const declaration = property
      ? (ts.isPropertyAssignment(node) ? node : undefined)
      : (ts.isVariableDeclaration(node) ? node : undefined);
    const isApiProperty = !property || (node.parent && ts.isObjectLiteralExpression(node.parent)
      && ts.isVariableDeclaration(node.parent.parent) && node.parent.parent.name.getText(file) === 'api');
    if (!found && isApiProperty && declaration?.name.getText(file) === name) found = declaration.initializer;
    ts.forEachChild(node, walk);
  };
  walk(file);
  assert.ok(found, `${name} must remain callable in ${file.fileName}`);
  return found.getText(file);
}

function evaluate(code: string, context: Record<string, unknown>): void {
  context.Error = Error;
  context.tr = tr;
  runInNewContext(ts.transpileModule(code, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React,
  } }).outputText, context);
}

function appApprovalJSX(component: string): string {
  let found: ts.Node | undefined;
  const visit = (node: ts.Node): void => {
    if (!found && ts.isJsxSelfClosingElement(node) && node.tagName.getText(appSource) === component) found = node;
    if (!found && component === 'AskUserQuestionPrompt' && ts.isJsxExpression(node)
      && node.expression && ts.isBinaryExpression(node.expression)
      && node.expression.left.getText(appSource) === 'askQuestion') found = node.expression;
    ts.forEachChild(node, visit);
  };
  visit(appSource);
  assert.ok(found, `${component} must remain connected in App`);
  return found.getText(appSource);
}

test('App exposes pending resume permission, question and computer approvals while the target session is still loading', () => {
  const permission = { request_id: 7, kind: { type: 'tool_use_confirm', tool_name: 'Bash',
    tool_input_json: '{"command":"echo deferred"}', default_allow: false } };
  const question = { request_id: 9, questions: [{ question: 'Resume mode?', header: 'Mode',
    options: [{ label: 'Safe', description: 'Keep safeguards' }], multi_select: false }] };
  const computer = { request_id: 8, reason: 'Resume deferred automation', apps: [{ label: 'Terminal' }],
    tier: 'full', clipboard_read: false, clipboard_write: false, system_key_combos: false };
  const context: any = { React, PermissionPrompt, AskUserQuestionPrompt, ComputerAccessPrompt,
    ModUiParentSite: ({ children }: { children: React.ReactNode }) => children,
    nativeAskUserQuestionProps: (request: unknown) => request,
    askUserQuestionWithResponseProps: (request: unknown) => request,
    settledSession: { projectPath: '/target', sessionId: 'B' },
    bridge: { sessionLoading: true, sessionReady: false, pendingPermission: permission,
      pendingAskUserQuestion: question, pendingComputerAccess: computer },
  };
  evaluate('globalThis.askQuestion = ' + initializer(appSource, 'askQuestion'), context);
  assert.equal(context.askQuestion, question);
  (globalThis as { React?: typeof React }).React = React;
  for (const [component, text] of [
    ['PermissionPrompt', 'echo deferred'], ['AskUserQuestionPrompt', 'Resume mode?'], ['ComputerAccessPrompt', 'Terminal'],
  ]) {
    evaluate('globalThis.element = ' + appApprovalJSX(component!), context);
    const html = renderToStaticMarkup(React.createElement(Theme.Provider, { value: tokens(true) }, context.element));
    assert.ok(html.includes(text!), `${component} must render its pending target request before resume completes`);
  }
  Object.assign(context.bridge, { pendingPermission: null, pendingAskUserQuestion: null, pendingComputerAccess: null });
  evaluate('globalThis.askQuestion = ' + initializer(appSource, 'askQuestion'), context);
  for (const component of ['PermissionPrompt', 'AskUserQuestionPrompt', 'ComputerAccessPrompt']) {
    evaluate('globalThis.element = ' + appApprovalJSX(component), context);
    assert.equal(renderToStaticMarkup(React.createElement(Theme.Provider, { value: tokens(true) }, context.element)), '');
  }
});

test('App releases the picker background for approvals and the current read-only preview', () => {
  let backgroundActive: ts.Expression | undefined;
  const visit = (node: ts.Node): void => {
    // The first boundary owns the app shell; Settings has a separate boundary
    // when a project dialog opens above it.
    if (!backgroundActive && ts.isJsxOpeningElement(node) && node.tagName.getText(appSource) === 'SettingsBackground') {
      const attribute = node.attributes.properties.find(property => ts.isJsxAttribute(property)
        && property.name.getText(appSource) === 'active');
      if (attribute && ts.isJsxAttribute(attribute) && attribute.initializer && ts.isJsxExpression(attribute.initializer)) {
        backgroundActive = attribute.initializer.expression;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(appSource); assert.ok(backgroundActive);
  const context: any = { sessionPicker: { id: 1 }, settingsRoute: null, page: 'teams',
    bridge: { projectCreationOpen: false, sessionLoading: true, pendingPermission: null, pendingAskUserQuestion: null, pendingComputerAccess: null } };
  const evaluatePreviewSurface = () => {
    for (const name of ['pickerPreview', 'sessionPickerSuspended', 'conversationCovered', 'showTranscript']) {
      evaluate(`globalThis.${name} = ` + initializer(appSource, name), context);
    }
    evaluate('globalThis.backgroundActive = ' + backgroundActive!.getText(appSource), context);
  };
  for (const request of ['pendingPermission', 'pendingAskUserQuestion', 'pendingComputerAccess']) {
    context.bridge[request] = { request_id: 7 };
    evaluatePreviewSurface();
    assert.equal(context.sessionPickerSuspended, true, request);
    assert.equal(context.backgroundActive, false, request);
    context.bridge.projectCreationOpen = true;
    evaluatePreviewSurface();
    assert.equal(context.backgroundActive, true, 'a project dialog keeps the app shell inert');
    context.bridge.projectCreationOpen = false;
    context.bridge[request] = null;
  }
  evaluatePreviewSurface();
  assert.equal(context.sessionPickerSuspended, false);
  assert.equal(context.backgroundActive, true, 'the in-flight picker resumes after its request is answered');
  context.bridge.sessionResumePreview = { pickerRequestId: 2 };
  evaluatePreviewSurface();
  assert.equal(context.sessionPickerSuspended, false, 'another picker attempt cannot uncover this picker');
  context.bridge.sessionResumePreview = { pickerRequestId: 1 };
  evaluatePreviewSurface();
  assert.equal(context.sessionPickerSuspended, true);
  assert.equal(context.backgroundActive, false);
  assert.equal(context.showTranscript, true);
  assert.equal(context.page, 'teams', 'preview does not commit page navigation');
  context.bridge.sessionResumePreview = undefined;
  evaluatePreviewSurface();
  assert.equal(context.sessionPickerSuspended, false);
  assert.equal(context.showTranscript, false, 'clearing the preview restores the previous surface');
  context.bridge.sessionLoading = false;
  context.bridge.pendingPermission = { request_id: 7 };
  evaluatePreviewSurface();
  assert.equal(context.sessionPickerSuspended, false, 'ordinary active-session cards do not dismiss an unrelated picker');
});

test('pending resume approval callbacks route all decisions to the target runtime before sessionReady', async () => {
  const previous = { projectPath: '/old', sessionId: 'A' }, pending = { projectPath: '/target', sessionId: 'B' };
  const permission = { request_id: 7 }, computer = { request_id: 8 }, question = { request_id: 9 };
  const calls: unknown[] = [], acknowledged: unknown[] = [];
  const context: any = {
    useCallback: (fn: unknown) => fn,
    activeSessionId: displayedSession(previous, pending)!.sessionId, activeSessionIdRef: { current: 'B' },
    sessionReady: false, sessionLoading: true,
    permissionQueue: [permission], computerAccessQueue: [computer], askUserQuestionQueue: [question],
    runtimeStatesRef: { current: new Map([['B', { permissionQueue: [permission], computerAccessQueue: [computer], askUserQuestionQueue: [question] }]]) },
    removedRuntimeIds: { current: new Set() },
    acknowledgeInteraction: (...args: unknown[]) => acknowledged.push(args), updateRuntime() {},
    capture: (error: unknown) => { throw error; }, isPermissionRequestGone: () => false,
    host: Object.fromEntries(['approve', 'deny', 'approveComputerAccess', 'denyComputerAccess', 'answerAskUserQuestion', 'cancelAskUserQuestion']
      .map(name => [name, async (...args: unknown[]) => { calls.push([name, ...args]); }])),
  };
  const computerResponse = { granted_apps: ['Terminal'], clipboard_read: false, clipboard_write: false, system_key_combos: false };
  const answers = { 'Resume mode?': 'Safe' };
  for (const [name, args] of [
    ['approve', [7]], ['deny', [7]], ['approveComputerAccess', [8, computerResponse]],
    ['denyComputerAccess', [8]], ['answerAskUserQuestion', [9, answers]], ['cancelAskUserQuestion', [9]],
  ] as Array<[string, unknown[]]>) {
    evaluate('globalThis.decide = ' + initializer(bridgeSource, name), context);
    await context.decide(...args);
    assert.deepEqual(calls.at(-1), [name, 'B', ...args, ...(name === 'approve' ? [undefined] : [])]);
    assert.equal((acknowledged.at(-1) as unknown[])[0], 'B');
  }
  assert.equal(calls.length, 6);
  context.removedRuntimeIds.current.add('B');
  await context.decide(9);
  assert.equal(calls.length, 6, 'retired target callbacks cannot resolve a different runtime');
});

test('a newer session open supersedes a pending load and ignores its late success or failure', async () => {
  for (const failure of [false, true]) {
    const first = deferred<any>(), second = deferred<any>(), snapshots: any[] = [], errors: unknown[] = [];
    const calls: unknown[] = [];
    const context: any = {
      useCallback: (fn: unknown) => fn, nextOperationId,
      navigationOperationRef: { current: 0 }, pendingSessionRef: { current: null }, sessionLoadingRef: { current: false },
      clearResumePreview() {},
      removedRuntimeIds: { current: new Set() }, setSessionReady() {}, setPendingSession() {}, setError() {},
      applyBootstrap: (snapshot: unknown) => snapshots.push(snapshot), capture: (error: unknown) => errors.push(error),
      isCurrentNavigationOperation: (operation: number) => operation === context.navigationOperationRef.current,
      host: { openSession: (_path: string, id: string) => { calls.push(id); return id === 'A' ? first.promise : second.promise; } },
    };
    evaluate('globalThis.beginNavigationOperation = ' + initializer(bridgeSource, 'beginNavigationOperation'), context);
    evaluate('globalThis.openSession = ' + initializer(bridgeSource, 'openSession'), context);
    const openingA = context.openSession('/target', 'A');
    const openingB = context.openSession('/other', 'B');
    assert.deepEqual(calls, ['A', 'B']);
    assert.equal(context.pendingSessionRef.current.sessionId, 'B');
    const snapshot = { revision: 2, activeSession: { projectPath: '/other', sessionId: 'B' } };
    second.resolve(snapshot); await openingB;
    assert.equal(context.sessionLoadingRef.current, false);
    if (failure) first.reject(new Error('old load failed'));
    else first.resolve({ revision: 1, activeSession: { projectPath: '/target', sessionId: 'A' } });
    assert.equal(await openingA, false);
    assert.deepEqual(snapshots, [snapshot]);
    assert.deepEqual(errors, []);
  }
});

test('page navigation stays available during session loading and respects an open project dialog', () => {
  const calls: unknown[] = [];
  const context: any = {
    desktopFeatures: { localApps: true, datasetManagement: true }, setLocalAppNavigationError: assert.fail,
    useCallback: (fn: unknown) => fn, localAppBridge: { current: { sessionLoading: true, projectCreationOpen: false } },
    clearInboxPreview: () => {}, cancelLocalAppNavigation: () => calls.push('cancel-local'), setPage: (page: string) => calls.push(['page', page]),
  };
  evaluate('globalThis.sessionNavigationBlocked = ' + initializer(appSource, 'sessionNavigationBlocked'), context);
  evaluate('globalThis.openPage = ' + initializer(appSource, 'openPage'), context);
  context.openPage('apps'); context.openPage('scheduled');
  assert.deepEqual(calls, ['cancel-local', ['page', 'apps'], 'cancel-local', ['page', 'scheduled']]);
  context.localAppBridge.current = { sessionLoading: true, projectCreationOpen: true };
  context.openPage('chat');
  assert.equal(calls.length, 4);
});

test('sidebar callbacks allow another session to open during a pending resume', async () => {
  const calls: unknown[] = [];
  const context: any = { useCallback: (fn: unknown) => fn, Element: class Element {},
    bridge: { sessionLoading: true, projectCreationOpen: false, openSession: async () => calls.push('open'), newSession: async () => calls.push('new') },
    onOpenChat: () => calls.push('chat'), setOpeningSessionKey: () => calls.push('opening'),
    setExpandedProjects: () => calls.push('expand'), setEditingProject: () => calls.push('editing'),
  };
  for (const callback of ['blockNavigation', 'openSidebarSession', 'editProject']) {
    evaluate(`globalThis.${callback} = ` + initializer(composerSource, callback), context);
  }
  const event = { preventDefault: () => calls.push('prevent'), stopPropagation: () => calls.push('stop') };
  context.blockNavigation(event);
  context.openSidebarSession('/other', 'B');
  assert.deepEqual(calls, ['chat', 'opening', 'open']);
  await Promise.resolve(); await Promise.resolve();
  calls.length = 0;
  context.bridge.projectCreationOpen = true;
  context.blockNavigation(event); context.openSidebarSession('/other', 'C'); context.editProject('/other');
  assert.deepEqual(calls, ['prevent', 'stop']);
});

test('ordinary session loading keeps navigation available and pending approvals keep their current owner', () => {
  let effect: ts.Expression | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.getText(composerSource) === 'useLayoutEffect'
      && node.arguments[0]?.getText(composerSource).includes("asideRef.current?.toggleAttribute('inert'")) effect = node.arguments[0];
    ts.forEachChild(node, visit);
  };
  visit(composerSource); assert.ok(effect);
  const flags = new Map<string, boolean>();
  const ref = (name: string) => ({ current: { toggleAttribute: (_attribute: string, active: boolean) => flags.set(name, active) } });
  const context: any = { bridge: { sessionLoading: true, projectCreationOpen: false, resumeApprovalPending: false }, sidebarCollapsed: false,
    asideRef: ref('sidebar'), railRef: ref('rail') };
  evaluate('globalThis.updateNavigation = ' + effect.getText(composerSource), context);
  context.updateNavigation();
  assert.deepEqual([...flags], [['sidebar', false], ['rail', false]]);
  context.bridge.resumeApprovalPending = true; context.updateNavigation();
  assert.deepEqual([...flags], [['sidebar', true], ['rail', true]]);
  context.bridge.resumeApprovalPending = false;
  context.sidebarCollapsed = true; context.updateNavigation();
  assert.deepEqual([...flags], [['sidebar', true], ['rail', false]]);
  context.bridge.projectCreationOpen = true; context.updateNavigation();
  assert.deepEqual([...flags], [['sidebar', true], ['rail', true]]);
});

test('a deep link fetched before resume admission cannot navigate after the target becomes pending', async () => {
  let handler: ts.Expression | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && node.left.getText(appSource) === 'linkHandler.current') handler = node.right;
    ts.forEachChild(node, visit);
  };
  visit(appSource); assert.ok(handler);
  const delivery = deferred<unknown>(), calls: unknown[] = [];
  let blocked = false;
  const context: any = { bridge: { bootstrap: {}, sessionLoading: false },
    settingsRoute: null, sessionPicker: null, terminal: { hasCommandReview: false },
    linkSurfacePending: { current: false }, linkBusy: { current: false }, linkHandler: { current() {} },
    sessionNavigationBlocked: () => blocked, cancelLocalAppNavigation: () => calls.push('cancel-local'),
    window: { lingxi: { deepLinks: { next: () => { calls.push('next'); return delivery.promise; },
      acknowledge: async (...args: unknown[]) => calls.push(['acknowledge', ...args]) } } },
  };
  evaluate('globalThis.navigate = ' + handler.getText(appSource), context);
  context.navigate(); assert.deepEqual(calls, ['next']);
  blocked = true; context.bridge.sessionLoading = true;
  delivery.resolve({ id: 'linked-B', target: { route: 'session/B', params: {} }, projectPath: '/other' });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['next', ['acknowledge', 'linked-B', 'Wait for the session to finish opening before navigating.']]);
  assert.equal(context.linkBusy.current, false);
  context.navigate();
  assert.equal(calls.length, 2, 'links arriving during pending resume remain queued instead of requesting a delivery');
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function workspaceHarness() {
  const response = deferred<unknown>();
  const applied: unknown[] = [], errors: unknown[] = [], cleared: unknown[] = [], calls: unknown[] = [];
  const context: any = {
    useCallback: (fn: unknown) => fn,
    host: { updateSessionWorkspace: (...args: unknown[]) => { calls.push(args); return response.promise; } },
    activeSessionIdRef: { current: 'A' }, sessionLoadingRef: { current: false },
    navigationOperationRef: { current: 0 }, nextOperationId,
    isCurrentNavigationOperation: (id: number) => isLatestOperation(id, context.navigationOperationRef.current),
    applyBootstrap: (snapshot: unknown) => applied.push(snapshot),
    setError: (value: unknown) => cleared.push(value),
    capture: (cause: unknown) => { errors.push(cause); throw cause; },
  };
  evaluate('globalThis.update = ' + initializer(bridgeSource, 'updateSessionWorkspace'), context);
  return { context, response, applied, errors, cleared, calls };
}

test('the preload forwards workspace operations and catalog scope on their IPC channels', async () => {
  const calls: unknown[] = [];
  const context: any = {
    CH_SESSION_WORKSPACE, CH_PROJECT_SESSIONS_LIST: 'lingxi:project-sessions:list',
    ipcRenderer: { invoke: async (...args: unknown[]) => { calls.push(args); return null; } },
  };
  evaluate('globalThis.update = ' + initializer(preloadSource, 'updateSessionWorkspace', true), context);
  evaluate('globalThis.list = ' + initializer(preloadSource, 'listProjectSessions', true), context);
  const operation = { action: 'cd', path: '../next' };
  assert.equal(await context.update('A', operation), null);
  await context.list('/current', 'repository');
  assert.deepEqual(calls, [
    [CH_SESSION_WORKSPACE, 'A', operation],
    ['lingxi:project-sessions:list', '/current', 'repository'],
  ]);
});

test('preload preserves ordinary two-argument opens and transports exact picker selections unchanged', async () => {
  const calls: unknown[] = [];
  const context: any = { CH_SESSION_OPEN: 'lingxi:session:open',
    ipcRenderer: { invoke: async (...args: unknown[]) => { calls.push(args); return {}; } },
  };
  evaluate('globalThis.open = ' + initializer(preloadSource, 'openSession', true), context);
  await context.open('/current', 'A');
  const selection = { scope: 'repository', transcriptPath: '/other/selected.jsonl' };
  await context.open('/current', 'A', selection);
  assert.deepEqual(calls, [
    ['lingxi:session:open', '/current', 'A'], ['lingxi:session:open', '/current', 'A', selection],
  ]);
});

test('useBridge transports a picker selection while retaining the standard openSession behavior', async () => {
  const calls: unknown[] = [], snapshots: unknown[] = [];
  let snapshot = { revision: 1, activeSession: { projectPath: '/canonical', sessionId: 'A' } };
  const context: any = {
    useCallback: (fn: unknown) => fn,
    host: { openSession: async (...args: unknown[]) => { calls.push(args); return snapshot; } },
    beginNavigationOperation: () => 1, pendingSessionRef: { current: null }, sessionLoadingRef: { current: false },
    clearResumePreview() {},
    removedRuntimeIds: { current: new Set() }, setSessionReady() {}, setPendingSession() {}, setError() {},
    isCurrentNavigationOperation: () => true, applyBootstrap: (value: unknown) => snapshots.push(value),
    capture: (cause: unknown) => { throw cause; },
  };
  evaluate('globalThis.open = ' + initializer(bridgeSource, 'openSession'), context);
  const selection = { scope: 'all', transcriptPath: '/other/chosen-copy.jsonl' };
  assert.deepEqual({ ...await context.open('/current', 'A', selection) }, snapshot.activeSession);
  snapshot = { revision: 2, activeSession: { projectPath: '/canonical', sessionId: 'B' } };
  assert.deepEqual({ ...await context.open('/current', 'B') }, snapshot.activeSession);
  assert.deepEqual(calls, [['/current', 'A', selection], ['/current', 'B']]);
  assert.deepEqual(snapshots.map((value: any) => value.activeSession.sessionId), ['A', 'B']);
  assert.equal(await context.open('/current', 'unrelated'), false, 'a different acknowledged UUID cannot become an authoring target');
});

test('read-only preview matches the exact open attempt, even for two copies with the same UUID', async () => {
  const sessionId = '11111111-2222-4333-8444-555555555555';
  const first = deferred<unknown>(), second = deferred<unknown>();
  let request = 0, published: any = null;
  const calls: unknown[][] = [], selected: unknown[] = [];
  const context: any = {
    useCallback: (fn: unknown) => fn, nextOperationId, conversationFromMessages, recentTranscript,
    crypto: { randomUUID: () => `token-${++request}` },
    host: { onSessionResumePreview() {}, openSessionWithPreview: (...args: unknown[]) => {
      calls.push(args);
      return args[4] === 'token-1' ? first.promise : second.promise;
    } },
    bootstrapRef: { current: { conversationSpaces: { activeMode: 'code' } } },
    navigationOperationRef: { current: 0 }, pendingSessionRef: { current: null }, sessionLoadingRef: { current: false },
    resumePreviewRequest: { current: null }, setResumePreview: (value: unknown) => { published = value; },
    removedRuntimeIds: { current: new Set() }, setSessionReady() {}, setPendingSession() {}, setError() {},
    isCurrentNavigationOperation: (operation: number) => operation === context.navigationOperationRef.current,
    applyBootstrap: (snapshot: unknown) => selected.push(snapshot), capture(cause: unknown) { throw cause; },
  };
  const previewFn = bridgeSource.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'previewConversation');
  assert.ok(previewFn);
  evaluate(previewFn.getText(bridgeSource), context);
  for (const name of ['clearResumePreview', 'acceptResumePreview', 'beginNavigationOperation', 'openSession']) {
    evaluate(`globalThis.${name} = ` + initializer(bridgeSource, name), context);
  }
  const a = { scope: 'all', transcriptPath: '/path/other.jsonl' };
  const b = { scope: 'all', transcriptPath: '/path/chosen.jsonl' };
  const openingA = context.openSession('/alias', sessionId, a);
  const openingB = context.openSession('/alias', sessionId, b, undefined, undefined, undefined, 57);
  assert.deepEqual(calls, [['/alias', sessionId, a, undefined, 'token-1'], ['/alias', sessionId, b, undefined, 'token-2']]);

  const show = (requestId: string, mode: string, text: string, id = sessionId) => context.acceptResumePreview({
    requestId, session: { projectPath: '/canonical', sessionId: id, mode },
    messages: [{ role: 'assistant', blocks: [{ type: 'text', text }] }],
  });
  show('token-1', 'code', 'stale transcript');
  show('token-2', 'chat', 'wrong mode');
  show('token-2', 'code', 'wrong owner', 'different-session');
  assert.equal(published, null);
  show('token-2', 'code', 'selected transcript');
  assert.equal(published.pickerRequestId, 57);
  assert.equal(published.conversation.sessionKey, sessionId);
  assert.equal(published.conversation.items[0].text, 'selected transcript');
  const preview = published.conversation;
  show('token-2', 'code', 'duplicate receipt');
  assert.equal(published.conversation, preview);
  assert.equal(context.sessionLoadingRef.current, true);

  const live = { items: [] };
  context.bridge = { sessionLoading: true, sessionResumePreview: { conversation: preview }, conversation: live };
  evaluate('globalThis.transcript = ' + initializer(appSource, 'displayedTranscript'), context);
  assert.equal(context.transcript, preview);
  const snapshot = { revision: 2, activeSession: { projectPath: '/canonical', sessionId } };
  second.resolve(snapshot);
  await openingB;
  assert.equal(context.sessionLoadingRef.current, false);
  assert.equal(published, null);
  context.bridge.sessionLoading = false;
  evaluate('globalThis.transcript = ' + initializer(appSource, 'displayedTranscript'), context);
  assert.equal(context.transcript, live);
  show('token-2', 'code', 'late receipt');
  assert.equal(published, null);

  first.resolve({ revision: 1, activeSession: { projectPath: '/different', sessionId } });
  assert.equal(await openingA, false);
  assert.deepEqual(selected, [snapshot]);
});

test('Local App open retains the displayed owner until the host confirms its source', async () => {
  const gate = deferred<any>(), calls: unknown[] = [], pending: unknown[] = [], snapshots: unknown[] = [];
  const current = { projectPath: '/original', sessionId: 'A' };
  const appId = `a${'1'.repeat(32)}`;
  const context: any = {
    useCallback: (fn: unknown) => fn, bootstrapRef: { current: { activeSession: current, settings: {} } },
    host: { openSession: (...args: unknown[]) => { calls.push(args); return gate.promise; } },
    beginNavigationOperation: () => 1, pendingSessionRef: { current: null }, sessionLoadingRef: { current: false },
    clearResumePreview() {},
    removedRuntimeIds: { current: new Set() }, setSessionReady() {}, setPendingSession: (value: unknown) => pending.push(value), setError() {},
    isCurrentNavigationOperation: () => true, applyBootstrap: (value: unknown) => snapshots.push(value), capture(error: unknown) { throw error; },
  };
  evaluate('globalThis.open = ' + initializer(bridgeSource, 'openSession'), context);
  const opening = context.open('/app/source', 'B', undefined, 'code', appId, 7);
  assert.deepEqual(pending[0], current, 'the unverified target is not displayed');
  assert.deepEqual(calls, [['/app/source', 'B', undefined, 'code', appId, 7]]);
  gate.resolve({ revision: 2, activeSession: { projectPath: '/app/source', sessionId: 'B' } });
  assert.equal((await opening).sessionId, 'B');
  assert.equal(snapshots.length, 1);
});

test('the ordinary sidebar opens the exact transcript from its displayed Current catalog', async () => {
  const response = deferred<boolean>(), calls: unknown[] = [], opening: unknown[] = [];
  let openedChat = 0, openingKey: string | null = null;
  const context: any = {
    useCallback: (fn: unknown) => fn,
    onOpenChat: () => { openedChat++; },
    setOpeningSessionKey: (next: string | null | ((previous: string | null) => string | null)) => {
      openingKey = typeof next === 'function' ? next(openingKey) : next; opening.push(openingKey);
    },
    bridge: { bootstrap: { projectCatalogs: {
      '/current-A': { sessions: [{ uuid: 'same-uuid', path: '/aliases/newer copy B/session.jsonl' }] },
      '/other': { sessions: [{ uuid: 'same-uuid', path: '/other/wrong-copy.jsonl' }] },
    } }, openSession: (...args: unknown[]) => { calls.push(structuredClone(args)); return response.promise; } },
  };
  evaluate('globalThis.open = ' + initializer(composerSource, 'openSidebarSession'), context);
  context.open('/current-A', 'same-uuid');
  assert.equal(openedChat, 1);
  assert.deepEqual(calls, [['/current-A', 'same-uuid', { scope: 'current', transcriptPath: '/aliases/newer copy B/session.jsonl' }]]);
  assert.equal(openingKey, '/current-A\0same-uuid');
  response.resolve(true); await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(opening, ['/current-A\0same-uuid', null]);
});

test('pinned or archived sidebar rows absent from the Current catalog retain the exact two-argument UUID fallback', async () => {
  for (const bootstrap of [undefined, { projectCatalogs: {} }, { projectCatalogs: { '/current': { sessions: [{ uuid: 'another-id', path: '/another.jsonl' }] } } }]) {
    const calls: unknown[] = [];
    const context: any = {
      useCallback: (fn: unknown) => fn, onOpenChat: undefined, setOpeningSessionKey() {},
      bridge: { bootstrap, openSession: async (...args: unknown[]) => { calls.push(args); return true; } },
    };
    evaluate('globalThis.open = ' + initializer(composerSource, 'openSidebarSession'), context);
    context.open('/current', 'absent-id');
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(calls, [['/current', 'absent-id']]);
  }
});

test('sidebar opens a provisional session by ID and follows exact paths as the Current catalog refreshes', async () => {
  let cached: unknown, dependencies: unknown[] | undefined;
  const calls: unknown[] = [];
  const useCallback = (callback: unknown, nextDependencies: unknown[]) => {
    if (!dependencies || dependencies.some((previous, index) => !Object.is(previous, nextDependencies[index]))) {
      cached = callback; dependencies = nextDependencies;
    }
    return cached;
  };
  const openSession = async (...args: unknown[]) => { calls.push(structuredClone(args)); return true; };
  const onOpenChat = () => {};
  for (const path of ['', '/saved/old-A.jsonl', '/saved/fresh-B.jsonl']) {
    // Each render gets its own closure, while React's dependency cache persists.
    const context: any = { useCallback, onOpenChat, setOpeningSessionKey() {},
      bridge: { openSession, bootstrap: { projectCatalogs: { '/current': { sessions: [{ uuid: 'same-id', path }] } } } } };
    evaluate('globalThis.open = ' + initializer(composerSource, 'openSidebarSession'), context);
    context.open('/current', 'same-id');
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  assert.deepEqual(calls, [
    ['/current', 'same-id'],
    ['/current', 'same-id', { scope: 'current', transcriptPath: '/saved/old-A.jsonl' }],
    ['/current', 'same-id', { scope: 'current', transcriptPath: '/saved/fresh-B.jsonl' }],
  ]);
});

test('canceling a native workspace picker preserves the existing UI and error', async () => {
  const h = workspaceHarness();
  const pending = h.context.update('A', { action: 'cd' });
  h.response.resolve(null);
  assert.equal(await pending, null);
  assert.deepEqual(h.applied, []);
  assert.deepEqual(h.cleared, []);
  assert.deepEqual(h.errors, []);
});

test('a successful workspace operation applies its authoritative bootstrap', async () => {
  const h = workspaceHarness(), snapshot = { revision: 7 };
  const operation = { action: 'add-dir', path: '/other' };
  const pending = h.context.update('A', operation);
  h.response.resolve(snapshot);
  assert.equal(await pending, snapshot);
  assert.deepEqual(h.calls, [['A', operation]]);
  assert.deepEqual(h.applied, [snapshot]);
  assert.deepEqual(h.cleared, [null]);
});

test('workspace results cannot replace a later navigation or a different active session', async () => {
  for (const move of ['navigation', 'session']) {
    const h = workspaceHarness();
    const pending = h.context.update('A', { action: 'cd', path: '/other' });
    if (move === 'navigation') h.context.navigationOperationRef.current += 1;
    else h.context.activeSessionIdRef.current = 'B';
    h.response.resolve({ revision: 8 });
    await pending;
    assert.deepEqual(h.applied, []);
    assert.deepEqual(h.cleared, []);
  }
});

test('workspace failures reject their caller and only capture the originating active session', async () => {
  for (const moved of [false, true]) {
    const h = workspaceHarness(), failure = new Error('Directory does not exist.');
    const pending = h.context.update('A', { action: 'cd', path: '/missing' });
    if (moved) h.context.activeSessionIdRef.current = 'B';
    h.response.reject(failure);
    await assert.rejects(pending, /Directory does not exist/);
    assert.deepEqual(h.errors, moved ? [] : [failure]);
    assert.deepEqual(h.applied, []);
  }
});

test('workspace changes require the current session and reject while navigation is loading', async () => {
  const missing = workspaceHarness();
  missing.context.activeSessionIdRef.current = null;
  await assert.rejects(missing.context.update('', { action: 'cd' }), /active session is required/);
  assert.deepEqual(missing.calls, []);
  const stale = workspaceHarness();
  await assert.rejects(stale.context.update('B', { action: 'add-dir' }), /active session changed/);
  assert.deepEqual(stale.calls, []);
  const loading = workspaceHarness();
  loading.context.sessionLoadingRef.current = true;
  await assert.rejects(loading.context.update('A', { action: 'cd' }), /finish opening/);
  assert.deepEqual(loading.calls, []);
});

test('expanded session scopes do not overwrite or supersede the default sidebar catalog', async () => {
  const current = deferred<unknown>(), all = deferred<unknown>();
  const calls: unknown[] = [];
  let bootstrap: any = { projectCatalogs: { '/project': { sessions: [{ uuid: 'old' }] } } };
  const context: any = {
    useCallback: (fn: unknown) => fn,
    host: { listProjectSessions: (path: string, scope: string) => {
      calls.push([path, scope]);
      return scope === 'current' ? current.promise : all.promise;
    } },
    catalogRequestGenerations: { current: new Map() },
    latestBootstrapRevisionRef: { current: 1 },
    beginProjectCatalogRequest, isLatestProjectCatalogRequest,
    setBootstrap: (update: (previous: unknown) => unknown) => { bootstrap = update(bootstrap); },
  };
  evaluate('globalThis.list = ' + initializer(bridgeSource, 'listProjectSessions'), context);
  const defaultList = context.list('/project'), expandedList = context.list('/project', 'all');
  all.resolve({ projectPath: '/project', sessions: [{ uuid: 'outside' }] });
  assert.equal((await expandedList).sessions[0].uuid, 'outside');
  assert.equal(bootstrap.projectCatalogs['/project'].sessions[0].uuid, 'old');
  current.resolve({ projectPath: '/project', sessions: [{ uuid: 'inside' }] });
  assert.equal((await defaultList).projectPath, '/project');
  assert.equal(bootstrap.projectCatalogs['/project'].sessions[0].uuid, 'inside');
  assert.deepEqual(calls, [['/project', 'current'], ['/project', 'all']]);
});

function catalogNavigationHarness() {
  const mutation = deferred<unknown>();
  const metadataRequests: Array<{ response: ReturnType<typeof deferred<any>> }> = [];
  const requests: Array<{ projectPath: string; scope: string; response: ReturnType<typeof deferred<any>> }> = [];
  const initial = { revision: 1, conversationSpaces: { globalWorkspaces: { chat: '/global/chat', code: '/global/code' }, activeMode: 'code', projects: {}, sessions: [], navigation: { chat: { projectId: null }, code: { projectId: '/A' } } }, settings: { projects: ['/A', '/B'] }, activeSession: { projectPath: '/A', sessionId: 'chat-A' },
    projectCatalogs: { '/A': { sessions: [{ uuid: 'chat-A' }] }, '/B': { sessions: [] } } };
  let bootstrap: any = null, runtimes = new Map(), deferCatalogUpdates = false;
  const queuedCatalogUpdates: Array<(previous: unknown) => unknown> = [];
  const context: any = {
    bootstrap: null,
    useCallback: (fn: unknown) => fn,
    host: {
      listProjectSessions: (projectPath: string, scope: string) => {
        const response = deferred<any>(); requests.push({ projectPath, scope, response }); return response.promise;
      },
      updateSessionWorkspace: () => mutation.promise, removeProject: () => mutation.promise,
      touchSession: () => { const response = deferred<any>(); metadataRequests.push({ response }); return response.promise; },
      renameSession: () => { const response = deferred<any>(); metadataRequests.push({ response }); return response.promise; },
    },
    shouldApplyBootstrapSnapshot, pruneRuntimeMaps, beginProjectCatalogRequest, isLatestProjectCatalogRequest, nextOperationId,
    messageFrom: (cause: Error) => cause.message,
    latestBootstrapRevisionRef: { current: null }, latestBootstrapProjectPathsRef: { current: new Set() },
    pendingSessionRef: { current: null }, sessionLoadingRef: { current: false }, requestedSpaceRef: { current: null },
    confirmedSpaceRef: { current: null }, bootstrapRef: { current: null },
    handoffRef: { current: null },
    setLinkDraft(value: unknown) { context.linkDraft = value; },
    setHandoffPending(value: boolean) { context.handoffPending = value; },
    setHandoffRetrySource(value: string | null) { context.handoffRetrySource = value; },
    draftPreviews: new Map(), setDraftPreviews(update: Map<string, string> | ((value: Map<string, string>) => Map<string, string>)) {
      context.draftPreviews = typeof update === 'function' ? update(context.draftPreviews) : update;
    },
    setDraftAdoption: (value: unknown) => { context.adoption = value; },
    activeSessionIdRef: { current: 'chat-A' }, navigationOperationRef: { current: 0 },
    catalogRequestGenerations: { current: new Map() }, removedRuntimeIds: { current: new Set() },
    pendingCatalogMutations: { current: new Map() }, setCatalogMutationRevision() {},
    isCurrentNavigationOperation: (id: number) => isLatestOperation(id, context.navigationOperationRef.current),
    completeTrackedSpeech() {}, setSessionReady() {}, setPendingSession() {}, setError() {},
    clearResumePreview() {},
    capture: (cause: unknown) => { throw cause; },
    setRuntimeStates: (update: (previous: unknown) => Map<unknown, unknown>) => { runtimes = update(runtimes); },
    setBootstrap: (update: unknown) => {
      if (typeof update === 'function' && deferCatalogUpdates) { queuedCatalogUpdates.push(update as (previous: unknown) => unknown); return; }
      bootstrap = typeof update === 'function' ? update(bootstrap) : update;
      context.bootstrap = bootstrap;
      context.bootstrapRef.current = bootstrap;
    },
  };
  for (const name of ['turnActiveRefs', 'engineTurnActiveRefs', 'slashPendingRefs', 'pendingFusionDispatches',
    'sideQuestionTurns', 'cancellingRefs', 'cancellationTasks', 'pendingTrackedTurns', 'activeTrackedTurns', 'sharedDesktopCacheRef']) {
    context[name] = { current: new Map() };
  }
  for (const name of ['applyBootstrap', 'beginNavigationOperation', 'listProjectSessions', 'refreshCatalogMutation', 'reconcileCatalogMutations', 'mutateSessionCatalog', 'updateSessionWorkspace', 'removeProject', 'touchSession', 'renameSession']) {
    evaluate(`globalThis.${name} = ` + initializer(bridgeSource, name), context);
  }
  context.applyBootstrap(initial);
  return { context, requests, metadataRequests, mutation, initial, bootstrap: () => bootstrap,
    deferCatalogUpdates: () => { deferCatalogUpdates = true; },
    flushCatalogUpdates: () => {
      for (const update of queuedCatalogUpdates.splice(0)) bootstrap = update(bootstrap);
      context.bootstrap = bootstrap;
      context.bootstrapRef.current = bootstrap;
    },
  };
}

test('changing the composer account clears old previews, linked text and retry state even for a shared UUID', () => {
  const { context, initial } = catalogNavigationHarness();
  context.draftPreviews.set('same-id', 'prior account');
  context.handoffRef.current = { requestId: 'old' };
  context.handoffPending = true;
  context.handoffRetrySource = 'same-id';
  context.linkDraft = { sessionId: 'same-id', text: 'draft' };
  context.applyBootstrap({ ...initial, revision: initial.revision + 1,
    conversationSpaces: { ...initial.conversationSpaces, composer: { scope: 'next' }, drafts: [{ sessionId: 'same-id' }] } });
  assert.equal(context.draftPreviews.size, 0);
  assert.equal(context.handoffRef.current, null);
  assert.equal(context.handoffPending, false);
  assert.equal(context.handoffRetrySource, null);
  assert.equal(context.linkDraft, null);
});

test('temporary editor adoption is scoped to the right mode and project and disposed draft previews are removed', () => {
  const { context, initial } = catalogNavigationHarness();
  const temp = { sessionId: 'pending-space:9', mode: 'code', projectId: null };
  const active = { sessionId: 'retained', mode: 'code', projectId: null, projectPath: '/code' };
  context.draftPreviews = new Map([['retained', 'keep'], ['disposed', 'drop']]);
  const snapshot = { ...initial, revision: initial.revision + 1, activeSession: active,
    conversationSpaces: { ...initial.conversationSpaces, activeMode: 'code', drafts: [active] } };
  context.applyBootstrap(snapshot, { ...temp, mode: 'chat' });
  assert.equal(context.adoption, undefined);
  assert.equal(context.draftPreviews.size, 1);
  assert.equal(context.draftPreviews.get('retained'), 'keep');
  context.applyBootstrap(snapshot, { ...temp, projectId: '/other' });
  assert.equal(context.adoption, undefined);
  context.applyBootstrap(snapshot, temp);
  assert.equal(context.adoption.pendingId, temp.sessionId);
  assert.equal(context.adoption.sessionId, active.sessionId);
});

for (const action of ['touchSession', 'renameSession']) {
  test(`a queued ${action} response is refreshed when a retained project's older snapshot wins the render`, async () => {
    const h = catalogNavigationHarness();
    h.deferCatalogUpdates();
    const pending = h.context[action]('/A', 'chat-A', 'Renamed');
    h.metadataRequests[0]!.response.resolve({ projectPath: '/A', sessions: [{ uuid: 'chat-A', title: 'Fresh title' }] });
    await pending;
    h.context.applyBootstrap({ ...h.initial, revision: 2,
      projectCatalogs: { '/A': { sessions: [{ uuid: 'chat-A', title: 'Old title' }] }, '/B': { sessions: [] } } });
    h.flushCatalogUpdates();
    h.context.reconcileCatalogMutations();
    assert.equal(h.requests.length, 1);
    h.requests[0]!.response.resolve({ projectPath: '/A', sessions: [{ uuid: 'chat-A', title: 'Fresh title' }] });
    await new Promise<void>((resolve) => setImmediate(resolve));
    h.flushCatalogUpdates();
    h.context.reconcileCatalogMutations();
    assert.equal(h.bootstrap().projectCatalogs['/A'].sessions[0].title, 'Fresh title');
    assert.equal(h.context.pendingCatalogMutations.current.size, 0);
    assert.equal(h.requests.length, 1, 'observing the committed catalog must not trigger a refresh loop');
  });

  for (const managed of [false, true]) {
    test(`${action} refreshes a ${managed ? 'managed' : 'retained'} directory after navigation while its write was pending`, async () => {
      const h = catalogNavigationHarness();
      const pending = h.context[action]('/A', 'chat-A', 'Renamed');
      const authoritative = { ...h.initial, revision: 2,
        settings: { projects: managed ? ['/B'] : ['/A', '/B'] },
        ...(managed ? { scheduledWorkspace: '/A' } : {}), activeSession: { projectPath: '/B', sessionId: 'chat-B' },
        projectCatalogs: { '/A': { sessions: [{ uuid: 'chat-A', title: 'Old title' }] }, '/B': { sessions: [] } } };
      h.context.applyBootstrap(authoritative);
      h.metadataRequests[0]!.response.resolve({ projectPath: '/A', sessions: [{ uuid: 'chat-A', title: 'Fresh title' }] });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(h.requests.length, 1, 'a retained directory needs a fresh post-commit catalog');
      h.requests[0]!.response.resolve({ projectPath: '/A', sessions: [{ uuid: 'chat-A', title: 'Fresh title' }] });
      await pending;
      assert.equal(h.bootstrap().activeSession.sessionId, 'chat-B');
      assert.equal(h.bootstrap().projectCatalogs['/A'].sessions[0].title, 'Fresh title');
    });
  }

  test(`a queued ${action} result cannot restore a directory removed by a newer bootstrap`, async () => {
    const h = catalogNavigationHarness();
    h.deferCatalogUpdates();
    const pending = h.context[action]('/A', 'chat-A', 'Renamed');
    h.metadataRequests[0]!.response.resolve({ projectPath: '/A', sessions: [{ uuid: 'chat-A', title: 'Old A' }] });
    await pending;
    const authoritative = { ...h.initial, revision: 2, settings: { projects: ['/B'] }, projectCatalogs: { '/B': { sessions: [] } } };
    h.context.applyBootstrap(authoritative);
    h.flushCatalogUpdates();
    h.context.reconcileCatalogMutations();
    assert.equal(h.bootstrap(), authoritative);
    assert.equal(h.context.pendingCatalogMutations.current.size, 0);
    assert.equal(h.requests.length, 0);
  });

  test(`${action} updates the requested alias and invalidates older catalog reads`, async () => {
    const h = catalogNavigationHarness();
    const oldList = h.context.listProjectSessions('/A');
    const pending = h.context[action]('/A', 'chat-A', 'Renamed');
    h.metadataRequests[0]!.response.resolve({ projectPath: '/canonical-A', sessions: [{ uuid: 'chat-A', title: 'Fresh title' }] });
    await pending;
    h.requests[0]!.response.resolve({ projectPath: '/A', sessions: [{ uuid: 'chat-A', title: 'Old title' }] });
    await oldList;
    assert.equal(h.bootstrap().projectCatalogs['/A'].sessions[0].title, 'Fresh title');
    assert.equal(Object.hasOwn(h.bootstrap().projectCatalogs, '/canonical-A'), false);
  });

  test(`${action} refreshes after a read started before the mutation committed`, async () => {
    const h = catalogNavigationHarness();
    const pending = h.context[action]('/A', 'chat-A', 'Renamed');
    const earlyRead = h.context.listProjectSessions('/A');
    h.requests[0]!.response.resolve({ projectPath: '/A', sessions: [{ uuid: 'chat-A', title: 'Old title' }] });
    await earlyRead;
    h.metadataRequests[0]!.response.resolve({ projectPath: '/A', sessions: [{ uuid: 'chat-A', title: 'Fresh title' }] });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(h.requests.length, 2, 'a catalog read before commit cannot settle a later metadata write');
    h.requests[1]!.response.resolve({ projectPath: '/A', sessions: [{ uuid: 'chat-A', title: 'Fresh title' }] });
    await pending;
    assert.equal(h.bootstrap().projectCatalogs['/A'].sessions[0].title, 'Fresh title');
  });

  test(`${action} does not refresh a removed directory when its pending write completes`, async () => {
    const h = catalogNavigationHarness();
    const pending = h.context[action]('/A', 'chat-A', 'Renamed');
    const oldRead = h.context.listProjectSessions('/A');
    const authoritative = { ...h.initial, revision: 2, settings: { projects: ['/B'] }, projectCatalogs: { '/B': { sessions: [] } } };
    h.context.applyBootstrap(authoritative);
    h.metadataRequests[0]!.response.resolve({ projectPath: '/A', sessions: [{ uuid: 'chat-A', title: 'Old A' }] });
    await pending;
    h.requests[0]!.response.resolve({ projectPath: '/A', sessions: [{ uuid: 'chat-A' }] });
    await oldRead;
    assert.equal(h.bootstrap(), authoritative);
    assert.equal(h.requests.length, 1);
  });
}

test('a superseded metadata refresh retries after navigation and settles only after its catalog commits', async () => {
  const h = catalogNavigationHarness();
  h.deferCatalogUpdates();
  const rename = h.context.renameSession('/A', 'chat-A', 'Renamed');
  h.metadataRequests[0]!.response.resolve({ projectPath: '/A', sessions: [{ uuid: 'chat-A', title: 'Fresh title' }] });
  await rename;
  h.context.applyBootstrap({ ...h.initial, revision: 2 });
  h.flushCatalogUpdates();
  h.context.reconcileCatalogMutations();
  h.context.reconcileCatalogMutations();
  assert.equal(h.requests.length, 1, 'repeated effects must coalesce the same pending refresh');
  h.context.applyBootstrap({ ...h.initial, revision: 3 });
  h.requests[0]!.response.resolve({ projectPath: '/A', sessions: [{ uuid: 'chat-A', title: 'Old title' }] });
  await new Promise<void>((resolve) => setImmediate(resolve));
  h.context.reconcileCatalogMutations();
  assert.equal(h.requests.length, 2, 'a discarded read must leave the mutation pending for its next committed render');
  h.requests[1]!.response.resolve({ projectPath: '/A', sessions: [{ uuid: 'chat-A', title: 'Fresh title' }] });
  await new Promise<void>((resolve) => setImmediate(resolve));
  h.flushCatalogUpdates();
  h.context.reconcileCatalogMutations();
  assert.equal(h.bootstrap().projectCatalogs['/A'].sessions[0].title, 'Fresh title');
  assert.equal(h.context.pendingCatalogMutations.current.size, 0);
});

test('a failed metadata reconciliation retires its marker and does not create a retry loop', async () => {
  const h = catalogNavigationHarness(), errors: unknown[] = [];
  h.context.setError = (message: string) => errors.push(message);
  h.context.capture = (cause: unknown) => { throw cause; };
  h.deferCatalogUpdates();
  const rename = h.context.renameSession('/A', 'chat-A', 'Renamed');
  h.metadataRequests[0]!.response.resolve({ projectPath: '/A', sessions: [{ uuid: 'chat-A', title: 'Fresh title' }] });
  await rename;
  h.context.applyBootstrap({ ...h.initial, revision: 2 });
  h.flushCatalogUpdates();
  h.context.reconcileCatalogMutations();
  h.requests[0]!.response.reject(new Error('catalog unavailable'));
  await new Promise<void>((resolve) => setImmediate(resolve));
  h.flushCatalogUpdates();
  h.context.reconcileCatalogMutations();
  assert.equal(h.context.pendingCatalogMutations.current.size, 0);
  assert.equal(h.requests.length, 1);
  assert.deepEqual(errors, ['catalog unavailable']);
  assert.equal(h.bootstrap().projectCatalogs['/A'].error, 'catalog unavailable');
});

test('a failed detached sidebar touch reports its error without rejecting an unobserved promise', async () => {
  const h = catalogNavigationHarness(), errors: unknown[] = [];
  h.context.setError = (message: string) => errors.push(message);
  const pending = h.context.touchSession('/A', 'chat-A');
  h.metadataRequests[0]!.response.reject(new Error('touch unavailable'));
  await pending;
  assert.deepEqual(errors, ['touch unavailable']);
  assert.equal(h.context.pendingCatalogMutations.current.size, 0);
});

test('an earlier committed render cannot acknowledge metadata after a newer bootstrap has been accepted', async () => {
  const h = catalogNavigationHarness();
  const rename = h.context.renameSession('/A', 'chat-A', 'Renamed');
  h.metadataRequests[0]!.response.resolve({ projectPath: '/A', sessions: [{ uuid: 'chat-A', title: 'Fresh title' }] });
  await rename;
  const previousRender = h.context.bootstrap;
  h.context.applyBootstrap({ ...h.initial, revision: 2,
    projectCatalogs: { '/A': { sessions: [{ uuid: 'chat-A', title: 'Old title' }] }, '/B': { sessions: [] } } });
  const nextRender = h.context.bootstrap;
  // Passive effects from the earlier commit may flush after the host callback
  // accepted a new revision but before React commits its queued snapshot.
  h.context.bootstrap = previousRender;
  h.context.reconcileCatalogMutations();
  h.context.bootstrap = nextRender;
  assert.equal(h.context.pendingCatalogMutations.current.size, 1);
  assert.equal(h.requests.length, 1);
  h.requests[0]!.response.resolve({ projectPath: '/A', sessions: [{ uuid: 'chat-A', title: 'Fresh title' }] });
  await new Promise<void>((resolve) => setImmediate(resolve));
  h.context.reconcileCatalogMutations();
  assert.equal(h.bootstrap().projectCatalogs['/A'].sessions[0].title, 'Fresh title');
  assert.equal(h.context.pendingCatalogMutations.current.size, 0);
});

test('a rejected saved directory catalog settles and a canonical response updates its requested sidebar key', async () => {
  const h = catalogNavigationHarness();
  const denied = h.context.listProjectSessions('/A');
  h.requests[0]!.response.reject(new Error('project is not in the project list'));
  await assert.rejects(denied, /not in the project list/);
  assert.equal(h.bootstrap().projectCatalogs['/A'].error, 'project is not in the project list');
  assert.equal(h.bootstrap().projectCatalogs['/A'].sessions.length, 0);
  const retry = h.context.listProjectSessions('/A');
  h.requests[1]!.response.resolve({ projectPath: '/canonical-A', sessions: [{ uuid: 'restored-A' }] });
  assert.equal((await retry).projectPath, '/canonical-A');
  assert.equal(h.bootstrap().projectCatalogs['/A'].sessions[0].uuid, 'restored-A');
  assert.equal(h.bootstrap().projectCatalogs['/A'].error, undefined);
  assert.equal(Object.hasOwn(h.bootstrap().projectCatalogs, '/canonical-A'), false);
  assert.equal(h.bootstrap().projectCatalogs['/B'].sessions.length, 0);
});

test('expanded catalog errors do not replace the default sidebar catalog', async () => {
  const h = catalogNavigationHarness();
  const expanded = h.context.listProjectSessions('/A', 'all');
  h.requests[0]!.response.reject(new Error('expanded catalog failed'));
  await assert.rejects(expanded, /expanded catalog failed/);
  assert.equal(h.bootstrap().projectCatalogs['/A'].sessions[0].uuid, 'chat-A');
  assert.equal(h.bootstrap().projectCatalogs['/A'].error, undefined);
});

test('queued Current catalog results and failures cannot overwrite a newer request for the same directory', async () => {
  for (const fail of [false, true]) {
    const h = catalogNavigationHarness();
    h.deferCatalogUpdates();
    const old = h.context.listProjectSessions('/A');
    if (fail) {
      h.requests[0]!.response.reject(new Error('old request failed'));
      await assert.rejects(old, /old request failed/);
    } else {
      h.requests[0]!.response.resolve({ projectPath: '/A', sessions: [{ uuid: 'old-A' }] });
      await old;
    }
    const fresh = h.context.listProjectSessions('/A');
    h.flushCatalogUpdates();
    assert.equal(h.bootstrap().projectCatalogs['/A'].sessions[0].uuid, 'chat-A');
    assert.equal(h.bootstrap().projectCatalogs['/A'].error, undefined);
    h.requests[1]!.response.resolve({ projectPath: '/A', sessions: [{ uuid: 'fresh-A' }] });
    await fresh;
    h.flushCatalogUpdates();
    assert.equal(h.bootstrap().projectCatalogs['/A'].sessions[0].uuid, 'fresh-A');
  }
});

test('an old catalog failure cannot re-add a directory after an authoritative bootstrap', async () => {
  const h = catalogNavigationHarness();
  const old = h.context.listProjectSessions('/A');
  const authoritative = { ...h.initial, revision: 2, settings: { projects: ['/B'] }, projectCatalogs: { '/B': { sessions: [] } } };
  h.context.applyBootstrap(authoritative);
  h.requests[0]!.response.reject(new Error('removed directory'));
  await assert.rejects(old, /removed directory/);
  assert.equal(h.bootstrap(), authoritative);
  assert.equal(Object.hasOwn(h.bootstrap().projectCatalogs, '/A'), false);
});

for (const action of ['cd', 'remove-project']) {
  test(`an old Current response cannot re-add a catalog after an authoritative ${action} snapshot`, async () => {
    const h = catalogNavigationHarness();
    const oldCurrent = h.context.listProjectSessions('/A');
    const navigation = action === 'cd'
      ? h.context.updateSessionWorkspace('chat-A', { action: 'cd', path: '/B' })
      : h.context.removeProject('/A');
    const authoritative = { ...h.initial, revision: 2, settings: { projects: action === 'cd' ? ['/A', '/B'] : ['/B'] },
      activeSession: { projectPath: '/B', sessionId: action === 'cd' ? 'chat-A' : 'chat-B' },
      projectCatalogs: { '/B': { sessions: [{ uuid: 'authoritative-B' }] } } };
    h.mutation.resolve(authoritative); await navigation;
    assert.equal(h.bootstrap(), authoritative);
    const freshCurrent = h.context.listProjectSessions('/B');
    h.requests[1]!.response.resolve({ projectPath: '/B', sessions: [{ uuid: 'fresh-B' }] });
    assert.equal((await freshCurrent).sessions[0].uuid, 'fresh-B');
    h.requests[0]!.response.resolve({ projectPath: '/A', sessions: [{ uuid: 'chat-A' }] });
    assert.equal(await oldCurrent, undefined);
    assert.equal(Object.hasOwn(h.bootstrap().projectCatalogs, '/A'), false);
    assert.equal(h.bootstrap().projectCatalogs['/B'].sessions[0].uuid, 'fresh-B');
  });
}

test('ordinary concurrent Current catalog results do not invalidate each other across projects', async () => {
  const h = catalogNavigationHarness(), first = h.context.listProjectSessions('/A'), second = h.context.listProjectSessions('/B');
  h.requests[0]!.response.resolve({ projectPath: '/A', sessions: [{ uuid: 'fresh-A' }] });
  assert.equal((await first).sessions[0].uuid, 'fresh-A');
  h.requests[1]!.response.resolve({ projectPath: '/B', sessions: [{ uuid: 'fresh-B' }] });
  assert.equal((await second).sessions[0].uuid, 'fresh-B');
  assert.equal(h.bootstrap().projectCatalogs['/A'].sessions[0].uuid, 'fresh-A');
  assert.equal(h.bootstrap().projectCatalogs['/B'].sessions[0].uuid, 'fresh-B');
  assert.equal(h.context.latestBootstrapRevisionRef.current, 1);
});

test('an ignored stale bootstrap and a canceled directory picker leave an in-flight Current request valid', async () => {
  const h = catalogNavigationHarness(), current = h.context.listProjectSessions('/A');
  h.context.applyBootstrap({ ...h.initial, revision: 0 });
  h.context.applyBootstrap({ ...h.initial, revision: 1 });
  const change = h.context.updateSessionWorkspace('chat-A', { action: 'cd' });
  h.mutation.resolve(null); assert.equal(await change, null);
  h.requests[0]!.response.resolve({ projectPath: '/A', sessions: [{ uuid: 'still-current-A' }] });
  assert.equal((await current).sessions[0].uuid, 'still-current-A');
  assert.equal(h.bootstrap().projectCatalogs['/A'].sessions[0].uuid, 'still-current-A');
});

test('a queued React catalog updater cannot merge old rows after an accepted bootstrap replaces the sidebar', async () => {
  const h = catalogNavigationHarness();
  h.deferCatalogUpdates();
  const current = h.context.listProjectSessions('/A');
  h.requests[0]!.response.resolve({ projectPath: '/A', sessions: [{ uuid: 'old-A' }] });
  assert.equal((await current).sessions[0].uuid, 'old-A');
  const authoritative = { ...h.initial, revision: 2, settings: { projects: ['/B'] }, projectCatalogs: { '/B': { sessions: [{ uuid: 'new-B' }] } } };
  h.context.applyBootstrap(authoritative);
  h.flushCatalogUpdates();
  assert.equal(h.bootstrap(), authoritative);
  assert.equal(Object.hasOwn(h.bootstrap().projectCatalogs, '/A'), false);
});

function commandContextHarness(sessionId: string | null = 'A') {
  const calls: unknown[] = [], events: any[] = [];
  const context: any = {
    useMemo: (fn: () => unknown) => fn(), activeSessionId: sessionId,
    onOpenSettings: () => {}, onOpenSettingsPage: () => {}, onSetTheme: () => {},
    bridge: { updateSessionWorkspace: async (...args: unknown[]) => { calls.push(args); } },
    SESSION_PICKER_EVENT,
    window: { dispatchEvent: (event: unknown) => { events.push(event); } },
    CustomEvent: class { constructor(readonly type: string, readonly options: unknown) {} },
  };
  evaluate('globalThis.commandContext = ' + initializer(composerSource, 'commandContext'), context);
  return { context, calls, events };
}

test('Desktop workspace commands target the active session and reject a missing one', async () => {
  const h = commandContextHarness();
  await h.context.commandContext.updateSessionWorkspace({ action: 'add-dir', path: '/other' });
  assert.equal((h.calls[0] as any[])[0], 'A');
  const missing = commandContextHarness(null);
  for (const action of ['cd', 'add-dir']) {
    await assert.rejects(missing.context.commandContext.updateSessionWorkspace({ action }), new RegExp(`/${action} requires an active session`));
  }
  assert.deepEqual(missing.calls, []);
});

test('/resume opens the picker with its search query and starts no command on the current engine', () => {
  const h = commandContextHarness();
  h.context.commandContext.resumeSession('parser investigation');
  h.context.commandContext.resumeSession();
  assert.equal(h.events[0].type, SESSION_PICKER_EVENT);
  assert.equal(h.events[0].options.detail.query, 'parser investigation');
  assert.equal(h.events[1].options.detail.query, '');
  assert.deepEqual(h.calls, []);
});

test('the composer reports a local workspace failure against its original session', async () => {
  const output: unknown[] = [], notices: unknown[] = [];
  const context: any = {
    input: { current: {} }, text: '/cd /missing', selectedFiles: [], imageAttachments: [],
    richPromptSnapshot: () => ({ text: '/cd /missing', files: [] }),
    promptWithFileMentions: (value: string) => value,
    ready: true, flowModeRef: { current: false }, onCreateSide: undefined,
    sideCreationInput: () => null, fusionInvocation: () => null, FUSION_AVAILABLE, unavailableFusionCommand,
    activeSessionId: 'A', draftSessionId: { current: 'A' }, voiceState: 'idle',
    ALL_DESKTOP_COMMANDS, resolveDesktopCommand, desktopCommandIsShadowed, isGoalClearCommand,
    commandContext: { updateSessionWorkspace: async () => {
      context.draftSessionId.current = 'B';
      throw new Error('Directory does not exist.');
    } },
    clearComposer: () => {}, setSendFailure() {}, setImageNotice: (value: unknown) => notices.push(value),
    bridge: { running: false, desktop: { slashCommands: [] },
      beginLocalCommand: async () => {},
      emitCommandOutput: (...args: unknown[]) => output.push(args),
    },
  };
  Object.assign(context, { sideChat: undefined, child: undefined, imageReads: 0, persistedDraft: { reading: false } });
  evaluate('globalThis.canSubmit = ' + initializer(composerSource, 'canSubmit'), context);
  evaluate('globalThis.submit = ' + initializer(composerSource, 'submit'), context);
  await context.submit();
  assert.deepEqual(output, [['Directory does not exist.', true, 'A']]);
  assert.deepEqual(notices, []);
});

test('a delayed local resume is canceled when its originating session changes before admission finishes', async () => {
  for (const nextSession of ['A', 'B', null]) {
    const admission = deferred<unknown>(), resumed: unknown[] = [], output: unknown[] = [];
    const context: any = {
      input: { current: {} }, text: '/resume parser', selectedFiles: [], imageAttachments: [],
      richPromptSnapshot: () => ({ text: '/resume parser', files: [] }), promptWithFileMentions: (value: string) => value,
      ready: true, flowModeRef: { current: false }, onCreateSide: undefined,
      sideCreationInput: () => null, fusionInvocation: () => null, FUSION_AVAILABLE, unavailableFusionCommand,
      activeSessionId: 'A', draftSessionId: { current: 'A' }, voiceState: 'idle',
      ALL_DESKTOP_COMMANDS, resolveDesktopCommand, desktopCommandIsShadowed, isGoalClearCommand,
      commandContext: { resumeSession: (query: string) => resumed.push(query) },
      clearComposer() {}, setSendFailure() {}, setImageNotice() {},
      bridge: { running: false, desktop: { slashCommands: [] }, beginLocalCommand: () => admission.promise,
        emitCommandOutput: (...args: unknown[]) => output.push(args) },
    };
    Object.assign(context, { sideChat: undefined, child: undefined, imageReads: 0, persistedDraft: { reading: false } });
    evaluate('globalThis.canSubmit = ' + initializer(composerSource, 'canSubmit'), context);
    evaluate('globalThis.submit = ' + initializer(composerSource, 'submit'), context);
    const pending = context.submit();
    assert.deepEqual(resumed, []);
    context.activeSessionId = nextSession;
    context.draftSessionId.current = nextSession;
    admission.resolve(undefined);
    await pending;
    assert.deepEqual(resumed, nextSession === 'A' ? ['parser'] : []);
    assert.deepEqual(output, []);
  }
});

test('the composer keeps a loading-session draft and sends no prompt or local command when Enter submits it', async () => {
  const calls: unknown[] = [];
  for (const { text, ready } of [
    { text: 'Draft while the resume needs approval', ready: false },
    { text: '/resume parser', ready: false },
    { text: 'Do not send before loading the persisted draft', ready: true },
  ]) {
    const context: any = {
      input: { current: {} }, text, selectedFiles: [], imageAttachments: [], ready, persistedDraft: { reading: ready },
      richPromptSnapshot: () => ({ text, files: [] }), promptWithFileMentions: (value: string) => value,
      flowModeRef: { current: false }, clearComposer: () => calls.push('cleared'),
      bridge: { sendPrompt: (...args: unknown[]) => calls.push(['prompt', ...args]),
        beginLocalCommand: (...args: unknown[]) => calls.push(['command', ...args]) },
    };
    Object.assign(context, { sideChat: undefined, child: undefined, imageReads: 0 });
    evaluate('globalThis.canSubmit = ' + initializer(composerSource, 'canSubmit'), context);
    evaluate('globalThis.submit = ' + initializer(composerSource, 'submit'), context);
    await context.submit();
    assert.equal(context.text, text);
    assert.deepEqual(calls, []);
  }
});

test('rapidly changing spaces retains the last click even before React renders', async () => {
  for (const initial of ['chat', 'code'] as const) {
    for (const lastResponseFirst of [false, true]) {
      const first = deferred<any>(), second = deferred<any>(), calls: string[] = [], applied: string[] = [], patched: string[] = [];
      const next = initial === 'chat' ? 'code' : 'chat';
      const spaces = { activeMode: initial, globalWorkspaces: { chat: '/global/chat', code: '/global/code' }, navigation: { chat: { projectId: null }, code: { projectId: null } } };
      const snapshot = (mode: string) => ({ conversationSpaces: { ...spaces, activeMode: mode } });
      const context: any = {
        useCallback: (fn: unknown) => fn, bootstrap: { conversationSpaces: spaces },
        host: { switchConversationSpace: (mode: string) => { calls.push(mode); return mode === next ? first.promise : second.promise; } },
        requestedSpaceRef: { current: initial }, confirmedSpaceRef: { current: initial }, navigationOperationRef: { current: 0 },
        resumePreviewRequest: { current: { requestId: 'old', sessionId: 'previous', mode: initial } },
        preview: { requestId: 'old' }, setResumePreview(value: unknown) { context.preview = value; },
        pendingSessionRef: { current: null }, sessionLoadingRef: { current: false }, nextOperationId,
        isCurrentNavigationOperation: (id: number) => id === context.navigationOperationRef.current,
        setPendingSession() {}, setSessionReady() {},
        patchBootstrap: (patch: { conversationSpaces: { activeMode: string } }) => patched.push(patch.conversationSpaces.activeMode),
        capture(error: unknown) { throw error; },
        applyBootstrap: (state: { conversationSpaces: { activeMode: string } }) => {
          const mode = state.conversationSpaces.activeMode;
          applied.push(mode);
          context.confirmedSpaceRef.current = mode;
          if (!context.pendingSessionRef.current) context.requestedSpaceRef.current = mode;
        },
      };
      evaluate('globalThis.clearResumePreview = ' + initializer(bridgeSource, 'clearResumePreview'), context);
      evaluate('globalThis.acceptResumePreview = ' + initializer(bridgeSource, 'acceptResumePreview'), context);
      evaluate('globalThis.beginNavigationOperation = ' + initializer(bridgeSource, 'beginNavigationOperation'), context);
      evaluate('globalThis.switchSpace = ' + initializer(bridgeSource, 'switchConversationSpace'), context);
      const firstSwitch = context.switchSpace(next);
      assert.equal(context.resumePreviewRequest.current, null);
      context.acceptResumePreview({ requestId: 'old', session: { sessionId: 'previous', mode: initial }, messages: [] });
      assert.equal(context.preview, null, 'a previous space cannot publish history while switching');
      const lastSwitch = context.switchSpace(initial);
      assert.deepEqual(calls, [next, initial]);
      assert.deepEqual(patched, [next, initial]);
      assert.equal(await context.switchSpace(initial), false, 'a pending repeat is not a confirmed switch');
      assert.deepEqual(calls, [next, initial], 'a pending repeat does not issue another host request');
      if (lastResponseFirst) {
        second.resolve(snapshot(initial));
        assert.equal(await lastSwitch, true);
        first.resolve(snapshot(next));
        assert.equal(await firstSwitch, false);
      } else {
        first.resolve(snapshot(next));
        assert.equal(await firstSwitch, false);
        assert.deepEqual(applied, []);
        assert.equal(context.sessionLoadingRef.current, true);
        second.resolve(snapshot(initial));
        assert.equal(await lastSwitch, true);
      }
      assert.deepEqual(applied, [initial]);
      assert.equal(context.requestedSpaceRef.current, initial);
      assert.equal(context.confirmedSpaceRef.current, initial);
      assert.equal(context.pendingSessionRef.current, null);
      assert.equal(context.sessionLoadingRef.current, false);
    }
  }
});

test('a sidebar action following a failed mode switch restores the host owner and never adopts its draft', async () => {
  for (const action of ['openProject', 'newSession']) {
    const cause = new Error('failed to switch');
    const captured: unknown[] = [], pending: any[] = [], applied: unknown[][] = [];
    const snapshot = { conversationSpaces: { activeMode: 'chat', globalWorkspaces: { chat: '/chat', code: '/code' } } };
    const context: any = {
      useCallback: (fn: unknown) => fn, recoverLatestNavigationFailure,
      host: { [action]: async () => { throw cause; }, bootstrap: async () => snapshot },
      bootstrap: snapshot, bootstrapRef: { current: snapshot },
      desktop: {}, sessionLoadingRef: { current: true }, pendingSessionRef: { current: { mode: 'code' } },
      beginNavigationOperation: () => 1, isCurrentNavigationOperation: (id: number) => id === 1,
      setSessionReady() {}, setPendingSession: (value: unknown) => pending.push(value), setError() {},
      applyBootstrap: (...args: unknown[]) => applied.push(args), capture: (error: unknown) => captured.push(error),
    };
    evaluate('globalThis.navigate = ' + initializer(bridgeSource, action), context);
    await context.navigate('/project');
    assert.equal(pending[0].mode, 'code', 'the requested mode wins even before a React render');
    assert.equal(context.pendingSessionRef.current, null);
    assert.equal(context.sessionLoadingRef.current, false);
    assert.deepEqual(applied, [[snapshot]]);
    assert.deepEqual(captured, [cause]);
  }
});

test('failed Local App session creation clears its pending owner and delegates one error to the caller', async () => {
  for (const purpose of [undefined, { kind: 'local-app', intent: { name: 'App', setCurrent: false } }, { kind: 'recover-local-app', requestId: 'saved' }]) {
    const cause = new Error('host failed');
    const captured: unknown[] = [], pending: unknown[] = [];
    const context: any = {
      useCallback: (fn: unknown) => fn,
      host: { newSession: async () => { throw cause; } },
      bootstrap: { conversationSpaces: { activeMode: 'code', globalWorkspaces: { code: '/global' } } },
      desktop: {}, sessionLoadingRef: { current: false }, pendingSessionRef: { current: null },
      beginNavigationOperation: () => 1, isCurrentNavigationOperation: (id: number) => id === 1,
      setSessionReady() {}, setPendingSession: (value: unknown) => pending.push(value), setError() {}, applyBootstrap() {},
      capture: (error: unknown) => { captured.push(error); throw error; },
    };
    evaluate('globalThis.start = ' + initializer(bridgeSource, 'newSession'), context);
    await assert.rejects(context.start('/project', purpose), error => error === cause);
    assert.equal(context.pendingSessionRef.current, null);
    assert.equal(context.sessionLoadingRef.current, false);
    assert.equal(pending.at(-1), null);
    assert.deepEqual(captured, purpose?.kind === 'local-app' ? [] : [cause]);
  }
});

test('handoff retries retain the selected project and release an expired or removed target', async () => {
  const attempts: unknown[][] = [], failures: string[] = [];
  let error = 'temporary', nextId = 0, retrySource: string | null = null;
  const context: any = {
    useCallback: (fn: unknown) => fn, HANDOFF_PROJECT_UNAVAILABLE, HANDOFF_RETRY_EXPIRED,
    activeSessionIdRef: { current: 'chat1' }, sessionLoadingRef: { current: false }, handoffPending: false,
    bootstrapRef: { current: { conversationSpaces: { activeMode: 'chat', sessions: [{ sessionId: 'chat1', mode: 'chat' }] } } },
    handoffRef: { current: null }, navigationOperationRef: { current: 1 },
    crypto: { randomUUID: () => 'request-' + ++nextId }, isCurrentNavigationOperation: (id: number) => id === 1,
    host: { prepareSessionHandoff: async (...args: unknown[]) => { attempts.push(args); throw new Error('IPC: ' + error); } },
    capture: (cause: Error) => failures.push(cause.message), setHandoffPending() {},
    setHandoffRetrySource: (value: string | null) => { retrySource = value; }, applyBootstrap() { assert.fail(); },
  };
  evaluate('globalThis.prepare = ' + initializer(bridgeSource, 'prepareSessionHandoff'), context);
  await context.prepare('/notes');
  assert.equal(retrySource, 'chat1');
  error = HANDOFF_RETRY_EXPIRED;
  await context.prepare();
  assert.equal(retrySource, null);
  assert.equal(context.handoffRef.current, null);
  error = HANDOFF_PROJECT_UNAVAILABLE;
  await context.prepare('/other');
  assert.equal(context.handoffRef.current, null);
  assert.equal(retrySource, null);
  assert.deepEqual(attempts, [
    ['chat1', 'code', 'request-1', false, '/notes'],
    ['chat1', 'code', 'request-1', true, '/notes'],
    ['chat1', 'code', 'request-2', false, '/other'],
  ]);
  assert.deepEqual(failures, ['IPC: temporary', tr('desktop_handoff_expired'), tr('desktop_handoff_invalid_project')]);
});

test('handoff backlink follows the current source workspace and respects later navigation', async () => {
  for (const stale of [false, true]) {
    const gate = deferred<any>(), opened: unknown[] = [], applied: unknown[] = [];
    const context: any = { useCallback: (fn: unknown) => fn,
      host: { openSession: async (...args: unknown[]) => { opened.push(args); await gate.promise; return { activeSession: { sessionId: 'source' } }; } },
      clearResumePreview() {}, removedRuntimeIds: { current: new Set() }, setError() {},
      bootstrapRef: { current: { conversationSpaces: { sessions: [{ sessionId: 'source', mode: 'chat', projectPath: '/moved' }] } } },
      sessionLoadingRef: { current: false }, pendingSessionRef: { current: null }, navigationOperationRef: { current: 0 },
      beginNavigationOperation: () => ++context.navigationOperationRef.current,
      isCurrentNavigationOperation: (operation: number) => operation === context.navigationOperationRef.current,
      setPendingSession() {}, setSessionReady() {}, applyBootstrap: (value: unknown) => applied.push(value), capture(error: unknown) { throw error; },
    };
    evaluate('globalThis.openSession = ' + initializer(bridgeSource, 'openSession'), context);
    evaluate('globalThis.openSource = ' + initializer(bridgeSource, 'openHandoffSource'), context);
    const pending = context.openSource({ sourceSessionId: 'source', sourceProjectPath: '/old', sourceMode: 'chat' });
    if (stale) context.navigationOperationRef.current++;
    gate.resolve({}); await pending;
    assert.deepEqual(opened, [['/moved', 'source', undefined, 'chat']], 'one linked open, without a preliminary space switch');
    assert.equal(applied.length, stale ? 0 : 1);
  }
});
