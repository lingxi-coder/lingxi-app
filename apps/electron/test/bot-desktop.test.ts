import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { loadLocaleCatalog } from '../src/renderer/i18n/locale';
import { renderToStaticMarkup } from 'react-dom/server';
import { DesktopControl, type Dependencies, type Link } from '../src/main/bots/desktopControl';
import { type DesktopRuntime } from '../src/main/bots/desktopRun';
import { DeviceRows } from '../src/renderer/components/BotDesktop';
import type { RemoteViewerChannel, RemoteViewer } from '../src/main/remoteControl/gateway';
import type { Target } from '../src/shared/botDesktop';
import type { RemoteObserver } from '../src/main/bridgeTypes';
import { SessionGateway } from '../src/main/remoteControl/sessionGateway';
Object.assign(globalThis, { React });
test.before(() => loadLocaleCatalog('zh-Hans'));

const silent = { notify() { } } as RemoteViewerChannel;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const viewer = (): RemoteViewer => ({ device_id: 'mock', device_name: 'test', account_uid: 'sim', host_id: 'fake', platform: 'web', conn_id: 'test', desktopOnly: true });
const row = (id: string): Target => ({ id, name: 'Mac ' + id, allowed: false, status: 'ready' });
const grant = (id = 'local', bot = 'A') => ({ action: 'grant', bot, id });
const start = (id = 'local') => ({ action: 'start', id, bot: 'A', session: 's', observeOnly: true, task: '看看模拟计算器显示什么' });
const list = { action: 'list', bot: 'A' };
async function stopCommand(control: DesktopControl, id = 'one') {
  const runId = (await control.execute(list)).targets.find(row => row.id === id)?.runId;
  assert.ok(runId);
  return { ...grant(id), action: 'stop', runId };
}
function openSettings(control: DesktopControl) {
  control.subscribe('A', true, () => { });
  return control.execute(list);
}
function fixture() {
  const sent: string[] = [], cancelled: number[] = [], phases: string[] = [];
  let stop: () => void = () => { };
  let observer: RemoteObserver | undefined;
  let turn = 0;
  const emit = (event: unknown) => observer?.({ type: 'event', envelope: { event } } as never);
  let update: import('../src/main/bridgeTypes').PromptAdmission['desktopUpdate'];
  const push = (review: any, blocked = 0) => update?.({ turn_id: turn, review, blocked });
  const runtime: DesktopRuntime = {
    async renewDesktop() { }, async stopDesktop(id) { runtime.cancelTurn(id); return false; }, async decideDesktop() { assert.fail('unexpected action'); },
    sessionId: 's', hasActiveWork: false, pendingInteractions: 0,
    observeRemote(fn) { observer = fn; return () => { observer = undefined; }; },
    sendPrompt(text, _images, id, _context, _source, admission) {
      admission!.authorize!(); admission!.desktopSent!(); update = admission!.desktopUpdate;
      sent.push(String(text)); turn = Number(id);
      emit({ type: 'turn_started', turn_id: turn });
    },
    cancelTurn(id) { assert.equal(id, turn); cancelled.push(Number(id)); emit({ type: 'turn_ended', outcome: { type: 'cancelled' } }); },
  };
  const deps: Dependencies = {
    foreground: () => ({ bot: 'A', name: 'Executor', runtime, shared: true }),
    botName: id => 'Fake ' + id, local: () => 'ready', account: () => 'sim',
    now: () => 1, watchDirectory(_, publish) {
      publish([row('one'), row('two'), { ...row('three'), status: 'offline' }]);
      return { close() { }, available: id => id !== 'three' };
    },
    connect() { throw new Error('No network'); }, consent: async () => true,
    surface: {
      confirm: async () => true, review: async () => false,
      async show(cb) { stop = cb; return { update: p => phases.push(p), close: () => phases.push('closed') }; },
      echo() { },
    },
  };
  const control = new DesktopControl(deps);
  return { push, deps, control, sent, cancelled, emit, phases, stop: () => stop(), pending: () => observer?.({ type: 'pending' }), disconnect: () => observer?.({ type: 'disposed' }) };
}
function simulatedLink(target: DesktopControl): Link {
  const v = viewer();
  let event = (_method: string, _payload: unknown) => { };
  const channel = { notify: (method: string, data: unknown) => event(method, data) } as RemoteViewerChannel;
  let notify = (_state: Link['state']) => { };
  return {
    state: { phase: 'connecting' },
    onNotification(fn) { event = fn; return () => { event = () => { }; }; },
    subscribe(fn) { notify = fn; return () => { }; },
    start() { this.state = { phase: 'ready' }; notify(this.state); },
    stop() { target.close(v); },
    async desktopRequest(params) { return target.receive(v, params, channel); },
  };
}
test('no implicit grant, no cross-Bot or cross-chat start, no silent fallback', async () => {
  const { control: c, deps, sent } = fixture();
  await assert.rejects(c.execute(start()));
  deps.consent = async () => false;
  assert.equal((await c.execute(grant())).targets[0].allowed, false);
  deps.consent = async () => true;
  await c.execute(grant());
  await assert.rejects(c.execute({ ...start(), bot: 'B' }));
  await assert.rejects(c.execute({ ...start(), session: 'other' }));
  await assert.rejects(c.execute({ ...start(), task: 'fake\ncommand' }));
  deps.local = () => 'disabled';
  await assert.rejects(c.execute(start()));
  assert.deepEqual(sent, []);
});
test('both modes scope controls to a captured window and only action mode suggests input', async () => {
  for (const observeOnly of [true, false]) {
    const f = fixture();
    await f.control.execute(grant());
    await f.control.execute({ ...start(), observeOnly });
    await tick();
    f.stop();
    const [prompt] = f.sent;
    assert.match(prompt, /request_access.*specific target app/);
    assert.match(prompt, /app_list_windows.*app_screenshot.*before app_ax_find/);
    assert.equal(prompt.includes('Read only.'), observeOnly);
    assert.equal(prompt.includes('app_click'), !observeOnly);
  }
});
test('shows tool phases and stops exactly its turn from the floating button', async () => {
  const f = fixture();
  await f.control.execute(grant());
  await f.control.execute(start());
  await tick();
  assert.match(f.sent[0], /模拟计算器/);
  await assert.rejects(f.control.execute(start()));
  for (const tool of ['app_screenshot', 'app_click']) f.emit({ type: 'tool_use_started', tool: 'mcp__computer-use__' + tool });
  f.stop(); f.stop();
  assert.deepEqual(f.phases, ['working', 'observing', 'acting', 'stopping', 'closed']);
  assert.equal(f.cancelled.length, 1);
  assert.equal((await f.control.execute(list)).targets[0].phase, 'stopped');
});
test('revocation during confirmation prevents a late positive answer', async () => {
  const f = fixture();
  let resolve!: (ok: boolean) => void;
  f.deps.surface.confirm = () => new Promise(r => { resolve = r; });
  await f.control.execute(grant());
  await f.control.execute(start());
  await f.control.execute({ ...grant(), action: 'revoke' });
  resolve(true); await tick();
  assert.equal(f.sent.length, 0);
  assert.equal((await f.control.execute(list)).targets[0].allowed, false);
});
test('simulated settings grant and revoke, isolated concurrent targets, status and stop', async () => {
  const f = fixture(), one = fixture(), two = fixture();
  for (const remote of [one, two]) await remote.control.execute(grant());
  f.deps.connect = (_, id) => simulatedLink(id === 'one' ? one.control : two.control);
  const c = f.control;
  await openSettings(c);
  await assert.rejects(c.execute(grant('three')));
  for (const id of ['one', 'two']) await c.execute(grant(id));
  await tick();
  await c.execute(start('one'));
  await tick();
  assert.equal(one.sent.length, 1);
  assert.equal(two.sent.length, 0);
  await c.execute(start('two'));
  await tick();
  const view = await c.execute(list);
  const html = renderToStaticMarkup(React.createElement(DeviceRows, { view, edit: true, pending: false, locale: 'zh-Hans', send() { } }));
  for (const label of ['本机', '未授权', '离线', '已授权', 'Mac one', 'Mac two', 'Executor', '停止', '撤销', '处理中']) assert.ok(html.includes(label), label);
  assert.ok((await c.execute({ ...list, bot: 'B' })).targets.every(t => !t.allowed));
  await c.execute(await stopCommand(c));
  assert.equal(one.cancelled.length, 1);
  assert.equal(two.cancelled.length, 0);
  await c.execute({ ...grant('two'), action: 'revoke' });
  assert.equal(two.cancelled.length, 1);
  await assert.rejects(c.execute(start('two')));
  assert.equal(f.sent.length, 0);
});
test('paired viewer is pinned, cannot replay or use ordinary Remote Control methods, expires on heartbeat loss', async () => {
  const f = fixture(), v = viewer(), c = f.control;
  await c.execute(grant());
  const gateway = Object.assign(Object.create(SessionGateway.prototype), { deps: { desktop: c } });
  await assert.rejects(gateway.handle(v, 'prompt.send', {}, {}), /Desktop assistance only/);
  assert.throws(() => c.receive({ ...v, desktopOnly: undefined }, { version: 3, action: 'subscribe', seq: 0 }, silent));
  assert.throws(() => c.receive({ ...v, account_uid: 'other' }, { version: 3, action: 'subscribe', seq: 0 }, silent));
  await gateway.handle(v, 'bot.desktop', { version: 3, action: 'subscribe', seq: 0 }, silent);
  const command = { version: 3, action: 'start', observeOnly: true, seq: 1, task: 'check mock' };
  c.receive(v, command, silent); await tick();
  assert.throws(() => c.receive(v, command, silent));
  assert.equal(f.sent.length, 1);
  f.deps.now = () => 13000;
  c.revalidate();
  assert.equal(f.cancelled.length, 1);
});
test('failure of the emergency control or declined task never dispatches', async () => {
  for (const decline of [true, false]) {
    const f = fixture();
    f.deps.surface.confirm = async () => !decline;
    f.deps.surface.show = async () => { throw new Error('shortcut busy'); };
    await f.control.execute(grant());
    await f.control.execute(start()); await tick();
    assert.equal(f.sent.length, 0);
  }
});

