import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { ComputerApprovals } from '../src/renderer/bridge/computerApproval';
import { isGoalClearCommand } from '../src/shared/clientCommands.js';
import { SlashCommandTerminalRegistry } from '../src/renderer/bridge/slashCommandTerminals';
import * as tracked from '../src/renderer/bridge/trackedTurns';
import { matchesComposerSubmission } from '../src/renderer/bridge/composerSubmission';
import { VoiceFlowController } from '../src/renderer/audio/flow/controller';
import { audioConfigurationDefaults } from '../src/shared/generatedAudioConfiguration';
import { emptyConversation, appendPendingUserPrompt, acknowledgePromptDispatch, failPendingUserPrompts, reduceEvent } from '../src/renderer/bridge/conversation';
import { sideCreationInput } from '../src/renderer/bridge/sideChatState';

function source(path: string) {
  return ts.createSourceFile(path, readFileSync(resolve(path), 'utf8'), ts.ScriptTarget.Latest, true,
    path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}
const bridgeSource = source('src/renderer/bridge/useBridge.ts');
const composerSource = source('src/renderer/components/BetaDesktop.tsx');
function find(file: ts.SourceFile, predicate: (node: ts.Node) => boolean): any {
  let found: ts.Node | undefined;
  const walk = (node: ts.Node): void => { if (!found && predicate(node)) found = node; ts.forEachChild(node, walk); };
  walk(file); assert.ok(found, file.fileName); return found;
}
function declaration(file: ts.SourceFile, name: string): string {
  return find(file, (node) => ts.isVariableDeclaration(node) && node.name.getText(file) === name).initializer.getText(file);
}
function evaluate(code: string, context: any): void {
  runInNewContext(ts.transpileModule(code, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
  } }).outputText, context);
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const flush = () => new Promise((resolve) => setImmediate(resolve));
function eventHarness(purpose: 'flow' | 'composer' = 'flow') {
  const context: any = { goalClearTerminals: { current: new SlashCommandTerminalRegistry() }, slashCommandTerminals: { current: new SlashCommandTerminalRegistry() }, ...tracked, useCallback: (fn: any) => fn,
    activeTrackedTurns: { current: new Map() }, pendingTrackedTurns: { current: new Map() }, trackedSpeechListeners: { current: new Map() },
    computerApprovals: { current: new ComputerApprovals() }, removedRuntimeIds: { current: new Set() }, bootstrapRef: { current: null }, pendingSessionRef: { current: null }, sharedDesktopCacheRef: { current: new Map() },
    turnActiveRefs: { current: new Map() }, engineTurnActiveRefs: { current: new Map() }, slashPendingRefs: { current: new Map() }, pendingFusionDispatches: { current: new Map() }, sideQuestionTurns: { current: new Map() },
    cancellingRefs: { current: new Map() }, cancellationTasks: { current: new Map() }, activeSessionIdRef: { current: 'A' },
    cancelledTrackedTokens: { current: new Set() }, pendingTrackedDispatches: { current: new Set() },
    updateRuntime: () => {}, scheduleProjectCatalogRefresh: () => {}, clearSlashTurnClaim: () => {}, isPendingFusionSessionRestore: () => false,
    shouldReleaseSlashTurn: () => false, host: { command: async () => {}, withdrawPendingPrompt: async () => null }, accountSnapshotRefresh: { refresh: async () => {} },
  };
  evaluate('globalThis.completeTrackedSpeech = ' + declaration(bridgeSource, 'completeTrackedSpeech'), context);
  evaluate('globalThis.withdrawTrackedPrompt = ' + declaration(bridgeSource, 'withdrawTrackedPrompt'), context);
  const call = find(bridgeSource, (node) => ts.isCallExpression(node) && node.expression.getText(bridgeSource) === 'host.onEvent');
  evaluate('globalThis.onEvent = ' + call.arguments[0].getText(bridgeSource), context);
  const token = tracked.createDesktopTurnToken('A', 1, purpose, 123);
  tracked.enqueueTrackedTurn(context.pendingTrackedTurns.current, token);
  const speech: any[] = [];
  context.trackedSpeechListeners.current.set(token.clientTurnId, new Set([(event: any) => speech.push(event)]));
  return { context, token, speech, emit: (event: any) => context.onEvent({ sessionId: 'A', sequence: 1, event }) };
}

