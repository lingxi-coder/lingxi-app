import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { SessionRuntime } from '../src/main/bridge.js';
import { aiRecipients, DesktopConsent, submitSafetyReport, type AiRoute } from '../src/main/desktopSafety.js';
import { REPORT_KINDS, SAFETY_VERSION } from '../src/shared/desktopSafety.js';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-safety-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'desktop-consent.json');
  const state = { uid: null as string | null, locked: false, epoch: 0, allow: true };
  const account = {
    snapshot: () => ({ user: state.uid ? { uid: state.uid, email: null, displayName: null, emailVerified: false } : null,
      storageLocked: state.locked, busy: false, persistence: 'session' as const, error: null }),
    getIdToken: async () => 'test-id-token', sessionEpoch: () => state.epoch,
  };
  const requests: string[] = [];
  const build = (ask = async (label: string) => { requests.push(label); return state.allow; }) =>
    new DesktopConsent(file, () => account, ask);
  return { file, account, requests, state, build };
}
const chat: AiRoute = { service: 'Chat', model: 'sample/chat',
  settings: { providers: { sample: { baseUrl: 'https://sample.invalid/private?token=secret', connections: [
    { baseUrl: 'https://fallback.invalid' },
  ] } } } };

test('terms are explicit, versioned, required for guest AI and invalidated on malformed or outdated state', async t => {
  const { file, build } = fixture(t);
  const consent = build();
  assert.equal(await consent.acceptTerms(async () => false), false);
  await assert.rejects(consent.request(chat));
  assert.equal(await consent.acceptTerms(async () => true), true);
  await consent.request(chat);
  const saved = readFileSync(file, 'utf8');
  assert.equal(JSON.parse(saved).version, SAFETY_VERSION);
  assert.doesNotMatch(saved, /secret|sample|fallback|token/);
  build().assert(chat);
  for (const bad of ['{', JSON.stringify({ ...JSON.parse(saved), version: '2025-10-01' })]) {
    writeFileSync(file, bad);
    assert.throws(() => build().assert(chat));
  }
});

test('disclosure names actual origins without endpoint secrets, isolates accounts, routes, backups and revocation', async t => {
  const { build, requests, state } = fixture(t);
  const consent = build();
  await consent.acceptTerms(async () => true);
  state.allow = false;
  await assert.rejects(consent.request(chat));
  assert.throws(() => consent.assert(chat));
  assert.match(requests[0], /https:\/\/sample.invalid/);
  assert.match(requests[0], /https:\/\/fallback.invalid/);
  assert.doesNotMatch(requests[0], /secret|private|token/);
  assert.throws(() => aiRecipients({ service: 'Decision', endpoint: 'javascript:evil()' }));
  state.allow = true;
  await consent.request(chat);
  await consent.request(chat);
  assert.equal(requests.length, 2);
  assert.throws(() => consent.assert({ ...chat, model: 'different/chat' }));
  assert.throws(() => consent.assert({ ...chat, settings: { providers: { sample: { baseUrl: 'https://elsewhere.invalid' } } } }));
  assert.throws(() => consent.assert({ ...chat, service: 'Audio' }));
  const active = consent.captureOwner();
  state.uid = 'first';
  assert.throws(() => consent.assert(chat));
  assert.throws(active);
  await consent.request(chat);
  const signedInStream = consent.captureOwner();
  consent.revoke();
  assert.throws(signedInStream);
  assert.throws(() => build().assert(chat));
  state.uid = null;
  assert.throws(() => build().assert(chat));
  state.locked = true;
  await assert.rejects(consent.request(chat));
});

test('a stale native prompt cannot approve after withdrawal or sign-out during review', async t => {
  const { build, state } = fixture(t);
  for (const change of ['revoke', 'epoch']) {
    let done!: (allowed: boolean) => void;
    const consent = build(() => new Promise(resolve => { done = resolve; }));
    await consent.acceptTerms(async () => true);
    const pending = consent.request(chat);
    if (change === 'revoke') consent.revoke(); else state.epoch++;
    done(true);
    await assert.rejects(pending);
    assert.throws(() => consent.assert(chat));
  }
});