test('settings buttons modify only the displayed Bot and device, including pairing cancellation', async () => {
  const f = fixture();
  let closed = false;
  f.deps.connect = () => {
    let notify!: (state: Link['state']) => void;
    return {
      state: { phase: 'connecting' }, onNotification() { return () => { }; }, subscribe(fn) { notify = fn; return () => { }; },
      start() { notify({ phase: 'awaiting_approval', pairingCode: '000000' }); },
      stop() { closed = true; }, async desktopRequest() { assert.fail('no RPC before approval'); },
    };
  };
  let view = await openSettings(f.control);
  let action!: Promise<typeof view>;
  function click(label: string) {
    const data = DeviceRows({
      view, edit: true, pending: false, locale: 'zh-Hans',
      send: (command, id) => { action = f.control.execute({ ...list, id, action: command }); }
    });
    const row = data.props.children.find((child: React.ReactElement) => child.key === 'one');
    const button = row.props.children.find((child: React.ReactElement) => child && child.props.children === label);
    assert.ok(!button.props.disabled);
    button.props.onClick();
    return action;
  }
  view = await click('授权');
  assert.equal(view.targets.find(t => t.id === 'one')?.code, '000000');
  assert.equal(view.targets.find(t => t.id === 'one')?.status, 'pairing');
  await assert.rejects(f.control.execute(start('one')));
  view = await click('撤销');
  assert.equal(closed, true);
  assert.ok(view.targets.every(t => !t.allowed));
});

test('stale target connection cannot come back after local revoke and re-grant', async () => {
  const f = fixture(), v = viewer();
  await f.control.execute(grant());
  const poll = { version: 3, action: 'subscribe', seq: 0 };
  f.control.receive(v, poll, silent);
  await f.control.execute({ ...grant(), action: 'revoke' });
  await f.control.execute(grant());
  assert.throws(() => f.control.receive(v, poll, silent));
});

test('cancellation during asynchronous dispatch prevents delivery, disconnect during approval cancels', async () => {
  const f = fixture();
  let deliver!: () => void;
  const runtime = f.deps.foreground()!.runtime;
  runtime.cancelTurn = id => { f.cancelled.push(Number(id)); };
  runtime.sendPrompt = (_task, _images, _id, _context, _source, admission) => new Promise((resolve, reject) => {
    deliver = () => {
      try { admission!.authorize!(); f.sent.push('unexpected'); resolve(); }
      catch (error) { reject(error); }
    };
  });
  await f.control.execute(grant());
  await f.control.execute(start());
  await tick(); f.stop(); deliver(); await tick();
  assert.equal(f.sent.length, 0);
  assert.equal(f.cancelled.length, 1);
  const target = fixture(), v = viewer();
  await target.control.execute(grant());
  target.control.receive(v, { version: 3, action: 'subscribe', seq: 0 }, silent);
  target.control.receive(v, { version: 3, action: 'start', observeOnly: true, seq: 1, task: 'test' }, silent);
  await tick();
  Object.assign(target.deps.foreground()!.runtime, { pendingInteractions: 1 });
  target.pending();
  assert.equal(target.phases.at(-1), 'approval');
  target.control.close(v);
  assert.equal(target.cancelled.length, 1);
});

test('leaving the source chat releases its remote task and grant', async () => {
  const source = fixture(), target = fixture();
  await target.control.execute(grant());
  source.deps.connect = () => simulatedLink(target.control);
  await openSettings(source.control);
  await source.control.execute(grant('one'));
  await tick();
  await source.control.execute(start('one'));
  await tick();
  source.deps.foreground = () => undefined;
  source.control.foregroundChanged();
  await tick();
  assert.equal(target.cancelled.length, 1);
  assert.equal((await source.control.execute(list)).targets.find(t => t.id === 'one')?.allowed, false);
});

test('completion releases the panel and changing to bypass cancels a subsequent turn', async () => {
  const f = fixture();
  await f.control.execute(grant());
  await f.control.execute(start()); await tick();
  f.emit({ type: 'turn_ended', outcome: { type: 'completed' } });
  assert.equal((await f.control.execute(list)).targets[0].phase, 'ended');
  assert.equal(f.phases.at(-1), 'closed');
  await f.control.execute(start()); await tick();
  f.emit({ type: 'permission_mode_changed', mode: 'bypassPermissions' });
  assert.equal(f.cancelled.length, 1);
});

test('native review includes target and complete input, hides misleading directions and refuses unknown actions', async () => {
  const { desktopReview } = await import('../src/main/bots/desktopReview');
  const proposed = { app: 'Mock', window_id: 7, element_index: 4, text: 'abc\u202etext', overwrite_existing: true };
  const details = desktopReview('app_type', JSON.stringify(proposed), true)!;
  assert.equal(details.title, '输入文字');
  for (const item of ['Mock', '窗口  7', '控件编号  4', 'abc\\u{202e}text', '覆盖原文  true']) assert.ok(details.detail.includes(item));
  assert.equal(desktopReview('app_batch', '{}', true), undefined);
  assert.equal(desktopReview('app_click', '{', true), undefined);
});

test('rejects older peers before sending instructions and refuses a missing observation mode', async () => {
  const f = fixture();
  const commands: any[] = [];
  f.deps.connect = () => {
    const link = simulatedLink(f.control);
    link.desktopRequest = async command => { commands.push(command); return { executor: 'old', seq: 0 }; };
    return link;
  };
  await openSettings(f.control);
  await f.control.execute(grant('one'));
  await tick();
  await assert.rejects(f.control.execute(start('one')));
  assert.deepEqual(commands.map(c => c.action), ['subscribe']);
  await f.control.execute(grant());
  await assert.rejects(f.control.execute({ ...start(), observeOnly: undefined }));
  assert.throws(() => f.control.receive(viewer(), { action: 'subscribe', seq: 0 }, silent));
});

test('late native decision after revoking a remote grant is never forwarded to Rust', async () => {
  const f = fixture();
  const runtime = f.deps.foreground()!.runtime;

  let release!: (value: boolean) => void;
  let decisions = 0;
  runtime.decideDesktop = async () => { decisions++; };
  f.deps.surface.review = async () => new Promise(resolve => { release = resolve; });
  await f.control.execute(grant());
  const v = viewer();
  f.control.receive(v, { version: 3, action: 'subscribe', seq: 0 }, silent);
  f.control.receive(v, { version: 3, action: 'start', seq: 1, observeOnly: false, task: 'mock' }, silent);
  await tick();
  f.push({ id: 5, action: 'app_click', input: '{}' });
  assert.equal(f.phases.at(-1), 'approval');
  f.control.close(v);
  release(true);
  await tick();
  assert.equal(decisions, 0);
  assert.equal(f.cancelled.length, 1);
});