test('message boundaries preserve prompt ownership through tool rounds and only turn_ended completes speech', () => {
  const h = eventHarness();
  h.emit({ type: 'turn_started', turn_id: 123 });
  h.emit({ type: 'text_delta', text: 'Inspecting the file. ' });
  h.emit({ type: 'message_identity', message_id: 'first' });
  h.emit({ type: 'message_complete', stop_reason: 'tool_use' });
  assert.equal(h.speech.filter((event) => event.type === 'completion').length, 0);
  assert.equal(h.context.activeTrackedTurns.current.size, 1);
  h.emit({ type: 'tool_use_started', id: 'tool', tool: 'Read', input_json: '{}',
    header: { verb: 'read', label: 'Read', title: 'Read' } });
  h.emit({ type: 'text_delta', text: 'The final answer.' });
  h.emit({ type: 'message_identity', message_id: 'last' });
  h.emit({ type: 'message_complete', stop_reason: 'end_turn' });
  assert.equal(h.speech.filter((event) => event.type === 'completion').length, 0);
  h.emit({ type: 'turn_ended', outcome: { type: 'end_turn' } });
  const completed = h.speech.filter((event) => event.type === 'completion');
  assert.equal(completed.length, 1);
  assert.equal(completed[0].text, 'Inspecting the file. The final answer.');
  assert.equal(completed[0].terminal, 'turn_ended');
  assert.deepEqual(h.speech.filter((event) => event.type === 'message').map((event) => event.text),
    ['Inspecting the file. ', 'The final answer.']);
});

test('only typed API failures suppress autoplay and Flow without dropping turn ownership early', () => {
  const text = '500 You have no credits remaining. Add credits to continue using the API.';
  for (const purpose of ['composer', 'flow'] as const) {
    for (const terminal of ['quota_exhausted', 'api_error', 'turn_ended']) {
      const h = eventHarness(purpose);
      h.emit({ type: 'turn_started', turn_id: 123 });
      h.emit({ type: 'text_delta', text: terminal === 'api_error' ? 'Server unavailable' : text });
      if (terminal !== 'turn_ended') {
        h.emit({ type: 'terminal_api_error', api_error_status: 500, terminal_reason: 'api_error', stop_reason: 'stop_sequence' });
      }
      h.emit({ type: 'message_complete', stop_reason: 'stop_sequence' });
      assert.equal(h.context.activeTrackedTurns.current.size, 1);
      h.emit({ type: 'turn_ended', outcome: { type: purpose === 'flow' && terminal === 'api_error' ? 'cancelled' : 'end_turn' } });
      const completions = h.speech.filter(event => event.type === 'completion');
      assert.equal(completions.length, 1);
      assert.equal(completions[0].terminal, terminal);
      assert.equal(completions[0].text, terminal === 'turn_ended' ? text : '');
      assert.equal(h.speech.some(event => event.type === 'message'), terminal === 'turn_ended');
      assert.equal(h.context.activeTrackedTurns.current.size, 0);
    }
  }
});

test('SDK boundary-before-retraction retry never publishes rejected text for playback', () => {
  const h = eventHarness(); h.emit({ type: 'turn_started', turn_id: 123 });
  h.emit({ type: 'text_delta', text: 'Rejected malformed invoke.' });
  h.emit({ type: 'message_identity', message_id: 'rejected' });
  h.emit({ type: 'message_complete', stop_reason: 'tool_use' });
  h.emit({ type: 'message_retracted', message_id: 'rejected' });
  h.emit({ type: 'text_delta', text: 'The accepted answer.' });
  h.emit({ type: 'message_identity', message_id: 'accepted' });
  h.emit({ type: 'message_complete', stop_reason: 'end_turn' });
  h.emit({ type: 'turn_ended', outcome: { type: 'end_turn' } });
  assert.deepEqual(h.speech.filter((event) => event.type === 'message').map((event) => event.text), ['The accepted answer.']);
  assert.equal(h.speech.find((event) => event.type === 'completion').text, 'The accepted answer.');
});