test('runtime refuses unapproved chat, tools, answers and Side Chat input, keeps denial available', async t => {
  const { build, state } = fixture(t);
  const consent = build();
  await consent.acceptTerms(async () => true);
  const sent: string[] = [];
  const runtime = new SessionRuntime({ consent, launchConfig: () => ({ workspace: '/workspace', trusted: true }) });
  const internal = runtime as any;
  internal.client = {
    sendPrompt: () => sent.push('prompt'), sendCommand: () => sent.push('command'),
    approvePermission: () => sent.push('approve'), denyPermission: () => sent.push('deny'),
    answerAskUserQuestion: () => sent.push('answer'),
  };
  internal.activeWorkspace = '/workspace';
  internal.state = { status: 'connected' };
  internal.selectedModelReference = chat.model;
  internal.credentialRoutingSettings = chat.settings;
  state.allow = false;
  await assert.rejects(Promise.resolve(runtime.sendPrompt('sensitive input')));
  await assert.rejects(runtime.dispatchCommand({ type: 'side_chat_create', request_id: 'new', initial_input: 'sensitive input' }));
  await assert.rejects(runtime.dispatchCommand({ type: 'side_chat_submit', request_id: 'approval', side_id: 'child',
    command_json: JSON.stringify({ type: 'approve_permission', request_id: 41 }) }));
  assert.deepEqual(sent, []);
  state.allow = true;
  await runtime.sendPrompt('sensitive input');
  assert.deepEqual(sent, ['prompt']);
  internal.pendingPermissionIds.set(41, {});
  internal.pendingAskUserQuestionIds.add(42);
  consent.revoke();
  assert.throws(() => runtime.approvePermission(41));
  assert.throws(() => runtime.answerAskUserQuestion(42, { question: 'answer' }));
  runtime.denyPermission(41);
  assert.deepEqual(sent, ['prompt', 'deny']);
});

const report = { reportId: randomUUID(), kind: 'ai' as const, reason: 'privacy' as const, details: 'Reviewed excerpt' };
test('authenticated reports bind only to production URL and confirmed fields, guest reports never send a token', async t => {
  const { account, state } = fixture(t);
  for (const kind of REPORT_KINDS) for (const uid of [null, 'member']) {
    state.uid = uid;
    const draft = { ...report, kind };
    const send: typeof fetch = async (url, options) => {
      assert.equal(url, 'https://lingxios.net/v1/safety/reports');
      assert.equal(options?.method, 'POST');
      assert.equal(options?.redirect, 'error');
      assert.equal(options?.credentials, 'omit');
      assert.equal(new Headers(options?.headers).get('authorization'), uid ? 'Bearer test-id-token' : null);
      assert.deepEqual(JSON.parse(String(options?.body)), uid ? draft : { ...draft, anonymous: true });
      return Response.json({ ok: true, reportId: report.reportId });
    };
    await submitSafetyReport(account, uid, { ...draft, conversation: 'unrelated', url: 'https://evil.invalid', anonymous: true }, () => {}, send);
  }
});

test('no report on invalid input, mismatched account, navigation or failed sign-in, no false success on wrong receipt', async t => {
  const { account, state } = fixture(t);
  let sent = 0;
  const send: typeof fetch = async () => { sent++; return Response.json({ ok: true, reportId: randomUUID() }); };
  for (const invalid of [{ details: ' ' }, { details: '\u200b' }, { details: 'x'.repeat(2001) }, { reason: 'invalid' }, { kind: 'invalid' }, { reportId: 'invalid' }]) {
    await assert.rejects(submitSafetyReport(account, null, { ...report, ...invalid }, () => {}, send));
  }
  await assert.rejects(submitSafetyReport(account, null, report, () => { throw new Error('navigation'); }, send));
  state.uid = 'member';
  await assert.rejects(submitSafetyReport(account, null, report, () => {}, send));
  await assert.rejects(submitSafetyReport({ ...account, getIdToken: async () => { state.epoch++; return 'stale'; } }, 'member', report, () => {}, send));
  await assert.rejects(submitSafetyReport({ ...account, getIdToken: async () => { throw new Error('hidden'); } }, 'member', report, () => {}, send), /SAFETY_REPORT_FAILED/);
  assert.equal(sent, 0);
  await assert.rejects(submitSafetyReport(account, 'member', report, () => {}, send));
  assert.equal(sent, 1);
});

test('a scheduled model has its own scope and withdrawal during the final await prevents submission', async t => {
  const { build, state, requests } = fixture(t);
  const consent = build();
  await consent.acceptTerms(async () => true);
  const runtime = new SessionRuntime({ consent, launchConfig: () => ({ workspace: '/workspace', trusted: true }) });
  const internal = runtime as any;
  let sent = 0;
  internal.client = { sendCommand: () => { sent++; } };
  internal.activeWorkspace = '/workspace';
  internal.state = { status: 'connected' };
  internal.selectedModelReference = chat.model;
  internal.credentialRoutingSettings = chat.settings;
  internal.ensureModelProviderCredential = async () => {};
  internal.scheduledModelCatalog = async () => ({ details: [{ reference: 'other/scheduled' }] });
  const task = { automation: { model: 'other/scheduled', reasoning: { type: 'automatic' } }, prompt: 'scheduled' };
  await runtime.prepareAiConsent();
  state.allow = false;
  await assert.rejects(runtime.runScheduledTurn('id', task as never), /paused: AI consent required/);
  assert.match(requests.at(-1)!, /other/);
  assert.equal(sent, 0);
  state.allow = true;
  await assert.rejects(runtime.runScheduledTurn('id', task as never, async () => consent.revoke()));
  assert.equal(sent, 0);
});