test('a busy remote reports its state without consuming or losing authorization', async () => {
  const f = fixture(), remote = fixture();
  const runtime = remote.deps.foreground()!.runtime;
  Object.assign(runtime, { hasActiveWork: true });
  await remote.control.execute(grant());
  f.deps.connect = () => simulatedLink(remote.control);
  await openSettings(f.control);
  await f.control.execute(grant('one'));
  await tick();
  const before = await f.control.execute(list);
  assert.equal(before.targets.find(r => r.id === 'one')?.occupied, true);
  await assert.rejects(f.control.execute(start('one')));
  Object.assign(runtime, { hasActiveWork: false });
  remote.control.activityChanged(); await tick();
  await f.control.execute(start('one')); await tick();
  assert.equal(remote.sent.length, 1);
  f.control.shutdown();
});

test('a delayed state cannot overwrite a newer stop confirmation', async () => {
  const f = fixture(), remote = fixture();
  await remote.control.execute(grant());
  const link = simulatedLink(remote.control);
  const listen = link.onNotification;
  let delayed!: () => void;
  link.onNotification = fn => listen((method, data: any) => {
    if (data.phase === 'working') delayed = () => fn(method, data);
    else fn(method, data);
  });
  f.deps.connect = () => link;
  await openSettings(f.control);
  await f.control.execute(grant('one')); await tick();
  await f.control.execute(start('one')); await tick();
  await f.control.execute(await stopCommand(f.control)); await tick();
  delayed();
  assert.equal((await f.control.execute(list)).targets.find(t => t.id === 'one')?.phase, 'stopped');
});

test('a malformed start receipt keeps its owner until ordered stop without fallback or journaling', async () => {
  const { SessionRuntime } = await import('../src/main/bridge');
  const { BridgeClient } = await import('@lingxi/bridge-client');
  let admitted = 0;
  const runtime = new SessionRuntime({
    sessionId: 'sim', projectPath: '/mock',
    launchConfig: () => ({ workspace: '/mock', trusted: true }), onPromptAdmitted: () => { admitted++; }
  });
  const client = new BridgeClient();
  const internal = runtime as any;
  internal.activeWorkspace = '/mock';
  internal.wireClient(client, internal.generation);
  const methods: string[] = [];
  (client as any).sendFrame = ({ payload }: any) => {
    methods.push(payload.method);
    if (payload.method === 'desktop_assistance') {
      const result = payload.params.action === 'capabilities' ? { events: true, ordered_stop: true }
        : payload.params.action === 'stop' ? { turn_id: 7, inactive: true } : {};
      (client as any).onMessage(JSON.stringify({ type: 'response', payload: { id: payload.id, result } }));
    }
  };
  await assert.rejects(async () => runtime.sendPrompt('test', [], 7, undefined, undefined,
    { requireIdleFor: 'desktop', observeOnly: true }), /Invalid desktop request/);
  assert.deepEqual(methods, []);
  await assert.rejects(Promise.resolve(runtime.sendPrompt('test', [], 7, undefined, undefined,
    { requireIdleFor: 'desktop', observeOnly: true, authorize() { }, desktopSent() { }, desktopUpdate() { } })), /not admitted/);
  assert.equal(runtime.turnActive, true, 'missing admission cannot release the bound turn');
  assert.equal(await runtime.stopDesktop(7), true);
  assert.deepEqual(methods, ['desktop_assistance', 'desktop_assistance', 'cancel', 'desktop_assistance']);
  assert.equal(runtime.turnActive, false);
  assert.equal(admitted, 0);
});

test('denial stops the turn and no stale answer is accepted after the session changes', async () => {
  const f = fixture();
  const decisions: boolean[] = [];
  const runtime = f.deps.foreground()!.runtime;

  runtime.decideDesktop = async (_, id, allow) => { assert.equal(id, 4); decisions.push(allow); };
  await f.control.execute(grant());
  await f.control.execute({ ...start(), observeOnly: false });
  await tick();
  f.push({ id: 4, action: 'app_click', input: '{}' }); await tick();
  assert.deepEqual(decisions, [false]);
  assert.equal(f.cancelled.length, 1);
  assert.equal((await f.control.execute(list)).targets[0].phase, 'stopped');
});

test('pending grants cannot survive revoke, shutdown or a change of device availability', async () => {
  for (const change of ['revoke', 'shutdown', 'disabled']) {
    const f = fixture();
    let decide!: (allowed: boolean) => void;
    let signal!: AbortSignal;
    f.deps.consent = async (_, __, s) => { signal = s; return new Promise(resolve => { decide = resolve; }); };
    const granting = f.control.execute(grant());
    if (change === 'revoke') await f.control.execute({ ...grant(), action: 'revoke' });
    if (change === 'shutdown') f.control.shutdown();
    if (change === 'disabled') f.deps.local = () => 'disabled';
    else assert.ok(signal.aborted);
    decide(true);
    await assert.rejects(granting);
    assert.equal((await f.control.execute(list)).targets[0].allowed, false);
  }
});

test('turning Computer Use off stops the executing Bot and retires all local grants, even after re-enabling', async () => {
  const f = fixture();
  await f.control.execute(grant());
  await f.control.execute(grant('local', 'B'));
  await f.control.execute(start());
  await tick();
  assert.equal(f.sent.length, 1);
  f.deps.local = () => 'disabled';
  f.control.computerPolicyChanged();
  await tick();
  assert.equal(f.cancelled.length, 1);
  f.deps.local = () => 'ready';
  f.control.computerPolicyChanged();
  for (const bot of ['A', 'B']) assert.equal((await f.control.execute({ ...list, bot })).targets[0].allowed, false);
  await assert.rejects(f.control.execute(start()), /authorized/);
  assert.equal(f.sent.length, 1);
});

test('the executing Mac owns its policy, independent of the source Mac', async () => {
  const source = fixture(), target = fixture();
  source.deps.connect = () => simulatedLink(target.control);
  await target.control.execute(grant());
  await openSettings(source.control);
  await source.control.execute(grant('one'));
  await tick();
  await source.control.execute(start('one'));
  await tick();
  assert.equal(target.sent.length, 1);
  source.deps.local = () => 'disabled';
  source.control.computerPolicyChanged();
  assert.equal(target.cancelled.length, 0);
  assert.equal((await source.control.execute(list)).targets.find(row => row.id === 'one')?.allowed, true);
  target.deps.local = () => 'disabled';
  target.control.computerPolicyChanged();
  await tick();
  assert.equal(target.cancelled.length, 1);
  assert.equal((await target.control.execute(list)).targets[0].allowed, false);
  await assert.rejects(source.control.execute(start('one')));
  source.control.shutdown();
  target.control.shutdown();
});

test('a changed policy dismisses pending grants and pre-dispatch confirmations without losing a valid device', async () => {
  const f = fixture();
  let decide!: (accepted: boolean) => void;
  let active!: AbortSignal;
  f.deps.consent = async (_, __, signal) => { active = signal; return new Promise(resolve => { decide = resolve; }); };
  const grantRequest = f.control.execute(grant());
  f.control.computerPolicyChanged();
  assert.ok(active.aborted);
  decide(true);
  await assert.rejects(grantRequest, /expired/);
  f.deps.consent = async () => true;
  await f.control.execute(grant());
  f.deps.surface.confirm = async (_, __, ___, signal) => { active = signal; return new Promise(resolve => { decide = resolve; }); };
  await f.control.execute(start());
  assert.equal(active.aborted, false);
  f.control.computerPolicyChanged();
  assert.ok(active.aborted);
  decide(true);
  await tick();
  assert.deepEqual(f.sent, []);
  const local = (await f.control.execute(list)).targets[0];
  assert.equal(local.allowed, true);
  assert.equal(local.phase, 'stopped');
});

test('a policy change inside the final synchronous policy read cannot validate a retired grant or step', async () => {
  const f = fixture();
  let reload = false;
  f.deps.local = fresh => {
    if (fresh && reload) {
      reload = false;
      f.control.computerPolicyChanged();
    }
    return 'ready';
  };
  f.deps.consent = async () => { reload = true; return true; };
  await assert.rejects(f.control.execute(grant()), /expired/);
  assert.equal((await f.control.execute(list)).targets[0].allowed, false);
  f.deps.consent = async () => true;
  await f.control.execute(grant());
  let decisions = 0;
  f.deps.foreground()!.runtime.decideDesktop = async () => { decisions++; };
  f.deps.surface.review = async () => { reload = true; return true; };
  await f.control.execute(start());
  await tick();
  f.push({ id: 1, action: 'app_click', input: '{}' });
  await tick();
  assert.equal(decisions, 0);
  assert.equal(f.cancelled.length, 1);
});