test('Flow waits for the turn terminal before relistening and speaks accepted message segments once', async () => {
  const h = eventHarness(), operations: any[] = [], timers: Array<() => void> = [], pendingListen = deferred<any>();
  let listening = 0;
  const controller = new VoiceFlowController({
    bridge: { sendTrackedPrompt: () => ({ token: h.token, queued: Promise.resolve() }),
      subscribeTrackedSpeech: (token, listener) => { h.context.trackedSpeechListeners.current.set(token.clientTurnId, new Set([listener])); return () => h.context.trackedSpeechListeners.current.delete(token.clientTurnId); },
      cancelTrackedPrompt: async () => {} },
    audio: { execute: async (operation) => { operations.push(operation); return { result: operation.type === 'listen'
      ? ++listening === 1 ? { type: 'transcript', text: 'Inspect and fix this file' } : await pendingListen.promise
      : { type: 'playback_completed' } }; }, cancel: async () => {}, finishListen: async () => {} },
    timers: { setTimeout: (callback) => { timers.push(callback); return callback; }, clearTimeout: () => {} },
    getPreferences: () => ({ configuration: audioConfigurationDefaults(), revision: 0 }), onStateChange: () => {},
  });
  await controller.start(); h.emit({ type: 'turn_started', turn_id: 123 });
  h.emit({ type: 'text_delta', text: 'Rejected draft.' }); h.emit({ type: 'message_identity', message_id: 'retry' });
  h.emit({ type: 'message_complete', stop_reason: 'tool_use' }); h.emit({ type: 'message_retracted', message_id: 'retry' });
  h.emit({ type: 'text_delta', text: 'Inspecting the file.' }); h.emit({ type: 'message_identity', message_id: 'first' });
  h.emit({ type: 'message_complete', stop_reason: 'tool_use' }); await flush();
  assert.equal(operations.filter((operation) => operation.type === 'speak').length, 0);
  assert.equal(timers.length, 0);
  h.emit({ type: 'tool_use_started', id: 'read', tool: 'Read', input_json: '{}',
    header: { verb: 'read', label: 'Read', title: 'Read' } }); await flush();
  h.emit({ type: 'text_delta', text: 'The file is fixed.' }); h.emit({ type: 'message_complete', stop_reason: 'end_turn' }); await flush();
  assert.equal(timers.length, 0); assert.equal(listening, 1);
  h.emit({ type: 'turn_ended', outcome: { type: 'end_turn' } }); await flush();
  assert.deepEqual(operations.filter((operation) => operation.type === 'speak').map((operation) => operation.text), ['Inspecting the file.', 'The file is fixed.']);
  assert.equal(timers.length, 1); timers.shift()!(); await flush(); assert.equal(listening, 2);
  controller.dispose(); pendingListen.resolve({ type: 'failed', error: { kind: 'cancelled', message: 'test teardown' } });
});

test('admission binding ignores unrelated engine turns and ID allocation survives independent hook lifetimes', () => {
  const pending = new Map(), active = new Map();
  const first = tracked.createDesktopTurnToken('A', 1, 'flow', tracked.allocateTrackedTurnId());
  const second = tracked.createDesktopTurnToken('A', 1, 'flow', tracked.allocateTrackedTurnId());
  assert.notEqual(first.turnId, second.turnId); assert.ok(Number.isSafeInteger(first.turnId));
  tracked.enqueueTrackedTurn(pending, first); tracked.enqueueTrackedTurn(pending, second);
  assert.equal(tracked.bindTrackedTurn(pending, active, 'A', { type: 'turn_started' }), null);
  assert.equal(tracked.bindTrackedTurn(pending, active, 'A', { type: 'turn_started', turn_id: 7 }), null);
  assert.equal(pending.get('A').length, 2);
  assert.equal(tracked.bindTrackedTurn(pending, active, 'A', { type: 'turn_started', turn_id: second.turnId })?.token, second);
  assert.equal(pending.get('A')[0], first);
});

function composerHarness() {
  const queued = deferred<void>(), notices: unknown[] = [], revoked: string[] = [], dispatches: any[][] = [];
  let images: any[] = [];
  const editor = { innerHTML: 'First prompt', replaceChildren() { this.innerHTML = ''; } };
  const context: any = { goalClearTerminals: { current: new SlashCommandTerminalRegistry() }, slashCommandTerminals: { current: new SlashCommandTerminalRegistry() }, ready: true, bot: undefined, flowModeRef: { current: false }, voiceState: 'idle', text: 'First prompt', selectedFiles: [], imageAttachments: images,
    draftSessionId: { current: 'A' }, draftsBySession: { current: new Map() }, imageDraftGeneration: { current: 1 }, composerDraftRevision: { current: 0 }, imageAttachmentsRef: { current: images },
    persistedDraft: { reading: false, beginSubmit: () => (accepted: boolean) => { context.persisted = accepted; }, saveDetached() {} },
    input: { current: editor }, submittedDrafts: { current: new WeakMap() }, promptHistory: { current: { entries: ['First prompt'], index: 0, html: 'First prompt' } },
    richPromptSnapshot: () => ({ text: editor.innerHTML, files: [] }), promptWithFileMentions: (text: string) => text,
    isGoalClearCommand, sideCreationInput, onCreateSide: undefined,
    bridge: { running: false, desktop: { slashCommands: [] }, sendTrackedPrompt: (...args: any[]) => {
      dispatches.push(args); return { token: { sessionId: 'A', clientTurnId: 'A:1' }, queued: queued.promise };
    } },
    autoplayOwner: { current: null }, autoplaySubscription: { current: null },
    voicePrefs: { autoPlayReplies: false }, audio: undefined, URL: { revokeObjectURL: (url: string) => revoked.push(url) }, slashDismissed: { current: false },
    setText: () => {}, setSelectedFiles: () => {}, setImageAttachments: (update: any) => { images = typeof update === 'function' ? update(images) : update; context.imageAttachmentsRef.current = images; },
    tr: (key: string) => key, setSendFailure: (failure: unknown) => { context.failure = failure; },
    setImageNotice: (notice: unknown) => notices.push(notice), setFilePicker: () => {}, setSlashQuery: () => {}, matchesComposerSubmission,
    visualizationChip: null, setVisualizationChip: () => {},
  };
  for (const name of ['savedEditorSelection', 'activeMentionRange', 'activeSlashRange', 'activeSlashQuery']) context[name] = { current: null };
  context.sessionDraftGenerations = { current: new Map() };
  for (const name of ['notifySendFailure', 'draftGenerationFor', 'bumpDraftGeneration', 'markDraftEdited']) {
    evaluate(`globalThis.${name} = ${declaration(composerSource, name)};`, context);
  }
  evaluate('globalThis.clearComposer = ' + declaration(composerSource, 'clearComposer'), context);
  Object.assign(context, { sideChat: undefined, child: undefined, imageReads: 0, activeSessionId: 'A',
    standardFlow: { current: null }, closingAudio: { current: false }, flowControllerRef: { current: null } });
  evaluate('globalThis.canSubmit = ' + declaration(composerSource, 'canSubmit'), context);
  evaluate('globalThis.submit = ' + declaration(composerSource, 'submit'), context);
  return { queued, context, editor, notices, revoked, dispatches, images: () => images,
    changeImages(next: any[]) { images = next; context.imageAttachmentsRef.current = next; } };
}