test('AI disclosure invalidates a removed or replaced fallback and does not display credential identifiers', async t => {
  const { build, requests } = fixture(t);
  const consent = build();
  await consent.acceptTerms(async () => true);
  const directory = { storeScope: 'private-scope', configRevision: 7, health: [],
    accounts: [{ accountId: 'private-account', executionBindingId: 'custom#1', providerId: 'vendor', enabled: true, identityGeneration: 3 }] };
  const route = { ...chat, directory } as AiRoute;
  await consent.request(route);
  assert.match(requests[0], /vendor/);
  assert.doesNotMatch(requests[0], /private|custom#/);
  directory.accounts[0].identityGeneration++;
  assert.throws(() => consent.assert(route));
  directory.accounts[0].enabled = false;
  assert.throws(() => consent.assert(route));
});

test('only registered top-level desktop IPC can report or revoke and a staged account cannot call production', async t => {
  const { EventEmitter } = await import('node:events');
  const { HostController } = await import('../src/main/host.js');
  const { SettingsStore } = await import('../src/main/settings.js');
  const { DiagnosticBuffer } = await import('../src/main/host-utils.js');
  const { CH_AI_REVOKE, CH_SAFETY_REPORT } = await import('../src/shared/desktopSafety.js');
  const { build, file } = fixture(t);
  const consent = build();
  await consent.acceptTerms(async () => true);
  await consent.request(chat);
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const ipc = { handle: (key: string, fn: (...args: any[]) => unknown) => handlers.set(key, fn),
    removeHandler: (key: string) => handlers.delete(key) };
  const host = new HostController(new SettingsStore(file + '.settings'), { registerIpc() {}, registerWindow() {} } as never,
    new DiagnosticBuffer(), {} as never, ipc as never);
  const sender = Object.assign(new EventEmitter(), { mainFrame: { url: 'app://desktop/index.html' }, isDestroyed: () => false, send() {} });
  host.attachSafety(consent, false);
  host.registerWindow(sender as never, sender.mainFrame.url);
  host.registerIpc();
  const event = { sender, senderFrame: sender.mainFrame };
  try {
    for (const channel of [CH_SAFETY_REPORT, CH_AI_REVOKE]) {
      assert.throws(() => handlers.get(channel)!({ sender, senderFrame: { ...sender.mainFrame } }), /unauthorized/);
    }
    assert.throws(() => handlers.get(CH_SAFETY_REPORT)!(event, report, null), /UNAVAILABLE/);
    consent.assert(chat);
    handlers.get(CH_AI_REVOKE)!(event);
    assert.throws(() => consent.assert(chat));
  } finally { await host.dispose(); }
  assert.equal(handlers.has(CH_SAFETY_REPORT), false);
  assert.equal(handlers.has(CH_AI_REVOKE), false);
});

test('Team and hosted Bot sender consent isolates recipients, questions, services and auto-reply while allowing human calls', async t => {
  const { TeamsService } = await import('../src/main/teams/service.js');
  const { automaticBots } = await import('../src/main/teams/botConsent.js');
  const { account, state, requests, build } = fixture(t);
  state.uid = 'member';
  state.allow = false;
  const consent = build();
  await consent.acceptTerms(async () => true);
  const sent: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    const stamp = body.approvedAutoReplyBotIds ?? body.payload?.approvedAutoReplyBotIds;
    assert.deepEqual(stamp, sent.length === 4 || sent.length === 5 ? ['hiddenBot'] : undefined);
    sent.push(body.action);
    return Response.json({ ok: true });
  });
  const service = new TeamsService({ ...account, onChanged: () => () => {} }, {}, 'https://test.invalid');
  t.after(() => service.close());
  (service as any).connect = async () => ({});
  service.attachConsent(consent);
  const teamId = 'teamname1';
  const serviceId = 's_service1';
  const team = (command: unknown) => service.messages({ ...command as object, teamId, generation: 1 } as never, 'member');
  const hosted = (command: unknown) => service.serviceMessages({ ...command as object, serviceId, generation: 1 }, 'member');
  const ids = { conversationId: 'conversation1', messageId: randomUUID(), changeId: randomUUID() };
  const execution = (action: string, payload: unknown) => ({ action, payload, schemaVersion: 1, commandId: randomUUID() });
  const submit = (id: string) => execution('submit', { ...ids, text: 'private body', targets: [id] });
  const wait = { ...ids, waitId: 'question1' };
  for (const send of [team, hosted]) {
    await assert.rejects(send(submit('exampleBot')), /AI_CONSENT_REQUIRED/);
    await assert.rejects(send(execution('answerWait', { ...wait, text: 'private answer' })), /AI_CONSENT_REQUIRED/);
    await assert.rejects(send(execution('decideWait', { ...wait, decision: 'approve' })));
  }
  assert.deepEqual(sent, []);
  assert.equal(requests.length, 6);
  assert.match(requests[0], /Team · teamname1[\s\S]*Bot · exampleBot/);
  assert.match(requests[3], /Service · s_service1/);
  assert.doesNotMatch(requests.join(' '), /private body|private answer/);
  const human = { action: 'mutate', ...ids, operation: 'create', text: 'human chat' };
  await assert.rejects(team({ ...human, approvedAutoReplyBotIds: ['fakeTarget'] }), /INVALID_INPUT/);
  await team(human);
  await team(execution('submit', { ...ids, text: '', targets: [], attachments: ['upload123'] }));
  await team(execution('decideWait', { ...wait, decision: 'deny' }));
  await hosted(execution('cancelTask', { taskId: 'taskname1' }));
  assert.deepEqual(sent, ['mutate', 'submit', 'decideWait', 'cancelTask']);
  assert.equal(requests.length, 6);
  (service as any).botDirectories.set(teamId + '/1', automaticBots([
    { id: ids.conversationId, kind: 'channel', autoReply: { targets: ['hiddenBot'] } },
  ] as never));
  await assert.rejects(team(human));
  assert.match(requests.at(-1)!, /hiddenBot/);
  state.allow = true;
  await team(human);
  await team(execution('submit', { ...ids, text: 'file note', targets: [], attachments: ['upload123'] }));
  (service as any).account.getIdToken = async () => {
    (service as any).botDirectories.set(teamId + '/1', new Map([[ids.conversationId, ['anotherBot']]]));
    return 'token';
  };
  await assert.rejects(team(human), /AI_CONSENT_REQUIRED/);
  await team(submit('exampleBot'));
  state.allow = false;
  await team(submit('exampleBot'));
  await assert.rejects(team(submit('secondBot')));
  await assert.rejects(hosted(submit('exampleBot')));
  let tokenFetched = false;
  (service as any).account.getIdToken = async () => { tokenFetched = true; consent.revoke(); return 'token'; };
  await assert.rejects(team(submit('exampleBot')));
  assert.equal(tokenFetched, true);
  assert.deepEqual(sent, ['mutate', 'submit', 'decideWait', 'cancelTask', 'mutate', 'submit', 'submit', 'submit']);
});