test('rapid foreground changes retire the remote binding even between two heartbeats', async () => {
  const f = fixture(), peer = viewer();
  await f.control.execute(grant());
  f.control.receive(peer, { version: 3, action: 'subscribe', seq: 0 }, silent);
  f.control.receive(peer, { version: 3, action: 'start', seq: 1, observeOnly: true, task: 'simulation' }, silent);
  await tick();
  f.control.foregroundChanged();
  f.control.foregroundChanged();
  assert.equal(f.cancelled.length, 1);
  assert.throws(() => f.control.receive(peer, { version: 3, action: 'subscribe', seq: 0 }, silent));
  await f.control.execute(start());
  await tick();
  f.control.foregroundChanged();
  assert.equal(f.cancelled.length, 2);
});

test('review keeps the lease alive, closes on withdrawal and ignores a late answer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(), runtime = f.deps.foreground()!.runtime;
  let renewals = 0, dialogs = 0, decisions = 0;
  let release!: (answer: boolean) => void;
  let signal!: AbortSignal;
  runtime.renewDesktop = async () => { renewals++; };
  runtime.decideDesktop = async () => { decisions++; };
  f.deps.surface.review = async (_, __, ___, s) => {
    dialogs++;
    signal = s;
    return new Promise(resolve => { release = resolve; });
  };
  await f.control.execute(grant());
  await f.control.execute({ ...start(), observeOnly: false });
  await tick();
  for (let i = 0; i < 2; i++) {
    f.push({ id: 8, action: 'app_click', input: '{}' });
    t.mock.timers.tick(3000); await tick();
  }
  assert.equal(renewals, 2);
  f.push(null);
  assert.equal(dialogs, 1);
  assert.ok(signal.aborted);
  release(true);
  await tick();
  assert.equal(decisions, 0);
  f.control.shutdown();
});

test('a failed cancel write halts supervision and the emergency button retries immediately', async () => {
  const f = fixture(), runtime = f.deps.foreground()!.runtime;
  let writes = 0;
  const cancel = runtime.cancelTurn;
  runtime.cancelTurn = id => {
    if (!writes++) throw new Error('simulated link error');
    cancel(id);
  };
  await f.control.execute(grant());
  await f.control.execute(start()); await tick();
  f.stop();
  assert.equal(f.phases.at(-1), 'stopping');
  await tick(); f.stop();
  assert.equal(writes, 2);
  assert.equal(f.cancelled.length, 1);
  assert.equal(f.phases.at(-1), 'closed');
});

test('lost stop acknowledgement revokes immediately and leaves a visible warning', async () => {
  const f = fixture(), remote = fixture();
  await remote.control.execute(grant());
  const link = simulatedLink(remote.control);
  f.deps.connect = () => link;
  await openSettings(f.control);
  await f.control.execute(grant('one'));
  await tick();
  await f.control.execute(start('one')); await tick();
  link.desktopRequest = async () => { throw new Error('simulated disconnect'); };
  await f.control.execute({ ...grant('one'), action: 'revoke' });
  await tick();
  const view = await f.control.execute(list);
  assert.equal(view.targets.find(t => t.id === 'one')?.allowed, false);
  const html = renderToStaticMarkup(React.createElement(DeviceRows, { view, edit: false, pending: false, locale: 'zh-Hans', send() { } }));
  assert.match(html, /未确认停止/);
  await assert.rejects(f.control.execute(start('one')));
  assert.equal(remote.cancelled.length, 1);
});

test('dedicated channel is constrained before Local Apps and forwards its abort signal', async () => {
  const { LocalAppsGateway } = await import('../src/main/remoteControl/localAppsGateway');
  const signal = new AbortController().signal;
  const gateway = new LocalAppsGateway({
    async handle(_viewer, method, _params, _channel, received) { assert.equal(received, signal); return method; },
    viewerClosed() { },
  }, {
    async list() { assert.fail('unexpected catalog'); }, async open() { assert.fail('unexpected app'); },
    viewerClosed() { assert.fail('unexpected cleanup'); },
  });
  const v = viewer();
  for (const method of ['apps.list', 'apps.open', 'prompt.send']) {
    await assert.rejects(gateway.handle(v, method, {}, {} as never, signal), /Desktop assistance only/);
  }
  assert.equal(await gateway.handle(v, 'bot.desktop', {}, {} as never, signal), 'bot.desktop');
  gateway.viewerClosed(v);
});

test('desktop IPC validates Bot identity and retains emergency controls when Bots are unavailable', async () => {
  const { BotsUi } = await import('../src/main/bots/rendererIpc');
  const { CH_BOT_DESKTOP } = await import('../src/shared/botDesktop');
  const ipc = new BotsUi({ service: { assertAvailable() { throw new Error('offline'); } }, desktop: async (c: unknown) => c } as any)
    .handlers()[CH_BOT_DESKTOP]!;
  const bot = 'simulationBot000000001';
  assert.throws(() => ipc(grant()), /Bot id/);
  assert.throws(() => ipc({ ...grant(), bot, bypass: true }), /unsupported/);
  assert.throws(() => ipc({ ...grant(), bot }), /offline/);
  for (const action of ['stop', 'revoke']) {
    const command = { ...grant(), bot, action };
    assert.deepEqual(await ipc(command), command);
  }
});

test('workspace trust is rechecked before a review and cannot prevent cancelling the bound turn', async () => {
  const { SessionRuntime } = await import('../src/main/bridge');
  const runtime = new SessionRuntime({
    sessionId: 'sim', projectPath: '/mock',
    launchConfig: () => ({ workspace: '/mock', trusted: false })
  });
  const cancelled: number[] = [];
  const client = { cancel(id: number) { cancelled.push(id); } };
  Object.assign(runtime, { activeWorkspace: '/mock', client, activeTurn: true, activeTurnId: 11, desktopTurn: { id: 11, client } });
  assert.throws(() => runtime.renewDesktop(11), /trust/);
  assert.throws(() => runtime.decideDesktop(11, 2, true), /trust/);
  (runtime as any).pendingComputerAccessIds.set(2, true);
  assert.throws(() => runtime.revokeComputerAccess(), /trust/);
  assert.deepEqual(cancelled, [11]);
});

test('desktop pairing ignores remembered devices and cannot write permanent access or change scope', async () => {
  const { HostConnection } = await import('../src/main/remoteControl/connection');
  const { CLIENT_PROTOCOL_MAJOR, REMOTE_PROTOCOL_MAJOR } = await import('@lingxi/bridge-client/remote');
  const events: string[] = [];
  const connection = new HostConnection({
    connId: 'test', uid: 'sim', onChange() { }, hostInfo: { name: 'mock' },
    approval: {
      async request(req: any) {
        assert.equal(req.desktopOnly, true);
        assert.equal(req.alreadyApproved(), false);
        return { allowed: true };
      }
    },
    registry: { isApproved() { assert.fail('persistent approval read'); }, approve() { assert.fail('registry write'); } },
    gateway: { async handle(_v: unknown, method: string) { events.push(method); } },
  } as any) as any;
  // Skip transport and key creation entirely. Start at the local pairing sheet.
  Object.assign(connection, {
    viewer: viewer(), offer: { device: { id: 'mock', name: 'mock', platform: 'web' } },
    peer: { files: { connected: true } }, kind: 'webrtc',
    rpc: { startKeepalive() { }, async notify(method: string) { events.push(method); } },
  });
  await connection.pair('000000');
  assert.equal(connection.approved, true);
  assert.equal(connection.channel.files, undefined);
  assert.throws(() => connection.onRequest('apps.list', {}), /Desktop assistance only/);
  await assert.rejects(connection.channel.request('file.open', {}), /Desktop assistance only/);
  await assert.rejects(connection.initialize({
    protocol: REMOTE_PROTOCOL_MAJOR, client_protocol_version: CLIENT_PROTOCOL_MAJOR, app: { platform: 'web', version: 'test' },
  }), /scope cannot change/);
  connection.channel.notify('session.updated', {});
  connection.channel.notify('bot.desktop.state', { version: 3, seq: 0, revision: 1 });
  await connection.onNotification('bot.desktop', {});
  await connection.onRequest('bot.desktop', {});
  assert.deepEqual(events, ['auth.approved', 'bot.desktop.state', 'bot.desktop']);
});