test('typed Flow prompts use only the active conversation lease and never start a second audio player', async () => {
  for (const state of ['enabled', 'disabled', 'paused', 'closing', 'other-session']) {
    const h = composerHarness();
    const c = h.context;
    c.flowModeRef.current = true;
    c.bridge.running = true;
    c.bridge.bootstrap = { settings: { voiceFlowUseNow: state !== 'disabled' } };
    c.audio = {};
    c.voicePrefs.autoPlayReplies = true;
    c.standardFlow.current = { retained: true, owner: { sessionId: state === 'other-session' ? 'B' : 'A', leaseId: 'flow-A' } };
    c.closingAudio.current = state === 'closing';
    c.flowControllerRef.current = { isActive: () => state !== 'paused' };
    evaluate('globalThis.canTypeDuringFlow = ' + declaration(composerSource, 'canTypeDuringFlow'), c);
    h.queued.resolve();
    await c.submit();
    assert.equal(h.dispatches.length, state === 'enabled' || state === 'paused' ? 1 : 0, state);
    assert.equal(h.dispatches[0]?.[4]?.flowLeaseId, state === 'enabled' ? 'flow-A' : undefined);
    assert.equal(c.autoplayOwner.current, null);
  }
});

function autoplayComposerHarness() {
  const composer = composerHarness(), events = eventHarness('composer'), cleanup = deferred<void>();
  const spoken: any[] = [];
  Object.assign(composer.context, {
    audio: {}, voicePrefs: { ...audioConfigurationDefaults(), autoPlayReplies: true },
    activeAudioSessionId: { current: 'A' }, document: { hidden: false },
    sanitizeSpeakableText: (text: string) => text, resolveAudioLanguage: () => 'en-US',
    shouldAutoplayTrackedReply: (active: string, owner: string, hidden: boolean) => active === owner && !hidden,
    cancelAutoplay: () => cleanup.promise,
  });
  Object.assign(composer.context.bridge, {
    bootstrap: { settings: { voiceRevision: 0 } },
    sendTrackedPrompt: () => ({ token: events.token, queued: composer.queued.promise }),
    subscribeTrackedSpeech: (token: any, callback: any) => {
      const listeners = events.context.trackedSpeechListeners.current.get(token.clientTurnId) ?? new Set();
      listeners.add(callback); events.context.trackedSpeechListeners.current.set(token.clientTurnId, listeners);
      return () => listeners.delete(callback);
    },
    audioExecute: async (operation: any) => { spoken.push(operation); return { result: { type: 'playback_completed' } }; },
  });
  const finishFastTurn = () => {
    events.emit({ type: 'turn_started', turn_id: 123 });
    events.emit({ type: 'text_delta', text: 'Fast accepted answer.' });
    events.emit({ type: 'message_identity', message_id: 'fast-answer' });
    events.emit({ type: 'message_complete', stop_reason: 'end_turn' });
    events.emit({ type: 'turn_ended', outcome: { type: 'end_turn' } });
  };
  return { ...composer, events, cleanup, spoken, finishFastTurn };
}