test('public AI rows offer reporting without supplying content to the host on render', async t => {
  const React = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { AssistantActions } = await import('../../../packages/chat-ui/AssistantActions');
  const { withDesktopLocale } = await import('./support/language');
  const { Stage } = await import('../src/renderer/components/Stage.js');
  const { Theme } = await import('../src/renderer/theme/ThemeContext.js');
  const { tokens } = await import('../src/renderer/theme/tokens.js');
  const win = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'React');
  // The closed More menu omits its items from server markup. Observe the
  // actions Stage passes to the real component through the test JSX runtime.
  const createElement = t.mock.fn(React.createElement);
  const report = t.mock.fn();
  Object.assign(globalThis, { React: { ...React, createElement }, window: { lingxi: { safety: { report } } } });
  t.after(() => {
    if (win) Object.defineProperty(globalThis, 'window', win); else Reflect.deleteProperty(globalThis, 'window');
    if (previous) Object.defineProperty(globalThis, 'React', previous); else Reflect.deleteProperty(globalThis, 'React');
  });
  const html = withDesktopLocale('en', () => renderToStaticMarkup(React.createElement(Theme.Provider, { value: tokens(false) },
    React.createElement(Stage, { sessionKey: 'report', liveItems: [
      { id: 'user', type: 'narration', role: 'user', text: 'my own private work' },
      { id: 'agent', type: 'narration', role: 'assistant', text: 'review this answer' },
    ] }))));
  assert.match(html, /class="assistant-actions"[\s\S]*aria-label="More"[^>]*aria-expanded="false"/);
  assert.doesNotMatch(html, /<textarea|aria-label="Report content"/);
  const rows = createElement.mock.calls.filter(call => call.arguments[0] === AssistantActions);
  assert.equal(rows.length, 1);
  const props = rows[0]!.arguments[1] as React.ComponentProps<typeof AssistantActions>;
  assert.equal(props.text, 'review this answer');
  const reports = props.more?.filter(item => item.icon === 'report') ?? [];
  assert.equal(reports.length, 1);
  assert.equal(reports[0]!.label, 'Report content');
  assert.equal(report.mock.callCount(), 0);
  reports[0]!.onSelect();
  assert.equal(report.mock.callCount(), 0);
});