test('confirmation distinguishes the local device from a remote label matching the executor', async () => {
  const f = fixture();
  const origins: boolean[] = [];
  f.deps.surface.confirm = async (_from, _to, _task, _signal, _observe, remote) => { origins.push(remote); return false; };
  await f.control.execute(grant());
  await f.control.execute(start());
  await tick();
  const v = { ...viewer(), device_name: 'Executor' };
  f.control.receive(v, { version: 3, action: 'subscribe', seq: 0 }, silent);
  f.control.receive(v, { version: 3, action: 'start', seq: 1, observeOnly: true, task: 'mock' }, silent);
  await tick();
  assert.deepEqual(origins, [false, true]);
  assert.deepEqual(f.sent, []);
});

test('changing the account during discovery discards the previous account’s devices', async () => {
  const f = fixture();
  let release!: (devices: Target[]) => void;
  f.deps.watchDirectory = (_, publish) => { release = publish; return { available: () => true, close() { } }; };
  const response = openSettings(f.control);
  const earlier = release;
  f.deps.account = () => 'another-simulation';
  f.control.revalidate();
  earlier([row('old')]);
  await response; assert.deepEqual((await f.control.execute(list)).targets.map(target => target.id), ['local']);
  await assert.rejects(f.control.execute(grant('old')));
});

test('desktop pairing explicitly identifies the grant and defaults to denial', async () => {
  const { ApprovalDialog } = await import('../src/main/remoteControl/approvalDialog');
  const dialog = new ApprovalDialog({
    show: async (box, desktopOnly) => {
      assert.equal(desktopOnly, true);
      assert.match(box.detail, /桌面协助|Desktop assistance/);
      assert.match(box.detail, /000 000/);
      assert.equal(box.cancelId, box.defaultId);
      return { response: box.defaultId };
    },
  });
  const result = await dialog.request({
    desktopOnly: true, deviceId: 'mock', deviceName: 'test', platform: 'web',
    signal: new AbortController().signal, pairingCode: '000000'
  });
  assert.deepEqual(result, { allowed: false, reason: 'denied' });
  dialog.dispose();
});

test('lost Start acknowledgement and failed Stop writes never produce a false stopped state', async t => {
  const [{ SessionRuntime }, { BridgeClient }] = await Promise.all([import('../src/main/bridge'), import('@lingxi/bridge-client')]);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  const client = new BridgeClient();
  const runtime = new SessionRuntime({ sessionId: 's', projectPath: '/mock', launchConfig: () => ({ workspace: '/mock', trusted: true }) });
  const bridge = runtime as any;
  bridge.activeWorkspace = '/mock';
  bridge.state = { status: 'connected' };
  bridge.wireClient(client, bridge.generation);
  const frames: string[] = [];
  let turn = 0;
  (client as any).sendFrame = ({ payload }: any) => {
    if (payload.params.action === 'capabilities') {
      (client as any).onMessage(JSON.stringify({ type: 'response', payload: { id: payload.id, result: { events: true, ordered_stop: true } } }));
      return;
    }
    frames.push(payload.params.action ?? payload.method);
    if (payload.params.action === 'start') { turn = payload.params.turn_id; return; }
    throw new Error('simulated write failure');
  };
  f.deps.foreground = () => ({ bot: 'A', name: 'Lab', runtime, shared: false });
  await f.control.execute(grant());
  await f.control.execute(start()); await tick();
  f.stop();
  for (let i = 0; i < 60; i++) { t.mock.timers.tick(1000); await tick(); }
  assert.equal((await f.control.execute(list)).targets[0].phase, 'unconfirmed');
  assert.equal(f.phases.includes('closed'), false);
  assert.equal(frames.filter(x => x === 'cancel').length, 4);
  assert.equal(frames.filter(x => x === 'renew').length, 0);
  const end = (id: number) => (client as any).onMessage(JSON.stringify({ type: 'desktop_status', payload: { turn_id: id, ended: true } }));
  end(turn + 1);
  assert.equal((await f.control.execute(list)).targets[0].phase, 'unconfirmed');
  end(turn);
  assert.equal((await f.control.execute(list)).targets[0].phase, 'stopped');
  assert.equal(f.phases.at(-1), 'closed');
  assert.equal(runtime.turnActive, false);
});

test('one directory subscription per account, heartbeat expiry, new snapshot and cleanup', async () => {
  const [{ ManualClock, MemoryRtdb, hostsPath }, { watchDirectory }] = await Promise.all([
    import('@lingxi/bridge-client/remote'), import('../src/main/bots/desktopDirectory')]);
  const clock = new ManualClock(1000000), db = new MemoryRtdb({ clock });
  const f = fixture(), id = 'x'.repeat(22), path = hostsPath('sim') + '/' + id;
  f.deps.watchDirectory = (uid, next) => watchDirectory(db, uid, () => undefined, next, clock);
  const states: string[] = [];
  const off = f.control.subscribe('A', true, v => states.push(v.targets[1]?.status ?? v.remote));
  const off2 = f.control.subscribe('B', true, () => { });
  assert.equal(db.listenerCount, 1);
  await db.put(path, {
    v: 1, name: 'Lab', platform: 'darwin', app_version: 'test', client_protocol_version: 1,
    host_key: 'A'.repeat(43), online: true, last_seen: clock.now(), started_at: clock.now()
  });
  clock.advance(0); await tick();
  assert.equal(states.at(-1), 'ready');
  const before = states.length;
  const arm = clock.setTimeout.bind(clock);
  let newDeadlines = 0;
  clock.setTimeout = (fn, ms) => { if (ms > 1000) newDeadlines++; return arm(fn, ms); };
  clock.advance(30000);
  await db.patch(path, { last_seen: clock.now() });
  clock.advance(0); await tick();
  assert.equal(states.length, before);
  assert.equal(newDeadlines, 0, 'pure heartbeat retains the existing expiry timer');
  clock.advance(60000); await tick();
  assert.equal(states.at(-1), 'ready', 'the original deadline uses the refreshed timestamp');
  clock.advance(30001); await tick();
  assert.equal(states.at(-1), 'offline');
  await assert.rejects(f.control.execute(grant(id)));
  await db.patch(path, { last_seen: clock.now() });
  clock.advance(0); await tick();
  assert.equal(states.at(-1), 'ready');
  await db.remove(path);
  clock.advance(0); await tick();
  assert.equal(states.at(-1), 'online');
  off(); assert.equal(db.listenerCount, 1);
  off2(); assert.equal(db.listenerCount, 0);
  await f.control.execute({ ...list, action: 'discover' });
  assert.equal(db.listenerCount, 0, 'a late refresh cannot resurrect the subscription');
  f.control.shutdown();
});

test('activation and stop are pushed, idle grants and completed runs issue no requests', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const source = fixture(), remote = fixture();
  await remote.control.execute(grant());
  const link = simulatedLink(remote.control);
  const send = link.desktopRequest.bind(link);
  const sent: string[] = [];
  link.desktopRequest = async (raw: any) => { sent.push(raw.action); return send(raw); };
  source.deps.connect = () => link;
  const views: (string | undefined)[] = [];
  const off = source.control.subscribe('A', true, v => views.push(v.targets.find(r => r.id === 'one')?.phase));
  await source.control.execute(grant('one')); await tick();
  t.mock.timers.tick(60000); await tick();
  assert.deepEqual(sent, ['subscribe']);
  await source.control.execute(start('one')); await tick();
  assert.equal(views.at(-1), 'working');
  t.mock.timers.tick(3000); await tick();
  assert.deepEqual(sent, ['subscribe', 'start', 'heartbeat']);
  remote.emit({ type: 'tool_use_started', tool: 'mcp__computer-use__app_screenshot' }); await tick();
  assert.equal(views.at(-1), 'observing');
  await source.control.execute(await stopCommand(source.control)); await tick();
  assert.equal(views.at(-1), 'stopped');
  t.mock.timers.tick(60000); await tick();
  assert.deepEqual(sent, ['subscribe', 'start', 'heartbeat', 'stop']);
  off(); source.control.shutdown(); remote.control.shutdown();
});