test('composer captures fast terminal before old audio cleanup finishes and plays it once afterward', async () => {
  const h = autoplayComposerHarness(), submission = h.context.submit();
  assert.equal(h.events.context.trackedSpeechListeners.current.get(h.events.token.clientTurnId).size, 2);
  h.finishFastTurn();
  assert.equal(h.spoken.length, 0);
  assert.equal(h.context.autoplaySubscription.current, null);
  assert.equal(h.events.context.trackedSpeechListeners.current.has(h.events.token.clientTurnId), false);
  h.cleanup.resolve(); await flush();
  assert.deepEqual(h.spoken.map((operation) => operation.text), ['Fast accepted answer.']);
  assert.equal(h.context.autoplayOwner.current, null);
  h.queued.resolve(); await submission;
});

test('late audio cleanup cannot play a navigated reply or clear a replacement autoplay owner', async () => {
  const h = autoplayComposerHarness(), submission = h.context.submit();
  h.finishFastTurn();
  h.context.activeAudioSessionId.current = 'B';
  h.context.draftSessionId.current = 'B';
  h.context.autoplayOwner.current = { kind: 'autoplay', id: 'B:replacement' };
  h.cleanup.resolve(); await flush();
  assert.equal(h.spoken.length, 0);
  assert.equal(h.context.autoplayOwner.current.id, 'B:replacement');
  h.queued.resolve(); await submission;
});

test('failed prompt dispatch removes its autoplay subscription while old cleanup is pending', async () => {
  const h = autoplayComposerHarness(), submission = h.context.submit();
  const listeners = h.events.context.trackedSpeechListeners.current.get(h.events.token.clientTurnId);
  assert.equal(listeners.size, 2);
  h.queued.reject(new Error('fake dispatch rejection')); await submission;
  assert.equal(listeners.size, 1);
  assert.equal(h.context.autoplaySubscription.current, null);
  assert.equal(h.context.autoplayOwner.current, null);
  h.cleanup.resolve(); await flush();
  assert.equal(h.spoken.length, 0);
});

test('a locally refused submission keeps the original editor intact', async () => {
  const h = composerHarness();
  h.context.bridge.sendTrackedPrompt = () => null;
  await h.context.submit();
  assert.equal(h.context.persisted, false);
  assert.equal(h.editor.innerHTML, 'First prompt');
  assert.deepEqual(h.notices, []);
  assert.equal(h.context.failure.sessionId, 'A');
});

test('a delayed dispatch ACK preserves later text and attachment edits', async () => {
  const h = composerHarness(), sent = h.context.submit();
  assert.equal(h.editor.innerHTML, '');
  h.editor.innerHTML = 'The next draft'; h.changeImages([{ id: 'new', previewUrl: 'blob:new' }]);
  h.queued.resolve(); await sent;
  assert.equal(h.editor.innerHTML, 'The next draft'); assert.equal(h.images()[0].id, 'new'); assert.deepEqual(h.revoked, []);
});

test('unchanged submitted draft clears, while navigation and failed sends retain the original owner', async () => {
  const unchanged = composerHarness(), sent = unchanged.context.submit(); unchanged.queued.resolve(); await sent;
  assert.equal(unchanged.dispatches.length, 1);
  assert.equal(unchanged.editor.innerHTML, '');
  assert.equal(unchanged.context.promptHistory.current, null);
  assert.deepEqual(unchanged.notices, [null]);
  const moved = composerHarness(), failed = moved.context.submit();
  const saved = { text: 'First prompt', files: [], html: 'First prompt', images: [] };
  moved.context.draftsBySession.current.set('A', saved);
  moved.context.draftSessionId.current = 'B'; moved.context.imageDraftGeneration.current += 1; moved.editor.innerHTML = 'Private B';
  moved.queued.reject(new Error('A dispatch failed')); await failed;
  assert.equal(moved.editor.innerHTML, 'Private B'); assert.deepEqual(moved.notices, [null]);
  assert.equal(moved.context.draftsBySession.current.get('A'), saved);
});

test('a successful send after navigation clears only the submitted session draft', async () => {
  const h = composerHarness();
  const aImage = { id: 'A-image', name: 'a.png', media_type: 'image/png', base64: 'image-data', previewUrl: 'blob:A' };
  h.changeImages([aImage]); h.context.imageAttachments = h.images();
  const sent = h.context.submit();
  assert.equal(h.editor.innerHTML, '');
  assert.equal(h.images().length, 0);
  h.context.draftSessionId.current = 'B'; h.context.imageDraftGeneration.current += 1; h.editor.innerHTML = 'Private B';
  const bHistory = { entries: ['Private B'], index: 0, html: 'Private B' };
  h.context.promptHistory.current = bHistory;
  h.changeImages([{ id: 'B-image', previewUrl: 'blob:B' }]);
  h.queued.resolve(); await sent;
  assert.equal(h.dispatches.length, 1);
  assert.equal(h.context.draftsBySession.current.has('A'), false);
  assert.equal(h.editor.innerHTML, 'Private B'); assert.equal(h.context.promptHistory.current, bHistory);
  assert.equal(h.images()[0].id, 'B-image'); assert.deepEqual(h.revoked, ['blob:A']); assert.deepEqual(h.notices, [null]);
});