test('obsolete directory callbacks cannot replace a new stream and concurrent refreshes coalesce', async () => {
  const f = fixture();
  const callbacks: Array<(rows: Target[] | undefined) => void> = [];
  f.deps.watchDirectory = (_, publish) => { callbacks.push(publish); return { close() { }, available: () => true }; };
  const off = f.control.subscribe('A', true, () => { });
  await f.control.execute({ ...list, action: 'discover' });
  assert.equal(callbacks.length, 1);
  callbacks[0]([row('old')]);
  await f.control.execute({ ...list, action: 'discover' });
  callbacks[1]([row('new')]);
  callbacks[0](undefined);
  const current = await f.control.execute(list);
  assert.equal(current.remote, 'online');
  assert.deepEqual(current.targets.map(t => t.id), ['local', 'new']);
  off();
});

test('active remote task loses supervision independently of rendering and RPC traffic', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(), v = viewer();
  await f.control.execute(grant());
  f.control.receive(v, { version: 3, action: 'subscribe', seq: 0 }, silent);
  f.control.receive(v, { version: 3, action: 'start', seq: 1, observeOnly: true, task: 'mock' }, silent);
  await tick();
  for (let i = 0; i < 4; i++) { t.mock.timers.tick(3000); await tick(); }
  assert.equal(f.cancelled.length, 1);
  assert.throws(() => f.control.receive(v, { version: 3, action: 'heartbeat', seq: 1 }, silent));
});

test('heartbeat revision repairs a missed terminal push once, then all business requests cease', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const source = fixture(), remote = fixture();
  await remote.control.execute(grant());
  const link = simulatedLink(remote.control);
  const send = link.desktopRequest.bind(link), subscribe = link.onNotification.bind(link);
  const sent: string[] = [];
  let deliver = true;
  link.onNotification = notify => subscribe((method, data) => { if (deliver) notify(method, data); });
  link.desktopRequest = async (raw: any) => { sent.push(raw.action); return send(raw); };
  source.deps.connect = () => link;
  const views: (string | undefined)[] = [];
  const off = source.control.subscribe('A', true, v => views.push(v.targets.find(r => r.id === 'one')?.phase));
  await source.control.execute(grant('one')); await tick();
  await source.control.execute(start('one')); await tick();
  deliver = false;
  remote.emit({ type: 'turn_ended', outcome: { type: 'success' } }); await tick();
  assert.equal(views.at(-1), 'working');
  t.mock.timers.tick(3000); await tick();
  assert.equal(views.at(-1), 'ended');
  t.mock.timers.tick(60000); await tick();
  assert.deepEqual(sent, ['subscribe', 'start', 'heartbeat', 'subscribe']);
  off(); source.control.shutdown(); remote.control.shutdown();
});

test('missing stop notification preserves retry after lease expiry without renewing control', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const source = fixture(), remote = fixture();
  let now = 0, attempts = 0, renewals = 0;
  const warnings: string[] = [];
  remote.deps.diagnostic = stage => warnings.push(stage);
  remote.deps.now = () => now;
  const runtime = remote.deps.foreground()!.runtime;
  runtime.stopDesktop = async () => ++attempts === 5;
  runtime.renewDesktop = async () => { ++renewals; };
  await remote.control.execute(grant());
  const link = simulatedLink(remote.control);
  const subscribe = link.onNotification.bind(link);
  link.onNotification = notify => subscribe((method, data: any) => { if (data.phase !== 'unconfirmed') notify(method, data); });
  source.deps.connect = () => link;
  const views: (string | undefined)[] = [];
  const off = source.control.subscribe('A', true, v => views.push(v.targets.find(r => r.id === 'one')?.phase));
  await source.control.execute(grant('one')); await tick();
  await source.control.execute(start('one')); await tick();
  const stop = await stopCommand(source.control);
  await source.control.execute(stop); await tick();
  for (let i = 0; i < 21; ++i) { now += 1000; t.mock.timers.tick(1000); await tick(); }
  remote.control.revalidate();
  assert.equal(attempts, 4);
  assert.deepEqual(warnings, ['stop']);
  assert.equal(renewals, 0);
  assert.equal(views.at(-1), 'unconfirmed');
  await assert.rejects(source.control.execute(start('one')));
  await source.control.execute(stop); await tick();
  assert.equal(attempts, 5);
  assert.equal(views.at(-1), 'stopped');
  off(); source.control.shutdown(); remote.control.shutdown();
});

test('revocation during lazy connection setup discards the unused connection before pairing', async () => {
  const f = fixture();
  let complete!: (link: Link) => void;
  let started = 0, stopped = 0;
  f.deps.connect = () => new Promise(resolve => { complete = resolve; });
  await openSettings(f.control);
  const pending = f.control.execute(grant('one')); await tick();
  await f.control.execute({ ...grant('one'), action: 'revoke' });
  complete({ ...simulatedLink(f.control), start() { started++; }, stop() { stopped++; } });
  await assert.rejects(pending);
  assert.equal(started, 0);
  assert.equal(stopped, 1);
  assert.equal((await f.control.execute(list)).targets.find(r => r.id === 'one')?.allowed, false);
  f.control.shutdown();
});

test('private approval snapshots stay off the general chat event stream, malformed reviews fail closed', async () => {
  const { BridgeClient } = await import('@lingxi/bridge-client');
  const client = new BridgeClient();
  const snapshots: unknown[] = [];
  client.on('desktopStatus', snapshot => snapshots.push(snapshot));
  client.on('event', () => assert.fail('private approval reached the general chat stream'));
  const push = (payload: unknown) => (client as any).onMessage(JSON.stringify({ type: 'desktop_status', payload }));
  const request = { turn_id: 7, blocked: 2, review: { id: 1, action: 'app_click', input: 'mock' } };
  push(request);
  push({ ...request, review: { ...request.review, id: 0 } });
  push({ turn_id: 7, ended: true });
  assert.deepEqual(snapshots, [request, undefined, { turn_id: 7, ended: true }]);
});

test('only a lost execution channel warns about uncertain stop, a failed turn has a known end', async () => {
  for (const disconnected of [false, true]) {
    const f = fixture();
    await f.control.execute(grant());
    await f.control.execute(start()); await tick();
    if (disconnected) f.disconnect();
    else f.emit({ type: 'turn_ended', stop_reason: 'error', outcome: { type: 'error' } });
    const view = await f.control.execute(list);
    const html = renderToStaticMarkup(React.createElement(DeviceRows, { view, edit: false, pending: false, locale: 'zh-Hans', send() { } }));
    assert.equal(view.targets[0].phase, disconnected ? 'interrupted' : 'failed');
    assert.equal(html.includes('未确认停止'), disconnected);
    assert.equal(html.includes('已停止'), false);
    f.control.shutdown();
  }
});

test('stop diagnostics are bounded, redact details and cannot prevent cancellation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(), logged: string[] = [];
  let attempts = 0;
  f.deps.diagnostic = stage => { logged.push(stage); throw new Error('simulated log failure'); };
  f.deps.foreground()!.runtime.stopDesktop = async () => {
    if (++attempts >= 4) return true;
    throw new Error('private simulated input timed out after 3000ms');
  };
  await f.control.execute(grant());
  await f.control.execute(start()); await tick();
  f.stop(); await tick();
  for (const delay of [1000, 2000, 4000]) { t.mock.timers.tick(delay); await tick(); }
  assert.deepEqual(logged, ['stop timeout']);
  assert.equal(attempts, 4);
  assert.equal((await f.control.execute(list)).targets[0].phase, 'stopped');
  f.control.shutdown();
});