test('a failed send retains the current draft and reports the failure', async () => {
  const h = composerHarness(), history = h.context.promptHistory.current;
  const sent = h.context.submit();
  assert.equal(h.editor.innerHTML, '');
  h.queued.reject(new Error('dispatch failed')); await sent;
  assert.equal(h.editor.innerHTML, 'First prompt'); assert.equal(h.context.promptHistory.current, history);
  assert.equal(h.context.failure.sessionId, 'A');
  assert.equal(h.context.failure.message, 'remote_send_failed');
});

test('failed dispatch restores attachments in the original session after navigation', async () => {
  const h = composerHarness();
  h.changeImages([{ id: 'a', media_type: 'image/png', base64: 'AA==', previewUrl: 'blob:a' }]);
  h.context.imageAttachments = h.images();
  const sent = h.context.submit();
  h.context.draftSessionId.current = 'B';
  h.editor.innerHTML = 'Private B';
  h.queued.reject(new Error('dispatch failed')); await sent;
  assert.equal(h.editor.innerHTML, 'Private B');
  const draft = h.context.draftsBySession.current.get('A');
  assert.equal(draft.html, 'First prompt');
  assert.equal(draft.images[0].previewUrl, 'data:image/png;base64,AA==');
});

test('failed dispatch cannot restore over a deliberately erased next draft', async () => {
  const h = composerHarness(), sent = h.context.submit();
  h.editor.innerHTML = 'Next'; h.context.markDraftEdited();
  h.editor.innerHTML = ''; h.context.markDraftEdited();
  h.queued.reject(new Error('dispatch failed')); await sent;
  assert.equal(h.editor.innerHTML, '');
});

test('Flow stop and interruption cancel their captured prompt before any ID-bearing engine event', async () => {
  const cancelled: any[] = [], sent: any[] = []; let sequence = 0;
  const makeController = () => new VoiceFlowController({
    bridge: { sendTrackedPrompt: (text) => { const token = { sessionId: 'A', clientTurnId: `A:${++sequence}`, purpose: 'flow' as const, turnId: sequence }; sent.push({ text, token }); return { token, queued: Promise.resolve() }; },
      subscribeTrackedSpeech: () => () => {}, cancelTrackedPrompt: async (token) => { cancelled.push(token); } },
    audio: { execute: async () => ({ result: { type: 'transcript', text: sent.length ? 'Replacement question' : 'Original question' } }), cancel: async () => {}, finishListen: async () => {} },
    timers: { setTimeout: () => 0, clearTimeout: () => {} }, getPreferences: () => ({ configuration: audioConfigurationDefaults(), revision: 0 }), onStateChange: () => {},
  });
  const stopped = makeController(); await stopped.start(); await stopped.stop(); assert.equal(cancelled[0], sent[0].token);
  const interrupted = makeController(); await interrupted.start(); const original = sent.at(-1).token;
  await interrupted.orb(); assert.equal(cancelled.at(-1), original); assert.notEqual(sent.at(-1).token, original);
  interrupted.dispose(); assert.equal(cancelled.at(-1), sent.at(-1).token);
});

test('Flow follows ordinary pending admission for its bound session and Next consumes only the matching row', async () => {
  const h = eventHarness();
  h.emit({ type: 'turn_started', turn_id: 123 });
  h.context.activeSessionIdRef.current = 'B';
  let state: any = { conversation: emptyConversation(), runtimeCenter: {} };
  const calls: any[] = [], completions: any[] = [];
  Object.assign(h.context, {
    disposed: false, capture: (cause: unknown) => { throw cause; }, trackedTurnSequence: { current: 1 }, sessionLoadingRef: { current: false },
    promptRuntimeResources: () => [], submittedSessionFor: () => undefined, appendPendingUserPrompt, acknowledgePromptDispatch,
    addRuntimeResources: (value: unknown) => value, commitRuntimeResources: (value: unknown) => value,
    updateRuntime: (id: string, update: any) => { assert.equal(id, 'A'); state = update(state); },
  });
  h.context.host.sendPrompt = async (...args: any[]) => { calls.push(args); };
  h.context.host.onPromptIncorporated = (callback: any) => callback;
  for (const name of ['sendTrackedPrompt', 'offIncorporated', 'pendingComposerToken']) {
    evaluate('globalThis.' + name + ' = ' + declaration(bridgeSource, name), h.context);
  }
  const submit = () => h.context.sendTrackedPrompt('same words', [], [], [], { purpose: 'flow', sessionId: 'A' });
  const a = submit(), b = submit();
  await Promise.all([a.queued, b.queued]);
  assert.deepEqual(calls.map(call => call[0]), ['A', 'A']);
  assert.notEqual(a.token.turnId, b.token.turnId);
  assert.deepEqual(state.conversation.items.map((row: any) => row.delivery), ['pending', 'pending']);
  assert.equal(h.context.pendingComposerToken('A', state.conversation.items[0].transcriptRowToken), a.token);
  h.context.trackedSpeechListeners.current.set(a.token.clientTurnId, new Set([(e: any) => completions.push(e)]));
  h.context.offIncorporated({ sessionId: 'B', turnId: a.token.turnId });
  assert.equal(completions.length, 0);
  h.context.offIncorporated({ sessionId: 'A', turnId: a.token.turnId });
  h.context.offIncorporated({ sessionId: 'A', turnId: a.token.turnId });
  assert.deepEqual(completions.map(e => e.terminal), ['incorporated']);
  assert.deepEqual(state.conversation.items.map((row: any) => row.delivery), [undefined, 'pending']);
  assert.equal(h.context.activeTrackedTurns.current.get('A').token, h.token);
  assert.equal(h.context.pendingComposerToken('A', state.conversation.items[1].transcriptRowToken), b.token);
});

test('targeted Flow cancellation uses a withdrawal receipt for queued input and keeps its running predecessor', async () => {
  const h = eventHarness(), calls: number[] = [];
  let state: any = { conversation: appendPendingUserPrompt(emptyConversation(), 'follow up', [], 1, 'client-turn:123') };
  Object.assign(h.context, {
    failPendingUserPrompts, rollbackRuntimeResources: () => ({}),
    updateRuntime: (_id: string, update: any) => { state = update(state); },
  });
  h.context.host.withdrawPendingPrompt = async (_session: string, turnId: number) => {
    calls.push(turnId);
    return { foregroundActive: true };
  };
  h.context.host.cancel = () => assert.fail('must not interrupt the running owner');
  evaluate('globalThis.cancelTrackedPrompt = ' + declaration(bridgeSource, 'cancelTrackedPrompt'), h.context);
  await h.context.cancelTrackedPrompt(h.token);
  assert.deepEqual(calls, [123]);
  assert.equal(state.conversation.items[0].delivery, 'failed');
  assert.equal(state.conversation.running, true);
  assert.equal(h.context.pendingTrackedTurns.current.size, 0);
  assert.equal(h.speech[0].terminal, 'withdrawn');
});

test('owned cancellation targets A after navigation to B and a settled token cannot cancel newer work', async () => {
  const h = eventHarness(), calls: unknown[] = [];
  h.context.host.cancel = async (sessionId: string, turnId: number) => { calls.push([sessionId, turnId]); };
  h.context.activeSessionIdRef.current = 'B'; h.context.turnActiveRefs.current.set('B', true);
  evaluate('globalThis.cancelTrackedPrompt = ' + declaration(bridgeSource, 'cancelTrackedPrompt'), h.context);
  await h.context.cancelTrackedPrompt(h.token);
  assert.deepEqual(calls, [['A', 123]]); assert.equal(h.context.turnActiveRefs.current.get('B'), true);
  await h.context.cancelTrackedPrompt(h.token); assert.equal(calls.length, 1);
});

test('an old cancelled hydration failure cannot release a replacement turn or put its error on session B', async () => {
  const h = eventHarness(), old = deferred<void>(), newer = deferred<void>(), calls: any[] = [], errors: unknown[] = [];
  h.context.pendingTrackedTurns.current.clear(); let sequence = 0, state: any = { conversation: emptyConversation(), runtimeCenter: {} };
  Object.assign(h.context, {
    sessionLoadingRef: { current: false }, runtimeResourceSendSequence: { current: 0 }, trackedTurnSequence: { current: 0 },
    promptRuntimeResources: () => [], submittedSessionFor: () => undefined, appendPendingUserPrompt, addRuntimeResources: (value: unknown) => value,
    acknowledgePromptDispatch: (value: unknown) => value, commitRuntimeResources: (value: unknown) => value, rollbackRuntimeResources: (value: unknown) => value,
    reduceEvent, reduceEventWithPendingFusion: reduceEvent, reduceDesktopEvent: (value: unknown) => value, reduceRuntimeCenterEvent: (value: unknown) => value, capture: (error: unknown) => { errors.push(error); throw error; },
    updateRuntime: (_id: string, update: any) => { state = update(state); },
  });
  h.context.host.sendPrompt = async (...args: any[]) => { calls.push(args); return ++sequence === 1 ? old.promise : newer.promise; };
  h.context.host.cancel = async () => {};
  evaluate('globalThis.sendTrackedPrompt = ' + declaration(bridgeSource, 'sendTrackedPrompt'), h.context);
  evaluate('globalThis.cancelTrackedPrompt = ' + declaration(bridgeSource, 'cancelTrackedPrompt'), h.context);
  const first = h.context.sendTrackedPrompt('Original question'); const rejected = assert.rejects(first.queued, /interrupted/);
  await h.context.cancelTrackedPrompt(first.token);
  const next = h.context.sendTrackedPrompt('Replacement question');
  h.emit({ type: 'turn_started', turn_id: next.token.turnId });
  h.context.activeSessionIdRef.current = 'B'; old.reject(new Error('interrupted')); await rejected;
  assert.equal(h.context.turnActiveRefs.current.get('A'), true); assert.equal(state.conversation.running, true);
  assert.deepEqual(errors, []); assert.equal(calls[0][3], first.token.turnId); assert.notEqual(calls[1][3], calls[0][3]);
  newer.resolve(); await next.queued;
});