test('a different foreground turn cannot acknowledge a desktop stop or be cancelled by its receipt', async () => {
  const [{ SessionRuntime }, { BridgeClient }] = await Promise.all([import('../src/main/bridge'), import('@lingxi/bridge-client')]);
  for (const proofFirst of [false, true]) {
    const f = fixture(), client = new BridgeClient();
    const runtime = new SessionRuntime({ sessionId: 's', projectPath: '/mock', launchConfig: () => ({ workspace: '/mock', trusted: true }) });
    const bridge = runtime as any;
    Object.assign(bridge, { activeWorkspace: '/mock', state: { status: 'connected' } });
    bridge.wireClient(client, bridge.generation);
    let turn = 0;
    const cancellations: number[] = [];
    (client as any).sendFrame = ({ payload: { method, id, params } }: any) => {
      if (method === 'cancel') { cancellations.push(params.turn_id); return; }
      if (params.action === 'start') turn = params.turn_id;
      if (params.action === 'stop') cancellations.push(params.turn_id);
      const result = params.action === 'capabilities' ? { events: true, ordered_stop: true }
        : params.action === 'start' ? { accepted: turn, events: true } : { turn_id: turn, inactive: false };
      (client as any).onMessage(JSON.stringify({ type: 'response', payload: { id, result } }));
    };
    f.deps.foreground = () => ({ bot: 'A', name: 'Lab', runtime, shared: false });
    await f.control.execute(grant());
    await f.control.execute(start()); await tick();
    client.emit('event', { type: 'turn_started', turn_id: turn });
    client.emit('event', { type: 'turn_started', turn_id: turn + 1 });
    await tick();
    const proof = () => client.emit('desktopStatus', { turn_id: turn, ended: true });
    const otherEnd = () => client.emit('event', {
      type: 'turn_ended', outcome: { type: 'cancelled' },
      cost: { total_usd: 0, input_tokens: 0, output_tokens: 0, api_calls: 0, formatted: '', by_account: [] },
    });
    if (proofFirst) {
      proof();
      assert.equal(bridge.activeTurnId, turn + 1);
      assert.equal(runtime.turnActive, true);
      assert.equal((await f.control.execute(list)).targets[0].phase, 'stopped');
      otherEnd();
    } else {
      otherEnd();
      assert.equal((await f.control.execute(list)).targets[0].phase, 'stopping');
      assert.equal(runtime.turnActive, true);
      proof();
    }
    assert.deepEqual(cancellations, [turn, turn]);
    assert.equal(runtime.turnActive, false);
    assert.equal((await f.control.execute(list)).targets[0].phase, 'stopped');
    f.control.shutdown();
  }
});

test('a slow snapshot repair cannot delay heartbeats or revoke a newer terminal state', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const source = fixture(), remote = fixture();
  await remote.control.execute(grant());
  const link = simulatedLink(remote.control);
  const send = link.desktopRequest.bind(link), subscribe = link.onNotification.bind(link);
  let beats = 0, repairs = 0, rejectRepair!: (e: Error) => void;
  link.onNotification = fn => subscribe((method, data: any) => { if (data.phase !== 'observing') fn(method, data); });
  link.desktopRequest = async (raw: any) => {
    if (raw.action === 'heartbeat') ++beats;
    if (raw.action === 'subscribe' && raw.seq > 0) {
      ++repairs;
      return new Promise((_, reject) => { rejectRepair = reject; });
    }
    return send(raw);
  };
  source.deps.connect = () => link;
  await openSettings(source.control);
  await source.control.execute(grant('one')); await tick();
  await source.control.execute(start('one')); await tick();
  remote.emit({ type: 'tool_use_started', tool: 'mcp__computer-use__app_screenshot' }); await tick();
  for (let i = 0; i < 2; i++) { t.mock.timers.tick(3000); await tick(); }
  assert.equal(beats, 2);
  assert.equal(repairs, 1);
  remote.emit({ type: 'turn_ended', outcome: { type: 'completed' } }); await tick();
  rejectRepair(new Error('late snapshot timeout')); await tick();
  const current = (await source.control.execute(list)).targets.find(row => row.id === 'one');
  assert.equal(current?.allowed, true);
  assert.equal(current?.phase, 'ended');
  t.mock.timers.tick(60000); await tick();
  assert.equal(beats, 2);
  source.control.shutdown(); remote.control.shutdown();
});


test('a legacy bridge refuses the harmless probe without locking the chat or receiving the task', async () => {
  const [{ SessionRuntime }, { BridgeClient }] = await Promise.all([import('../src/main/bridge'), import('@lingxi/bridge-client')]);
  const f = fixture(), client = new BridgeClient();
  const runtime = new SessionRuntime({ sessionId: 's', projectPath: '/mock', launchConfig: () => ({ workspace: '/mock', trusted: true }) });
  const bridge = runtime as any;
  Object.assign(bridge, { activeWorkspace: '/mock', state: { status: 'connected' } });
  bridge.wireClient(client, bridge.generation);
  const calls: unknown[] = [];
  (client as any).sendFrame = ({ payload }: any) => {
    if (payload.method === 'send_prompt') { calls.push('ordinary prompt'); return; }
    calls.push(payload.params);
    (client as any).onMessage(JSON.stringify({ type: 'response', payload: {
      id: payload.id, error: { code: -32600, message: 'invalid desktop request' },
    } }));
  };
  f.deps.foreground = () => ({ bot: 'A', name: 'Lab', runtime, shared: false });
  await f.control.execute(grant());
  await f.control.execute(start()); await tick();
  assert.deepEqual(calls, [{ action: 'capabilities' }]);
  assert.equal(runtime.hasActiveWork, false);
  assert.equal((await f.control.execute(list)).targets[0].phase, 'failed');
  await runtime.sendPrompt('mock ordinary message', [], 8);
  assert.equal(calls.at(-1), 'ordinary prompt');
});

test('batched bridge admission is journaled before the first turn frame, even for a fast end', async () => {
  const [{ SessionRuntime }, { BridgeClient }] = await Promise.all([import('../src/main/bridge'), import('@lingxi/bridge-client')]);
  const order: string[] = [], client = new BridgeClient();
  const runtime = new SessionRuntime({ sessionId: 's', projectPath: '/mock', launchConfig: () => ({ workspace: '/mock', trusted: true }),
    onPromptAdmitted: () => order.push('admitted') });
  const bridge = runtime as any;
  Object.assign(bridge, { activeWorkspace: '/mock', state: { status: 'connected' } });
  bridge.wireClient(client, bridge.generation);
  runtime.observeRemote(o => { if (o.type === 'event') order.push(o.envelope.event.type); });
  (client as any).sendFrame = ({ payload: { id, params } }: any) => queueMicrotask(() => {
    const result = params.action === 'capabilities' ? { ordered_stop: true, events: true } : { accepted: 17, events: true };
    (client as any).onMessage(JSON.stringify({ type: 'response', payload: { id, result } }));
    if (params.action !== 'start') return;
    client.emit('event', { type: 'turn_started', turn_id: 17 });
    client.emit('event', { type: 'turn_ended', outcome: { type: 'cancelled' },
      cost: { total_usd: 0, input_tokens: 0, output_tokens: 0, api_calls: 0, formatted: '', by_account: [] } });
  });
  await runtime.sendPrompt('mock', [], 17, undefined, undefined, {
    requireIdleFor: 'desktop', observeOnly: true, desktopSent() { }, authorize() { }, desktopUpdate() { },
  });
  assert.deepEqual(order, ['admitted', 'turn_started', 'turn_ended']);
  assert.equal(bridge.unconsumedReplayPrompts.size, 0);
  assert.equal(runtime.hasActiveWork, false);
});

test('desktop and Side Chat recheck exclusive ownership across both asynchronous admission orders', async () => {
  const [{ SessionRuntime }, { BridgeClient }] = await Promise.all([import('../src/main/bridge'), import('@lingxi/bridge-client')]);
  for (const sideWins of [true, false]) {
    const runtime = new SessionRuntime({ sessionId: 's', projectPath: '/mock', launchConfig: () => ({ workspace: '/mock', trusted: true }) });
    const bridge = runtime as any, client = new BridgeClient(), calls: string[] = [];
    Object.assign(bridge, { activeWorkspace: '/mock', state: { status: 'connected' } });
    bridge.wireClient(client, bridge.generation);
    let confirm!: () => void, open!: () => void;
    bridge.openSavedSides = () => sideWins ? Promise.resolve() : new Promise(resolve => { open = () => resolve(undefined); });
    (client as any).sendFrame = ({ payload: { id, params, method } }: any) => {
      calls.push(params.action ?? method);
      const reply = (result: object) => (client as any).onMessage(JSON.stringify({ type: 'response', payload: { id, result } }));
      if (params.action === 'capabilities') confirm = () => reply({ events: true, ordered_stop: true });
      if (params.action === 'start') reply({ events: true, accepted: 17 });
    };
    const side = () => runtime.dispatchCommand({ type: 'side_chat_create', request_id: 'create-1', initial_input: 'mock' });
    const desktop = () => runtime.sendPrompt('mock', [], 17, undefined, undefined, {
      requireIdleFor: 'desktop', observeOnly: true, desktopSent() { }, authorize() { }, desktopUpdate() { },
    })!;
    if (sideWins) {
      const pending = desktop();
      await side();
      confirm();
      await assert.rejects(pending, /session busy/);
      assert.deepEqual(calls, ['capabilities', 'side_chat_create']);
      assert.equal(bridge.desktopTurn, undefined);
    } else {
      const pending = side();
      const running = desktop();
      confirm(); await running;
      open();
      await assert.rejects(pending, /Stop desktop/);
      assert.equal(bridge.pendingSideCreates.size, 0);
      assert.deepEqual(calls, ['capabilities', 'start']);
      client.emit('desktopStatus', { turn_id: 17, ended: true });
    }
  }
});

test('stale window Stop identities cannot cancel a later local run or a new pairing', async () => {
  for (const id of ['local', 'one']) {
    const source = fixture(), remote = fixture();
    const target = id === 'local' ? source : remote;
    await remote.control.execute(grant());
    source.deps.connect = () => simulatedLink(remote.control);
    await openSettings(source.control);
    await source.control.execute(grant(id)); await tick();
    await source.control.execute(start(id)); await tick();
    const stale = await stopCommand(source.control, id);
    await source.control.execute(stale); await tick();
    if (id !== 'local') {
      await source.control.execute({ ...grant(id), action: 'revoke' }); await tick();
      await source.control.execute(grant(id)); await tick();
    }
    await source.control.execute(start(id)); await tick();
    const current = await stopCommand(source.control, id);
    assert.notEqual(stale.runId, current.runId);
    await assert.rejects(source.control.execute(stale), /task changed/);
    await assert.rejects(source.control.execute({ ...stale, runId: undefined }), /task changed/);
    assert.equal(target.cancelled.length, 1);
    await source.control.execute(current); await tick();
    assert.equal(target.cancelled.length, 2);
    source.control.shutdown(); remote.control.shutdown();
  }
});

test('local revocation followed by transport loss cannot restore a previous stopped result', async () => {
  const f = fixture();
  await f.control.execute(grant());
  await f.control.execute(start()); await tick();
  f.stop(); await tick();
  assert.equal((await f.control.execute(list)).targets[0].phase, 'stopped');
  f.deps.foreground()!.runtime.stopDesktop = async () => false;
  await f.control.execute(start()); await tick();
  await f.control.execute({ ...grant(), action: 'revoke' }); await tick();
  f.disconnect(); await tick();
  const row = (await f.control.execute(list)).targets[0];
  assert.equal(row.allowed, false);
  assert.equal(row.phase, 'interrupted');
  f.control.shutdown();
  assert.equal((await f.control.execute(list)).targets[0].phase, undefined);
});

test('remote revocation removes the grant immediately and waits only for its bounded terminal receipt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const outcome of ['ended', 'timeout', 'shutdown']) {
    const f = fixture(), remote = fixture();
    await remote.control.execute(grant());
    const link = simulatedLink(remote.control);
    let stopped = 0, resolve!: (inactive: boolean) => void;
    const close = link.stop.bind(link);
    link.stop = () => { stopped++; close(); };
    f.deps.connect = () => link;
    remote.deps.foreground()!.runtime.stopDesktop = () => new Promise(done => { resolve = done; });
    await openSettings(f.control);
    await f.control.execute(grant('one')); await tick();
    await f.control.execute(start('one')); await tick();
    const target = async () => (await f.control.execute(list)).targets.find(row => row.id === 'one')!;
    await f.control.execute({ ...grant('one'), action: 'revoke' }); await tick();
    assert.equal((await target()).allowed, false);
    assert.equal((await target()).phase, 'stopping');
    await assert.rejects(f.control.execute(start('one')));
    await assert.rejects(f.control.execute(grant('one')));
    if (outcome === 'shutdown') f.control.shutdown();
    if (outcome === 'timeout') { t.mock.timers.tick(20001); await tick(); }
    resolve(true); await tick();
    assert.equal(stopped, 1);
    if (outcome !== 'shutdown') assert.equal((await target()).phase, outcome === 'ended' ? undefined : 'interrupted');
    f.control.shutdown(); remote.control.shutdown();
  }
});

test('removing a Bot dismisses only its pending grant and prevents late consent', async () => {
  const f = fixture();
  let answer!: (allowed: boolean) => void, pending!: AbortSignal;
  f.deps.consent = async (_, __, signal) => { pending = signal; return new Promise(done => { answer = done; }); };
  const request = f.control.execute(grant());
  f.control.removeBot('B');
  assert.equal(pending.aborted, false);
  f.control.removeBot('A');
  assert.equal(pending.aborted, true);
  answer(true);
  await assert.rejects(request, /expired/);
  assert.equal((await f.control.execute(list)).targets[0].allowed, false);
});

test('shared policy reads are scoped to a single synchronous validation pass', async () => {
  const f = fixture();
  await f.control.execute(grant());
  let fresh = 0;
  f.deps.local = check => { if (check) fresh++; return 'ready'; };
  for (let n = 0; n < 4; n++) f.control.receive(viewer(), { version: 3, action: 'subscribe', seq: 0 }, silent);
  assert.equal(fresh, 4);
  f.control.revalidate();
  assert.equal(fresh, 5);
  f.control.revalidate();
  assert.equal(fresh, 6);
  f.control.shutdown();
});

test('an active push can supersede a stalled repair without losing the next heartbeat', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const source = fixture(), remote = fixture();
  await remote.control.execute(grant());
  const link = simulatedLink(remote.control);
  const send = link.desktopRequest.bind(link), subscribe = link.onNotification.bind(link);
  let beats = 0, rejectRepair!: (e: Error) => void;
  link.onNotification = fn => subscribe((method, data: any) => { if (data.phase !== 'observing') fn(method, data); });
  link.desktopRequest = async (raw: any) => {
    if (raw.action === 'heartbeat') ++beats;
    if (raw.action === 'subscribe' && raw.seq > 0) return new Promise((_, reject) => { rejectRepair = reject; });
    return send(raw);
  };
  source.deps.connect = () => link;
  await openSettings(source.control);
  await source.control.execute(grant('one')); await tick();
  await source.control.execute(start('one')); await tick();
  remote.emit({ type: 'tool_use_started', tool: 'mcp__computer-use__app_screenshot' }); await tick();
  t.mock.timers.tick(3000); await tick();
  remote.emit({ type: 'tool_use_started', tool: 'mcp__computer-use__app_click' }); await tick();
  rejectRepair(new Error('late stale failure')); await tick();
  t.mock.timers.tick(3000); await tick();
  assert.equal(beats, 2);
  assert.equal((await source.control.execute(list)).targets.find(row => row.id === 'one')?.phase, 'acting');
  source.control.shutdown(); remote.control.shutdown();
});

test('a disconnected device retains its stop warning while tracking updated identity and availability', async () => {
  const source = fixture(), remote = fixture();
  let publish!: (devices: Target[]) => void;
  source.deps.watchDirectory = (_, next) => {
    publish = next;
    publish([row('one')]);
    return { available: () => true, close() { } };
  };
  await remote.control.execute(grant());
  const link = simulatedLink(remote.control);
  source.deps.connect = () => link;
  await openSettings(source.control);
  await source.control.execute(grant('one')); await tick();
  await source.control.execute(start('one')); await tick();
  link.stop(); await tick();
  publish([{ ...row('one'), name: 'Updated', status: 'offline' }]);
  const view = await source.control.execute(list);
  assert.equal(view.targets[1].phase, 'interrupted');
  assert.equal(view.targets[1].name, 'Updated');
  assert.equal(view.targets[1].status, 'offline');
  await assert.rejects(source.control.execute(grant('one')));
  const html = renderToStaticMarkup(React.createElement(DeviceRows, { view, edit: true, pending: false, locale: 'zh-Hans', send() { } }));
  assert.match(html, /未确认停止/);
  assert.match(html, /<button disabled=""[^>]*>授权/);
  source.control.shutdown(); remote.control.shutdown();
});

test('desktop assistance reports a terminal model error even with an end_turn outcome', async () => {
  for (const marker of ['event', 'message', 'turn']) {
    const f = fixture();
    try {
      await f.control.execute(grant());
      await f.control.execute(start()); await tick();
      if (marker === 'event') f.emit({ type: 'terminal_api_error', terminal_reason: 'api_error', stop_reason: 'stop_sequence' });
      if (marker === 'message') f.emit({ type: 'message_complete', stop_reason: 'model_error' });
      f.emit({ type: 'turn_ended', stop_reason: marker === 'turn' ? 'model_error' : 'end_turn', outcome: { type: 'end_turn' } });
      assert.equal((await f.control.execute(list)).targets[0].phase, 'failed');
    } finally { f.control.shutdown(); }
  }
});