test('an image selected during dispatch can finish reading after the ACK without being invalidated', async () => {
  const h = composerHarness(), read = deferred<any>();
  Object.assign(h.context, { activeSessionId: 'A', MAX_IMAGE_ATTACHMENTS: 4, imageFileToAttachment: () => read.promise });
  evaluate('globalThis.addImageFiles = ' + declaration(composerSource, 'addImageFiles'), h.context);
  const sent = h.context.submit(); const attached = h.context.addImageFiles([{ name: 'next.png' }]);
  h.queued.resolve(); await sent;
  assert.equal(h.editor.innerHTML, '');
  read.resolve({ id: 'next', name: 'next.png', previewUrl: 'blob:next' }); await attached;
  assert.equal(h.images()[0].id, 'next'); assert.deepEqual(h.revoked, []);
});

test('slow native teardown does not postpone cancellation of pending prompt admission', async () => {
  const audioCancel = deferred<void>(), calls: any[] = [], token = tracked.createDesktopTurnToken('A', 1, 'flow', 123);
  const controller = new VoiceFlowController({
    bridge: { sendTrackedPrompt: () => ({ token, queued: Promise.resolve() }), subscribeTrackedSpeech: () => () => {},
      cancelTrackedPrompt: async (owner) => { calls.push(owner); } },
    audio: { execute: async () => ({ result: { type: 'transcript', text: 'Original question' } }),
      cancel: () => audioCancel.promise, finishListen: async () => {} },
    timers: { setTimeout: () => 0, clearTimeout: () => {} }, getPreferences: () => ({ configuration: audioConfigurationDefaults(), revision: 0 }), onStateChange: () => {},
  });
  await controller.start(); const stopped = controller.stop();
  assert.equal(calls[0], token); audioCancel.resolve(); await stopped;
});

test('failed owned cancellation does not submit a competing replacement Flow prompt', async () => {
  const sent: string[] = [], token = tracked.createDesktopTurnToken('A', 1, 'flow', 123);
  const controller = new VoiceFlowController({
    bridge: { sendTrackedPrompt: (text) => { sent.push(text); return { token, queued: Promise.resolve() }; },
      subscribeTrackedSpeech: () => () => {}, cancelTrackedPrompt: async () => { throw new Error('transport unavailable'); } },
    audio: { execute: async () => ({ result: { type: 'transcript', text: sent.length ? 'Replacement' : 'Original' } }), cancel: async () => {}, finishListen: async () => {} },
    timers: { setTimeout: () => 0, clearTimeout: () => {} }, getPreferences: () => ({ configuration: audioConfigurationDefaults(), revision: 0 }), onStateChange: () => {},
  });
  await controller.start(); await controller.orb();
  assert.deepEqual(sent, ['Original']); assert.equal(controller.getState().phase, 'failed');
  controller.dispose();
});

test('Flow reports an explicit quota diagnostic before turn end, while a rate limit stays distinct', () => {
  for (const [text, exhausted] of [['429 insufficient_quota', true], ['429 rate_limit_exceeded', false], ['账户余额不足', true]] as const) {
    const h = eventHarness('flow');
    h.emit({ type: 'turn_started', turn_id: 123 });
    h.emit({ type: 'text_delta', text });
    assert.equal(h.speech.some(e => e.type === 'quota_exhausted'), false);
    h.emit({ type: 'terminal_api_error', api_error_status: 429, terminal_reason: 'api_error', stop_reason: 'stop_sequence' });
    assert.equal(h.speech.some(e => e.type === 'quota_exhausted'), exhausted);
    assert.equal(h.speech.some(e => e.type === 'completion'), false);
    assert.equal(h.context.activeTrackedTurns.current.size, 1);
  }
});
